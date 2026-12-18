/**
 * Tool: Read-Only Full-Stack Source Tree (`ascend-source-stack`).
 *
 * Single parent root directory (`<root>`) unifying:
 *   - `<root>/repos/<owner>/<repo>` — 96 ordinary full non-shallow Git source clones
 *     (including `hiascend/hiascend-docs`) with complete history, branches, and tags.
 *   - `<root>/models/<hub>/<owner>/<model>` — 256 canonical HuggingFace / ModelScope model
 *     metadata clones (`GIT_LFS_SKIP_SMUDGE=1`, zero weight downloads, SHA-256 verified Git
 *     LFS Batch API selective metadata hydration `<=64 MiB` for `config.json`,
 *     `quant_model_description.json`, `*index.json`, `*.yaml`, `*.py`, `*.md`, tokenizers).
 *
 * Invariants:
 * - ZERO `--depth`, ZERO `--single-branch`, ZERO partial/promisor clones.
 * - Atomic temp-dir clone + `HEAD^{commit}` & non-shallow verification before rename.
 * - Updates existing clones via `git fetch --all --tags --prune` (+ clean `--ff-only`)
 *   and auto-repairs legacy shallow clones via `git fetch --unshallow`.
 * - Isolated Git environment with process-only `GH_TOKEN`/`GITHUB_TOKEN`/`GITCODE_TOKEN`/`HF_TOKEN`
 *   auth headers (never saved to `.git/config`, sanitized from all errors).
 * - Cross-platform Linux, macOS, and Windows DSH Desktop App (`core.longpaths=true`, `NUL`, `%LOCALAPPDATA%`).
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEV_NULL,
  IS_WIN,
  attachServiceHook,
  expandUserPath,
  findExecutableOnHost,
  patchToolkitPrefs,
  preserveTmpHostedToolDirs,
  readJsonBody,
  readToolkitPrefs,
  sendJson,
} from './_shared.mjs';

export { expandUserPath };

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_PATH = join(PKG_ROOT, 'manifests', 'source-stack.json');
export const MODELS_MANIFEST_PATH = join(PKG_ROOT, 'manifests', 'models-stack.json');

const LFS_PREFIX = 'version https://git-lfs.github.com/spec/v1';
const MAX_LFS_META_BYTES = 64 * 1024 * 1024; // 64 MiB hard cap
const ALLOWED_META_EXTS = new Set([
  '.json', '.yaml', '.yml', '.jinja', '.jinja2', '.py', '.md', '.txt',
  '.cfg', '.ini', '.toml', '.tiktoken', '.vocab', '.bpe', '.merges', '.model',
]);
const FORBIDDEN_EXTS = new Set([
  '.safetensors', '.bin', '.pt', '.pth', '.onnx', '.gguf', '.h5', '.msgpack',
  '.ckpt', '.npy', '.npz', '.parquet', '.arrow', '.tar', '.gz', '.bz2', '.xz',
  '.zip', '.7z', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.wav',
  '.flac', '.mp3', '.pdf', '.so', '.whl',
]);

let z = null;
try {
  ({ default: z } = await import('@deepseek-ai/schemastery'));
} catch {
  // Outside DSH runtime
}

export const name = 'ascend-source-stack';
export const Config = z
  ? z.object({
      sourceStackDir: z
        .string()
        .default('')
        .volatile()
        .description('Local parent root directory containing repos/<owner>/<repo> and models/<hub>/<owner>/<model>.'),
      syncConcurrency: z
        .number()
        .default(16)
        .volatile()
        .description('Maximum parallel Git clone/fetch workers during sync (1-64).'),
      refBatchSize: z
        .number()
        .default(1000)
        .volatile()
        .description('Batch size (refs per git fetch --stdin call) when falling back to chunked ref/tag syncing behind restricted proxies (1-5000).'),
    })
  : undefined;

let cachedManifest = null;
let cachedModelsManifest = null;

export function loadSourceStackManifest() {
  if (!cachedManifest) {
    cachedManifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
  }
  return cachedManifest;
}

export function loadModelsStackManifest() {
  if (!cachedModelsManifest) {
    cachedModelsManifest = existsSync(MODELS_MANIFEST_PATH)
      ? JSON.parse(readFileSync(MODELS_MANIFEST_PATH, 'utf8'))
      : { version: 1, totalModels: 0, models: [] };
  }
  return cachedModelsManifest;
}

function readVolatileString(val) {
  const raw = val && typeof val === 'object' && typeof val.get === 'function' ? val.get() : val;
  return typeof raw === 'string' ? raw : '';
}

function readVolatileNumber(val, fallback) {
  const raw = val && typeof val === 'object' && typeof val.get === 'function' ? val.get() : val;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function resolveSyncConcurrency(rawConfig, override) {
  const raw = override
    ?? readVolatileNumber(rawConfig?.syncConcurrency, null)
    ?? (process.env.ASCEND_SOURCE_STACK_CONCURRENCY ? Number(process.env.ASCEND_SOURCE_STACK_CONCURRENCY) : null)
    ?? 16;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) ? Math.max(1, Math.min(64, n)) : 16;
}

export function resolveRefBatchSize(rawConfig, override) {
  const raw = override
    ?? readVolatileNumber(rawConfig?.refBatchSize, null)
    ?? (process.env.ASCEND_SOURCE_STACK_REF_BATCH_SIZE ? Number(process.env.ASCEND_SOURCE_STACK_REF_BATCH_SIZE) : null)
    ?? 1000;
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) ? Math.max(1, Math.min(5000, n)) : 1000;
}

export function resolveSourceStackDir(rawConfig) {
  const raw = readVolatileString(rawConfig?.sourceStackDir).trim()
    || process.env.ASCEND_SOURCE_STACK_DIR
    || '';
  return expandUserPath(raw);
}

export function defaultSuggestedSourceStackDir() {
  if (IS_WIN) {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'dsh-ascend-source-stack');
  }
  return join(homedir(), '.local', 'share', 'dsh-ascend-source-stack');
}

function hasPromisorPack(gitDir) {
  const packDir = join(gitDir, 'objects', 'pack');
  if (!existsSync(packDir)) return false;
  try {
    return readdirSync(packDir).some((n) => n.endsWith('.promisor'));
  } catch {
    return false;
  }
}

function isRepoShallowOrPromisor(repoDir) {
  const gitDir = join(repoDir, '.git');
  if (!existsSync(gitDir)) return false;
  if (existsSync(join(gitDir, 'shallow'))) return true;
  if (hasPromisorPack(gitDir)) return true;
  try {
    const cfgPath = join(gitDir, 'config');
    if (existsSync(cfgPath) && /promisor\s*=\s*true/i.test(readFileSync(cfgPath, 'utf8'))) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

function classifyGitCheckout(repoDir) {
  const gitMeta = join(repoDir, '.git');
  let gitOk = false;
  try {
    const lst = lstatSync(gitMeta);
    gitOk = lst.isDirectory() && !lst.isSymbolicLink();
  } catch {
    gitOk = false;
  }
  if (!gitOk) return 'invalid';
  if (isRepoShallowOrPromisor(repoDir)) return 'shallow';
  return 'ok';
}

function scanTwoLevelRepos(rootDir) {
  let total = 0;
  let shallow = 0;
  let invalid = 0;
  if (!rootDir || !existsSync(rootDir)) return { total, shallow, invalid };
  try {
    for (const ownerEnt of readdirSync(rootDir, { withFileTypes: true })) {
      if (ownerEnt.name.startsWith('.')) continue;
      if (!ownerEnt.isDirectory() || ownerEnt.isSymbolicLink()) continue;
      const ownerDir = join(rootDir, ownerEnt.name);
      let repoEntries = [];
      try {
        repoEntries = readdirSync(ownerDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const repoEnt of repoEntries) {
        if (repoEnt.name.startsWith('.')) continue;
        if (!repoEnt.isDirectory() || repoEnt.isSymbolicLink()) continue;
        const kind = classifyGitCheckout(join(ownerDir, repoEnt.name));
        if (kind === 'ok') total += 1;
        else if (kind === 'shallow') shallow += 1;
        else invalid += 1;
      }
    }
  } catch {
    // ignore
  }
  return { total, shallow, invalid };
}

function scanThreeLevelModels(modelsDir) {
  let total = 0;
  let shallow = 0;
  let invalid = 0;
  if (!modelsDir || !existsSync(modelsDir)) return { total, shallow, invalid };
  try {
    for (const hubEnt of readdirSync(modelsDir, { withFileTypes: true })) {
      if (hubEnt.name.startsWith('.')) continue;
      if (!hubEnt.isDirectory() || hubEnt.isSymbolicLink()) continue;
      const sub = scanTwoLevelRepos(join(modelsDir, hubEnt.name));
      total += sub.total;
      shallow += sub.shallow;
      invalid += sub.invalid;
    }
  } catch {
    // ignore
  }
  return { total, shallow, invalid };
}

/**
 * Inspect the parent root directory `<root>` (canonical `<root>/repos/<owner>/<repo>` +
 * `<root>/models/<hub>/<owner>/<model>`, with graceful fallback for legacy direct `<root>/<owner>/<repo>`).
 */
export function inspectSourceStackDir(rawDir) {
  const dirPath = expandUserPath(rawDir);
  const empty = {
    path: dirPath,
    exists: false,
    isDirectory: false,
    layout: 'empty',
    reposRoot: dirPath ? join(dirPath, 'repos') : '',
    modelsRoot: dirPath ? join(dirPath, 'models') : '',
    totalRepos: 0,
    shallowRepos: 0,
    invalidRepos: 0,
    totalModels: 0,
    shallowModels: 0,
    invalidModels: 0,
  };
  if (!dirPath || !existsSync(dirPath)) return empty;

  let isDir = false;
  try {
    isDir = statSync(dirPath).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) return { ...empty, exists: true, isDirectory: false };

  const canonRepos = join(dirPath, 'repos');
  const canonModels = join(dirPath, 'models');
  const hasCanonRepos = existsSync(canonRepos) && statSync(canonRepos).isDirectory();
  const hasCanonModels = existsSync(canonModels) && statSync(canonModels).isDirectory();

  if (hasCanonRepos || hasCanonModels) {
    const r = hasCanonRepos ? scanTwoLevelRepos(canonRepos) : { total: 0, shallow: 0, invalid: 0 };
    const m = hasCanonModels ? scanThreeLevelModels(canonModels) : { total: 0, shallow: 0, invalid: 0 };
    return {
      path: dirPath,
      exists: true,
      isDirectory: true,
      layout: 'parent',
      reposRoot: canonRepos,
      modelsRoot: canonModels,
      totalRepos: r.total,
      shallowRepos: r.shallow,
      invalidRepos: r.invalid,
      totalModels: m.total,
      shallowModels: m.shallow,
      invalidModels: m.invalid,
    };
  }

  // Fallback for an existing flat `<dir>/<owner>/<repo>` tree (without `repos/` / `models/` subdirs)
  const direct = scanTwoLevelRepos(dirPath);
  const hasAnyDirect = direct.total > 0 || direct.shallow > 0;
  return {
    path: dirPath,
    exists: true,
    isDirectory: true,
    layout: hasAnyDirect ? 'direct' : 'empty',
    reposRoot: hasAnyDirect ? dirPath : canonRepos,
    modelsRoot: canonModels,
    totalRepos: direct.total,
    shallowRepos: direct.shallow,
    invalidRepos: direct.invalid,
    totalModels: 0,
    shallowModels: 0,
    invalidModels: 0,
  };
}

