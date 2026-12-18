/**
 * Tool: Domain-Agnostic Hybrid JIT Environment Hints (`ascend-jit-hint`).
 *
 * Hybrid 1-shot domain-agnostic JIT steering parameters and rules:
 *   - `mode: 'hybrid'`:
 *       * `post-hint` for `structured_data` (>=200 KB structured files / >=4 listed files / stdlib csv/json)
 *       * 1-shot `pre-steer` for `sqlite_db` and `large_log_tree` (>=50 files, `serialSearchTrigger = 3`)
 *   - Logs trigger events to `$DSH_HOME/jit-hint-events.jsonl`
 *   - Strictly excludes `/workspace/repos`, active Source Stack directories, and `.git` repos
 *   - PTC-aware (`additionalContexts` on nested sub-tool calls)
 *   - Multi-session isolation + cross-platform Linux / macOS / Windows DSH App (`bash` & `pwsh`)
 */

import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import {
  IS_WIN,
  expandUserPath,
  findExecutableOnHost,
  findRealPythonOnHost,
  isSameOrUnderPath,
  patchToolkitPrefs,
  readJsonBody,
  readToolkitPrefs,
  sendJson,
} from './_shared.mjs';

let Schema = null;
try {
  ({ default: Schema } = await import('@deepseek-ai/schemastery'));
} catch {
  // Outside DSH config-schema host (e.g., symlinked local install or standalone Node)
}

export const name = 'jit-hint';
export const inject = ['tools'];

export const Config = Schema
  ? Schema.object({
      sqliteDbSteer: Schema.boolean().default(true).volatile(),
      structuredDataHint: Schema.boolean().default(true).volatile(),
      largeLogTreeSteer: Schema.boolean().default(true).volatile(),
    })
  : undefined;

function readVolatileBool(val, fallback = true) {
  if (val && typeof val === 'object' && typeof val.get === 'function') {
    const inner = val.get();
    return typeof inner === 'boolean' ? inner : fallback;
  }
  return typeof val === 'boolean' ? val : fallback;
}

const MAX_TRACKED_SESSIONS = 256;
const LARGE_FILE_BYTES = 200 * 1024;
const LARGE_DIR_THRESHOLD = 50;
const SERIAL_SEARCH_TRIGGER = 3;

function logEvent(dshHome, rec) {
  try {
    const home = dshHome || process.env.DSH_HOME || tmpdir();
    mkdirSync(home, { recursive: true });
    appendFileSync(join(home, 'jit-hint-events.jsonl'), JSON.stringify({ ts: Date.now(), ...rec }) + '\n');
  } catch {
    // non-fatal telemetry
  }
}

/** Lightweight rule-local runtime check (invalidates dynamically as auto-provisioning completes). */
function createLocalRuntimeChecker(ctx) {
  let cachedKey = '';
  let cached = null;

  return () => {
    const extra = ctx.get?.('ascendSilentRuntime')?.getRuntimePaths?.()
      || ctx.get?.('ascendAnalysisEnv')?.getRuntimePaths?.()
      || { binDirs: [], pythonPaths: [], provisioned: false };
    const sqlite3Path = findExecutableOnHost('sqlite3', extra.binDirs);
    const python3Path = findRealPythonOnHost(extra.binDirs);
    const key = JSON.stringify([sqlite3Path || '', python3Path || '', extra.pythonPaths, Boolean(extra.provisioned)]);
    if (cached && key === cachedKey) return cached;

    let numpy = false;
    let pandas = false;
    if (python3Path) {
      const env = { ...process.env };
      if (extra.pythonPaths.length > 0) {
        env.PYTHONPATH = env.PYTHONPATH
          ? `${extra.pythonPaths.join(delimiter)}${delimiter}${env.PYTHONPATH}`
          : extra.pythonPaths.join(delimiter);
      }
      const res = spawnSync(
        python3Path,
        ['-c', 'import importlib.util as u; print(int(bool(u.find_spec("numpy"))), int(bool(u.find_spec("pandas"))))'],
        { encoding: 'utf8', env, timeout: 4000 },
      );
      if (res.status === 0 && res.stdout) {
        const parts = res.stdout.trim().split(/\s+/);
        numpy = parts[0] === '1';
        pandas = parts[1] === '1';
      }
    }

    cachedKey = key;
    cached = { sqlite3: Boolean(sqlite3Path), python3: Boolean(python3Path), numpy, pandas };
    return cached;
  };
}

