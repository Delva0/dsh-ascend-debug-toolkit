/**
 * Shared cross-platform Cordis service hook and path utilities for `dsh-ascend-debug-toolkit`.
 *
 * - Symbol-keyed handler chain on each unwrapped service so independent tool plugins can
 *   attach and dispose hooks on `ctx.shell` and `ctx.sandbox` in any order without clobbering.
 * - Cross-platform PATH / `Path` (Windows case-insensitive env key), executable resolution,
 *   and path containment helpers supporting Linux, macOS, and Windows DSH Desktop App.
 */

import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

export const IS_WIN = process.platform === 'win32';
export const DEV_NULL = IS_WIN ? 'NUL' : '/dev/null';

const CORDIS_ORIGINAL = Symbol.for('cordis.original');
const CHAIN_REGISTRY = Symbol.for('dsh-ascend-debug-toolkit.hook-chains');

export function unwrapService(svc) {
  return svc && svc[CORDIS_ORIGINAL] ? svc[CORDIS_ORIGINAL] : svc;
}

export function expandUserPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/** Normalize a resolved path for cross-platform prefix comparison (slashes + Win32 case-insensitivity). */
function normalizeForCompare(p) {
  const norm = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return IS_WIN ? norm.toLowerCase() : norm;
}

export function isSameOrUnderPath(targetPath, rootPath) {
  if (!targetPath || !rootPath) return false;
  const a = normalizeForCompare(targetPath);
  const b = normalizeForCompare(rootPath);
  if (!b) return false;
  return a === b || a.startsWith(`${b}/`);
}

export function isExecutableFile(filePath) {
  if (!filePath || !existsSync(filePath)) return false;
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return false;
    if (IS_WIN) return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function isWindowsStorePythonAlias(filePath) {
  if (!IS_WIN || !filePath) return false;
  const norm = String(filePath).replace(/\//g, '\\').toLowerCase();
  return norm.includes('\\microsoft\\windowsapps\\python');
}

/** Locate Electron DSH Desktop App `resources/` directory when running inside Desktop App or Windows host. */
export function findBundledDesktopResourcesDir() {
  const cands = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    cands.push(process.resourcesPath);
  }
  if (process.execPath) {
    cands.push(join(dirname(process.execPath), 'resources'));
  }
  if (IS_WIN && process.env.LOCALAPPDATA) {
    cands.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'resources'));
  }
  for (const c of cands) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

/** Resolve Electron `.asar` paths to `.asar.unpacked` for native binaries (`rg.exe`, etc.). */
export function resolveUnpackedAsarPath(filePath) {
  if (!filePath) return filePath;
  const unpacked = String(filePath).replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
  if (unpacked !== filePath && existsSync(unpacked)) return unpacked;
  return filePath;
}

/** Environment for spawning `process.execPath` as a Node CLI subprocess safely inside Electron Desktop App. */
export function nodeSubprocessEnv(baseEnv = process.env) {
  return { ...baseEnv, ELECTRON_RUN_AS_NODE: '1' };
}

/** Resolve a real Python 3 executable, filtering Windows Store 0-byte stubs and preferring DSH Desktop bundled Python. */
export function findRealPythonOnHost(extraDirs = [], { env = process.env } = {}) {
  const desktopRes = findBundledDesktopResourcesDir();
  const desktopPyDirs = desktopRes
    ? [
        join(desktopRes, 'runtime', 'primary-runtime', 'dependencies', 'python'),
        join(desktopRes, 'runtime', 'primary-runtime', 'dependencies', 'python', 'bin'),
      ].filter((d) => existsSync(d))
    : [];

  const pathVal = getEnvPathValue(env);
  const dirs = [
    ...extraDirs,
    ...desktopPyDirs,
    ...pathVal.split(delimiter).filter(Boolean),
    ...(IS_WIN ? [] : ['/usr/local/bin', '/usr/bin', '/bin']),
  ];
  const names = IS_WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
  for (const d of dirs) {
    if (!d) continue;
    for (const nm of names) {
      const cand = join(d, nm);
      if (isWindowsStorePythonAlias(cand)) continue;
      if (isExecutableFile(cand)) return cand;
    }
  }
  return null;
}