/** Format read-only Git clone prompt for `repos/` (and `models/` when present) under `<root>`. */
export function formatSourceStackPrompt(rawConfig, overrideDir = undefined) {
  const dir = overrideDir !== undefined ? expandUserPath(overrideDir) : resolveSourceStackDir(rawConfig);
  const info = inspectSourceStackDir(dir);
  if (!info.exists || !info.isDirectory) return '';

  const shellTool = IS_WIN ? 'pwsh' : 'bash';
  const lines = [];
  const reposPath = info.layout === 'direct' ? info.path : info.reposRoot;
  if (info.layout === 'direct' || existsSync(reposPath) || info.totalModels === 0) {
    lines.push(
      `Source repositories are ordinary Git clones, read-only at ${reposPath}/<owner>/<repo>. ` +
        `Use ${shellTool}, git log, git show, git branch, and git tag to inspect source and history.`,
    );
  }
  if (info.totalModels > 0 || (info.layout === 'parent' && existsSync(info.modelsRoot))) {
    lines.push(
      `Model metadata repositories are ordinary Git clones (LFS metadata hydrated, weights omitted), ` +
        `read-only at ${info.modelsRoot}/<hub>/<owner>/<model> (config.json, quant_model_description.json, ` +
        `*.yaml, *.py; historical LFS objects cached under .git/lfs/objects/).`,
    );
  }
  return lines.join('\n');
}

/** Build process-only HTTP auth env (never saved to `.git/config`). */
function buildGitAuthEnv(repoUrl) {
  let host = '';
  try {
    host = new URL(repoUrl).hostname.toLowerCase();
  } catch {
    return {};
  }
  let token = '';
  let username = '';
  if (host === 'github.com') {
    token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
    username = 'x-access-token';
  } else if (host === 'gitcode.com') {
    token = process.env.GITCODE_TOKEN || '';
    username = 'oauth2';
  } else if (host === 'huggingface.co') {
    token = process.env.HF_TOKEN || process.env.HUGGING_FACE_HUB_TOKEN || '';
    username = 'hf';
  }
  if (!token) return {};
  const header = `Authorization: Basic ${Buffer.from(`${username}:${token}`).toString('base64')}`;
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: header,
  };
}

function redactGitSecrets(text) {
  return String(text || '')
    .replace(/Authorization:\s*[^\r\n]+/gi, 'Authorization: <redacted>')
    .replace(/https?:\/\/[^@\s/]+@/gi, 'https://<redacted>@');
}

const KNOWN_GIT_HOST_SERVER_RE = /^(?:github\.com|gitcode\.com|huggingface\.co|cloudflare|nginx|openresty|tengine|envoy|awselb)(?:\/|$)/i;
const PROXY_HTML_MARKER_RE = /netentsec|HIS Proxy Notification|Proxy Notification|Restricted files to upload|Upload (?:Less|Above) Than|Apply for Upload Permission/i;
const PERMANENT_AUTH_OR_MISSING_RE = /Repository not found|Authentication failed|could not read Username|remote:\s*(?:Permission to|Write access to|Repository not found)|not a git repository|does not appear to be a git repository/i;

/** Extract proxy / upload-block fingerprints (Server header, text/html, HTML title/notice) from git/curl stderr. */
export function extractProxyDiagnostics(stderr) {
  const raw = redactGitSecrets(stderr);
  const statusMatches = [...raw.matchAll(/HTTP\/[0-9.]+\s+(403|413)\b/gi)];
  const lastStatus = statusMatches.length > 0 ? statusMatches[statusMatches.length - 1] : null;
  const blockSlice = lastStatus && typeof lastStatus.index === 'number' ? raw.slice(lastStatus.index) : raw;

  const httpMatch = blockSlice.match(/HTTP\/[0-9.]+\s+(403|413)\b/i)
    || raw.match(/RPC failed;\s*HTTP\s+(403|413)\b/i)
    || raw.match(/URL returned error:\s*(403|413)\b/i)
    || raw.match(/\bHTTP(?:\s+code)?\s+(403|413)\b/i);
  const httpCode = httpMatch ? httpMatch[1] : null;

  const serverMatches = [...blockSlice.matchAll(/(?:<= Recv header:\s*|^\s*|<\s*)Server:\s*([^\r\n]+)/gim)];
  const rawServer = serverMatches.length > 0 ? serverMatches[serverMatches.length - 1][1].trim() : '';
  const isHtml = /Content-Type:\s*text\/html/i.test(blockSlice);
  const server = rawServer && (!KNOWN_GIT_HOST_SERVER_RE.test(rawServer) || isHtml) ? rawServer.slice(0, 64) : '';

  const titleMatch = blockSlice.match(/<title[^>]*>\s*([^<\r\n]{2,80}?)\s*<\/title>/i);
  const htmlTitle = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : '';
  const markerMatch = blockSlice.match(PROXY_HTML_MARKER_RE);
  const marker = markerMatch ? markerMatch[0].trim() : '';
  const notice = htmlTitle || (marker && !server.toLowerCase().includes(marker.toLowerCase()) ? marker : '');
  const isRpcUpload403 = /RPC failed;\s*HTTP\s+(?:403|413)\b/i.test(raw)
    || (/HTTP\s+(?:403|413)\b/i.test(raw) && /\bcurl 22\b/i.test(raw) && /RPC failed|git-upload-pack/i.test(raw));
  const isEntityTooLarge = httpCode === '413' || /Request Entity Too Large|Payload Too Large/i.test(raw);
  const hasProxySignature = Boolean(
    server
    || notice
    || (isHtml && (httpCode === '403' || httpCode === '413'))
    || PROXY_HTML_MARKER_RE.test(raw),
  );

  return {
    isProxyBlock: !PERMANENT_AUTH_OR_MISSING_RE.test(raw) && (isRpcUpload403 || isEntityTooLarge || hasProxySignature),
    httpCode,
    server,
    isHtml,
    notice,
    hasProxySignature,
  };
}

/** Detect corporate proxy POST upload limits (e.g. HTML 403 / 413 on git-upload-pack) vs real Git auth errors. */
export function isProxyBlockError(stderr) {
  return extractProxyDiagnostics(stderr).isProxyBlock;
}

export function sanitizeGitError(stderr, exitCode) {
  const raw = redactGitSecrets(stderr);
  const proxy = extractProxyDiagnostics(raw);
  if (proxy.isProxyBlock) {
    const details = [];
    if (proxy.httpCode) details.push(`HTTP ${proxy.httpCode}`);
    if (proxy.server) details.push(`Server: ${proxy.server}`);
    if (proxy.notice) details.push(proxy.notice);
    else if (proxy.isHtml) details.push('Content-Type: text/html');
    if (details.length > 0) {
      return `proxy upload limit (${details.join(', ')})`;
    }
    return 'proxy upload limit (RPC failed, HTTP 403/413)';
  }
  const tags = [];
  const curlMatch = raw.match(/\bcurl (\d+)\b/);
  if (curlMatch) tags.push(`curl ${curlMatch[1]}`);
  const httpMatch = raw.match(/URL returned error:\s*(\d+)/i) || raw.match(/\bHTTP(?:\s+code)?\s+(4\d\d|5\d\d)\b/i);
  if (httpMatch) tags.push(`HTTP ${httpMatch[1]}`);
  if (/early EOF/i.test(raw)) tags.push('early EOF');
  if (/unexpected disconnect|remote end hung up/i.test(raw)) tags.push('unexpected disconnect');
  if (/TLS connection|GnuTLS|OpenSSL SSL_read/i.test(raw)) tags.push('TLS closed');
  if (/timed out|Operation timed out/i.test(raw)) tags.push('timeout');
  if (/Could not resolve host/i.test(raw)) tags.push('DNS resolution failed');
  if (/Too Many Requests|rate limit/i.test(raw)) tags.push('rate limited');
  if (/Repository not found|Authentication failed|could not read Username/i.test(raw)) tags.push('auth/not found');
  if (tags.length > 0) return tags.join(', ');
  const fatalLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => /^(fatal|error):|^!\s*\[rejected\]/i.test(l));
  if (fatalLine) return fatalLine.slice(0, 140);
  return `git exited with code ${exitCode}`;
}

function isPermanentGitError(stderr) {
  const text = String(stderr || '');
  if (isProxyBlockError(text)) return false;
  return /Repository not found|Authentication failed|could not read Username|URL returned error:\s*(401|403|404)\b|not a git repository|does not appear to be a git repository/i.test(text);
}

export function isTransientNetworkFailure(stderr, exitCode = 1) {
  const text = String(stderr || '');
  if (isPermanentGitError(text)) return false;
  if (isProxyBlockError(text)) return true;
  if (
    /\bcurl (18|22|28|35|52|55|56)\b|URL returned error:\s*(429|5\d\d)\b|early EOF|unexpected disconnect|remote end hung up|TLS|GnuTLS|OpenSSL|RPC failed|timed out|Connection reset|Connection refused|Could not resolve host|unable to access|index-pack failed|fetch-pack|Recv failure|Send failure|Empty reply|Too Many Requests|rate limit/i.test(
      text,
    )
  ) {
    return true;
  }
  return exitCode === 128 && /https?:\/\//i.test(text);
}

/** Parse `git ls-remote --heads --tags` output into `{ heads, tags }` Maps, skipping peeled `^{}` entries. */
export function parseLsRemoteRefs(stdout) {
  const heads = new Map();
  const tags = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.search(/\s+/);
    if (sep <= 0) continue;
    const oid = line.slice(0, sep).trim();
    const ref = line.slice(sep).trim();
    if (!oid || !ref || ref.endsWith('^{}')) continue;
    if (ref.startsWith('refs/heads/')) heads.set(ref, oid);
    else if (ref.startsWith('refs/tags/')) tags.set(ref, oid);
  }
  return { heads, tags };
}

/** Parse `git show-ref` output into `Map<refName, oid>`. */
export function parseShowRef(stdout) {
  const refs = new Map();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sep = line.search(/\s+/);
    if (sep <= 0) continue;
    const oid = line.slice(0, sep).trim();
    const ref = line.slice(sep).trim();
    if (oid && ref) refs.set(ref, oid);
  }
  return refs;
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolveSleep) => {
    const onAbort = () => {
      clearTimeout(t);
      resolveSleep(false);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep(true);
    }, ms);
    t.unref();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function killProcessTree(child) {
  if (!child || !child.pid) return;
  if (IS_WIN) {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      }).unref();
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGTERM');
  } catch {
    try {
      child.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  setTimeout(() => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
  }, 400).unref();
}

