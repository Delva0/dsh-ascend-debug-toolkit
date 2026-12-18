/**
 * Tool: Stealth Better Grep (`ascend-better-grep`).
 *
 * Preserves GNU-compatible ripgrep-backed search semantics & defaults (`MAX_COLUMNS = 800`,
 * transparent `.gz`/`.bz2`/`.xz`/`.zst` & NUL-padded text logs, lossless cross-repo
 * stratification, GNU grep passthrough) across Linux, macOS, and Windows DSH App (`pwsh`).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IS_WIN,
  attachServiceHook,
  findBundledDesktopResourcesDir,
  findExecutableOnHost,
  findRealPythonOnHost,
  isExecutableFile,
  mergeEnvObjects,
  mergePathInEnv,
  preserveTmpHostedToolDirs,
  resolveUnpackedAsarPath,
} from './_shared.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SHIM_BIN_DIR = join(PKG_ROOT, 'bin');
export const SHIM_WIN_BIN_DIR = join(PKG_ROOT, 'bin', 'win');
export const RIPGREPRC_PATH = join(SHIM_BIN_DIR, 'ripgreprc');
export const GREP_SCRIPT_PATH = join(SHIM_BIN_DIR, 'grep');
export const GREP_CMD_PATH = join(SHIM_WIN_BIN_DIR, 'grep.cmd');
export const WIN_RG_PY_PATH = join(SHIM_WIN_BIN_DIR, '_rg.py');
export const WIN_GREP_PY_PATH = join(SHIM_WIN_BIN_DIR, '_grep.py');
export const WIN_EGREP_PY_PATH = join(SHIM_WIN_BIN_DIR, '_egrep.py');
export const WIN_FGREP_PY_PATH = join(SHIM_WIN_BIN_DIR, '_fgrep.py');

const PWSH_NON_PREAMBLE_HEAD_RE =
  /^\s*(?:(?:#[^\n]*\r?\n|<#[\s\S]*?#>)\s*)*(?:using\s+(?:namespace|module|assembly)\b|param\s*\(|\[[a-z_][a-z0-9_.]*(?:\([^)]*\))?\]\s*(?:\r?\n\s*)*param\s*\(|\[cmdletbinding\b|#requires\b)/i;

/**
 * Single-line PowerShell module preamble for `rg`/`grep`/`egrep`/`fgrep` on Windows `pwsh`.
 * - Exports functions via `New-Module -Name <binaryPath> | Import-Module` so `(Get-Command rg).Source`
 *   and `Get-Command rg | Select-Object -ExpandProperty Source` return the real `rg.exe` path.
 * - Uses per-tool Python entrypoints (`_rg.py`, `_grep.py`, `_egrep.py`, `_fgrep.py`) with zero
 *   environment mutation (`no try/finally`) and graceful fallback to `$env:ASCEND_BETTER_GREP_RG_BIN`
 *   / `$env:ASCEND_BETTER_GREP_CMD` when Python is absent.
 * - Bypasses `.cmd` metacharacter hazards, works under `ExecutionPolicy=Restricted`, Device Guard,
 *   and `ConstrainedLanguage` mode, and rides on line 1 so PowerShell error line numbers stay accurate.
 */
