/**
 * Tool: Stealth Better Grep (`ascend-better-grep`).
 *
 * Preserves GNU-compatible ripgrep-backed search semantics & defaults (`MAX_COLUMNS = 800`,
 * transparent `.gz`/`.bz2`/`.xz`/`.zst` & NUL-padded text logs, lossless cross-repo
 * stratification, GNU grep passthrough) across Linux, macOS, and Windows DSH App (`pwsh`).
 */

import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

const TOOL_GREP_RAW_OUTPUT_MAX_BYTES = 20_000_000;
const TOOL_GREP_STDERR_MAX_BYTES = 64 * 1024;
const TOOL_GREP_GRACE_MS = 3_000;
const TOOL_GREP_MAX_COLUMNS = 800;
const SMALL_TREE_FILE_CAP = 1500;
const PROBE_NUL_BUDGET_BYTES = 8 * 1024 * 1024;
const NUL_TEXT_MAX_BYTES = 20 * 1024 * 1024;
const PASS1_LINES_PER_FILE = 3;

const COMPRESSED_LOG_EXTS = ['.gz', '.bz2', '.xz', '.zst'];
const SKIP_ARCHIVE_EXTS = ['.tar.gz', '.tgz', '.tar.bz2', '.tbz2', '.tar.xz', '.txz', '.tar.zst'];
const BINARY_SKIP_EXTS = new Set([
  '.o', '.so', '.a', '.dylib', '.exe', '.dll', '.class', '.jar', '.wasm',
  '.db', '.sqlite', '.sqlite3', '.db-wal', '.db-shm',
  '.pyc', '.pyo', '.whl', '.om', '.onnx', '.pt', '.pth', '.ckpt', '.safetensors',
  '.npy', '.npz',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.zst', '.7z', '.rar', '.mp4', '.wav',
]);
const BINARY_MAGICS = [
  Buffer.from([0x7f, 0x45, 0x4c, 0x46]), // ELF
  Buffer.from('SQLite format 3\x00', 'ascii'),
  Buffer.from([0x50, 0x4b, 0x03, 0x04]), // ZIP
  Buffer.from([0x1f, 0x8b]), // GZIP
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), // PNG
  Buffer.from('%PDF-', 'ascii'),
  Buffer.from('BZh', 'ascii'),
  Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]), // XZ
  Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), // ZSTD
  Buffer.from([0xff, 0xd8, 0xff]), // JPEG
  Buffer.from('GIF87a', 'ascii'),
  Buffer.from('GIF89a', 'ascii'),
  Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59]), // NUMPY
  Buffer.from([0x00, 0x61, 0x73, 0x6d]), // WASM
  Buffer.from([0xca, 0xfe, 0xba, 0xbe]), // Java class / Mach-O fat
  Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
  Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
  Buffer.from([0xce, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
  Buffer.from([0xff, 0xfe]), // UTF-16LE BOM (handled natively by rg)
  Buffer.from([0xfe, 0xff]), // UTF-16BE BOM (handled natively by rg)
];

function isCompressedNonTarPath(filePath) {
  const low = String(filePath || '').toLowerCase();
  if (SKIP_ARCHIVE_EXTS.some((ext) => low.endsWith(ext))) return false;
  return COMPRESSED_LOG_EXTS.some((ext) => low.endsWith(ext));
}

function hasKnownBinaryMagic(buf, n) {
  for (const magic of BINARY_MAGICS) {
    if (n >= magic.length && buf.subarray(0, magic.length).equals(magic)) return true;
  }
  // Windows PE (`MZ` + PE\0\0 header)
  if (n >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const off = buf.readUInt32LE(60);
    if (off > 0 && off <= n - 4 && buf[off] === 0x50 && buf[off + 1] === 0x45 && buf[off + 2] === 0 && buf[off + 3] === 0) {
      return true;
    }
  }
  // TAR ustar magic at offset 257
  if (n > 262 && buf.subarray(257, 262).toString('ascii') === 'ustar') return true;
  return false;
}

function probeFileMayBeNulText(filePath, budgetRef) {
  const ext = extname(filePath).toLowerCase();
  if (BINARY_SKIP_EXTS.has(ext)) return false;
  let st;
  try {
    st = statSync(filePath);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size <= 0 || st.size > NUL_TEXT_MAX_BYTES) return false;
  let fd = -1;
  try {
    fd = openSync(filePath, 'r');
    const headLen = Math.min(65536, st.size);
    const head = Buffer.allocUnsafe(headLen);
    const nHead = readSync(fd, head, 0, headLen, 0);
    if (nHead <= 0 || hasKnownBinaryMagic(head, nHead)) return false;
    if (head.subarray(0, nHead).includes(0)) return true;
    if (st.size > 131072) {
      const mid = Buffer.allocUnsafe(65536);
      const nMid = readSync(fd, mid, 0, 65536, Math.floor(st.size / 2) - 32768);
      if (nMid > 0 && mid.subarray(0, nMid).includes(0)) return true;
    }
    if (st.size > 65536) {
      const tailPos = Math.max(65536, st.size - 65536);
      const tailLen = Math.min(65536, st.size - tailPos);
      const tail = Buffer.allocUnsafe(tailLen);
      const nTail = readSync(fd, tail, 0, tailLen, tailPos);
      if (nTail > 0 && tail.subarray(0, nTail).includes(0)) return true;
    }
    if (st.size > 196608 && budgetRef.remaining >= st.size) {
      budgetRef.remaining -= st.size;
      const chunk = Buffer.allocUnsafe(262144);
      let pos = 65536;
      while (pos < st.size) {
        const nRead = readSync(fd, chunk, 0, Math.min(262144, st.size - pos), pos);
        if (nRead <= 0) break;
        if (chunk.subarray(0, nRead).includes(0)) return true;
        pos += nRead;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Fast two-phase probe: aborts with zero file opens on large trees (>1,500 files) so normal
 * multi-repo code searches stay on the 0ms-overhead native `rg` fast path.
 */
export function probeSmallTreeSpecialTargets(targetAbs) {
  let st;
  try {
    st = statSync(targetAbs);
  } catch {
    return { hasSpecial: false, isSingleFile: false };
  }
  const budgetRef = { remaining: PROBE_NUL_BUDGET_BYTES };
  if (st.isFile()) {
    if (isCompressedNonTarPath(targetAbs)) return { hasSpecial: true, isSingleFile: true };
    return { hasSpecial: probeFileMayBeNulText(targetAbs, budgetRef), isSingleFile: true };
  }
  if (!st.isDirectory()) return { hasSpecial: false, isSingleFile: false };

  const files = [];
  const stack = [targetAbs];
  while (stack.length > 0) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.svn' || ent.name === '.hg' || ent.name === 'node_modules' || ent.name === '__pycache__') {
        continue;
      }
      if (ent.name.startsWith('.')) continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile()) {
        files.push(full);
        if (files.length > SMALL_TREE_FILE_CAP) {
          return { hasSpecial: false, isSingleFile: false };
        }
      }
    }
  }
  for (const fp of files) {
    if (isCompressedNonTarPath(fp)) return { hasSpecial: true, isSingleFile: false };
  }
  for (const fp of files) {
    if (probeFileMayBeNulText(fp, budgetRef)) return { hasSpecial: true, isSingleFile: false };
  }
  return { hasSpecial: false, isSingleFile: false };
}

/** Validate `tool:grep` arguments identically to stock `@deepseek-ai/dsh-tool-fs-search`. Returns null on invalid args. */
export function parseBuiltinGrepArgs(args) {
  if (!args || typeof args !== 'object') return null;
  if (typeof args.pattern !== 'string' || args.pattern.length === 0) return null;
  if (args.path !== undefined && (typeof args.path !== 'string' || args.path.trim().length === 0)) return null;
  const include = args.include === '' ? undefined : args.include;
  if (include !== undefined) {
    if (typeof include !== 'string' || include.trim().length === 0 || include.startsWith('!')) return null;
    let braceDepth = 0;
    for (const ch of include) {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === ',' && braceDepth === 0) return null;
    }
  }
  return {
    pattern: args.pattern,
    ...(args.path !== undefined ? { path: args.path } : {}),
    ...(include !== undefined ? { include } : {}),
  };
}