/** Parse `reg.exe query "...\\Internet Settings"` output into proxy env vars. */
export function parseWindowsProxyRegistry(regText) {
  const text = String(regText || '');
  const enableMatch = text.match(/ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/i);
  const enabled = enableMatch ? Number(enableMatch[1]) !== 0 : false;
  if (!enabled) return {};

  const serverMatch = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
  const rawServer = serverMatch ? serverMatch[1].trim() : '';
  if (!rawServer) return {};

  const ensureScheme = (val, defaultScheme = 'http') => {
    const s = String(val || '').trim();
    if (!s) return '';
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `${defaultScheme}://${s}`;
  };

  let httpProxy = '';
  let httpsProxy = '';
  if (rawServer.includes('=')) {
    for (const part of rawServer.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      const scheme = part.slice(0, idx).trim().toLowerCase();
      const addr = part.slice(idx + 1).trim();
      if (scheme === 'http') httpProxy = ensureScheme(addr, 'http');
      else if (scheme === 'https') httpsProxy = ensureScheme(addr, 'http');
      else if (scheme === 'socks' && !httpProxy && !httpsProxy) {
        httpProxy = ensureScheme(addr, 'socks5h');
        httpsProxy = httpProxy;
      }
    }
    if (!httpsProxy && httpProxy) httpsProxy = httpProxy;
    if (!httpProxy && httpsProxy) httpProxy = httpsProxy;
  } else {
    httpProxy = ensureScheme(rawServer, 'http');
    httpsProxy = httpProxy;
  }

  const out = {};
  if (httpProxy) {
    out.HTTP_PROXY = httpProxy;
    out.http_proxy = httpProxy;
  }
  if (httpsProxy) {
    out.HTTPS_PROXY = httpsProxy;
    out.https_proxy = httpsProxy;
  }

  const overrideMatch = text.match(/ProxyOverride\s+REG_SZ\s+([^\r\n]+)/i);
  if (overrideMatch) {
    const entries = overrideMatch[1]
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .flatMap((entry) => {
        if (entry === '*') return [];
        if (entry.toLowerCase() === '<local>') return ['localhost', '127.0.0.1', '::1'];
        const m1 = entry.match(/^(\d{1,3})\.\*$/);
        if (m1) return [`${m1[1]}.0.0.0/8`];
        const m2 = entry.match(/^(\d{1,3}\.\d{1,3})\.\*$/);
        if (m2) return [`${m2[1]}.0.0/16`];
        const m3 = entry.match(/^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\*$/);
        if (m3) return [`${m3[1]}.0/24`];
        return [entry.replace(/^\*\./, '.')];
      });
    const dedup = [...new Set(entries)];
    if (dedup.length > 0) {
      out.NO_PROXY = dedup.join(',');
      out.no_proxy = out.NO_PROXY;
    }
  }
  return out;
}

let cachedWinProxy = { ts: 0, env: {} };

/** Inherit Windows WinINET system proxy when no explicit HTTP(S)_PROXY env var is set. */
export function resolvePlatformProxyEnv(baseEnv = process.env) {
  if (!IS_WIN) return {};
  if (
    baseEnv.HTTP_PROXY
    || baseEnv.http_proxy
    || baseEnv.HTTPS_PROXY
    || baseEnv.https_proxy
    || baseEnv.ALL_PROXY
    || baseEnv.all_proxy
  ) {
    return {};
  }
  const now = Date.now();
  if (now - cachedWinProxy.ts < 30_000) return cachedWinProxy.env;
  try {
    const r = spawnSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true },
    );
    cachedWinProxy = { ts: now, env: r.status === 0 ? parseWindowsProxyRegistry(r.stdout) : {} };
  } catch {
    cachedWinProxy = { ts: now, env: {} };
  }
  return cachedWinProxy.env;
}

const GIT_PROGRESS_RE = /^(?:remote:\s*)?(?:Cloning into|Enumerating objects|Counting objects|Compressing objects|Receiving objects|Resolving deltas|Updating files|Checking out files|Filtering content):?\s*.+/i;

export function parseGitProgressChunk(chunkText) {
  const progressLines = [];
  const errorLines = [];
  for (const raw of String(chunkText || '').split(/[\r\n]+/)) {
    const line = raw.trim();
    if (!line) continue;
    if (GIT_PROGRESS_RE.test(line)) {
      progressLines.push(line.replace(/^remote:\s*/i, '').replace(/,\s*done\.?$/i, '').slice(0, 96));
    } else {
      errorLines.push(line);
    }
  }
  return {
    latestProgress: progressLines.length > 0 ? progressLines[progressLines.length - 1] : null,
    errorText: errorLines.join('\n'),
  };
}

const SSL_CERT_ERR_RE = /SSL certificate problem|unable to get local issuer certificate|self[- ]signed certificate/i;

function runIsolatedGit(
  cwd,
  args,
  {
    signal,
    timeoutMs = 1_800_000,
    authEnv = {},
    skipLfsSmudge = false,
    forceHttp11 = false,
    useSchannel = false,
    curlVerbose = false,
    stdinText = null,
    maxStdoutBytes = 4096,
    onProgress = null,
  } = {},
) {
  return new Promise((resolveRun) => {
    if (signal?.aborted) {
      resolveRun({ code: -1, stdout: '', stderr: 'cancelled', cancelled: true });
      return;
    }
    const cleanEnv = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (!k.startsWith('GIT_')) cleanEnv[k] = v;
    }
    const winProxyEnv = resolvePlatformProxyEnv(cleanEnv);
    Object.assign(cleanEnv, winProxyEnv, {
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: DEV_NULL,
      GIT_TERMINAL_PROMPT: '0',
      GIT_NO_LAZY_FETCH: '1',
      ...(skipLfsSmudge ? { GIT_LFS_SKIP_SMUDGE: '1' } : {}),
      ...(curlVerbose ? { GIT_CURL_VERBOSE: '1' } : {}),
      ...authEnv,
    });

    const fullArgs = [
      '-C',
      cwd,
      '-c',
      'credential.helper=',
      '-c',
      `core.hooksPath=${DEV_NULL}`,
      '-c',
      'protocol.version=2',
      '-c',
      'http.lowSpeedLimit=100',
      '-c',
      'http.lowSpeedTime=180',
      ...(forceHttp11 ? ['-c', 'http.version=HTTP/1.1', '-c', 'http.postBuffer=524288000'] : []),
      ...(IS_WIN
        ? [
            ...(useSchannel
              ? ['-c', 'http.sslBackend=schannel', '-c', 'http.schannelCheckRevoke=false']
              : ['-c', 'http.sslBackend=openssl']),
            '-c',
            'core.longpaths=true',
            '-c',
            'core.fscache=true',
            '-c',
            'core.preloadIndex=true',
          ]
        : []),
      ...args,
    ];

    const hasStdin = stdinText !== null && stdinText !== undefined;
    const child = spawn('git', fullArgs, {
      env: cleanEnv,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      detached: !IS_WIN,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let stderrCarry = '';
    let settled = false;
    let forceTimer = null;
    const maxStderrBytes = curlVerbose ? 32768 : 8192;

    const consumeStderrText = (text) => {
      if (!text) return;
      const parsed = parseGitProgressChunk(text);
      if (parsed.latestProgress && typeof onProgress === 'function') {
        onProgress(parsed.latestProgress);
      }
      if (parsed.errorText) {
        const safeErr = redactGitSecrets(parsed.errorText);
        stderr = `${stderr}${stderr ? '\n' : ''}${safeErr}`;
        if (stderr.length > maxStderrBytes) stderr = stderr.slice(-maxStderrBytes);
      }
    };

    const finish = (code, extraErr) => {
      if (settled) return;
      settled = true;
      if (stderrCarry) {
        consumeStderrText(stderrCarry);
        stderrCarry = '';
      }
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      signal?.removeEventListener('abort', onAbort);
      resolveRun({
        code: code ?? -1,
        stdout: stdout.trim(),
        stderr: (extraErr || stderr).trim(),
        cancelled: Boolean(signal?.aborted),
      });
    };

    child.stdout.on('data', (d) => {
      if (stdout.length < maxStdoutBytes) {
        stdout += d.toString('utf8');
        if (stdout.length > maxStdoutBytes) stdout = stdout.slice(0, maxStdoutBytes);
      }
    });
    child.stderr.on('data', (d) => {
      const combined = stderrCarry + d.toString('utf8');
      const lastBreak = Math.max(combined.lastIndexOf('\n'), combined.lastIndexOf('\r'));
      if (lastBreak < 0) {
        stderrCarry = combined.length > 4096 ? combined.slice(-4096) : combined;
        return;
      }
      const complete = combined.slice(0, lastBreak + 1);
      stderrCarry = combined.slice(lastBreak + 1);
      consumeStderrText(complete);
    });

    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(stdinText), 'utf8');
    }

    const terminate = (isTimeout = false) => {
      killProcessTree(child);
      try {
        child.stdout?.destroy();
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      if (!forceTimer) {
        forceTimer = setTimeout(() => {
          finish(-1, isTimeout ? 'timed out' : 'cancelled');
        }, 350);
        forceTimer.unref();
      }
    };

    const onAbort = () => terminate(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => terminate(true), timeoutMs);
    timer.unref();

    child.on('error', (err) => finish(-1, String(err.message || err)));
    child.on('exit', (code) => {
      if (signal?.aborted) finish(code);
    });
    child.on('close', (code) => finish(code));
  });
}

async function renameWithWinRetry(src, dst) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      if (!IS_WIN || (err.code !== 'EPERM' && err.code !== 'EBUSY') || attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

async function rmDirWithWinRetry(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      const retryable = err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'ENOTEMPTY';
      if (!retryable || attempt === 5) return;
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
  }
}

function sweepStaleTempDirs(rootDir) {
  if (!rootDir || !existsSync(rootDir)) return;
  const dirsToScan = [];
  const reposRoot = join(rootDir, 'repos');
  const modelsRoot = join(rootDir, 'models');
  try {
    if (existsSync(reposRoot)) {
      for (const owner of readdirSync(reposRoot, { withFileTypes: true })) {
        if (owner.isDirectory() && !owner.name.startsWith('.')) {
          dirsToScan.push(join(reposRoot, owner.name));
        }
      }
    }
    if (existsSync(modelsRoot)) {
      for (const hub of readdirSync(modelsRoot, { withFileTypes: true })) {
        if (!hub.isDirectory() || hub.name.startsWith('.')) continue;
        const hubDir = join(modelsRoot, hub.name);
        for (const owner of readdirSync(hubDir, { withFileTypes: true })) {
          if (owner.isDirectory() && !owner.name.startsWith('.')) {
            dirsToScan.push(join(hubDir, owner.name));
          }
        }
      }
    }
    for (const parent of dirsToScan) {
      for (const ent of readdirSync(parent, { withFileTypes: true })) {
        if (ent.isDirectory() && ent.name.startsWith('.tmp-')) {
          try {
            rmSync(join(parent, ent.name), { recursive: true, force: true });
          } catch {
            // ignore locked temp dirs
          }
        }
      }
    }
  } catch {
    // non-fatal cleanup
  }
}

/** Parse a Git LFS pointer text file (`oid sha256:...` + `size ...`). */
export function parseLfsPointer(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > 512) return null;
    const text = readFileSync(filePath, 'utf8');
    if (!text.startsWith(LFS_PREFIX)) return null;
    const oidMatch = text.match(/^oid sha256:([0-9a-f]{64})$/m);
    const sizeMatch = text.match(/^size (\d+)$/m);
    if (!oidMatch || !sizeMatch) return null;
    return { oid: oidMatch[1], size: Number(sizeMatch[1]) };
  } catch {
    return null;
  }
}

function isAllowedMetadataFile(fileName) {
  const ext = extname(fileName).toLowerCase();
  if (FORBIDDEN_EXTS.has(ext)) return false;
  return ALLOWED_META_EXTS.has(ext);
}

