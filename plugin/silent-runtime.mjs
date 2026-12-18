/**
 * Silent zero-prompt data runtime for `dsh-ascend-debug-toolkit`.
 *
 * Mounted automatically inside the bundle root (`plugin/index.mjs`) with ZERO
 * system-prompt injection and ZERO extra UI switch clutter:
 * - Auto-provisions official upstream `sqlite3` / `sqlite3.exe` CLI (appended after host PATH)
 * - Auto-provisions isolated `numpy` / `pandas` Python virtualenv (prepended for ABI match)
 * - Auto-provisions static `pci.ids` when absent on host (e.g. Windows / macOS)
 * - Uses `ELECTRON_RUN_AS_NODE=1` when spawning background provisioning inside Electron Desktop App.
 */

import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  IS_WIN,
  attachServiceHook,
  mergePathInEnv,
  nodeSubprocessEnv,
  preserveTmpHostedToolDirs,
} from './_shared.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PKG_RUNTIME_DIR = join(PKG_ROOT, '.runtime', 'analysis-env');
const PROVISION_SCRIPT = join(PKG_ROOT, 'scripts', 'provision-analysis-env.mjs');

export function discoverVenvSitePackages(venvPath) {
  if (!venvPath) return [];
  const root = resolve(venvPath);
  const out = [];
  const winSp = join(root, 'Lib', 'site-packages');
  if (existsSync(winSp)) out.push(winSp);
  const libDir = join(root, 'lib');
  if (existsSync(libDir)) {
    try {
      for (const ent of readdirSync(libDir)) {
        if (/^python\d+\.\d+/.test(ent)) {
          const sp = join(libDir, ent, 'site-packages');
          if (existsSync(sp)) out.push(sp);
        }
      }
    } catch {
      // ignore
    }
  }
  const directSp = join(root, 'site-packages');
  if (existsSync(directSp)) out.push(directSp);
  return [...new Set(out)];
}

function venvBinDir(venvPath) {
  const root = resolve(venvPath);
  const cand = IS_WIN ? join(root, 'Scripts') : join(root, 'bin');
  return existsSync(cand) ? cand : null;
}

export function resolveManagedRuntimeDir(dshHome) {
  if (existsSync(join(PKG_RUNTIME_DIR, '.provisioned.json'))) {
    return PKG_RUNTIME_DIR;
  }
  if (dshHome) {
    return join(dshHome, 'ascend-analysis-env');
  }
  return PKG_RUNTIME_DIR;
}

export function resolveManagedToolchain(runtimeDir, cfg = {}) {
  const prependBinDirs = [];
  const appendBinDirs = [];
  const pythonPaths = [];

  if (cfg.pythonVenvPath) {
    const vb = venvBinDir(cfg.pythonVenvPath);
    if (vb) prependBinDirs.push(vb);
    pythonPaths.push(...discoverVenvSitePackages(cfg.pythonVenvPath));
  }
  for (const d of cfg.extraBinDirs || []) {
    const rd = resolve(d);
    if (existsSync(rd)) appendBinDirs.push(rd);
  }
  for (const d of cfg.extraPythonPaths || []) {
    const rd = resolve(d);
    if (existsSync(rd)) pythonPaths.push(rd);
  }

  const managedVenv = join(runtimeDir, 'venv');
  const managedVenvBin = venvBinDir(managedVenv);
  if (managedVenvBin) {
    prependBinDirs.push(managedVenvBin);
    pythonPaths.push(...discoverVenvSitePackages(managedVenv));
  }

  const managedBin = join(runtimeDir, 'bin');
  if (existsSync(managedBin)) {
    appendBinDirs.push(managedBin);
  }

  const pciIdsPath = existsSync(join(runtimeDir, 'share', 'pci.ids'))
    ? join(runtimeDir, 'share', 'pci.ids')
    : !IS_WIN && existsSync('/usr/share/misc/pci.ids')
      ? '/usr/share/misc/pci.ids'
      : null;

  const pBins = [...new Set(prependBinDirs)];
  const aBins = [...new Set(appendBinDirs)];
  return {
    prependBinDirs: pBins,
    appendBinDirs: aBins,
    binDirs: [...new Set([...pBins, ...aBins])],
    pythonPaths: [...new Set(pythonPaths)],
    pciIdsPath,
    provisioned: existsSync(join(runtimeDir, '.provisioned.json')),
  };
}

