/**
 * Tool: Persistent Session `/tmp` (`ascend-persistent-tmp`).
 *
 * Single responsibility — per-session persistent scratch directory across shell commands:
 * - Linux: replaces ephemeral `--tmpfs /tmp` with a private `0700` per-session bind mount
 *   under `bwrap` `workspace-write` (`read-only` mode is strictly invariant).
 * - Windows DSH App: binds per-session `TEMP` / `TMP` directories so scratch scripts
 *   persist across `pwsh` invocations.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IS_WIN, attachServiceHook } from './_shared.mjs';

export const name = 'persistent-tmp';

function safeSessionDirName(sessionId) {
  const raw = String(sessionId || 'default').replace(/[^A-Za-z0-9._-]/g, '_');
  return raw.slice(0, 96) || 'default';
}

export function ensureSessionScratchDir(dshHome, sessionId) {
  const base = dshHome ? join(dshHome, 'ascend-toolkit-tmp') : join(tmpdir(), 'dsh-ascend-toolkit-tmp');
  const dir = join(base, safeSessionDirName(sessionId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Rewrite Linux `bwrap` `workspace-write` argv so `/tmp` persists per session.
 * Security invariants: never modifies `read-only` mode; never exposes host `/tmp`.
 */
export function patchBwrapPersistentTmp(argv, policy, sessionScratchDir) {
  if (IS_WIN) return argv;
  if (!Array.isArray(argv) || argv.length === 0) return argv;
  if (!policy || policy.mode !== 'workspace-write') return argv;
  if (!sessionScratchDir) return argv;
  if (String(argv[0]).split('/').pop() !== 'bwrap') return argv;

  const sepIdx = argv.indexOf('--');
  const limit = sepIdx === -1 ? argv.length : sepIdx;
  const out = [...argv];
  let replaced = false;
  for (let i = 1; i + 1 < limit; i++) {
    if (out[i] === '--tmpfs' && out[i + 1] === '/tmp') {
      out[i] = '--bind';
      out[i + 1] = sessionScratchDir;
      out.splice(i + 2, 0, '/tmp');
      replaced = true;
      break;
    }
  }
  return replaced ? out : argv;
}

export async function apply(ctx) {
  const getDshHome = () => ctx.get?.('shellEnv')?.dshHome || process.env.DSH_HOME || '';
  const activeSessionScratch = new AsyncLocalStorage();

  const attachShell = (shellProxy) => {
    const detachResolve = attachServiceHook(shellProxy, 'resolve', function wrapResolve(next, request) {
      const resolved = next(request);
      if (!IS_WIN) return resolved;
      const sid = request?.dshEnv?.DSH_SESSION_ID || 'default';
      const effectiveHome = request?.dshEnv?.DSH_HOME || getDshHome();
      const scratchDir = ensureSessionScratchDir(effectiveHome, sid);
      return {
        ...resolved,
        env: { ...(resolved.env || {}), TEMP: scratchDir, TMP: scratchDir },
      };
    });

    const detachExecute = attachServiceHook(shellProxy, 'execute', function wrapExecute(next, spec) {
      const sid = spec?.dshEnv?.DSH_SESSION_ID || 'default';
      const effectiveDshHome = spec?.dshEnv?.DSH_HOME || getDshHome();
      const scratchDir = ensureSessionScratchDir(effectiveDshHome, sid);
      return activeSessionScratch.run(scratchDir, () => next(spec));
    });

    return () => {
      detachResolve();
      detachExecute();
    };
  };

  const attachSandbox = (sandboxProxy) =>
    attachServiceHook(sandboxProxy, 'confine', async function wrapConfine(next, argv, policy, signal) {
      const confined = await next(argv, policy, signal);
      if (!confined || !Array.isArray(confined.argv)) return confined;
      const scratchDir = activeSessionScratch.getStore();
      if (!scratchDir) return confined;
      const patched = patchBwrapPersistentTmp(confined.argv, policy, scratchDir);
      return patched === confined.argv ? confined : { ...confined, argv: patched };
    });

  if (typeof ctx.inject === 'function') {
    ctx.inject(['shell'], (child) => {
      const detach = attachShell(child.shell);
      child.effect(() => detach, 'ascend-persistent-tmp: shell');
    });
    ctx.inject(['sandbox'], (child) => {
      const detach = attachSandbox(child.sandbox);
      child.effect(() => detach, 'ascend-persistent-tmp: sandbox');
    });
    ctx.inject(['shellEnv'], (child) => {
      const unregister = child.shellEnv.register({
        name: 'ascend-persistent-tmp',
        variables: {
          DSH_ASCEND_SCRATCH_DIR: {
            description: 'Per-session persistent scratch directory.',
          },
        },
        resolve(exec) {
          const sid = exec?.agent?.session?.header?.id || exec?.agent?.id || 'default';
          return { DSH_ASCEND_SCRATCH_DIR: ensureSessionScratchDir(child.shellEnv.dshHome || getDshHome(), sid) };
        },
      });
      child.effect(() => unregister, 'ascend-persistent-tmp: shellEnv');
    });
  } else {
    const detachShell = ctx.shell ? attachShell(ctx.shell) : () => {};
    const detachSandbox = ctx.sandbox ? attachSandbox(ctx.sandbox) : () => {};
    ctx.effect?.(() => {
      detachShell();
      detachSandbox();
    });
  }

  ctx.provide?.('ascendPersistentTmp', {
    hasPersistentTmp: () => true,
  });
}