function walkAllowedMetadataPointers(repoDir) {
  const pointers = [];
  const stack = [repoDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let ents = [];
    try {
      ents = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      if (ent.name === '.git') continue;
      const full = join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && isAllowedMetadataFile(ent.name)) {
        const ptr = parseLfsPointer(full);
        if (ptr && ptr.size > 0 && ptr.size <= MAX_LFS_META_BYTES) {
          pointers.push({ filePath: full, ...ptr });
        }
      }
    }
  }
  return pointers;
}

function lfsCachePath(repoDir, oid) {
  return join(repoDir, '.git', 'lfs', 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
}

/** Async, abortable, proxy-aware download helper for LFS batch & object GET requests with retry. */
async function httpRequestBytesOnce(url, { method = 'GET', headers = {}, body = null, timeoutMs = 90_000, signal } = {}) {
  if (signal?.aborted) return null;
  const curlBin = findExecutableOnHost('curl');
  if (curlBin) {
    return new Promise((resolveReq) => {
      if (signal?.aborted) return resolveReq(null);
      const args = ['-fsSL', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-X', method];
      for (const [k, v] of Object.entries(headers)) {
        args.push('-H', `${k}: ${v}`);
      }
      if (body !== null) {
        args.push('--data-binary', '@-');
      }
      args.push(url);
      const child = spawn(curlBin, args, {
        env: { ...process.env, ...resolvePlatformProxyEnv(process.env) },
        stdio: [body !== null ? 'pipe' : 'ignore', 'pipe', 'ignore'],
        detached: !IS_WIN,
        windowsHide: true,
      });
      const chunks = [];
      let totalBytes = 0;
      let overflow = false;
      let settled = false;
      let forceTimer = null;
      const limit = MAX_LFS_META_BYTES + 1024 * 1024;

      const finish = (buf) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceTimer) clearTimeout(forceTimer);
        signal?.removeEventListener('abort', onAbort);
        resolveReq(buf);
      };

      const terminate = () => {
        killProcessTree(child);
        try {
          child.stdout?.destroy();
        } catch {
          // ignore
        }
        if (!forceTimer) {
          forceTimer = setTimeout(() => finish(null), 250);
          forceTimer.unref();
        }
      };

      const onAbort = () => terminate();
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(terminate, timeoutMs + 5000);
      timer.unref();

      child.stdout.on('data', (d) => {
        if (overflow) return;
        totalBytes += d.length;
        if (totalBytes > limit) {
          overflow = true;
          terminate();
          return;
        }
        chunks.push(d);
      });
      child.on('error', () => finish(null));
      child.on('close', (code) => {
        if (code === 0 && !overflow && !signal?.aborted) {
          finish(Buffer.concat(chunks, totalBytes));
        } else {
          finish(null);
        }
      });

      if (body !== null && child.stdin) {
        child.stdin.on('error', () => {});
        child.stdin.end(typeof body === 'string' ? Buffer.from(body, 'utf8') : body);
      }
    });
  }

  try {
    const timeoutSig = AbortSignal.timeout(timeoutMs);
    const combinedSig = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([timeoutSig, signal])
      : signal || timeoutSig;
    const resp = await fetch(url, {
      method,
      headers,
      body,
      signal: combinedSig,
    });
    if (!resp.ok) return null;
    return Buffer.from(await resp.arrayBuffer());
  } catch {
    return null;
  }
}

async function httpRequestBytes(url, opts = {}) {
  const { signal, retries = 2 } = opts;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) return null;
    const buf = await httpRequestBytesOnce(url, opts);
    if (buf !== null) return buf;
    if (attempt < retries && !signal?.aborted) {
      const ok = await sleepAbortable(1500 * (attempt + 1), signal);
      if (!ok) return null;
    }
  }
  return null;
}

/**
 * Hydrate ONLY allowed metadata LFS pointers (`<=64 MiB`, ZERO weight downloads)
 * via SHA-256 verified Git LFS Batch API and cache objects in `.git/lfs/objects/`.
 */
export async function hydrateModelMetadataLfs(repoDir, repoUrl, { signal } = {}) {
  if (signal?.aborted) return { hydrated: 0, skipped: 0 };
  const pointers = walkAllowedMetadataPointers(repoDir);
  if (pointers.length === 0) return { hydrated: 0, skipped: 0 };

  let hydrated = 0;
  const needRemote = [];

  for (const ptr of pointers) {
    const cached = lfsCachePath(repoDir, ptr.oid);
    if (existsSync(cached)) {
      try {
        const buf = readFileSync(cached);
        if (buf.length === ptr.size && createHash('sha256').update(buf).digest('hex') === ptr.oid) {
          copyFileSync(cached, ptr.filePath);
          hydrated += 1;
          continue;
        }
      } catch {
        // re-fetch if cache invalid
      }
    }
    needRemote.push(ptr);
  }
  if (needRemote.length === 0 || !/^https?:\/\//i.test(repoUrl)) {
    return { hydrated, skipped: needRemote.length };
  }

  const batchBase = repoUrl.replace(/\/+$/, '');
  const batchUrl = `${batchBase.endsWith('.git') ? batchBase : `${batchBase}.git`}/info/lfs/objects/batch`;
  const uniqueObjs = [];
  const seenOids = new Set();
  for (const p of needRemote) {
    if (!seenOids.has(p.oid)) {
      seenOids.add(p.oid);
      uniqueObjs.push({ oid: p.oid, size: p.size });
    }
  }

  const batchHeaders = {
    Accept: 'application/vnd.git-lfs+json',
    'Content-Type': 'application/vnd.git-lfs+json',
  };
  const authEnv = buildGitAuthEnv(repoUrl);
  if (authEnv.GIT_CONFIG_VALUE_0) {
    const [, authVal] = authEnv.GIT_CONFIG_VALUE_0.split(/:\s*/, 2);
    if (authVal) batchHeaders.Authorization = authVal;
  }

  const rawBatch = await httpRequestBytes(batchUrl, {
    method: 'POST',
    headers: batchHeaders,
    body: JSON.stringify({ operation: 'download', transfers: ['basic'], objects: uniqueObjs }),
    timeoutMs: 45_000,
    signal,
  });
  if (!rawBatch) return { hydrated, skipped: needRemote.length };

  let parsed = null;
  try {
    parsed = JSON.parse(rawBatch.toString('utf8'));
  } catch {
    return { hydrated, skipped: needRemote.length };
  }

  const downloadSpecs = new Map();
  for (const obj of parsed?.objects || []) {
    const dl = obj?.actions?.download;
    if (obj?.oid && dl?.href) {
      downloadSpecs.set(obj.oid, dl);
    }
  }

  for (const [oid, dl] of downloadSpecs.entries()) {
    if (signal?.aborted) break;
    const objBytes = await httpRequestBytes(dl.href, {
      method: 'GET',
      headers: dl.header || {},
      timeoutMs: 90_000,
      signal,
    });
    if (!objBytes || objBytes.length > MAX_LFS_META_BYTES) continue;
    const digest = createHash('sha256').update(objBytes).digest('hex');
    if (digest !== oid) continue;
    const cacheFile = lfsCachePath(repoDir, oid);
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, objBytes);
    for (const ptr of needRemote) {
      if (ptr.oid === oid) {
        writeFileSync(ptr.filePath, objBytes);
        hydrated += 1;
      }
    }
  }

  return { hydrated, skipped: Math.max(0, pointers.length - hydrated) };
}

/** Round-robin interleave sync queue across Git hosts so parallel workers spread load evenly. */
export function interleaveQueueByHost(items) {
  const buckets = new Map();
  for (const item of items) {
    let host = 'local';
    try {
      host = new URL(item.url).hostname.toLowerCase() || 'local';
    } catch {
      host = 'local';
    }
    if (!buckets.has(host)) buckets.set(host, []);
    buckets.get(host).push(item);
  }
  const queues = [...buckets.values()];
  const out = [];
  let idx = 0;
  let remaining = items.length;
  while (remaining > 0) {
    for (const q of queues) {
      if (idx < q.length) {
        out.push(q[idx]);
        remaining -= 1;
      }
    }
    idx += 1;
  }
  return out;
}

/** Count manifest entries missing `.git` or currently shallow under `<targetDir>`. */
export function countMissingManifestItems(rawDir, repoManifest = null, modelsManifest = null) {
  const dirPath = expandUserPath(rawDir);
  if (!dirPath || !existsSync(dirPath)) return 0;
  const rMan = repoManifest || loadSourceStackManifest();
  const mMan = modelsManifest || loadModelsStackManifest();
  const reposList = Array.isArray(rMan?.repos) ? rMan.repos : [];
  const modelsList = Array.isArray(mMan?.models) ? mMan.models : [];
  let missing = 0;
  for (const r of reposList) {
    const dest = join(dirPath, 'repos', r.org, r.repo);
    if (!existsSync(join(dest, '.git')) || isRepoShallowOrPromisor(dest)) missing += 1;
  }
  for (const m of modelsList) {
    const dest = join(dirPath, 'models', m.hub, m.org, m.repo);
    if (!existsSync(join(dest, '.git')) || isRepoShallowOrPromisor(dest)) missing += 1;
  }
  return missing;
}