function toWorkdirRelative(filePath, workdir) {
  if (!isAbsolute(filePath)) return filePath;
  const rel = relative(workdir, filePath);
  if (rel.length === 0) return '.';
  if (rel === '..' || rel.startsWith(`..${sep}`)) return filePath;
  return rel;
}

/** Parse `rg -0 --no-heading --with-filename --line-number --color=never` output cleanly without colon ambiguity. */
export function parseRgNullMatches(stdoutText, workdir) {
  const matches = [];
  if (!stdoutText) return matches;
  for (const rawLine of stdoutText.split('\n')) {
    if (rawLine.length === 0) continue;
    const ln = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nulIdx = ln.indexOf('\x00');
    if (nulIdx <= 0) continue;
    const rawPath = ln.slice(0, nulIdx);
    const rest = ln.slice(nulIdx + 1);
    const colonIdx = rest.indexOf(':');
    if (colonIdx <= 0) continue;
    const lnoStr = rest.slice(0, colonIdx);
    if (!/^\d+$/.test(lnoStr)) continue;
    matches.push({
      path: toWorkdirRelative(rawPath, workdir),
      lineNumber: Number(lnoStr),
      line: rest.slice(colonIdx + 1),
    });
  }
  return matches;
}

function computeCommonDirPrefix(paths) {
  if (paths.length <= 1) return '';
  const dirs = paths.map((p) => {
    const norm = p.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return idx >= 0 ? norm.slice(0, idx) : '';
  });
  if (dirs.some((d) => !d)) return '';
  const splitDirs = dirs.map((d) => d.split('/'));
  const minLen = Math.min(...splitDirs.map((s) => s.length));
  const common = [];
  for (let i = 0; i < minLen; i++) {
    const seg = splitDirs[0][i];
    if (splitDirs.every((s) => s[i] === seg)) common.push(seg);
    else break;
  }
  if (common.length === 0 || (common.length === 1 && common[0] === '')) return '';
  return `${common.join('/')}/`;
}