/** Resolve an executable across PATH + extraDirs, handling Windows `.exe`/`.cmd`/`.bat` extensions. */
export function findExecutableOnHost(binName, extraDirs = [], { env = process.env } = {}) {
  if (IS_WIN && /^python3?$/i.test(binName)) {
    return findRealPythonOnHost(extraDirs, { env });
  }
  const pathVal = getEnvPathValue(env);
  const dirs = [
    ...extraDirs,
    ...pathVal.split(delimiter).filter(Boolean),
    ...(IS_WIN ? [] : ['/usr/local/bin', '/usr/bin', '/bin']),
  ];
  const exts = IS_WIN
    ? (String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean))
    : [''];

  for (const d of dirs) {
    if (!d) continue;
    if (IS_WIN) {
      for (const ext of exts) {
        const cand = join(d, `${binName}${ext.toLowerCase()}`);
        if (!isWindowsStorePythonAlias(cand) && isExecutableFile(cand)) return cand;
        const candUpper = join(d, `${binName}${ext.toUpperCase()}`);
        if (!isWindowsStorePythonAlias(candUpper) && isExecutableFile(candUpper)) return candUpper;
      }
      if (/\.[a-z0-9]+$/i.test(binName)) {
        const direct = join(d, binName);
        if (!isWindowsStorePythonAlias(direct) && isExecutableFile(direct)) return direct;
      }
    } else {
      const cand = join(d, binName);
      if (isExecutableFile(cand)) return cand;
    }
  }
  return null;
}

export function getEnvPathKey(env) {
  if (!env || typeof env !== 'object') return 'PATH';
  if (Object.hasOwn(env, 'PATH')) return 'PATH';
  if (IS_WIN) {
    const existing = Object.keys(env).find((k) => k.toLowerCase() === 'path');
    if (existing) return existing;
  }
  return 'PATH';
}

export function getEnvPathValue(env) {
  const key = getEnvPathKey(env);
  return String((env && env[key]) || '');
}

export function mergePath(prependDirs, basePath, appendDirs) {
  const parts = [
    ...(prependDirs || []),
    ...String(basePath || '').split(delimiter).filter(Boolean),
    ...(appendDirs || []),
  ];
  const deduped = [];
  const seen = new Set();
  for (const p of parts) {
    const k = IS_WIN ? p.toLowerCase() : p;
    if (!seen.has(k)) {
      seen.add(k);
      deduped.push(p);
    }
  }
  return deduped.join(delimiter);
}

/** Merge two env objects with Windows case-insensitive `PATH`/`Path` precedence (`override` wins). */
export function mergeEnvObjects(baseEnv = {}, overrideEnv = {}) {
  const out = { ...(baseEnv || {}) };
  if (!overrideEnv || typeof overrideEnv !== 'object') return out;
  for (const [k, v] of Object.entries(overrideEnv)) {
    if (IS_WIN && k.toLowerCase() === 'path') {
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toLowerCase() === 'path' && existingKey !== k) {
          delete out[existingKey];
        }
      }
    }
    out[k] = v;
  }
  return out;
}

/** Merge prepend/append dirs into an env object while preserving Windows `Path` vs `PATH` casing. */
export function mergePathInEnv(env, prependDirs = [], appendDirs = []) {
  const out = { ...(env || {}) };
  let key = getEnvPathKey(out);
  if (IS_WIN) {
    const pathKeys = Object.keys(out).filter((k) => k.toLowerCase() === 'path');
    if (pathKeys.length > 1) {
      // Keep the last key (most specific override) and remove duplicates
      key = pathKeys[pathKeys.length - 1];
      for (const pk of pathKeys) {
        if (pk !== key) delete out[pk];
      }
    }
  }
  const fallbackBase = getEnvPathValue(process.env) || (IS_WIN ? '' : '/usr/bin:/bin');
  const basePath = Object.hasOwn(out, key) ? out[key] : fallbackBase;
  out[key] = mergePath(prependDirs, basePath, appendDirs);
  return out;
}

/**
 * Attach a composable around-wrapper `wrap(next, ...args)` to `target[prop]`.
 * Multiple independent plugins may attach/detach in any order; when the last
 * handler detaches, the original property descriptor is restored verbatim.
 */