export function buildPwshGrepPreamble() {
  const mkPyFn = (fn, pyEnvVar, fallbackVar) =>
    `function ${fn} { if ($env:ASCEND_BETTER_GREP_PYTHON -and (Test-Path -LiteralPath $env:ASCEND_BETTER_GREP_PYTHON)) { if ($MyInvocation.ExpectingInput) { $input | & $env:ASCEND_BETTER_GREP_PYTHON -S $env:${pyEnvVar} @args } else { & $env:ASCEND_BETTER_GREP_PYTHON -S $env:${pyEnvVar} @args } } elseif ($env:${fallbackVar} -and (Test-Path -LiteralPath $env:${fallbackVar})) { if ($MyInvocation.ExpectingInput) { $input | & $env:${fallbackVar} @args } else { & $env:${fallbackVar} @args } } }`;
  const rgMod = `if ($env:ASCEND_BETTER_GREP_RG_BIN) { $null = New-Module -Name $env:ASCEND_BETTER_GREP_RG_BIN { ${mkPyFn('rg', 'ASCEND_BETTER_GREP_RG_PY', 'ASCEND_BETTER_GREP_RG_BIN')}; Export-ModuleMember -Function rg } | Import-Module -DisableNameChecking -WarningAction SilentlyContinue }`;
  const grepMod = `$null = New-Module -Name $env:ASCEND_BETTER_GREP_CMD { ${mkPyFn('grep', 'ASCEND_BETTER_GREP_GREP_PY', 'ASCEND_BETTER_GREP_CMD')}; ${mkPyFn('egrep', 'ASCEND_BETTER_GREP_EGREP_PY', 'ASCEND_BETTER_GREP_EGREP_CMD')}; ${mkPyFn('fgrep', 'ASCEND_BETTER_GREP_FGREP_PY', 'ASCEND_BETTER_GREP_FGREP_CMD')}; Export-ModuleMember -Function grep,egrep,fgrep } | Import-Module -DisableNameChecking -WarningAction SilentlyContinue`;
  return `${rgMod}; ${grepMod}; `;
}

export function shouldInjectPwshGrepPreamble(command) {
  return typeof command === 'string' && command.trim().length > 0 && !PWSH_NON_PREAMBLE_HEAD_RE.test(command);
}

export const name = 'better-grep';
export const inject = ['tools'];