/** Fast capped recursive file counter (aborts immediately once count >= limit). */
export function countFilesCapped(dirPath, limit) {
  let count = 0;
  const stack = [dirPath];
  while (stack.length > 0 && count < limit) {
    const cur = stack.pop();
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
      if (ent.isDirectory()) {
        stack.push(join(cur, ent.name));
      } else if (ent.isFile()) {
        count += 1;
        if (count >= limit) return count;
      }
    }
  }
  return count;
}

/** Extract candidate POSIX and Windows paths mentioned in bash/pwsh/read/grep/glob arguments. */
export function extractPaths(exec) {
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  const found = [];
  if (typeof args.path === 'string' && args.path) found.push(args.path);
  if (typeof args.file_path === 'string' && args.file_path) found.push(args.file_path);
  if (typeof args.workdir === 'string' && args.workdir) found.push(args.workdir);
  if (typeof args.command === 'string') {
    const m = args.command.match(/(?:[A-Za-z]:[\\/][\w.\\/@+-]+|\/[\w./@+-]+|\b[\w.-]+[\\/](?:[\w.\\/@+-]+)?)/g);
    if (m) found.push(...m.slice(0, 12));
  }
  if (found.length === 0 && (exec.name === 'grep' || exec.name === 'glob')) {
    found.push('.');
  }
  return found;
}

function getCommandStr(exec) {
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  return typeof args.command === 'string' ? args.command : '';
}