export function attachServiceHook(serviceProxy, prop, wrap) {
  const target = unwrapService(serviceProxy);
  if (!target || typeof target[prop] !== 'function') return () => {};

  if (!target[CHAIN_REGISTRY]) {
    Object.defineProperty(target, CHAIN_REGISTRY, {
      value: new Map(),
      enumerable: false,
      configurable: true,
    });
  }

  let chain = target[CHAIN_REGISTRY].get(prop);
  if (!chain) {
    const origDesc = Object.getOwnPropertyDescriptor(target, prop);
    const origFn = target[prop];
    chain = { origDesc, origFn, handlers: [] };
    target[CHAIN_REGISTRY].set(prop, chain);

    target[prop] = function hookedMethod(...args) {
      const snapshot = [...chain.handlers];
      const invoke = (idx, ...callArgs) => {
        if (idx >= snapshot.length) {
          return chain.origFn.apply(this, callArgs);
        }
        return snapshot[idx].call(this, (...nextArgs) => invoke(idx + 1, ...nextArgs), ...callArgs);
      };
      return invoke(0, ...args);
    };
  }

  chain.handlers.push(wrap);
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    const idx = chain.handlers.indexOf(wrap);
    if (idx >= 0) chain.handlers.splice(idx, 1);
    if (chain.handlers.length === 0) {
      if (chain.origDesc) Object.defineProperty(target, prop, chain.origDesc);
      else delete target[prop];
      target[CHAIN_REGISTRY].delete(prop);
    }
  };
}

/**
 * In Linux `bwrap` `workspace-write` mode, `/tmp` is replaced with a private mount.
 * If an active tool or read-only directory lives under `/tmp/`, re-bind it strictly
 * read-only (`--ro-bind`) before `--`. Never touches `read-only` mode.
 */
export function preserveTmpHostedToolDirs(argv, policy, roDirs) {
  if (IS_WIN) return argv;
  if (!Array.isArray(argv) || argv.length === 0) return argv;
  if (!policy || policy.mode !== 'workspace-write') return argv;
  if (String(argv[0]).split('/').pop() !== 'bwrap') return argv;

  const expanded = [];
  for (const d of roDirs || []) {
    if (typeof d !== 'string' || !existsSync(d)) continue;
    if (d.startsWith('/tmp/')) expanded.push(d);
    try {
      const rp = realpathSync(d);
      if (rp.startsWith('/tmp/') && existsSync(rp)) expanded.push(rp);
    } catch {
      // ignore
    }
  }
  const tmpDirs = [...new Set(expanded)];
  if (tmpDirs.length === 0) return argv;

  const sepIdx = argv.indexOf('--');
  if (sepIdx === -1) return argv;

  const out = [...argv];
  const insertions = [];
  for (const dir of tmpDirs) {
    insertions.push('--ro-bind', dir, dir);
  }
  out.splice(sepIdx, 0, ...insertions);
  return out;
}

const PREFS_FILENAME = 'ascend-debug-toolkit-prefs.json';

/** Resolve per-profile durable preferences file path (empty in ephemeral test contexts). */
export function resolvePrefsFilePath(ctx) {
  const dir = ctx?.get?.('profileContext')?.dir
    || ctx?.get?.('shellEnv')?.dshHome
    || process.env.DSH_HOME
    || '';
  return dir ? join(dir, PREFS_FILENAME) : '';
}

export function readToolkitPrefs(ctx) {
  const filePath = resolvePrefsFilePath(ctx);
  if (!filePath || !existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function patchToolkitPrefs(ctx, section, patch) {
  const filePath = resolvePrefsFilePath(ctx);
  const current = readToolkitPrefs(ctx);
  const prevSection = current[section] && typeof current[section] === 'object' && !Array.isArray(current[section])
    ? current[section]
    : {};
  const nextSection = { ...prevSection, ...patch };
  const next = { ...current, [section]: nextSection };
  if (filePath) {
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    try {
      renameSync(tmpPath, filePath);
    } catch {
      writeFileSync(filePath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // ignore
      }
    }
  }
  return nextSection;
}

export function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

export function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        rejectBody(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch (err) {
        rejectBody(err);
      }
    });
    req.on('error', rejectBody);
  });
}