export function createSourceStackSyncManager() {
  let activeController = null;
  let state = {
    status: 'idle',
    mode: 'all',
    targetDir: '',
    total: 0,
    totalRepos: 0,
    totalModels: 0,
    completed: 0,
    cloned: 0,
    updated: 0,
    repaired: 0,
    failed: 0,
    retrying: false,
    retryTotal: 0,
    retryCompleted: 0,
    currentRepos: [],
    repoProgress: {},
    failures: [],
    finishedAt: null,
    error: null,
  };

  function getState() {
    return {
      ...state,
      currentRepos: [...state.currentRepos],
      repoProgress: { ...state.repoProgress },
      failures: state.failures.slice(0, 20),
      failedSlugs: state.failures.map((f) => f.slug),
    };
  }

  function cancel() {
    if (activeController && (state.status === 'running' || state.status === 'cancelling')) {
      state.status = 'cancelling';
      activeController.abort();
      return { ok: true, status: 'cancelling' };
    }
    return { ok: false, status: state.status };
  }

  function urlHostKey(rawUrl) {
    try {
      return new URL(rawUrl).hostname.toLowerCase() || 'local';
    } catch {
      return 'local';
    }
  }

  async function enrichProxyError(cwd, args, failedRes, signal, { authEnv = {}, skipLfsSmudge = false, forceHttp11 = false, stdinText = null } = {}) {
    if (!isProxyBlockError(failedRes?.stderr)) return failedRes?.stderr || '';
    if (extractProxyDiagnostics(failedRes.stderr).hasProxySignature) return failedRes.stderr;
    if (signal?.aborted) return failedRes.stderr;
    const diag = await runIsolatedGit(cwd, args, {
      signal,
      timeoutMs: 30_000,
      authEnv,
      skipLfsSmudge,
      forceHttp11,
      curlVerbose: true,
      stdinText,
      onProgress: null,
    });
    if (diag && !diag.cancelled && diag.stderr && extractProxyDiagnostics(diag.stderr).hasProxySignature) {
      return `${failedRes.stderr}\n${diag.stderr}`;
    }
    return failedRes.stderr;
  }

  async function resolveCurrentOrDefaultBranch(dest, signal, { authEnv = {}, skipLfsSmudge = false } = {}) {
    const sym = await runIsolatedGit(dest, ['symbolic-ref', '--short', 'HEAD'], {
      signal,
      timeoutMs: 15_000,
      skipLfsSmudge,
    });
    if (sym.code === 0 && sym.stdout) {
      const b = sym.stdout.trim();
      if (b) return b;
    }
    const lsSym = await runIsolatedGit(dest, ['ls-remote', '--symref', 'origin', 'HEAD'], {
      signal,
      timeoutMs: 30_000,
      authEnv,
      skipLfsSmudge,
    });
    if (lsSym.code === 0 && lsSym.stdout) {
      const m = lsSym.stdout.match(/ref:\s+refs\/heads\/([^\s\t]+)\s+HEAD/);
      if (m) return m[1];
    }
    return '';
  }

  async function syncMissingRefsInBatches(
    dest,
    signal,
    {
      authEnv = {},
      skipLfsSmudge = false,
      maxAttempts = 3,
      forceHttp11 = false,
      retryDelayMs = 2000,
      initialBatchSize = 1000,
      onBatchSizeAdjusted = null,
      onProgress = null,
    } = {},
  ) {
    if (signal?.aborted) return { cancelled: true };
    onProgress?.('listing remote refs…');
    const lsRes = await runGitWithRetry(dest, ['ls-remote', '--heads', '--tags', 'origin'], signal, {
      authEnv,
      skipLfsSmudge,
      maxAttempts,
      forceHttp11,
      retryDelayMs,
      timeoutMs: 120_000,
      maxStdoutBytes: 32 * 1024 * 1024,
      onProgress,
    });
    if (signal?.aborted || lsRes.cancelled) return { cancelled: true };
    if (lsRes.code !== 0) {
      return {
        ok: false,
        error: `ls-remote failed: ${sanitizeGitError(lsRes.stderr, lsRes.code)}`,
        retryable: isTransientNetworkFailure(lsRes.stderr, lsRes.code),
      };
    }

    const { heads: remoteHeads, tags: remoteTags } = parseLsRemoteRefs(lsRes.stdout);
    const showRes = await runIsolatedGit(dest, ['show-ref'], {
      signal,
      timeoutMs: 60_000,
      skipLfsSmudge,
      maxStdoutBytes: 32 * 1024 * 1024,
    });
    if (signal?.aborted || showRes.cancelled) return { cancelled: true };
    const localRefs = showRes.code === 0 ? parseShowRef(showRes.stdout) : new Map();

    const missingHeads = [];
    for (const [ref, oid] of remoteHeads.entries()) {
      const localRef = ref.replace(/^refs\/heads\//, 'refs/remotes/origin/');
      if (localRefs.get(localRef) !== oid) {
        missingHeads.push(`+${ref}:${localRef}`);
      }
    }
    const missingTags = [];
    for (const [ref, oid] of remoteTags.entries()) {
      if (localRefs.get(ref) !== oid) {
        missingTags.push(`+${ref}:${ref}`);
      }
    }

    let curBatchSize = Math.max(1, Math.min(5000, Math.floor(Number(initialBatchSize) || 1000)));
    const fetchGroups = [
      { label: 'branches', specs: missingHeads },
      { label: 'tags', specs: missingTags },
    ];

    for (const group of fetchGroups) {
      let offset = 0;
      while (offset < group.specs.length) {
        if (signal?.aborted) return { cancelled: true };
        const chunk = group.specs.slice(offset, offset + curBatchSize);
        const stdinText = `${chunk.join('\n')}\n`;
        const batchArgs = ['fetch', '--progress', '--no-tags', '--no-recurse-submodules', '--stdin', 'origin'];
        onProgress?.(`fetching ${group.label} ${offset}/${group.specs.length} (batch ${curBatchSize})…`);

        const batchRes = await runGitWithRetry(dest, batchArgs, signal, {
          authEnv,
          skipLfsSmudge,
          maxAttempts,
          forceHttp11,
          retryDelayMs,
          timeoutMs: 1_800_000,
          stdinText,
          onProgress,
        });
        if (signal?.aborted || batchRes.cancelled) return { cancelled: true };
        if (batchRes.code === 0) {
          offset += chunk.length;
          continue;
        }
        const effectiveSize = Math.min(curBatchSize, chunk.length);
        if (isProxyBlockError(batchRes.stderr) && effectiveSize > 1) {
          const nextSize = Math.max(1, Math.floor(effectiveSize / 2));
          if (nextSize < effectiveSize) {
            curBatchSize = nextSize;
            onBatchSizeAdjusted?.(curBatchSize);
            onProgress?.(`proxy blocked ${group.label} batch; retrying with batch ${curBatchSize}…`);
            continue;
          }
        }
        const diagStderr = await enrichProxyError(dest, batchArgs, batchRes, signal, {
          authEnv,
          skipLfsSmudge,
          forceHttp11: true,
          stdinText,
        });
        return {
          ok: false,
          error: sanitizeGitError(diagStderr, batchRes.code),
          retryable: !isProxyBlockError(diagStderr) && isTransientNetworkFailure(diagStderr, batchRes.code),
        };
      }
    }

    // Converge & prune via normal fetch now that all remote refs/tags already match local OIDs.
    const finalArgs = ['fetch', '--progress', '--all', '--tags', '--force', '--prune', '--no-recurse-submodules'];
    const finalRes = await runGitWithRetry(dest, finalArgs, signal, {
      authEnv,
      skipLfsSmudge,
      maxAttempts,
      forceHttp11,
      retryDelayMs,
      onProgress,
    });
    if (signal?.aborted || finalRes.cancelled) return { cancelled: true };
    if (finalRes.code === 0) return { ok: true };

    if (isProxyBlockError(finalRes.stderr)) {
      // If even convergence fetch hits a strict proxy cap, verify full ref/tag parity locally and prune stale origin branches.
      const verifyShow = await runIsolatedGit(dest, ['show-ref'], {
        signal,
        timeoutMs: 60_000,
        skipLfsSmudge,
        maxStdoutBytes: 32 * 1024 * 1024,
      });
      if (signal?.aborted || verifyShow.cancelled) return { cancelled: true };
      if (verifyShow.code === 0) {
        const afterRefs = parseShowRef(verifyShow.stdout);
        let allMatched = true;
        for (const [ref, oid] of remoteHeads.entries()) {
          const localRef = ref.replace(/^refs\/heads\//, 'refs/remotes/origin/');
          if (afterRefs.get(localRef) !== oid) {
            allMatched = false;
            break;
          }
        }
        if (allMatched) {
          for (const [ref, oid] of remoteTags.entries()) {
            if (afterRefs.get(ref) !== oid) {
              allMatched = false;
              break;
            }
          }
        }
        if (allMatched) {
          for (const localRef of afterRefs.keys()) {
            if (localRef.startsWith('refs/remotes/origin/') && localRef !== 'refs/remotes/origin/HEAD') {
              const remoteHead = localRef.replace(/^refs\/remotes\/origin\//, 'refs/heads/');
              if (!remoteHeads.has(remoteHead)) {
                await runIsolatedGit(dest, ['update-ref', '-d', localRef], {
                  signal,
                  timeoutMs: 15_000,
                  skipLfsSmudge,
                });
              }
            }
          }
          return { ok: true };
        }
      }
    }

    const diagStderr = await enrichProxyError(dest, finalArgs, finalRes, signal, {
      authEnv,
      skipLfsSmudge,
      forceHttp11: true,
    });
    return {
      ok: false,
      error: sanitizeGitError(diagStderr, finalRes.code),
      retryable: !isProxyBlockError(diagStderr) && isTransientNetworkFailure(diagStderr, finalRes.code),
    };
  }

  async function finalizeClonedTmpDest(tmpDest, dest, item, signal, { isModel = false } = {}) {
    const verifyHead = await runIsolatedGit(tmpDest, ['rev-parse', '--verify', 'HEAD^{commit}'], {
      signal,
      timeoutMs: 30_000,
      skipLfsSmudge: isModel,
    });
    if (signal?.aborted || verifyHead.cancelled) {
      await rmDirWithWinRetry(tmpDest);
      return { cancelled: true };
    }
    if (verifyHead.code === 0 && !isRepoShallowOrPromisor(tmpDest)) {
      if (isModel) {
        await hydrateModelMetadataLfs(tmpDest, item.url, { signal });
        if (signal?.aborted) {
          await rmDirWithWinRetry(tmpDest);
          return { cancelled: true };
        }
        try {
          writeFileSync(join(tmpDest, '.git', '.adt-lfs-hydrated'), `${verifyHead.stdout.trim()}\n`, 'utf8');
        } catch {
          // non-fatal marker
        }
      }
      await renameWithWinRetry(tmpDest, dest);
      return { ok: true };
    }
    await rmDirWithWinRetry(tmpDest);
    return { ok: false, error: 'invalid_head or shallow clone rejected', retryable: false };
  }

  async function cloneFullBatchedAtomic(
    rootDir,
    tmpDest,
    dest,
    item,
    signal,
    {
      authEnv = {},
      isModel = false,
      maxAttempts = 3,
      forceHttp11 = false,
      retryDelayMs = 2000,
      refBatchSize = 1000,
      onBatchSizeAdjusted = null,
      onProgress = null,
    } = {},
  ) {
    await rmDirWithWinRetry(tmpDest);
    onProgress?.('cloning default branch (--no-tags)…');
    const baseArgs = ['clone', '--progress', '--no-tags', '--no-recurse-submodules', '--single-branch', item.url, tmpDest];
    const baseRes = await runGitWithRetry(rootDir, baseArgs, signal, {
      authEnv,
      skipLfsSmudge: isModel,
      maxAttempts,
      forceHttp11,
      retryDelayMs,
      timeoutMs: 7_200_000,
      onProgress,
    });
    if (signal?.aborted || baseRes.cancelled) {
      await rmDirWithWinRetry(tmpDest);
      return { cancelled: true };
    }
    if (baseRes.code !== 0) {
      await rmDirWithWinRetry(tmpDest);
      const diagStderr = await enrichProxyError(rootDir, baseArgs, baseRes, signal, {
        authEnv,
        skipLfsSmudge: isModel,
        forceHttp11: true,
      });
      await rmDirWithWinRetry(tmpDest);
      return {
        ok: false,
        error: sanitizeGitError(diagStderr, baseRes.code),
        retryable: !isProxyBlockError(diagStderr) && isTransientNetworkFailure(diagStderr, baseRes.code),
      };
    }

    // Restore full multi-branch tracking so end state matches an ordinary `git clone`.
    const cfgRes = await runIsolatedGit(
      tmpDest,
      ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
      { signal, timeoutMs: 15_000, skipLfsSmudge: isModel },
    );
    if (signal?.aborted || cfgRes.cancelled) {
      await rmDirWithWinRetry(tmpDest);
      return { cancelled: true };
    }

    const batchRes = await syncMissingRefsInBatches(tmpDest, signal, {
      authEnv,
      skipLfsSmudge: isModel,
      maxAttempts,
      forceHttp11,
      retryDelayMs,
      initialBatchSize: refBatchSize,
      onBatchSizeAdjusted,
      onProgress,
    });
    if (signal?.aborted || batchRes.cancelled) {
      await rmDirWithWinRetry(tmpDest);
      return { cancelled: true };
    }
    if (!batchRes.ok) {
      await rmDirWithWinRetry(tmpDest);
      return batchRes;
    }

    return finalizeClonedTmpDest(tmpDest, dest, item, signal, { isModel });
  }

  async function cloneFullAtomic(
    rootDir,
    parentDir,
    dest,
    item,
    signal,
    {
      isModel = false,
      maxAttempts = 3,
      forceHttp11 = false,
      retryDelayMs = 2000,
      refBatchSize = 1000,
      hostProxyHints = null,
      onProgress = null,
    } = {},
  ) {
    const authEnv = buildGitAuthEnv(item.url);
    const tmpName = `.tmp-${item.repo}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const tmpDest = join(parentDir, tmpName);
    const hostKey = urlHostKey(item.url);
    const hostHint = hostProxyHints?.get(hostKey);
    const noteBatchSize = (nextSize) => {
      if (!hostProxyHints) return;
      const cur = hostProxyHints.get(hostKey) || { constrained: true, batchSize: refBatchSize };
      hostProxyHints.set(hostKey, { constrained: true, batchSize: Math.min(cur.batchSize, nextSize) });
    };

    if (hostHint?.constrained) {
      return cloneFullBatchedAtomic(rootDir, tmpDest, dest, item, signal, {
        authEnv,
        isModel,
        maxAttempts,
        forceHttp11,
        retryDelayMs,
        refBatchSize: hostHint.batchSize || refBatchSize,
        onBatchSizeAdjusted: noteBatchSize,
        onProgress,
      });
    }

    let lastErr = 'clone failed after retry';
    let lastRetryable = false;
    let useSchannel = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        onProgress?.(`retry ${attempt + 1}/${maxAttempts}…`);
        const delay = retryDelayMs * attempt + Math.floor(Math.random() * Math.min(500, retryDelayMs));
        const okWait = await sleepAbortable(delay, signal);
        if (!okWait) {
          await rmDirWithWinRetry(tmpDest);
          return { cancelled: true };
        }
      }
      await rmDirWithWinRetry(tmpDest);
      const res = await runIsolatedGit(rootDir, ['clone', '--progress', item.url, tmpDest], {
        signal,
        timeoutMs: 7_200_000, // 2h ceiling; stalled transfers caught in 180s by http.lowSpeedTime
        authEnv,
        skipLfsSmudge: isModel,
        forceHttp11: forceHttp11 || attempt > 0,
        useSchannel,
        onProgress,
      });
      if (signal?.aborted || res.cancelled) {
        await rmDirWithWinRetry(tmpDest);
        return { cancelled: true };
      }
      if (res.code === 0) {
        return finalizeClonedTmpDest(tmpDest, dest, item, signal, { isModel });
      }
      await rmDirWithWinRetry(tmpDest);
      if (isProxyBlockError(res.stderr)) {
        hostProxyHints?.set(hostKey, { constrained: true, batchSize: refBatchSize });
        onProgress?.('proxy blocked bulk clone; switching to batched ref sync…');
        return cloneFullBatchedAtomic(rootDir, tmpDest, dest, item, signal, {
          authEnv,
          isModel,
          maxAttempts,
          forceHttp11,
          retryDelayMs,
          refBatchSize,
          onBatchSizeAdjusted: noteBatchSize,
          onProgress,
        });
      }
      lastErr = sanitizeGitError(res.stderr, res.code);
      const certFallback = IS_WIN && !useSchannel && SSL_CERT_ERR_RE.test(res.stderr || '');
      if (certFallback) useSchannel = true;
      lastRetryable = certFallback || isTransientNetworkFailure(res.stderr, res.code);
      if (!lastRetryable || signal?.aborted) {
        return { ok: false, error: lastErr, retryable: lastRetryable };
      }
    }
    return { ok: false, error: lastErr, retryable: lastRetryable };
  }

  async function runGitWithRetry(
    dest,
    args,
    signal,
    {
      authEnv = {},
      skipLfsSmudge = false,
      maxAttempts = 3,
      forceHttp11 = false,
      retryDelayMs = 2000,
      timeoutMs = 1_800_000,
      stdinText = null,
      maxStdoutBytes = 4096,
      onProgress = null,
    } = {},
  ) {
    let last = { code: -1, stdout: '', stderr: '', cancelled: false };
    let useSchannel = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (attempt > 0) {
        onProgress?.(`retry ${attempt + 1}/${maxAttempts}…`);
        const delay = retryDelayMs * attempt + Math.floor(Math.random() * Math.min(500, retryDelayMs));
        const okWait = await sleepAbortable(delay, signal);
        if (!okWait) return { code: -1, stdout: '', stderr: 'cancelled', cancelled: true };
      }
      last = await runIsolatedGit(dest, args, {
        signal,
        timeoutMs,
        authEnv,
        skipLfsSmudge,
        forceHttp11: forceHttp11 || attempt > 0,
        useSchannel,
        stdinText,
        maxStdoutBytes,
        onProgress,
      });
      if (signal?.aborted || last.cancelled) return { ...last, cancelled: true };
      if (last.code === 0) return last;
      const certFallback = IS_WIN && !useSchannel && SSL_CERT_ERR_RE.test(last.stderr || '');
      if (certFallback) {
        useSchannel = true;
        continue;
      }
      // Proxy upload limits require switching to smaller batches immediately rather than repeating the same oversized POST.
      if (isProxyBlockError(last.stderr)) return last;
      if (!isTransientNetworkFailure(last.stderr, last.code)) return last;
    }
    return last;
  }

  async function updateExistingRepo(
    dest,
    item,
    signal,
    {
      isModel = false,
      maxAttempts = 3,
      forceHttp11 = false,
      retryDelayMs = 2000,
      refBatchSize = 1000,
      hostProxyHints = null,
      onProgress = null,
    } = {},
  ) {
    if (signal?.aborted) return { cancelled: true };
    const authEnv = buildGitAuthEnv(item.url);
    const hostKey = urlHostKey(item.url);
    const wasShallow = isRepoShallowOrPromisor(dest);
    const hasShallowFile = existsSync(join(dest, '.git', 'shallow'));
    const noteBatchSize = (nextSize) => {
      if (!hostProxyHints) return;
      const cur = hostProxyHints.get(hostKey) || { constrained: true, batchSize: refBatchSize };
      hostProxyHints.set(hostKey, { constrained: true, batchSize: Math.min(cur.batchSize, nextSize) });
    };

    if (hasShallowFile) {
      // Always pass `--no-tags` during `--unshallow` so tag auto-follow cannot bloat the POST upload-pack body.
      let unshallowArgs = ['fetch', '--progress', '--unshallow', '--no-tags', '--no-recurse-submodules'];
      let unshallow = await runGitWithRetry(dest, unshallowArgs, signal, {
        authEnv,
        skipLfsSmudge: isModel,
        maxAttempts,
        forceHttp11,
        retryDelayMs,
        timeoutMs: 7_200_000,
        onProgress,
      });
      if (signal?.aborted || unshallow.cancelled) return { cancelled: true };

      if (unshallow.code !== 0 && isProxyBlockError(unshallow.stderr)) {
        hostProxyHints?.set(hostKey, { constrained: true, batchSize: refBatchSize });
        const branch = await resolveCurrentOrDefaultBranch(dest, signal, { authEnv, skipLfsSmudge: isModel });
        if (signal?.aborted) return { cancelled: true };
        if (branch) {
          onProgress?.(`proxy blocked unshallow; retrying single branch ${branch} (--no-tags)…`);
          unshallowArgs = [
            'fetch', '--progress', '--unshallow', '--no-tags', '--no-recurse-submodules',
            'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
          ];
          unshallow = await runGitWithRetry(dest, unshallowArgs, signal, {
            authEnv,
            skipLfsSmudge: isModel,
            maxAttempts,
            forceHttp11,
            retryDelayMs,
            timeoutMs: 7_200_000,
            onProgress,
          });
          if (signal?.aborted || unshallow.cancelled) return { cancelled: true };
        }
      }

      if (unshallow.code !== 0) {
        const diagStderr = await enrichProxyError(dest, unshallowArgs, unshallow, signal, {
          authEnv,
          skipLfsSmudge: isModel,
          forceHttp11: true,
        });
        return {
          ok: false,
          error: `unshallow failed: ${sanitizeGitError(diagStderr, unshallow.code)}`,
          retryable: !isProxyBlockError(diagStderr) && isTransientNetworkFailure(diagStderr, unshallow.code),
        };
      }

      // Legacy `--depth` clones default to single-branch tracking; restore full branch tracking now that history is complete.
      await runIsolatedGit(dest, ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], {
        signal,
        timeoutMs: 15_000,
        skipLfsSmudge: isModel,
      });
      if (signal?.aborted) return { cancelled: true };
    }

    const hostHint = hostProxyHints?.get(hostKey);
    if (hostHint?.constrained) {
      const batchRes = await syncMissingRefsInBatches(dest, signal, {
        authEnv,
        skipLfsSmudge: isModel,
        maxAttempts,
        forceHttp11,
        retryDelayMs,
        initialBatchSize: hostHint.batchSize || refBatchSize,
        onBatchSizeAdjusted: noteBatchSize,
        onProgress,
      });
      if (signal?.aborted || batchRes.cancelled) return { cancelled: true };
      if (!batchRes.ok) return batchRes;
    } else {
      const fetchArgs = ['fetch', '--progress', '--all', '--tags', '--force', '--prune', '--no-recurse-submodules'];
      const fetchRes = await runGitWithRetry(dest, fetchArgs, signal, {
        authEnv,
        skipLfsSmudge: isModel,
        maxAttempts,
        forceHttp11,
        retryDelayMs,
        onProgress,
      });
      if (signal?.aborted || fetchRes.cancelled) return { cancelled: true };
      if (fetchRes.code !== 0) {
        if (isProxyBlockError(fetchRes.stderr)) {
          hostProxyHints?.set(hostKey, { constrained: true, batchSize: refBatchSize });
          onProgress?.('proxy blocked bulk fetch; switching to batched ref/tag sync…');
          const batchRes = await syncMissingRefsInBatches(dest, signal, {
            authEnv,
            skipLfsSmudge: isModel,
            maxAttempts,
            forceHttp11,
            retryDelayMs,
            initialBatchSize: refBatchSize,
            onBatchSizeAdjusted: noteBatchSize,
            onProgress,
          });
          if (signal?.aborted || batchRes.cancelled) return { cancelled: true };
          if (!batchRes.ok) return batchRes;
        } else {
          return {
            ok: false,
            error: sanitizeGitError(fetchRes.stderr, fetchRes.code),
            retryable: isTransientNetworkFailure(fetchRes.stderr, fetchRes.code),
          };
        }
      }
    }

    // Fast-path: resolve HEAD and @{u} in one single git invocation; skip status+merge when already up-to-date.
    const headAndUpstream = await runIsolatedGit(dest, ['rev-parse', 'HEAD^{commit}', '@{u}'], {
      signal,
      timeoutMs: 15_000,
      skipLfsSmudge: isModel,
    });
    if (signal?.aborted || headAndUpstream.cancelled) return { cancelled: true };

    let headSha = '';
    let upstreamSha = '';
    if (headAndUpstream.code === 0 && headAndUpstream.stdout) {
      const shas = headAndUpstream.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      headSha = shas[0] || '';
      upstreamSha = shas[1] || '';
    }

    let headChanged = false;
    if (headSha && upstreamSha && headSha !== upstreamSha) {
      const statusOut = await runIsolatedGit(dest, ['status', '--porcelain'], {
        signal,
        timeoutMs: 15_000,
        skipLfsSmudge: isModel,
      });
      if (signal?.aborted || statusOut.cancelled) return { cancelled: true };
      if (statusOut.code === 0 && !statusOut.stdout) {
        const mergeRes = await runIsolatedGit(dest, ['merge', '--ff-only', '@{u}'], {
          signal,
          timeoutMs: 60_000,
          skipLfsSmudge: isModel,
        });
        if (signal?.aborted || mergeRes.cancelled) return { cancelled: true };
        if (mergeRes.code === 0) headChanged = true;
      }
    } else if (!headSha) {
      const verifyHead = await runIsolatedGit(dest, ['rev-parse', '--verify', 'HEAD^{commit}'], {
        signal,
        timeoutMs: 15_000,
        skipLfsSmudge: isModel,
      });
      if (signal?.aborted || verifyHead.cancelled) return { cancelled: true };
      if (verifyHead.code !== 0) {
        return { ok: false, error: 'invalid_head after update', retryable: false };
      }
    }

    if (isRepoShallowOrPromisor(dest)) {
      return { ok: false, error: 'shallow state after update', retryable: false };
    }
    if (isModel) {
      const markerPath = join(dest, '.git', '.adt-lfs-hydrated');
      const activeSha = headChanged ? upstreamSha : headSha;
      let alreadyHydrated = false;
      if (!headChanged && !wasShallow && activeSha && existsSync(markerPath)) {
        try {
          alreadyHydrated = readFileSync(markerPath, 'utf8').trim() === activeSha;
        } catch {
          alreadyHydrated = false;
        }
      }
      if (!alreadyHydrated) {
        if (headChanged || wasShallow || walkAllowedMetadataPointers(dest).length > 0) {
          await hydrateModelMetadataLfs(dest, item.url, { signal });
          if (signal?.aborted) return { cancelled: true };
        }
        if (activeSha) {
          try {
            writeFileSync(markerPath, `${activeSha}\n`, 'utf8');
          } catch {
            // non-fatal marker
          }
        }
      }
    }
    return { ok: true, repaired: wasShallow };
  }

  function start(options = {}) {
    if (state.status === 'running' || state.status === 'cancelling') {
      return { ok: false, code: 409, error: 'A source stack sync job is already running.' };
    }
    const targetDir = expandUserPath(options.targetDir || defaultSuggestedSourceStackDir());
    if (!targetDir) {
      return { ok: false, code: 400, error: 'targetDir is required.' };
    }

    const repoManifest = options.manifestOverride || loadSourceStackManifest();
    const modelsManifest = options.modelsManifestOverride !== undefined
      ? options.modelsManifestOverride
      : options.manifestOverride
        ? { models: [] }
        : loadModelsStackManifest();

    const reposList = Array.isArray(repoManifest?.repos) ? repoManifest.repos : [];
    const modelsList = Array.isArray(modelsManifest?.models) ? modelsManifest.models : [];

    const reposRoot = join(targetDir, 'repos');
    const modelsRoot = join(targetDir, 'models');
    const rawQueue = [
      ...reposList.map((r) => ({
        ...r,
        isModel: false,
        displaySlug: `repos/${r.slug}`,
        parentDir: join(reposRoot, r.org),
        dest: join(reposRoot, r.org, r.repo),
      })),
      ...modelsList.map((m) => ({
        ...m,
        isModel: true,
        displaySlug: `models/${m.relpath || `${m.hub}/${m.slug}`}`,
        parentDir: join(modelsRoot, m.hub, m.org),
        dest: join(modelsRoot, m.hub, m.org, m.repo),
      })),
    ];

    const mode = options.mode === 'failed' || options.mode === 'missing' ? options.mode : 'all';
    let filteredQueue = rawQueue;
    if (mode === 'failed') {
      const requestedSlugs = Array.isArray(options.slugs) && options.slugs.length > 0
        ? options.slugs
        : state.failures.map((f) => f.slug);
      const wantSet = new Set(requestedSlugs.map((s) => String(s)));
      filteredQueue = rawQueue.filter((item) => wantSet.has(item.displaySlug) || wantSet.has(item.slug));
    } else if (mode === 'missing') {
      filteredQueue = rawQueue.filter(
        (item) => !existsSync(join(item.dest, '.git')) || isRepoShallowOrPromisor(item.dest),
      );
    }

    const queue = interleaveQueueByHost(filteredQueue);

    if (queue.length === 0) {
      if (mode === 'failed') {
        return { ok: false, code: 400, error: 'No failed repositories to retry.' };
      }
      if (mode === 'missing') {
        state = {
          ...state,
          status: 'completed',
          mode,
          targetDir,
          total: 0,
          completed: 0,
          cloned: 0,
          updated: 0,
          repaired: 0,
          failed: 0,
          retrying: false,
          currentRepos: [],
          failures: [],
          finishedAt: Date.now(),
          error: null,
        };
        return { ok: true, code: 200, state: getState(), donePromise: Promise.resolve() };
      }
      return { ok: false, code: 400, error: 'Source stack manifest is empty.' };
    }

    const baseConcurrency = resolveSyncConcurrency(null, options.concurrency);
    const concurrency = mode === 'failed' ? Math.min(baseConcurrency, 4) : baseConcurrency;
    const refBatchSize = resolveRefBatchSize(null, options.refBatchSize);
    const retryDelayMs = Number.isFinite(Number(options.retryDelayMs)) ? Math.max(0, Number(options.retryDelayMs)) : 2000;
    const hostProxyHints = new Map();

    try {
      mkdirSync(targetDir, { recursive: true });
      if (reposList.length > 0) mkdirSync(reposRoot, { recursive: true });
      if (modelsList.length > 0) mkdirSync(modelsRoot, { recursive: true });
      sweepStaleTempDirs(targetDir);
    } catch (err) {
      return { ok: false, code: 400, error: `Cannot create target directory: ${String(err.message || err)}` };
    }

    activeController = new AbortController();
    const { signal } = activeController;

    state = {
      status: 'running',
      mode,
      targetDir,
      total: queue.length,
      totalRepos: queue.filter((i) => !i.isModel).length,
      totalModels: queue.filter((i) => i.isModel).length,
      completed: 0,
      cloned: 0,
      updated: 0,
      repaired: 0,
      failed: 0,
      retrying: false,
      retryTotal: 0,
      retryCompleted: 0,
      currentRepos: [],
      repoProgress: {},
      failures: [],
      finishedAt: null,
      error: null,
    };

    const retryQueue = [];

    async function syncOneItem(item, { maxAttempts, forceHttp11 }) {
      const onProgress = (line) => {
        state.repoProgress[item.displaySlug] = line;
      };
      mkdirSync(item.parentDir, { recursive: true });
      const hasGit = existsSync(join(item.dest, '.git'));
      if (hasGit) {
        const res = await updateExistingRepo(item.dest, item, signal, {
          isModel: item.isModel,
          maxAttempts,
          forceHttp11,
          retryDelayMs,
          refBatchSize,
          hostProxyHints,
          onProgress,
        });
        return { kind: 'update', ...res };
      }
      if (existsSync(item.dest)) {
        const entries = readdirSync(item.dest);
        if (entries.length === 0) {
          rmSync(item.dest, { recursive: true, force: true });
        } else {
          return { kind: 'clone', ok: false, error: 'non-git directory already exists', retryable: false };
        }
      }
      const res = await cloneFullAtomic(targetDir, item.parentDir, item.dest, item, signal, {
        isModel: item.isModel,
        maxAttempts,
        forceHttp11,
        retryDelayMs,
        refBatchSize,
        hostProxyHints,
        onProgress,
      });
      return { kind: 'clone', ...res };
    }

    let nextIdx = 0;

    async function mainWorker() {
      while (!signal.aborted) {
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= queue.length) break;
        const item = queue[idx];
        state.currentRepos.push(item.displaySlug);
        try {
          const res = await syncOneItem(item, { maxAttempts: 3, forceHttp11: mode === 'failed' });
          if (res.cancelled) break;
          if (res.ok) {
            if (res.kind === 'clone') state.cloned += 1;
            else if (res.repaired) state.repaired += 1;
            else state.updated += 1;
          } else {
            state.failed += 1;
            state.failures.push({ slug: item.displaySlug, error: res.error });
            if (res.retryable) retryQueue.push(item);
          }
          state.completed += 1;
        } finally {
          delete state.repoProgress[item.displaySlug];
          const pos = state.currentRepos.indexOf(item.displaySlug);
          if (pos >= 0) state.currentRepos.splice(pos, 1);
        }
      }
    }

    async function runRetrySweep() {
      if (signal.aborted || retryQueue.length === 0) return;
      state.retrying = true;
      state.retryTotal = retryQueue.length;
      state.retryCompleted = 0;
      let rIdx = 0;
      const sweepConcurrency = Math.min(3, retryQueue.length);

      async function retryWorker() {
        while (!signal.aborted) {
          const idx = rIdx;
          rIdx += 1;
          if (idx >= retryQueue.length) break;
          const item = retryQueue[idx];
          state.currentRepos.push(item.displaySlug);
          try {
            const res = await syncOneItem(item, { maxAttempts: 2, forceHttp11: true });
            if (res.cancelled) break;
            if (res.ok) {
              const fPos = state.failures.findIndex((f) => f.slug === item.displaySlug);
              if (fPos >= 0) state.failures.splice(fPos, 1);
              state.failed = Math.max(0, state.failed - 1);
              if (res.kind === 'clone') state.cloned += 1;
              else if (res.repaired) state.repaired += 1;
              else state.updated += 1;
            } else {
              const existing = state.failures.find((f) => f.slug === item.displaySlug);
              if (existing) existing.error = res.error;
            }
            state.retryCompleted += 1;
          } finally {
            delete state.repoProgress[item.displaySlug];
            const pos = state.currentRepos.indexOf(item.displaySlug);
            if (pos >= 0) state.currentRepos.splice(pos, 1);
          }
        }
      }

      await Promise.all(Array.from({ length: sweepConcurrency }, () => retryWorker()));
      state.retrying = false;
    }

    const donePromise = Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, queue.length)) }, () => mainWorker()),
    )
      .then(() => runRetrySweep())
      .then(() => {
        state.retrying = false;
        state.currentRepos = [];
        state.repoProgress = {};
        state.finishedAt = Date.now();
        if (signal.aborted) {
          state.status = 'cancelled';
        } else if (state.failed > 0 && state.cloned === 0 && state.updated === 0 && state.repaired === 0) {
          state.status = 'failed';
          state.error = `All ${state.failed} repositories failed to sync.`;
        } else {
          state.status = 'completed';
        }
      })
      .catch((err) => {
        state.retrying = false;
        state.currentRepos = [];
        state.repoProgress = {};
        state.finishedAt = Date.now();
        state.status = 'failed';
        state.error = String(err?.message || err);
      })
      .finally(() => {
        activeController = null;
      });

    return { ok: true, code: 202, state: getState(), donePromise };
  }

  return { getState, start, cancel };
}

export async function apply(ctx, rawConfig = {}) {
  const syncManager = createSourceStackSyncManager();
  ctx.effect?.(() => () => syncManager.cancel(), 'ascend-source-stack: sync manager');

  const initialPrefs = readToolkitPrefs(ctx).sourceStack;
  const sourcePrefs = initialPrefs && typeof initialPrefs === 'object' ? { ...initialPrefs } : {};

  const getConfiguredDirRaw = () => (
    Object.hasOwn(sourcePrefs, 'sourceStackDir')
      ? String(sourcePrefs.sourceStackDir || '')
      : readVolatileString(rawConfig?.sourceStackDir)
  );
  const getConfiguredConcurrency = () => (
    Object.hasOwn(sourcePrefs, 'syncConcurrency')
      ? resolveSyncConcurrency(null, sourcePrefs.syncConcurrency)
      : resolveSyncConcurrency(rawConfig)
  );
  const getConfiguredRefBatchSize = () => (
    Object.hasOwn(sourcePrefs, 'refBatchSize')
      ? resolveRefBatchSize(null, sourcePrefs.refBatchSize)
      : resolveRefBatchSize(rawConfig)
  );
  const getEffectiveDir = () => {
    const configured = getConfiguredDirRaw().trim();
    if (configured) return expandUserPath(configured);
    if (Object.hasOwn(sourcePrefs, 'sourceStackDir')) return '';
    return expandUserPath(process.env.ASCEND_SOURCE_STACK_DIR || '');
  };

  ctx.inject?.(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });

  const onLocalMachine = (context) => {
    const agent = context?.agent;
    if (agent === undefined) return true;
    const toolExecHosts = ctx.get?.('toolExecHosts');
    if (toolExecHosts && toolExecHosts.allowHostSwitch !== false) return true;
    const workingDirSvc = ctx.get?.('workingDirectory');
    return workingDirSvc?.host?.(agent.session) === undefined;
  };

  const attachSandbox = (sandboxProxy) =>
    attachServiceHook(sandboxProxy, 'confine', async function wrapConfine(next, argv, policy, signal) {
      const confined = await next(argv, policy, signal);
      if (!confined || !Array.isArray(confined.argv)) return confined;
      const dir = getEffectiveDir();
      if (!dir) return confined;
      const patched = preserveTmpHostedToolDirs(confined.argv, policy, [dir]);
      return patched === confined.argv ? confined : { ...confined, argv: patched };
    });

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sandbox'], (child) => {
      const detach = attachSandbox(child.sandbox);
      child.effect(() => detach, 'ascend-source-stack: sandbox');
    });

    ctx.inject(['shellEnv'], (child) => {
      const unregister = child.shellEnv.register({
        name: 'ascend-source-stack',
        variables: {
          DSH_ASCEND_SOURCE_STACK_DIR: {
            description: 'Read-only full-stack parent directory (repos/ and models/).',
          },
          DSH_ASCEND_REPOS_DIR: {
            description: 'Read-only source repositories directory (<root>/repos).',
          },
          DSH_ASCEND_MODELS_DIR: {
            description: 'Read-only model metadata repositories directory (<root>/models).',
          },
        },
        resolve() {
          const dir = getEffectiveDir();
          const info = inspectSourceStackDir(dir);
          if (!info.exists || !info.isDirectory) return {};
          const env = { DSH_ASCEND_SOURCE_STACK_DIR: info.path };
          if (info.layout === 'direct' || existsSync(info.reposRoot)) {
            env.DSH_ASCEND_REPOS_DIR = info.layout === 'direct' ? info.path : info.reposRoot;
          }
          if (info.totalModels > 0 || existsSync(info.modelsRoot)) {
            env.DSH_ASCEND_MODELS_DIR = info.modelsRoot;
          }
          return env;
        },
      });
      child.effect(() => unregister, 'ascend-source-stack: shellEnv');
    });

    ctx.inject(['systemPrompt'], (spCtx) => {
      if (!spCtx.systemPrompt || typeof spCtx.systemPrompt.section !== 'function') return;
      spCtx.effect(
        () =>
          spCtx.systemPrompt.section({
            name: 'ascend-debug-toolkit:source-stack',
            order: 520,
            interpolate: false,
            text: (context) => (onLocalMachine(context) ? formatSourceStackPrompt(rawConfig, getEffectiveDir()) : ''),
            retirement: 'The full-stack source tree path is no longer active.',
          }),
        'ascend-source-stack: systemPrompt',
      );
    });

    ctx.inject(['webServer'], (webCtx) => {
      if (!webCtx.webServer || typeof webCtx.webServer.register !== 'function') return;
      const API_PREFIX = '/ascend-debug-toolkit';
      let cachedInspect = { dir: '', ts: 0, value: null, syncFinishedAt: null };
      webCtx.effect(
        () =>
          webCtx.webServer.register({
            kind: 'prefix',
            auth: 'required',
            path: API_PREFIX,
            handler: async (req, res, peer) => {
              if (peer?.principal?.kind !== 'owner') {
                sendJson(res, 403, { error: 'Owner access required' });
                return;
              }
              const parsedUrl = new URL(String(req.url || '/'), 'http://localhost');
              const subPath = parsedUrl.pathname
                .slice(API_PREFIX.length)
                .replace(/^\/+/, '')
                .replace(/\/+$/, '');

              if (req.method === 'GET' && subPath === 'status') {
                const queryDir = parsedUrl.searchParams.get('dir');
                const effectiveDir = queryDir !== null && queryDir !== '' ? queryDir : getEffectiveDir();
                const repoManifest = loadSourceStackManifest();
                const modelsManifest = loadModelsStackManifest();
                const syncState = syncManager.getState();
                const syncActive = syncState.status === 'running' || syncState.status === 'cancelling';
                const now = Date.now();
                const cacheHit = cachedInspect.value
                  && cachedInspect.dir === effectiveDir
                  && cachedInspect.syncFinishedAt === syncState.finishedAt
                  && (syncActive ? now - cachedInspect.ts < 5000 : now - cachedInspect.ts < 1000);
                const sourceStack = cacheHit ? cachedInspect.value : inspectSourceStackDir(effectiveDir);
                const missingCount = cacheHit
                  ? cachedInspect.missingCount
                  : countMissingManifestItems(effectiveDir, repoManifest, modelsManifest);
                if (!cacheHit) {
                  cachedInspect = {
                    dir: effectiveDir,
                    ts: now,
                    value: sourceStack,
                    missingCount,
                    syncFinishedAt: syncState.finishedAt,
                  };
                }
                const rawConfiguredDir = getConfiguredDirRaw();
                sendJson(res, 200, {
                  configuredDir: rawConfiguredDir,
                  resolvedConfiguredDir: expandUserPath(rawConfiguredDir),
                  syncConcurrency: getConfiguredConcurrency(),
                  refBatchSize: getConfiguredRefBatchSize(),
                  envDir: process.env.ASCEND_SOURCE_STACK_DIR || '',
                  suggestedDir: defaultSuggestedSourceStackDir(),
                  manifestTotal: repoManifest.totalRepos || (repoManifest.repos?.length ?? 0),
                  modelsManifestTotal: modelsManifest.totalModels || (modelsManifest.models?.length ?? 0),
                  missingCount,
                  sourceStack,
                  sync: syncState,
                });
                return;
              }

              if (req.method === 'POST' && subPath === 'config') {
                let body;
                try {
                  body = await readJsonBody(req);
                } catch (err) {
                  sendJson(res, 400, { error: `Invalid JSON body: ${String(err.message || err)}` });
                  return;
                }
                const patch = {};
                if (Object.hasOwn(body, 'sourceStackDir')) {
                  if (typeof body.sourceStackDir !== 'string') {
                    sendJson(res, 400, { error: 'sourceStackDir must be a string' });
                    return;
                  }
                  patch.sourceStackDir = body.sourceStackDir.trim();
                }
                if (Object.hasOwn(body, 'syncConcurrency')) {
                  const n = Number(body.syncConcurrency);
                  if (!Number.isFinite(n) || n < 1 || n > 64) {
                    sendJson(res, 400, { error: 'syncConcurrency must be a number between 1 and 64' });
                    return;
                  }
                  patch.syncConcurrency = Math.floor(n);
                }
                if (Object.hasOwn(body, 'refBatchSize')) {
                  const n = Number(body.refBatchSize);
                  if (!Number.isFinite(n) || n < 1 || n > 5000) {
                    sendJson(res, 400, { error: 'refBatchSize must be a number between 1 and 5000' });
                    return;
                  }
                  patch.refBatchSize = Math.floor(n);
                }
                if (Object.keys(patch).length > 0) {
                  Object.assign(sourcePrefs, patchToolkitPrefs(ctx, 'sourceStack', patch));
                  if (Object.hasOwn(patch, 'sourceStackDir')) {
                    cachedInspect = { dir: '', ts: 0, value: null, syncFinishedAt: null };
                  }
                }
                const rawConfiguredDir = getConfiguredDirRaw();
                sendJson(res, 200, {
                  ok: true,
                  configuredDir: rawConfiguredDir,
                  resolvedConfiguredDir: expandUserPath(rawConfiguredDir),
                  syncConcurrency: getConfiguredConcurrency(),
                  refBatchSize: getConfiguredRefBatchSize(),
                });
                return;
              }

              if (req.method === 'POST' && subPath === 'sync/start') {
                let body;
                try {
                  body = await readJsonBody(req);
                } catch (err) {
                  sendJson(res, 400, { error: `Invalid JSON body: ${String(err.message || err)}` });
                  return;
                }
                const started = syncManager.start({
                  targetDir: body.targetDir || getEffectiveDir(),
                  concurrency: resolveSyncConcurrency(null, body.concurrency ?? getConfiguredConcurrency()),
                  refBatchSize: resolveRefBatchSize(null, body.refBatchSize ?? getConfiguredRefBatchSize()),
                  mode: body.mode,
                  slugs: Array.isArray(body.slugs) ? body.slugs : undefined,
                });
                sendJson(res, started.code || (started.ok ? 202 : 400), {
                  ok: started.ok,
                  error: started.error || null,
                  sync: syncManager.getState(),
                });
                return;
              }

              if (req.method === 'POST' && subPath === 'sync/cancel') {
                const cancelled = syncManager.cancel();
                sendJson(res, 200, { ...cancelled, sync: syncManager.getState() });
                return;
              }

              sendJson(res, 404, { error: `Unknown endpoint: ${subPath}` });
            },
          }),
        'ascend-source-stack: web api',
      );
    });
  } else {
    const detachSandbox = ctx.sandbox ? attachSandbox(ctx.sandbox) : () => {};
    let offSp = () => {};
    if (ctx.systemPrompt && typeof ctx.systemPrompt.section === 'function') {
      offSp = ctx.systemPrompt.section({
        name: 'ascend-debug-toolkit:source-stack',
        order: 520,
        interpolate: false,
        text: (context) => (onLocalMachine(context) ? formatSourceStackPrompt(rawConfig, getEffectiveDir()) : ''),
        retirement: 'The full-stack source tree path is no longer active.',
      });
    }
    ctx.effect?.(() => {
      detachSandbox();
      offSp?.();
    });
  }

  ctx.provide?.('ascendSourceStack', {
    getDir: () => getEffectiveDir(),
    getPrompt: () => formatSourceStackPrompt(rawConfig, getEffectiveDir()),
    inspect: (dir) => inspectSourceStackDir(dir ?? getEffectiveDir()),
    syncManager,
  });
}