function relativeForMatchBucket(filePath, commonPrefix, searchRootPrefix) {
  const norm = filePath.replace(/\\/g, '/');
  const reposIdx = norm.indexOf('/repos/');
  if (reposIdx !== -1) return norm.slice(reposIdx + '/repos/'.length);
  if (norm.startsWith('repos/')) return norm.slice('repos/'.length);
  if (norm.startsWith('./repos/')) return norm.slice('./repos/'.length);
  if (searchRootPrefix && norm.startsWith(searchRootPrefix)) {
    return norm.slice(searchRootPrefix.length).replace(/^\/+/, '');
  }
  if (commonPrefix && norm.startsWith(commonPrefix)) {
    return norm.slice(commonPrefix.length).replace(/^\/+/, '');
  }
  return norm.replace(/^\.?\//, '');
}

function matchBucketKey(relPath, depth) {
  const parts = relPath.split('/').filter(Boolean);
  if (parts.length > depth) return parts.slice(0, depth).join('/');
  if (parts.length >= 2) return parts.slice(0, -1).join('/');
  return '.';
}

/**
 * Lossless cross-repo / relative-to-search-root round-robin stratification for `tool:grep` matches.
 * Keeps every match lossless (for spill) while ensuring the inline top-250 page & UI Search Card
 * cover all matching repositories/subdirectories evenly before deep hits in one repo dominate.
 */
export function stratifyGrepMatches(matches, searchRoot = '.') {
  if (!Array.isArray(matches) || matches.length <= PASS1_LINES_PER_FILE) return matches;
  const byFile = new Map();
  for (const m of matches) {
    let arr = byFile.get(m.path);
    if (!arr) {
      arr = [];
      byFile.set(m.path, arr);
    }
    arr.push(m);
  }
  if (byFile.size <= 1) return matches;

  const sortedPaths = [...byFile.keys()].sort();
  const normRoot = typeof searchRoot === 'string' ? searchRoot.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const searchRootPrefix = normRoot && normRoot !== '.' ? `${normRoot}/` : '';
  const commonPrefix = computeCommonDirPrefix(sortedPaths);
  const relMap = new Map(sortedPaths.map((fp) => [fp, relativeForMatchBucket(fp, commonPrefix, searchRootPrefix)]));

  const hasReposRoot = sortedPaths.some((fp) => {
    const norm = fp.replace(/\\/g, '/');
    return norm.includes('/repos/') || norm.startsWith('repos/') || norm.startsWith('./repos/');
  });
  const primaryDepth = hasReposRoot ? 2 : 1;

  let buckets = new Map();
  for (const fp of sortedPaths) {
    const key = matchBucketKey(relMap.get(fp), primaryDepth);
    let arr = buckets.get(key);
    if (!arr) {
      arr = [];
      buckets.set(key, arr);
    }
    arr.push(fp);
  }
  if (buckets.size <= 1 && sortedPaths.length > 1) {
    const sub = new Map();
    for (const fp of sortedPaths) {
      const key = matchBucketKey(relMap.get(fp), primaryDepth + 1);
      let arr = sub.get(key);
      if (!arr) {
        arr = [];
        sub.set(key, arr);
      }
      arr.push(fp);
    }
    if (sub.size > 1) buckets = sub;
  }

  const bucketNames = [...buckets.keys()].sort();
  const cursors = bucketNames.map(() => 0);
  const rrPaths = [];
  while (rrPaths.length < sortedPaths.length) {
    let progressed = false;
    for (let i = 0; i < bucketNames.length; i++) {
      const arr = buckets.get(bucketNames[i]);
      if (cursors[i] < arr.length) {
        rrPaths.push(arr[cursors[i]]);
        cursors[i] += 1;
        progressed = true;
      }
    }
    if (!progressed) break;
  }

  const head = [];
  const overflow = [];
  for (const fp of rrPaths) {
    const grp = byFile.get(fp);
    for (let i = 0; i < grp.length; i++) {
      if (i < PASS1_LINES_PER_FILE) head.push(grp[i]);
      else overflow.push(grp[i]);
    }
  }
  return [...head, ...overflow];
}

/**
 * Enhance DSH's native `tool:grep` in place via `tools/execute` while leaving both `tool:glob`
 * and `tool:grep` enabled (preserving parallel concurrency, UI Search Cards, and spill files).
 */
export function attachBuiltinGrepEnhancer(ctx, { rgBinPath, resolvePython }) {
  let SearchErrorCtor = null;
  let searchErrorLoaded = false;
  async function loadSearchError() {
    if (searchErrorLoaded) return SearchErrorCtor;
    searchErrorLoaded = true;
    try {
      const mod = await import('@deepseek-ai/dsh-tool-fs-search');
      if (typeof mod?.SearchError === 'function') SearchErrorCtor = mod.SearchError;
    } catch {
      // Optional outside DSH runtime
    }
    return SearchErrorCtor;
  }
  async function makeSearchError(message, code, cause) {
    const Ctor = await loadSearchError();
    if (Ctor) return new Ctor(message, code, cause !== undefined ? { cause } : undefined);
    const err = new Error(message, cause !== undefined ? { cause } : undefined);
    err.name = 'SearchError';
    err.code = code;
    return err;
  }

  const offExecute = ctx.on('tools/execute', async (exec, next) => {
    if (exec?.name !== 'grep' || exec.host !== undefined) return next();
    const subprocess = ctx.get?.('subprocess') || ctx.subprocess;
    if (!rgBinPath || !subprocess || typeof subprocess.spawn !== 'function') return next();
    const input = parseBuiltinGrepArgs(exec.arguments);
    if (!input) return next();
    if (exec.signal?.aborted) return next();

    const wdSvc = ctx.get?.('workingDirectory') || ctx.workingDirectory;
    const workdir = exec.agent !== undefined && typeof wdSvc?.ensure === 'function'
      ? await wdSvc.ensure(exec.agent, exec.signal)
      : process.cwd();
    const targetAbs = input.path !== undefined ? resolve(workdir, input.path) : workdir;
    const displayRoot = input.path !== undefined ? toWorkdirRelative(input.path, workdir) : '.';
    const probe = probeSmallTreeSpecialTargets(targetAbs);

    // Path B: forensic small-tree or explicit compressed/NUL target -> shared `bin/grep --dsh-tool-grep-json`
    if (probe.hasSpecial) {
      const pyBin = resolvePython();
      if (pyBin) {
        const pyArgv = [
          pyBin,
          '-S',
          GREP_SCRIPT_PATH,
          '--dsh-tool-grep-json',
          `--pattern=${input.pattern}`,
          ...(input.path !== undefined ? [`--path=${input.path}`] : []),
          ...(input.include !== undefined ? [`--include=${input.include}`] : []),
          `--max-columns=${TOOL_GREP_MAX_COLUMNS}`,
          `--stderr-max-bytes=${TOOL_GREP_STDERR_MAX_BYTES}`,
        ];
        const env = {
          ...process.env,
          ASCEND_BETTER_GREP_RG_BIN: rgBinPath,
          ASCEND_BETTER_GREP_SEARCH_ZIP: '1',
          ASCEND_BETTER_GREP_NUL_TEXT: '1',
          PYTHONUTF8: '1',
          PYTHONIOENCODING: 'utf-8',
        };
        let handle;
        try {
          handle = await subprocess.spawn({
            argv: pyArgv,
            cwd: workdir,
            env,
            stdio: {
              stdin: 'ignore',
              stdout: { maxBytes: TOOL_GREP_RAW_OUTPUT_MAX_BYTES },
              stderr: { maxBytes: TOOL_GREP_STDERR_MAX_BYTES },
            },
            graceMs: TOOL_GREP_GRACE_MS,
            signal: exec.signal,
          });
        } catch {
          return next();
        }
        let outcome;
        try {
          outcome = await handle.done;
        } catch {
          return next();
        }
        if (exec.signal?.aborted) {
          throw await makeSearchError('grep was aborted before completion (tool timeout or caller cancellation)', 'SEARCH_ABORTED');
        }
        const out = handle.collected?.stdout?.readFrom?.(0);
        if (!out || out.lossy) {
          throw await makeSearchError(
            `grep produced more raw output than the subprocess seam retained within the ${TOOL_GREP_RAW_OUTPUT_MAX_BYTES}-byte cap; narrow pattern, path, or include and retry`,
            'SEARCH_RAW_OUTPUT_OVERFLOW',
          );
        }
        if (outcome.exitCode === 0 && out.text) {
          let payload = null;
          try {
            payload = JSON.parse(out.text);
          } catch {
            payload = null;
          }
          if (payload && Array.isArray(payload.matches)) {
            const rawErr = typeof payload.stderr === 'string' ? payload.stderr.trim() : '';
            if (payload.exitCode === 2 && (/regex parse error|error parsing glob/i.test(rawErr) || payload.matches.length === 0)) {
              return next();
            }
            if (payload.exitCode === 0 || payload.exitCode === 1 || (payload.exitCode === 2 && payload.matches.length > 0)) {
              const normalized = payload.matches.map((m) => ({
                path: toWorkdirRelative(m.path, workdir),
                lineNumber: m.lineNumber,
                line: m.line,
              }));
              const stratified = stratifyGrepMatches(normalized, displayRoot);
              return {
                isError: false,
                value: {
                  matches: stratified,
                  ...(payload.exitCode === 2 ? { incomplete: rawErr } : {}),
                },
                content: [],
              };
            }
          }
        }
      }
    }

    // Path A: 0ms-overhead native `rg -0 --max-columns=800 --max-columns-preview` + cross-repo stratification
    const rgArgv = [
      rgBinPath,
      '--no-config',
      '-0',
      '--no-heading',
      '--with-filename',
      '--line-number',
      '--color=never',
      `--max-columns=${TOOL_GREP_MAX_COLUMNS}`,
      '--max-columns-preview',
      ...(input.include !== undefined ? [`--glob=${input.include}`] : []),
      `--regexp=${input.pattern}`,
      ...(input.path !== undefined ? ['--', input.path] : []),
    ];
    let handle;
    try {
      handle = await subprocess.spawn({
        argv: rgArgv,
        cwd: workdir,
        stdio: {
          stdin: 'ignore',
          stdout: { maxBytes: TOOL_GREP_RAW_OUTPUT_MAX_BYTES },
          stderr: { maxBytes: TOOL_GREP_STDERR_MAX_BYTES },
        },
        graceMs: TOOL_GREP_GRACE_MS,
        signal: exec.signal,
      });
    } catch (error) {
      if (exec.signal?.aborted) {
        throw await makeSearchError('grep was aborted before completion (tool timeout or caller cancellation)', 'SEARCH_ABORTED');
      }
      return next();
    }
    let outcome;
    try {
      outcome = await handle.done;
    } catch {
      return next();
    }
    if (exec.signal?.aborted) {
      throw await makeSearchError('grep was aborted before completion (tool timeout or caller cancellation)', 'SEARCH_ABORTED');
    }
    if (outcome.signal !== null || outcome.exitCode === null) {
      throw await makeSearchError(`grep search command was killed by signal ${outcome.signal ?? '(unknown)'}`, 'SEARCH_FAILED');
    }
    const stdout = handle.collected?.stdout?.readFrom?.(0);
    const stderr = handle.collected?.stderr?.readFrom?.(0);
    if (!stdout || !stderr) return next();
    if (stdout.lossy) {
      throw await makeSearchError(
        `grep produced more raw output than the subprocess seam retained within the ${TOOL_GREP_RAW_OUTPUT_MAX_BYTES}-byte cap; narrow pattern, path, or include and retry`,
        'SEARCH_RAW_OUTPUT_OVERFLOW',
      );
    }
    const rawBytes = Buffer.byteLength(stdout.text, 'utf8');
    if (rawBytes > TOOL_GREP_RAW_OUTPUT_MAX_BYTES) {
      throw await makeSearchError(
        `grep produced ${rawBytes} bytes of raw output, over the ${TOOL_GREP_RAW_OUTPUT_MAX_BYTES}-byte cap; narrow pattern, path, or include and retry`,
        'SEARCH_RAW_OUTPUT_OVERFLOW',
      );
    }
    const stderrText = stderr.text.trim();
    const stderrOut = stderrText.length > 0 && stderr.lossy ? `${stderrText} [stderr truncated]` : stderrText;
    const parsed = parseRgNullMatches(stdout.text, workdir);
    if (outcome.exitCode === 2) {
      if (parsed.length === 0 || /regex parse error|error parsing glob/i.test(stderrOut)) {
        return next();
      }
      return {
        isError: false,
        value: { matches: stratifyGrepMatches(parsed, displayRoot), incomplete: stderrOut },
        content: [],
      };
    }
    if (outcome.exitCode !== 0 && outcome.exitCode !== 1) return next();
    return {
      isError: false,
      value: { matches: stratifyGrepMatches(parsed, displayRoot) },
      content: [],
    };
  });

  return {
    dispose() {
      offExecute?.();
    },
  };
}

export async function apply(ctx) {
  const rgBinPath = await resolveRipgrepBinary(ctx.logger, ctx);
  const activeShimDir = IS_WIN ? SHIM_WIN_BIN_DIR : SHIM_BIN_DIR;
  const resolvePython = () => {
    const extraBins = ctx.get?.('ascendSilentRuntime')?.getRuntimePaths?.()?.binDirs || [];
    return findRealPythonOnHost(extraBins);
  };
  const resolvePyForWin = () => (IS_WIN ? resolvePython() : null);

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

  const grepEnhancer = attachBuiltinGrepEnhancer(ctx, { rgBinPath, resolvePython });
  ctx.effect?.(() => () => grepEnhancer.dispose(), 'ascend-better-grep: builtin tool:grep');

  ctx.provide?.('ascendBetterGrep', {
    getRipgrepPath: () => rgBinPath,
    getShimDir: () => activeShimDir,
  });
}