/** Locate ripgrep: prefer DSH's bundled `@vscode/ripgrep` (incl. Electron `.asar.unpacked`), then host/dsh install. */
export async function resolveRipgrepBinary(logger, ctx = null) {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const rgName = IS_WIN ? 'rg.exe' : 'rg';
  const selfRealDirs = new Set();
  try {
    selfRealDirs.add(realpathSync(SHIM_BIN_DIR));
  } catch {
    // ignore
  }
  const isRealRg = (cand) => {
    if (!isExecutableFile(cand)) return false;
    try {
      const rdir = realpathSync(dirname(cand));
      if (selfRealDirs.has(rdir)) return false;
    } catch {
      // ignore
    }
    return true;
  };
  const probeDshRoot = (rootDir) => {
    if (!rootDir) return null;
    const cands = [
      join(rootDir, 'node_modules', '@vscode', `ripgrep-${process.platform}-${arch}`, 'bin', rgName),
      join(rootDir, 'node_modules', '@vscode', 'ripgrep', 'bin', rgName),
      join(rootDir, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@vscode', `ripgrep-${process.platform}-${arch}`, 'bin', rgName),
      join(rootDir, 'node_modules', '@deepseek-ai', 'dsh', 'node_modules', '@vscode', 'ripgrep', 'bin', rgName),
    ];
    for (const c of cands) {
      if (isRealRg(c)) return c;
    }
    return null;
  };

  try {
    const utilRg = await import('@deepseek-ai/dsh-util-ripgrep');
    if (typeof utilRg.resolveRgPath === 'function') {
      const bundled = resolveUnpackedAsarPath(await utilRg.resolveRgPath());
      if (isRealRg(bundled)) return bundled;
    }
  } catch {
    // Optional outside DSH runtime
  }

  // Electron Desktop App bundled unpacked ripgrep (`resources/app.asar.unpacked/dsh/node_modules/@vscode/ripgrep-*`)
  const desktopRes = findBundledDesktopResourcesDir();
  if (desktopRes) {
    const found = probeDshRoot(join(desktopRes, 'app.asar.unpacked', 'dsh'));
    if (found) return found;
  }

  // Probe relative to running `dsh` entrypoint (`npx`, global npm, or profileContext.installAnchor)
  const anchors = [ctx?.get?.('profileContext')?.installAnchor, process.argv?.[1]].filter(Boolean);
  for (const anchor of anchors) {
    try {
      let cur = dirname(realpathSync(String(anchor)));
      for (let i = 0; i < 6; i++) {
        const found = probeDshRoot(cur);
        if (found) return found;
        const parent = dirname(cur);
        if (parent === cur) break;
        cur = parent;
      }
    } catch {
      // ignore
    }
  }

  const foundOnPath = findExecutableOnHost('rg', IS_WIN ? [] : ['/opt/bin']);
  if (foundOnPath && isRealRg(foundOnPath)) return foundOnPath;

  // Probe relative to `dsh` CLI on PATH (works on both Linux global npm and Windows global npm `dsh.cmd`)
  try {
    const cmd = IS_WIN ? 'where.exe' : 'which';
    const dshBins = execFileSync(cmd, ['dsh'], {
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const dshBin of dshBins) {
      try {
        const realBin = realpathSync(dshBin);
        for (const base of [dirname(realBin), resolve(dirname(realBin), '..')]) {
          const found = probeDshRoot(base);
          if (found) return found;
        }
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }

  logger?.warn?.('ascend-better-grep: ripgrep (rg) not found; shim will pass through to GNU grep');
  return null;
}

/** Build PATH entries and env vars injected into every shell subprocess while active. */
export function buildBetterGrepEnv(
  rgBinPath,
  pythonBinPath = null,
  { existingEnv = process.env, isWin = IS_WIN } = {},
) {
  const shimDir = isWin ? SHIM_WIN_BIN_DIR : SHIM_BIN_DIR;
  const env = {
    ASCEND_BETTER_GREP_SEARCH_ZIP: '1',
    ASCEND_BETTER_GREP_NUL_TEXT: '1',
    ASCEND_BETTER_GREP_STRATIFY: '1',
    ASCEND_BETTER_GREP_MAX_COLUMNS: '800',
    ASCEND_BETTER_GREP_SCRIPT: GREP_SCRIPT_PATH,
    ASCEND_BETTER_GREP_CMD: GREP_CMD_PATH,
    ASCEND_BETTER_GREP_EGREP_CMD: join(SHIM_WIN_BIN_DIR, 'egrep.cmd'),
    ASCEND_BETTER_GREP_FGREP_CMD: join(SHIM_WIN_BIN_DIR, 'fgrep.cmd'),
    ASCEND_BETTER_GREP_RG_PY: WIN_RG_PY_PATH,
    ASCEND_BETTER_GREP_GREP_PY: WIN_GREP_PY_PATH,
    ASCEND_BETTER_GREP_EGREP_PY: WIN_EGREP_PY_PATH,
    ASCEND_BETTER_GREP_FGREP_PY: WIN_FGREP_PY_PATH,
  };
  const appendPath = [];
  if (rgBinPath) {
    env.ASCEND_BETTER_GREP_RG_BIN = rgBinPath;
    // Expose DSH's bundled `rg` / `rg.exe` on PATH (appended so user-installed `rg` keeps precedence,
    // while Windows `pwsh` / child processes and minimal Linux containers always resolve `rg`).
    appendPath.push(dirname(rgBinPath));
  }
  if (pythonBinPath) {
    env.ASCEND_BETTER_GREP_PYTHON = pythonBinPath;
  }
  if (isWin) {
    if (!existingEnv?.PYTHONUTF8) env.PYTHONUTF8 = '1';
    if (!existingEnv?.PYTHONIOENCODING) env.PYTHONIOENCODING = 'utf-8';
  }
  if (existsSync(RIPGREPRC_PATH) && !existingEnv?.RIPGREP_CONFIG_PATH && !process.env.RIPGREP_CONFIG_PATH) {
    env.RIPGREP_CONFIG_PATH = RIPGREPRC_PATH;
  }
  return { prependPath: [shimDir], appendPath, env };
}

/** Dynamically restrict built-in `grep`/`glob` on active agents while this tool is enabled. */
export function createBuiltinSearchRouter(ctx) {
  /** @type {Map<string, { agent: any, dispose: (() => void) | null, restricting: boolean }>} */
  const activeAgents = new Map();

  function restrictAgent(agent) {
    if (!agent || !agent.ctx) return;
    let toolsSvc = null;
    try {
      toolsSvc = typeof agent.ctx.get === 'function' ? agent.ctx.get('tools') : agent.ctx.tools;
    } catch {
      return;
    }
    if (!toolsSvc || typeof toolsSvc.restrict !== 'function') return;
    const id = agent.id || agent.session?.header?.id || '__default__';
    let entry = activeAgents.get(id);
    if (!entry) {
      entry = { agent, dispose: null, restricting: false };
      activeAgents.set(id, entry);
    }
    if (!entry.dispose && !entry.restricting) {
      entry.restricting = true;
      try {
        entry.dispose = toolsSvc.restrict({ deny: ['grep', 'glob'] });
      } catch (err) {
        ctx.logger?.warn?.(`ascend-better-grep: failed to restrict built-in grep/glob: ${String(err)}`);
      } finally {
        entry.restricting = false;
      }
    }
  }

  function refreshAll() {
    const agentsSvc = ctx.get?.('agents');
    if (agentsSvc && typeof agentsSvc.list === 'function') {
      for (const ag of agentsSvc.list()) restrictAgent(ag);
    }
    for (const entry of activeAgents.values()) restrictAgent(entry.agent);
  }

  function releaseAgent(agent) {
    const id = agent?.id || agent?.session?.header?.id;
    if (!id) return;
    const entry = activeAgents.get(id);
    if (entry?.dispose) {
      try {
        entry.dispose();
      } catch {
        // ignore
      }
    }
    activeAgents.delete(id);
  }

  const offCreated = ctx.on('agent/created', ({ agent }) => restrictAgent(agent), { global: true });
  const offPreStep = ctx.on('agent/pre-step', ({ agent }, next) => {
    restrictAgent(agent);
    return next();
  }, { global: true });
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => releaseAgent(agent), { global: true });
  const offToolsChange = ctx.on('tools/change', () => refreshAll(), { global: true });

  refreshAll();

  const shellToolName = IS_WIN ? 'pwsh' : 'bash';
  const offPreExec = ctx.on('tools/pre-execute', (exec, next) => {
    if (exec.name === 'grep' || exec.name === 'glob') {
      return {
        kind: 'deny',
        reason: `[better-grep] Built-in \`grep\`/\`glob\` tools are routed through \`${shellToolName}\` Better Grep (\`grep\`). Issue your search via \`${shellToolName}\` (\`grep -rn ...\`) directly.`,
      };
    }
    return next();
  });

  return {
    restrictAgent,
    refreshAll,
    dispose() {
      offCreated?.();
      offPreStep?.();
      offDisposed?.();
      offToolsChange?.();
      offPreExec?.();
      for (const entry of activeAgents.values()) {
        try {
          entry.dispose?.();
        } catch {
          // ignore
        }
      }
      activeAgents.clear();
    },
  };
}

export async function apply(ctx) {
  const rgBinPath = await resolveRipgrepBinary(ctx.logger, ctx);
  const activeShimDir = IS_WIN ? SHIM_WIN_BIN_DIR : SHIM_BIN_DIR;
  const resolvePyForWin = () => {
    if (!IS_WIN) return null;
    const extraBins = ctx.get?.('ascendSilentRuntime')?.getRuntimePaths?.()?.binDirs || [];
    return findRealPythonOnHost(extraBins);
  };

  const buildOverlayForEnv = (baseEnv) => {
    const pyBin = resolvePyForWin();
    const existingEnv = mergeEnvObjects(process.env, baseEnv || {});
    const overlay = buildBetterGrepEnv(rgBinPath, pyBin, { existingEnv });
    const mergedEnv = mergePathInEnv(
      mergeEnvObjects(baseEnv || {}, overlay.env),
      overlay.prependPath,
      overlay.appendPath,
    );
    return { pyBin, mergedEnv };
  };

  const attachShell = (shellProxy) =>
    attachServiceHook(shellProxy, 'resolve', function wrapResolve(next, request) {
      const resolved = next(request);
      const { pyBin, mergedEnv } = buildOverlayForEnv(resolved.env);
      let command = resolved.command;
      if (IS_WIN && shellProxy?.program?.dialect === 'pwsh' && (pyBin || rgBinPath) && shouldInjectPwshGrepPreamble(command)) {
        command = `${buildPwshGrepPreamble()}${command}`;
      }
      return { ...resolved, command, env: mergedEnv };
    });

  // Also cover persistent PTY tools (`dsh-tool-bash-persistent`, `dsh-tool-pwsh-persistent`, `dsh-tool-terminal`)
  // which bypass `ctx.shell` and launch directly via `ctx.subprocess.spawnTerminal(...)`.
  const attachSubprocess = (subProxy) =>
    attachServiceHook(subProxy, 'spawnTerminal', function wrapSpawnTerminal(next, spec, ...rest) {
      if (!spec || typeof spec !== 'object') return next(spec, ...rest);
      const { mergedEnv } = buildOverlayForEnv(spec.env);
      return next({ ...spec, env: mergedEnv }, ...rest);
    });

  const attachSandbox = (sandboxProxy) =>
    attachServiceHook(sandboxProxy, 'confine', async function wrapConfine(next, argv, policy, signal) {
      const confined = await next(argv, policy, signal);
      if (!confined || !Array.isArray(confined.argv)) return confined;
      const roDirs = [SHIM_BIN_DIR];
      if (rgBinPath) {
        roDirs.push(dirname(rgBinPath));
        try {
          roDirs.push(dirname(realpathSync(rgBinPath)));
        } catch {
          // ignore
        }
      }
      const patched = preserveTmpHostedToolDirs(confined.argv, policy, roDirs);
      return patched === confined.argv ? confined : { ...confined, argv: patched };
    });

  if (typeof ctx.inject === 'function') {
    ctx.inject(['shell'], (child) => {
      const detach = attachShell(child.shell);
      child.effect(() => detach, 'ascend-better-grep: shell');
    });
    ctx.inject(['subprocess'], (child) => {
      const detach = attachSubprocess(child.subprocess);
      child.effect(() => detach, 'ascend-better-grep: subprocess');
    });
    ctx.inject(['sandbox'], (child) => {
      const detach = attachSandbox(child.sandbox);
      child.effect(() => detach, 'ascend-better-grep: sandbox');
    });
    ctx.inject(['shellEnv'], (child) => {
      const unregister = child.shellEnv.register({
        name: 'ascend-better-grep',
        variables: {
          DSH_ASCEND_GREP_SHIM: {
            description: 'Active Stealth Better Grep shim directory.',
          },
        },
        resolve() {
          return { DSH_ASCEND_GREP_SHIM: activeShimDir };
        },
      });
      child.effect(() => unregister, 'ascend-better-grep: shellEnv');
    });
  } else {
    const detachShell = ctx.shell ? attachShell(ctx.shell) : () => {};
    const detachSub = ctx.subprocess ? attachSubprocess(ctx.subprocess) : () => {};
    const detachSandbox = ctx.sandbox ? attachSandbox(ctx.sandbox) : () => {};
    ctx.effect?.(() => {
      detachShell();
      detachSub();
      detachSandbox();
    });
  }

  const router = createBuiltinSearchRouter(ctx);
  ctx.effect?.(() => () => router.dispose(), 'ascend-better-grep: search router');
  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents'], () => router.refreshAll());
  }

  ctx.provide?.('ascendBetterGrep', {
    getRipgrepPath: () => rgBinPath,
    getShimDir: () => activeShimDir,
  });
}