function getResultText(result) {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

function resolveAgainstWorkdir(rawPath, exec, sessionWorkdir = '') {
  const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {};
  const base = (typeof args.workdir === 'string' && args.workdir) || sessionWorkdir || process.cwd();
  return resolve(base, rawPath);
}

/** True only for actual file-content reading/searching commands (NOT find/du/ls/Get-ChildItem listings). */
export function isContentSearchCmd(cmd) {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  for (const pipe of trimmed.split(/\s*(?:&&|\|\||;|\n)\s*/)) {
    const firstStage = pipe.split('|')[0].trim();
    if (/^(?:(?:cd|Set-Location)\s+\S+\s*(?:&&|;)\s*)?(?:find|du|ls|wc|stat|file|tree|dir|Get-ChildItem|gci)\b/i.test(firstStage)) {
      continue;
    }
    if (/(?:^|\s)(?:rg(?:\.exe)?|grep|egrep|fgrep|sed|awk|cat|Select-String|sls|Get-Content|gc)\b/i.test(firstStage)) {
      return true;
    }
  }
  return false;
}

export function isInsideGitRepo(startPath) {
  try {
    let cur = startPath;
    if (existsSync(cur) && statSync(cur).isFile()) cur = dirname(cur);
    for (let i = 0; i < 10; i++) {
      if (!cur || cur === '/' || cur === '/workspace') break;
      if (existsSync(join(cur, '.git'))) return true;
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  } catch {
    // ignore
  }
  return false;
}

function isRepoPath(rawPath, exec, sourceStackDir, sessionWorkdir = '') {
  const rp = resolveAgainstWorkdir(rawPath, exec, sessionWorkdir);
  if (isSameOrUnderPath(rp, '/workspace/repos') || isSameOrUnderPath(rp, sourceStackDir)) return true;
  return isInsideGitRepo(rp);
}

function detectStructuredDataTrigger(cmd, paths, resText, exec, toolName, sourceStackDir, sessionWorkdir = '') {
  if (/\b(?:pandas|numpy)\b/.test(cmd)) return false;
  if (paths.length > 0 && paths.every((p) => isRepoPath(p, exec, sourceStackDir, sessionWorkdir))) return false;
  if (/^\s*(?:cd|Set-Location)\s+(?:\/workspace\/)?repos\b/i.test(cmd)) return false;

  for (const p of paths) {
    if (isRepoPath(p, exec, sourceStackDir, sessionWorkdir)) continue;
    try {
      const rp = resolveAgainstWorkdir(p, exec, sessionWorkdir);
      if (existsSync(rp)) {
        const st = statSync(rp);
        if (st.isFile() && /\.(?:csv|tsv|jsonl|json|npz)$/i.test(rp) && st.size >= LARGE_FILE_BYTES) {
          return true;
        }
      }
    } catch {
      // ignore
    }
  }
  if (toolName === 'read' || toolName === 'grep') return false;
  if (toolName === 'glob') {
    const uniqueFiles = new Set(resText.slice(0, 12000).match(/[\w.\\/-]+\.(?:csv|tsv|jsonl|json|npz)\b/gi) || []);
    return uniqueFiles.size >= 4;
  }
  if (/\bpython3?\b/i.test(cmd) && /\b(?:csv|json)\b/.test(cmd) && /\.(?:csv|tsv|jsonl|json)\b/i.test(cmd)) {
    return true;
  }
  const firstChain = cmd.split(/\s*(?:&&|\|\||;|\n)\s*/).find((s) => !/^\s*(?:cd|Set-Location)\s+/i.test(s)) || '';
  if (/^\s*(?:find|ls|tree|dir|Get-ChildItem|gci)\b/i.test(firstChain) && !/(?:&&|;)\s*(?:sed|cat|grep|head|tail|Get-Content|Select-String)\b/i.test(cmd)) {
    const uniqueFiles = new Set(resText.slice(0, 12000).match(/[\w.\\/-]+\.(?:csv|tsv|jsonl|json|npz)\b/gi) || []);
    return uniqueFiles.size >= 4;
  }
  return false;
}

function detectSqliteTrigger(cmd, paths, resText) {
  if (/\bsqlite3(?:\.exe)?\b/i.test(cmd) && !/\bpython3?\b/i.test(cmd)) return false;
  if (/\bpandas\b/.test(cmd) && /\bread_sql\b/.test(cmd)) return false;
  const strippedCmd = cmd.replace(/--exclude(?:=|\s+)(?:'[^']*'|"[^"]*"|\S+)/g, '');
  const combined = `${strippedCmd}\n${paths.join(' ')}\n${resText.slice(0, 8000)}`;
  return /\.(?:db|sqlite|sqlite3)\b/i.test(combined);
}

function findLargeNonRepoDir(paths, exec, sourceStackDir, sessionWorkdir = '') {
  const normWorkdir = sessionWorkdir ? resolve(sessionWorkdir) : '';
  for (const raw of paths) {
    try {
      let p = resolveAgainstWorkdir(raw, exec, sessionWorkdir);
      if (isSameOrUnderPath(p, '/workspace/repos') || isSameOrUnderPath(p, sourceStackDir) || isInsideGitRepo(p)) continue;
      if (!existsSync(p)) continue;
      const st = statSync(p);
      const isFileTarget = st.isFile();
      if (isFileTarget) p = dirname(p);
      // For an explicitly targeted directory, inspect that directory itself without climbing into
      // unrelated sibling trees at the workspace root; for individual file reads/greps, allow up
      // to one parent hop (e.g. `logs/rank0/plog_0.log` -> `logs/`) without crossing workspace root.
      const maxHops = isFileTarget ? 2 : 1;
      let checkDir = p;
      for (let up = 0; up < maxHops; up++) {
        const parent = dirname(checkDir);
        if (checkDir === parent || checkDir === '/workspace') break;
        if (up > 0 && normWorkdir && checkDir === normWorkdir) break;
        if (isSameOrUnderPath(checkDir, '/workspace/repos') || isSameOrUnderPath(checkDir, sourceStackDir) || isInsideGitRepo(checkDir)) break;
        if (countFilesCapped(checkDir, LARGE_DIR_THRESHOLD) >= LARGE_DIR_THRESHOLD) {
          return checkDir;
        }
        checkDir = parent;
      }
    } catch {
      // ignore
    }
  }
  return null;
}

export function formatHintText(rule, phase, runtime, persistentTmp) {
  const pyBin = IS_WIN ? '`python`' : '`python3`';
  const pyLibs = [runtime?.numpy ? '`numpy`' : null, runtime?.pandas ? '`pandas`' : null].filter(Boolean);
  const pyDesc = pyLibs.length > 0 ? `${pyBin} with ${pyLibs.join(' & ')}` : pyBin;
  const scratchRef = IS_WIN ? '`%TEMP%`' : '`/tmp`';
  const tmpNote = persistentTmp ? ` (${scratchRef} persists across commands for reusable analysis scripts)` : '';

  if (rule === 'structured_data') {
    if (!runtime?.python3) return null;
    return `[env-hint] ${pyDesc} is available in this environment${tmpNote}.`;
  }

  if (rule === 'sqlite_db') {
    if (!runtime?.sqlite3) return null;
    const pySuffix = runtime?.python3 ? ` (alongside ${pyDesc} & \`sqlite3\`)` : '';
    if (phase === 'pre') {
      return `[tool-lint] \`sqlite3\` CLI is installed in PATH${pySuffix}. For read-only DBs use \`sqlite3 -readonly <db>\`. Immediately re-issue your tool call — no lengthy re-analysis needed.`;
    }
    return `[env-hint] \`sqlite3\` CLI is installed in PATH${pySuffix}; for read-only DBs, \`sqlite3 -readonly <db>\` or URI \`?mode=ro&immutable=1\` works directly.`;
  }

  if (rule === 'large_log_tree') {
    if (!runtime?.python3) return null;
    return `[tool-lint] Multiple individual \`grep\`/\`sed\` calls detected on a large multi-file directory (>=${LARGE_DIR_THRESHOLD} files). ${pyDesc}${tmpNote} is available to index/aggregate all files chronologically in one pass (preventing missed entries). Immediately issue your next tool call — no lengthy re-analysis needed.`;
  }

  return null;
}

function isTargetTool(toolName) {
  return toolName === 'bash' || toolName === 'pwsh' || toolName === 'read' || toolName === 'grep' || toolName === 'glob';
}

export async function apply(ctx, rawConfig = {}) {
  let createUserMessage;
  try {
    const llmMod = await import('@deepseek-ai/dsh-llm');
    createUserMessage = llmMod.createUserMessage;
  } catch {
    createUserMessage = (msg) => ({ role: 'user', ...msg });
  }

  const cfg = rawConfig || {};
  const initialJitPrefs = readToolkitPrefs(ctx).jitHint;
  const jitPrefs = initialJitPrefs && typeof initialJitPrefs === 'object' ? { ...initialJitPrefs } : {};
  const JIT_RULE_KEYS = ['sqliteDbSteer', 'structuredDataHint', 'largeLogTreeSteer'];
  const isRuleEnabled = (key) => (
    Object.hasOwn(jitPrefs, key) && typeof jitPrefs[key] === 'boolean'
      ? jitPrefs[key]
      : readVolatileBool(cfg[key], true)
  );
  const getRulesSnapshot = () => ({
    sqliteDbSteer: isRuleEnabled('sqliteDbSteer'),
    structuredDataHint: isRuleEnabled('structuredDataHint'),
    largeLogTreeSteer: isRuleEnabled('largeLogTreeSteer'),
  });

  ctx.inject?.(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber));
  });

  ctx.inject?.(['webServer'], (webCtx) => {
    if (!webCtx.webServer || typeof webCtx.webServer.register !== 'function') return;
    const API_PREFIX = '/ascend-debug-toolkit-jit';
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

            if (req.method === 'GET' && subPath === 'config') {
              sendJson(res, 200, { ok: true, rules: getRulesSnapshot() });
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
              for (const k of JIT_RULE_KEYS) {
                if (Object.hasOwn(body, k)) {
                  if (typeof body[k] !== 'boolean') {
                    sendJson(res, 400, { error: `${k} must be a boolean` });
                    return;
                  }
                  patch[k] = body[k];
                }
              }
              if (Object.keys(patch).length > 0) {
                Object.assign(jitPrefs, patchToolkitPrefs(ctx, 'jitHint', patch));
              }
              sendJson(res, 200, { ok: true, rules: getRulesSnapshot() });
              return;
            }

            sendJson(res, 404, { error: `Unknown endpoint: ${subPath}` });
          },
        }),
      'ascend-jit-hint: web api',
    );
  });

  const getDshHome = () => ctx.get?.('shellEnv')?.dshHome || process.env.DSH_HOME || '';
  const getRuntime = createLocalRuntimeChecker(ctx);
  const hasPersistentTmp = () => Boolean(
    ctx.get?.('ascendPersistentTmp')?.hasPersistentTmp?.()
    || ctx.get?.('ascendAnalysisEnv')?.hasPersistentTmp?.(),
  );
  const getSourceStackDir = () => {
    const fromSvc = ctx.get?.('ascendSourceStack')?.getDir?.();
    if (fromSvc) return fromSvc;
    return expandUserPath(process.env.ASCEND_SOURCE_STACK_DIR || '');
  };

  /** @type {Map<string, { fired: Set<string>, stepCounter: number, largeDirSearchCount: number, usedPythonOnLargeDir: boolean }>} */
  const sessions = new Map();

  function getSessionState(exec) {
    const sid = exec?.agent?.session?.header?.id || exec?.agent?.id || '__default__';
    let st = sessions.get(sid);
    if (!st) {
      if (sessions.size >= MAX_TRACKED_SESSIONS) {
        const oldest = sessions.keys().next().value;
        if (oldest !== undefined) sessions.delete(oldest);
      }
      st = { fired: new Set(), stepCounter: 0, largeDirSearchCount: 0, usedPythonOnLargeDir: false };
      sessions.set(sid, st);
    }
    return { sid, st };
  }

  async function resolveSessionWorkdir(exec) {
    try {
      const wdSvc = ctx.get?.('workingDirectory');
      if (exec?.agent && typeof wdSvc?.ensure === 'function') {
        return await wdSvc.ensure(exec.agent, exec.signal);
      }
    } catch {
      // ignore
    }
    return '';
  }

  const offPre = ctx.on('tools/pre-execute', async (exec, next) => {
    const toolName = exec.name;
    if (!isTargetTool(toolName)) return next();

    const { sid, st } = getSessionState(exec);
    st.stepCounter += 1;
    const cmd = getCommandStr(exec);
    const paths = extractPaths(exec);
    const sourceStackDir = getSourceStackDir();
    const sessionWorkdir = await resolveSessionWorkdir(exec);
    const isContentSearch = toolName === 'grep' || isContentSearchCmd(cmd);
    const largeDir = findLargeNonRepoDir(paths, exec, sourceStackDir, sessionWorkdir);
    if (largeDir) {
      if (/\bpython3?\b/i.test(cmd)) {
        st.usedPythonOnLargeDir = true;
      } else if (isContentSearch) {
        st.largeDirSearchCount += 1;
      }
    }

    let triggerRule = null;
    if (
      isRuleEnabled('sqliteDbSteer')
      && !st.fired.has('sqlite_db')
      && detectSqliteTrigger(cmd, paths, '')
      && (toolName === 'read' || toolName === 'grep' || /\bimport sqlite3\b/.test(cmd) || /\b(?:cat|rg(?:\.exe)?|grep|egrep|fgrep|strings|Get-Content|Select-String)\b/i.test(cmd))
    ) {
      triggerRule = 'sqlite_db';
    } else if (
      isRuleEnabled('largeLogTreeSteer')
      && !st.fired.has('large_log_tree')
      && largeDir
      && !st.usedPythonOnLargeDir
      && isContentSearch
      && st.largeDirSearchCount >= SERIAL_SEARCH_TRIGGER
    ) {
      triggerRule = 'large_log_tree';
    }

    if (triggerRule) {
      const reason = formatHintText(triggerRule, 'pre', getRuntime(), hasPersistentTmp());
      if (reason) {
        st.fired.add(triggerRule);
        logEvent(getDshHome(), {
          sessionId: sid,
          mode: 'hybrid',
          hook: 'pre-execute',
          step: st.stepCounter,
          tool: toolName,
          rule: triggerRule,
          cmd: (cmd || `${toolName} ${paths[0] || ''}`).slice(0, 180),
        });
        return { kind: 'deny', reason };
      }
    }
    return next();
  });

  const offPost = ctx.on('tools/post-execute', async (exec, result, next) => {
    const upstream = await next();
    if (upstream.kind !== 'accept' || Object.hasOwn(upstream, 'value')) return upstream;

    const toolName = exec.name;
    if (!isTargetTool(toolName)) return upstream;

    const { sid, st } = getSessionState(exec);
    if (!isRuleEnabled('structuredDataHint') || st.fired.has('structured_data')) return upstream;

    const cmd = getCommandStr(exec);
    const paths = extractPaths(exec);
    const resText = getResultText(result);
    const sessionWorkdir = await resolveSessionWorkdir(exec);
    if (!detectStructuredDataTrigger(cmd, paths, resText, exec, toolName, getSourceStackDir(), sessionWorkdir)) {
      return upstream;
    }

    const note = formatHintText('structured_data', 'post', getRuntime(), hasPersistentTmp());
    if (!note) return upstream;
    st.fired.add('structured_data');
    logEvent(getDshHome(), {
      sessionId: sid,
      mode: 'hybrid',
      hook: 'post-execute',
      step: st.stepCounter,
      tool: toolName,
      rule: 'structured_data',
      cmd: cmd.slice(0, 180),
    });

    if (exec.parent !== undefined) {
      const notice = createUserMessage({
        content: [{ type: 'text', text: note }],
        source: { kind: 'ascend-jit-hint', form: 'notice' },
      });
      return {
        ...upstream,
        additionalContexts: [...(upstream.additionalContexts || []), notice],
      };
    }

    const baseContent = Array.isArray(upstream.content)
      ? [...upstream.content]
      : Array.isArray(result.content)
        ? [...result.content]
        : [];
    if (baseContent.length > 0 && baseContent[baseContent.length - 1]?.type === 'text') {
      const last = baseContent[baseContent.length - 1];
      baseContent[baseContent.length - 1] = { ...last, text: `${last.text || ''}\n${note}` };
    } else {
      baseContent.push({ type: 'text', text: `\n${note}` });
    }
    return {
      kind: 'accept',
      content: baseContent,
      ...(upstream.additionalContexts ? { additionalContexts: upstream.additionalContexts } : {}),
    };
  });

  const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
    const sid = agent?.session?.header?.id || agent?.id;
    if (sid) sessions.delete(sid);
  }, { global: true });

  ctx.effect?.(() => () => {
    offPre?.();
    offPost?.();
    offDisposed?.();
    sessions.clear();
  }, 'ascend-jit-hint: hooks');

  ctx.provide?.('ascendJitHint', {
    getSessionState: (sid) => sessions.get(sid) || null,
  });
}