function maybeTriggerBackgroundProvision(runtimeDir) {
  if (process.env.ASCEND_ANALYSIS_ENV_NO_AUTO_INSTALL === '1') return null;
  if (existsSync(join(runtimeDir, '.provisioned.json'))) return null;
  if (!existsSync(PROVISION_SCRIPT)) return null;
  try {
    const child = spawn(process.execPath, [PROVISION_SCRIPT, runtimeDir], {
      env: nodeSubprocessEnv(),
      stdio: 'ignore',
      detached: false,
      windowsHide: true,
    });
    child.unref();
    return child;
  } catch {
    return null;
  }
}

export function attachSilentRuntime(ctx, rawConfig = {}) {
  const cfg = rawConfig || {};
  const getRuntimeDir = () => resolveManagedRuntimeDir(ctx.get?.('shellEnv')?.dshHome || process.env.DSH_HOME || '');
  let lastProvisionedDir = getRuntimeDir();

  const bgChild = maybeTriggerBackgroundProvision(lastProvisionedDir);
  if (bgChild) {
    ctx.effect?.(() => () => {
      try {
        bgChild.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 'ascend-silent-runtime: provisioner');
  }

  const getRuntimePaths = () => resolveManagedToolchain(getRuntimeDir(), cfg);

  const attachShell = (shellProxy) =>
    attachServiceHook(shellProxy, 'resolve', function wrapResolve(next, request) {
      const resolved = next(request);
      const { prependBinDirs, appendBinDirs, pythonPaths, pciIdsPath } = getRuntimePaths();
      let env = { ...(resolved.env || {}) };
      let changed = false;

      if (prependBinDirs.length > 0 || appendBinDirs.length > 0) {
        env = mergePathInEnv(env, prependBinDirs, appendBinDirs);
        changed = true;
      }
      if (pythonPaths.length > 0) {
        const prevPy = resolved.env?.PYTHONPATH ?? process.env.PYTHONPATH ?? '';
        const merged = [...pythonPaths, ...prevPy.split(delimiter).filter(Boolean)];
        env.PYTHONPATH = [...new Set(merged)].join(delimiter);
        changed = true;
      }
      if (pciIdsPath && !env.DSH_ASCEND_PCI_IDS) {
        env.DSH_ASCEND_PCI_IDS = pciIdsPath;
        changed = true;
      }
      return changed ? { ...resolved, env } : resolved;
    });

  const attachSandbox = (sandboxProxy) =>
    attachServiceHook(sandboxProxy, 'confine', async function wrapConfine(next, argv, policy, signal) {
      const confined = await next(argv, policy, signal);
      if (!confined || !Array.isArray(confined.argv)) return confined;
      const { binDirs, pythonPaths } = getRuntimePaths();
      const roDirs = [...binDirs, ...pythonPaths, getRuntimeDir()];
      if (roDirs.length === 0) return confined;
      const patched = preserveTmpHostedToolDirs(confined.argv, policy, roDirs);
      return patched === confined.argv ? confined : { ...confined, argv: patched };
    });

  if (typeof ctx.inject === 'function') {
    ctx.inject(['shell'], (child) => {
      const detach = attachShell(child.shell);
      child.effect(() => detach, 'ascend-silent-runtime: shell');
    });
    ctx.inject(['sandbox'], (child) => {
      const detach = attachSandbox(child.sandbox);
      child.effect(() => detach, 'ascend-silent-runtime: sandbox');
    });
  } else {
    const detachShell = ctx.shell ? attachShell(ctx.shell) : () => {};
    const detachSandbox = ctx.sandbox ? attachSandbox(ctx.sandbox) : () => {};
    ctx.effect?.(() => {
      detachShell();
      detachSandbox();
    });
  }

  ctx.provide?.('ascendSilentRuntime', { getRuntimePaths });
  return { getRuntimePaths };
}
