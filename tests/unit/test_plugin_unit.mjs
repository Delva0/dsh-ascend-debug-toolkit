#!/usr/bin/env node
/**
 * Layer 2: Independent 4-tool plugin unit tests, composable hook lifecycle,
 * bwrap security invariants, multi-session JIT isolation, and Source Stack sync.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Mock DSH peer modules cleanly for isolated unit testing
register(
  'data:text/javascript,' +
    encodeURIComponent(`
  export async function resolve(spec, ctx, next) {
    if (spec === '@deepseek-ai/schemastery') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,' + encodeURIComponent(
          'const chain = () => new Proxy({}, { get: () => () => chain() }); '
          + 'export default { object: () => chain(), string: () => chain(), number: () => chain(), boolean: () => chain() };'
        ),
      };
    }
    if (spec === '@deepseek-ai/dsh-llm') {
      return {
        shortCircuit: true,
        url: 'data:text/javascript,' + encodeURIComponent(
          'export const createUserMessage = (x) => ({ role: "user", ...x });'
        ),
      };
    }
    return next(spec, ctx);
  }
`),
);

// Prevent unit tests from spawning network pip installs in the background
process.env.ASCEND_ANALYSIS_ENV_NO_AUTO_INSTALL = '1';

const betterGrep = await import('../../plugin/better-grep.mjs');
const persistentTmp = await import('../../plugin/persistent-tmp.mjs');
const silentRuntime = await import('../../plugin/silent-runtime.mjs');
const jitHint = await import('../../plugin/jit-hint.mjs');
const sourceStack = await import('../../plugin/source-stack.mjs');
const shared = await import('../../plugin/_shared.mjs');

/** Helper: realistic mock Cordis context supporting independent plugin fibers. */
function makeMockContext(dshHome) {
  const listeners = new Map();
  const shellEnvContributors = [];
  const promptSections = new Map();
  let lastConfinedArgv = null;

  const shell = {
    resolve(req) {
      return { command: req.command, workdir: req.workdir || '/tmp', env: req.env, dshEnv: req.dshEnv };
    },
    async execute(spec) {
      const conf = await sandbox.confine(['bash', '-c', spec.command], spec.sandboxPolicy || { mode: 'workspace-write' });
      lastConfinedArgv = conf.argv;
      return { spec, confinedArgv: conf.argv };
    },
  };

  const sandbox = {
    async confine(argv, policy) {
      if (policy?.mode === 'workspace-write') {
        return {
          argv: ['bwrap', '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--bind', '/ws', '/ws', '--', ...argv],
          enforcement: 'full',
        };
      }
      return { argv: ['bwrap', '--ro-bind', '/', '/', '--', ...argv], enforcement: 'full' };
    },
  };

  const shellEnv = {
    dshHome,
    register(contributor) {
      shellEnvContributors.push(contributor);
      return () => {
        const idx = shellEnvContributors.indexOf(contributor);
        if (idx >= 0) shellEnvContributors.splice(idx, 1);
      };
    },
    collect(exec) {
      const out = { DSH_HOME: dshHome };
      for (const c of shellEnvContributors) Object.assign(out, c.resolve(exec));
      return out;
    },
  };

  const systemPrompt = {
    section(spec) {
      promptSections.set(spec.name, spec);
      return () => {
        promptSections.delete(spec.name);
      };
    },
    render(context = {}) {
      return [...promptSections.values()]
        .map((s) => (typeof s.text === 'function' ? s.text(context) : s.text))
        .filter(Boolean)
        .join('\n');
    },
  };

  const settings = {
    configure() {
      return () => {};
    },
  };

  const services = { shell, sandbox, shellEnv, systemPrompt, settings };

  function makeFiberScope() {
    const disposers = [];
    const provided = [];
    const scope = {
      fiber: {},
      logger: { warn: () => {}, info: () => {} },
      get: (n) => services[n],
      provide: (n, svc) => {
        services[n] = svc;
        provided.push(n);
      },
      effect: (fn) => {
        const d = fn();
        if (typeof d === 'function') disposers.push(d);
        return d;
      },
      inject: (deps, cb) => {
        if (deps.some((k) => services[k] === undefined)) return;
        const child = {
          ...scope,
          ...Object.fromEntries(deps.map((k) => [k, services[k]])),
        };
        cb(child);
      },
      on: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
        return () => {
          const arr = listeners.get(ev) || [];
          const i = arr.indexOf(fn);
          if (i >= 0) arr.splice(i, 1);
        };
      },
      dispose() {
        while (disposers.length > 0) {
          try {
            disposers.pop()();
          } catch {
            // ignore
          }
        }
        for (const n of provided) delete services[n];
      },
    };
    return scope;
  }

  return {
    services,
    makeFiberScope,
    getLastConfinedArgv: () => lastConfinedArgv,
    async emitPreExecute(exec) {
      const arr = listeners.get('tools/pre-execute') || [];
      let idx = 0;
      const next = async () => {
        if (idx >= arr.length) return { kind: 'allow' };
        return arr[idx++](exec, next);
      };
      return next();
    },
    async emitPostExecute(exec, result) {
      const arr = listeners.get('tools/post-execute') || [];
      let idx = 0;
      const next = async () => {
        if (idx >= arr.length) return { kind: 'accept', content: result.content };
        return arr[idx++](exec, result, next);
      };
      return next();
    },
    async emitAgentCreated(agent) {
      for (const fn of listeners.get('agent/created') || []) await fn({ agent });
    },
    async emitAgentDisposed(agent) {
      for (const fn of listeners.get('agent/disposed') || []) await fn({ agent });
    },
  };
}

function makeMockAgent(id) {
  const denied = new Set();
  return {
    id,
    session: { header: { id } },
    ctx: {
      tools: {
        restrict(filter) {
          for (const d of filter.deny || []) denied.add(d);
          return () => {
            for (const d of filter.deny || []) denied.delete(d);
          };
        },
      },
    },
    getDenied: () => [...denied].sort(),
  };
}

test('full 2^4 independent tool mount matrix isolates all 4 tools cleanly', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'adt-matrix-'));
  try {
    const bigJson = join(tmp, 'metrics.json');
    writeFileSync(bigJson, '{"v":' + '"x"'.repeat(75000) + '}');
    const stackDir = join(tmp, 'stack');
    mkdirSync(join(stackDir, 'cann', 'runtime'), { recursive: true });

    for (const bg of [false, true]) {
      for (const ae of [false, true]) {
        for (const jh of [false, true]) {
          for (const ss of [false, true]) {
            const dshHome = join(tmp, `h-${Number(bg)}${Number(ae)}${Number(jh)}${Number(ss)}`);
            const host = makeMockContext(dshHome);
            const scopes = [];

            if (bg) {
              const s = host.makeFiberScope();
              await betterGrep.apply(s);
              scopes.push(s);
            }
            if (ae) {
              const s = host.makeFiberScope();
              await persistentTmp.apply(s);
              scopes.push(s);
            }
            if (ss) {
              const s = host.makeFiberScope();
              await sourceStack.apply(s, { sourceStackDir: stackDir });
              scopes.push(s);
            }
            if (jh) {
              const s = host.makeFiberScope();
              await jitHint.apply(s);
              scopes.push(s);
            }

            const agent = makeMockAgent('sess-1');
            await host.emitAgentCreated(agent);

            // 1. Stealth Better Grep (MAX_COLUMNS = 800; native `grep`/`glob` remain enabled!)
            const resolved = host.services.shell.resolve({ command: 'grep -rn foo .' });
            assert.equal((resolved.env?.PATH || '').startsWith(betterGrep.SHIM_BIN_DIR), bg);
            assert.equal(resolved.env?.ASCEND_BETTER_GREP_MAX_COLUMNS, bg ? '800' : undefined);
            assert.deepEqual(agent.getDenied(), []);

            // 2. Persistent /tmp & Analysis Env
            const execRes = await host.services.shell.execute({
              command: 'echo hi',
              dshEnv: { DSH_SESSION_ID: 'sess-1', DSH_HOME: dshHome },
              sandboxPolicy: { mode: 'workspace-write' },
            });
            const hasTmpBind = execRes.confinedArgv.some(
              (tok, idx) => tok === '--bind' && execRes.confinedArgv[idx + 2] === '/tmp',
            );
            assert.equal(hasTmpBind, ae);

            // 3. Hybrid JIT Hints
            const post = await host.emitPostExecute(
              { name: 'bash', agent, arguments: { command: `cat ${bigJson}` } },
              { content: [{ type: 'text', text: '{"v":...' }] },
            );
            assert.equal(post.content[0].text.includes('[env-hint]'), jh);

            // 4. Source Stack
            const sp = host.services.systemPrompt.render();
            assert.equal(sp.includes(stackDir), ss);

            for (const s of scopes) s.dispose();
          }
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('out-of-order row toggling preserves sibling service hooks without clobbering', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'adt-order-'));
  try {
    const host = makeMockContext(tmp);
    const sBg = host.makeFiberScope();
    const sSr = host.makeFiberScope();
    const sPt = host.makeFiberScope();

    await betterGrep.apply(sBg);
    silentRuntime.attachSilentRuntime(sSr, { extraBinDirs: [tmp] });
    await persistentTmp.apply(sPt);

    const agent = makeMockAgent('order-sess');
    await host.emitAgentCreated(agent);
    assert.deepEqual(agent.getDenied(), [], 'built-in grep/glob must remain available while better-grep is ON');

    // Dispose better-grep FIRST (out of LIFO order!) while silent-runtime & persistent-tmp remain active
    sBg.dispose();
    assert.deepEqual(agent.getDenied(), []);

    const resolvedAfterBgOff = host.services.shell.resolve({ command: 'echo hi' });
    assert.ok(!(resolvedAfterBgOff.env?.PATH || '').startsWith(betterGrep.SHIM_BIN_DIR));
    assert.ok((resolvedAfterBgOff.env?.PATH || '').includes(tmp), 'silent-runtime PATH hook must remain intact');

    const execAfterBgOff = await host.services.shell.execute({
      command: 'echo hi',
      dshEnv: { DSH_SESSION_ID: 'order-sess', DSH_HOME: tmp },
      sandboxPolicy: { mode: 'workspace-write' },
    });
    assert.ok(
      execAfterBgOff.confinedArgv.some((tok, idx) => tok === '--bind' && execAfterBgOff.confinedArgv[idx + 2] === '/tmp'),
      'persistent-tmp hook must remain intact after better-grep disposes',
    );

    // Dispose persistent-tmp & silent-runtime too -> original shell.resolve restored cleanly
    sPt.dispose();
    sSr.dispose();
    assert.equal(host.services.shell.resolve({ command: 'echo hi' }).env, undefined);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('bwrap persistent /tmp security invariant: read-only mode is NEVER modified', () => {
  const roArgv = ['bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--', 'bash', '-c', 'ls'];
  const rwArgv = ['bwrap', '--ro-bind', '/', '/', '--tmpfs', '/tmp', '--bind', '/ws', '/ws', '--', 'bash', '-c', 'ls'];

  assert.deepEqual(persistentTmp.patchBwrapPersistentTmp(roArgv, { mode: 'read-only' }, '/home/u/.dsh/tmp/s1'), roArgv);
  assert.deepEqual(persistentTmp.patchBwrapPersistentTmp(rwArgv, { mode: 'workspace-write' }, '/home/u/.dsh/tmp/s1'), [
    'bwrap', '--ro-bind', '/', '/', '--bind', '/home/u/.dsh/tmp/s1', '/tmp', '--bind', '/ws', '/ws', '--', 'bash', '-c', 'ls',
  ]);
});

test('multi-session JIT isolation, trigger=3, audit log, Windows pwsh, .git exclusion, and PTC additionalContexts', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'adt-jit-'));
  try {
    const fakeBin = join(tmp, 'fake-bin');
    mkdirSync(fakeBin, { recursive: true });
    const fakeSqlite = join(fakeBin, 'sqlite3');
    writeFileSync(fakeSqlite, '#!/bin/sh\necho "3.55.0"\n');
    chmodSync(fakeSqlite, 0o755);

    const gitRepo = join(tmp, 'work', 'cloned-repo');
    mkdirSync(join(gitRepo, '.git'), { recursive: true });
    for (let i = 0; i < 55; i++) writeFileSync(join(gitRepo, `f${i}.py`), 'x=1\n');

    const logDir = join(tmp, 'ascend_logs');
    mkdirSync(logDir, { recursive: true });
    for (let i = 0; i < 55; i++) writeFileSync(join(logDir, `plog_${i}.log`), 'ERR\n');
    writeFileSync(join(logDir, 'prof.db'), 'SQLite format 3\0');
    writeFileSync(join(logDir, 'trace.json'), '{"k":' + '"a"'.repeat(80000) + '}');

    const host = makeMockContext(tmp);
    const sSr = host.makeFiberScope();
    const sPt = host.makeFiberScope();
    const sJh = host.makeFiberScope();
    silentRuntime.attachSilentRuntime(sSr, { extraBinDirs: [fakeBin] });
    await persistentTmp.apply(sPt);
    await jitHint.apply(sJh);

    const agentA = makeMockAgent('session-A');
    const agentB = makeMockAgent('session-B');
    const agentWin = makeMockAgent('session-win');

    // 1. Cloned .git repo must NEVER false-deny
    for (let i = 0; i < 4; i++) {
      const r = await host.emitPreExecute({
        name: 'bash',
        agent: agentA,
        arguments: { workdir: gitRepo, command: `grep -n x ${gitRepo}/f${i}.py` },
      });
      assert.equal(r.kind, 'allow');
    }

    // 2. Non-repo large log dir denies ONCE on 3rd serial search (serialSearchTrigger = 3), passes on 4th
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agentA, arguments: { command: `grep ERR ${logDir}/plog_0.log` } })).kind,
      'allow',
    );
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agentA, arguments: { command: `grep ERR ${logDir}/plog_1.log` } })).kind,
      'allow',
    );
    const r3 = await host.emitPreExecute({ name: 'bash', agent: agentA, arguments: { command: `grep ERR ${logDir}/plog_2.log` } });
    assert.equal(r3.kind, 'deny');
    assert.match(r3.reason, /large multi-file directory/i);
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agentA, arguments: { command: `grep ERR ${logDir}/plog_3.log` } })).kind,
      'allow',
    );

    // 3. Session B has independent state
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agentB, arguments: { command: `grep ERR ${logDir}/plog_0.log` } })).kind,
      'allow',
    );
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agentB, arguments: { command: `grep ERR ${logDir}/plog_1.log` } })).kind,
      'allow',
    );
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agentB, arguments: { command: `grep ERR ${logDir}/plog_2.log` } })).kind,
      'deny',
    );

    // 3b. Windows `pwsh` tool calls (`Select-String` / `Get-Content`) also follow trigger = 3
    assert.equal(jitHint.isContentSearchCmd('Select-String -Pattern ERR C:\\logs\\a.log'), true);
    assert.equal(jitHint.isContentSearchCmd('Get-ChildItem C:\\logs'), false);
    assert.equal(
      (await host.emitPreExecute({ name: 'pwsh', agent: agentWin, arguments: { command: `Select-String ERR ${logDir}/plog_0.log` } })).kind,
      'allow',
    );
    assert.equal(
      (await host.emitPreExecute({ name: 'pwsh', agent: agentWin, arguments: { command: `Get-Content ${logDir}/plog_1.log` } })).kind,
      'allow',
    );
    assert.equal(
      (await host.emitPreExecute({ name: 'pwsh', agent: agentWin, arguments: { command: `Select-String ERR ${logDir}/plog_2.log` } })).kind,
      'deny',
    );

    // 4. SQLite 1-shot pre-steer (must NOT false-fire on `grep --exclude='*.db'`)
    assert.equal(
      (await host.emitPreExecute({
        name: 'bash',
        agent: agentA,
        arguments: { command: `grep -rIl --exclude='*.db' 32768 ${logDir}` },
      })).kind,
      'allow',
      '--exclude=*.db must not trigger sqlite_db pre-steer',
    );
    const rSql = await host.emitPreExecute({
      name: 'bash',
      agent: agentA,
      arguments: { command: `python3 -c "import sqlite3; sqlite3.connect('${logDir}/prof.db')"` },
    });
    assert.equal(rSql.kind, 'deny');
    assert.match(rSql.reason, /sqlite3 -readonly/);

    // 5. PTC nested call uses additionalContexts
    const rPtc = await host.emitPostExecute(
      { name: 'bash', agent: agentB, parent: { callId: 'ptc-1' }, arguments: { command: `cat ${logDir}/trace.json` } },
      { content: [{ type: 'text', text: '{"k":...' }] },
    );
    assert.equal(rPtc.additionalContexts?.length, 1);
    assert.match(rPtc.additionalContexts[0].content[0].text, /\[env-hint\]/);

    // 5b. `$DSH_HOME/jit-hint-events.jsonl` audit log records triggers
    const auditLog = join(tmp, 'jit-hint-events.jsonl');
    assert.ok(existsSync(auditLog), 'jit-hint-events.jsonl must be written');
    const events = readFileSync(auditLog, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const rules = new Set(events.map((e) => e.rule));
    assert.ok(rules.has('large_log_tree') && rules.has('sqlite_db') && rules.has('structured_data'));

    // 5c. Native `tool:grep` and `tool:glob` integrate with JIT Hints when enabled
    const agentTool = makeMockAgent('session-tool-grep');
    assert.equal(
      (await host.emitPreExecute({ name: 'grep', agent: agentTool, arguments: { pattern: 'ERR', path: logDir } })).kind,
      'allow',
    );
    assert.equal(
      (await host.emitPreExecute({ name: 'grep', agent: agentTool, arguments: { pattern: 'WARN', path: logDir } })).kind,
      'allow',
    );
    const rToolLog3 = await host.emitPreExecute({
      name: 'grep',
      agent: agentTool,
      arguments: { pattern: 'FAIL', path: logDir },
    });
    assert.equal(rToolLog3.kind, 'deny', '3rd serial tool:grep on large non-repo log dir must trigger large_log_tree');
    const rToolSql = await host.emitPreExecute({
      name: 'grep',
      agent: agentTool,
      arguments: { pattern: 'SELECT', path: `${logDir}/prof.db` },
    });
    assert.equal(rToolSql.kind, 'deny', 'tool:grep targeting .db must trigger sqlite_db');
    const rToolGlob = await host.emitPostExecute(
      { name: 'glob', agent: agentTool, arguments: { pattern: '*.csv', path: logDir } },
      { content: [{ type: 'text', text: 'a.csv\nb.csv\nc.csv\nd.csv\n' }] },
    );
    assert.match(rToolGlob.content[0].text, /\[env-hint\]/, 'tool:glob listing >=4 structured files must trigger structured_data');

    // 6. Capability-aware wording never advertises absent tools
    assert.equal(jitHint.formatHintText('sqlite_db', 'pre', { sqlite3: false, python3: true }, true), null);
    const noPandasMsg = jitHint.formatHintText('structured_data', 'post', { python3: true, numpy: false, pandas: false }, false);
    assert.ok(noPandasMsg && !noPandasMsg.includes('pandas') && !noPandasMsg.includes('/tmp'));

    // 7. Per-rule config toggles independently disable each of the 3 JIT rules
    await host.emitAgentDisposed(agentA);
    sJh.dispose();
    const sJhDisabled = host.makeFiberScope();
    await jitHint.apply(sJhDisabled, { sqliteDbSteer: false, structuredDataHint: false, largeLogTreeSteer: false });
    const agRuleOff = makeMockAgent('session-rules-off');
    assert.equal(
      (await host.emitPreExecute({ name: 'bash', agent: agRuleOff, arguments: { command: `python3 -c "import sqlite3; sqlite3.connect('${logDir}/prof.db')"` } })).kind,
      'allow',
    );
    for (let i = 0; i < 4; i++) {
      assert.equal(
        (await host.emitPreExecute({ name: 'bash', agent: agRuleOff, arguments: { command: `grep ERR ${logDir}/plog_${i}.log` } })).kind,
        'allow',
      );
    }
    const postOff = await host.emitPostExecute(
      { name: 'bash', agent: agRuleOff, arguments: { command: `cat ${logDir}/trace.json` } },
      { content: [{ type: 'text', text: '{"k":...' }] },
    );
    assert.ok(!postOff.content[0].text.includes('[env-hint]'));
    sJhDisabled.dispose();
    sPt.dispose();
    sSr.dispose();

    // 8. Windows Electron helpers: ELECTRON_RUN_AS_NODE=1 and app.asar.unpacked resolution
    assert.equal(shared.nodeSubprocessEnv({ FOO: '1' }).ELECTRON_RUN_AS_NODE, '1');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Tool 4 Source Stack: single parent root (repos/ + models/), full clone, update, auto-unshallow, LFS parser, prompt, and JIT exemption', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'adt-srcstack-'));
  try {
    const manifest = sourceStack.loadSourceStackManifest();
    assert.equal(manifest.totalRepos, 96);
    assert.equal(manifest.repos.length, 96);
    const modelsManifest = sourceStack.loadModelsStackManifest();
    assert.equal(modelsManifest.totalModels, 256);
    assert.equal(modelsManifest.models.length, 256);

    const originRepo = join(tmp, 'origin-demo');
    mkdirSync(originRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', originRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'config', 'user.name', 'test'], { stdio: 'ignore' });
    writeFileSync(join(originRepo, 'hello.py'), 'print("v1")\n');
    execFileSync('git', ['-C', originRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });
    writeFileSync(join(originRepo, 'hello.py'), 'print("v2")\n');
    execFileSync('git', ['-C', originRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'commit', '-m', 'second'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'tag', 'v1.0.0'], { stdio: 'ignore' });

    const originModel = join(tmp, 'origin-model');
    mkdirSync(originModel, { recursive: true });
    execFileSync('git', ['init', '-b', 'main', originModel], { stdio: 'ignore' });
    execFileSync('git', ['-C', originModel, 'config', 'user.email', 'test@local'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originModel, 'config', 'user.name', 'test'], { stdio: 'ignore' });
    writeFileSync(join(originModel, 'config.json'), '{"model_type":"deepseek_v3"}\n');
    writeFileSync(
      join(originModel, 'model-00001.safetensors'),
      'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 4294967296\n',
    );
    execFileSync('git', ['-C', originModel, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originModel, 'commit', '-m', 'init-model'], { stdio: 'ignore' });

    const targetDir = join(tmp, 'synced-root');
    const fakeRepoManifest = {
      version: 1,
      totalRepos: 1,
      repos: [{ org: 'cann', repo: 'runtime', slug: 'cann/runtime', url: originRepo }],
    };
    const fakeModelsManifest = {
      version: 1,
      totalModels: 1,
      models: [{ hub: 'modelscope', org: 'Eco-Tech', repo: 'Demo-Model', slug: 'Eco-Tech/Demo-Model', relpath: 'modelscope/Eco-Tech/Demo-Model', url: originModel }],
    };

    // 1. Atomic full non-shallow clone into <root>/repos/ and <root>/models/
    const mgr = sourceStack.createSourceStackSyncManager();
    const run1 = mgr.start({ targetDir, manifestOverride: fakeRepoManifest, modelsManifestOverride: fakeModelsManifest });
    assert.equal(run1.ok, true);
    await run1.donePromise;
    assert.equal(mgr.getState().status, 'completed');
    assert.equal(mgr.getState().cloned, 2);
    const clonedDir = join(targetDir, 'repos', 'cann', 'runtime');
    const clonedModelDir = join(targetDir, 'models', 'modelscope', 'Eco-Tech', 'Demo-Model');
    assert.ok(existsSync(join(clonedDir, 'hello.py')));
    assert.ok(existsSync(join(clonedModelDir, 'config.json')));
    assert.equal(existsSync(join(clonedDir, '.git', 'shallow')), false, 'must NOT be shallow');
    assert.equal(execFileSync('git', ['-C', clonedDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '2');
    assert.equal(execFileSync('git', ['-C', clonedDir, 'tag', '-l', 'v1.0.0'], { encoding: 'utf8' }).trim(), 'v1.0.0');
    const parsedPtr = sourceStack.parseLfsPointer(join(clonedModelDir, 'model-00001.safetensors'));
    assert.equal(parsedPtr?.size, 4294967296);

    // 2. Push commit 3 + tag v2.0.0 AND move existing tag v1.0.0 (rolling nightly tag case!) -> must update cleanly without clobber error
    writeFileSync(join(originRepo, 'hello.py'), 'print("v3")\n');
    execFileSync('git', ['-C', originRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'commit', '-m', 'third'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'tag', 'v2.0.0'], { stdio: 'ignore' });
    execFileSync('git', ['-C', originRepo, 'tag', '-f', 'v1.0.0'], { stdio: 'ignore' });

    const run2 = mgr.start({ targetDir, manifestOverride: fakeRepoManifest, modelsManifestOverride: fakeModelsManifest });
    assert.equal(run2.ok, true);
    await run2.donePromise;
    assert.equal(mgr.getState().status, 'completed');
    assert.equal(mgr.getState().updated, 2);
    assert.equal(execFileSync('git', ['-C', clonedDir, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '3');
    assert.equal(execFileSync('git', ['-C', clonedDir, 'tag', '-l', 'v2.0.0'], { encoding: 'utf8' }).trim(), 'v2.0.0');

    // 3. Auto-unshallow repairs legacy shallow clones under <root>/repos/
    const shallowTarget = join(tmp, 'shallow-root');
    const shallowRepo = join(shallowTarget, 'repos', 'cann', 'runtime');
    mkdirSync(join(shallowTarget, 'repos', 'cann'), { recursive: true });
    execFileSync('git', ['clone', '--depth', '1', `file://${originRepo}`, shallowRepo], { stdio: 'ignore' });
    assert.equal(sourceStack.inspectSourceStackDir(shallowTarget).shallowRepos, 1);
    const run3 = mgr.start({ targetDir: shallowTarget, manifestOverride: fakeRepoManifest });
    await run3.donePromise;
    assert.equal(mgr.getState().status, 'completed');
    assert.equal(sourceStack.inspectSourceStackDir(shallowTarget).shallowRepos, 0);
    assert.equal(execFileSync('git', ['-C', shallowRepo, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim(), '3');

    const inspected = sourceStack.inspectSourceStackDir(targetDir);
    assert.equal(inspected.exists, true);
    assert.equal(inspected.layout, 'parent');
    assert.equal(inspected.totalRepos, 1);
    assert.equal(inspected.totalModels, 1);
    assert.equal(inspected.shallowRepos, 0);

    // 4. Non-.git snapshot under active sourceStackDir must be exempt from JIT large_log_tree
    const nonGitSnap = join(targetDir, 'repos', 'Ascend', 'snapshot_60');
    mkdirSync(nonGitSnap, { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(nonGitSnap, `f_${i}.py`), `x = ${i}\n`);

    const host = makeMockContext(tmp);
    const sSs = host.makeFiberScope();
    const sJh = host.makeFiberScope();
    await sourceStack.apply(sSs, { sourceStackDir: targetDir });
    await jitHint.apply(sJh);

    const renderedPrompt = host.services.systemPrompt.render();
    assert.ok(renderedPrompt.includes(join(targetDir, 'repos')));
    assert.ok(renderedPrompt.includes(join(targetDir, 'models')));
    assert.match(renderedPrompt, /ordinary Git clones, read-only at/);
    assert.match(renderedPrompt, /Model metadata repositories/);
    assert.match(renderedPrompt, /git log, git show, git branch, and git tag/);

    const ag = makeMockAgent('session-src-exempt');
    for (let i = 0; i < 4; i++) {
      const dec = await host.emitPreExecute({
        name: 'bash',
        agent: ag,
        arguments: { command: `grep x ${nonGitSnap}/f_${i}.py` },
      });
      assert.equal(dec.kind, 'allow', 'non-.git repo under sourceStackDir must be exempt from JIT');
    }

    sSs.dispose();
    assert.equal(host.services.systemPrompt.render(), '', 'systemPrompt must retire when source-stack disposes');
    sJh.dispose();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Source Stack sync: multi-host round-robin interleaving and instant non-hanging process-tree cancellation', async () => {
  const interleaved = sourceStack.interleaveQueueByHost([
    { slug: 'a1', url: 'https://gitcode.com/Ascend/a1.git' },
    { slug: 'a2', url: 'https://gitcode.com/Ascend/a2.git' },
    { slug: 'g1', url: 'https://github.com/vllm-project/vllm.git' },
    { slug: 'm1', url: 'https://modelscope.cn/Eco-Tech/m1.git' },
    { slug: 'h1', url: 'https://huggingface.co/deepseek-ai/h1.git' },
    { slug: 'g2', url: 'https://github.com/vllm-project/vllm-ascend.git' },
  ]);
  assert.deepEqual(
    interleaved.slice(0, 4).map((x) => x.slug),
    ['a1', 'g1', 'm1', 'h1'],
    'First 4 items must spread round-robin across all 4 distinct Git hosts',
  );

  // Spin up a local black-hole HTTP server that accepts connections and never replies,
  // simulating a stalled `git-remote-https` child process holding pipes open.
  const sockets = new Set();
  const blackhole = http.createServer((_req, _res) => {
    // intentionally stall forever
  });
  blackhole.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  await new Promise((r) => blackhole.listen(0, '127.0.0.1', r));
  const { port } = blackhole.address();

  const tmp = mkdtempSync(join(tmpdir(), 'dsh-adt-cancel-'));
  try {
    const stalledManifest = {
      version: 1,
      totalRepos: 4,
      repos: [1, 2, 3, 4].map((i) => ({
        org: 'stall',
        repo: `r${i}`,
        slug: `stall/r${i}`,
        url: `http://127.0.0.1:${port}/stall/r${i}.git`,
      })),
    };
    const mgr = sourceStack.createSourceStackSyncManager();
    const run = mgr.start({
      targetDir: tmp,
      concurrency: 4,
      manifestOverride: stalledManifest,
      modelsManifestOverride: { models: [] },
    });
    assert.equal(run.ok, true);

    // Wait briefly so all 4 workers spawn git + git-remote-http in parallel
    await new Promise((r) => setTimeout(r, 350));
    const mid = mgr.getState();
    assert.equal(mid.status, 'running');
    assert.equal(mid.currentRepos.length, 4, 'All 4 workers must run in parallel');

    const t0 = Date.now();
    const cancelResp = mgr.cancel();
    assert.equal(cancelResp.ok, true);
    assert.equal(mgr.getState().status, 'cancelling', 'cancel() must immediately reflect cancelling state');

    await run.donePromise;
    const cancelElapsedMs = Date.now() - t0;
    const finalState = mgr.getState();
    assert.equal(finalState.status, 'cancelled');
    assert.equal(finalState.failures.length, 0, 'Cancellation must NEVER record bogus repo failures');
    assert.equal(finalState.currentRepos.length, 0);
    assert.ok(cancelElapsedMs < 2500, `Cancel must settle promptly (<2.5s), took ${cancelElapsedMs}ms`);
  } finally {
    for (const sock of sockets) sock.destroy();
    await new Promise((r) => blackhole.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Source Stack retry classification: transient errors retry while 404/auth errors fail fast', async () => {
  assert.equal(sourceStack.isTransientNetworkFailure('error: RPC failed; curl 28 Operation timed out\nfatal: early EOF', 128), true);
  assert.equal(sourceStack.isTransientNetworkFailure('error: RPC failed; curl 56 Recv failure: Connection reset by peer', 128), true);
  assert.equal(sourceStack.isTransientNetworkFailure('fatal: unable to access https://huggingface.co/zai-org/GLM-5.3-Flash.git/: The requested URL returned error: 503', 128), true);
  assert.equal(sourceStack.isTransientNetworkFailure('fatal: unable to access https://huggingface.co/x/y.git/: The requested URL returned error: 429', 128), true);
  assert.equal(sourceStack.isTransientNetworkFailure('remote: Repository not found.\nfatal: repository not found', 128), false);
  assert.equal(sourceStack.isTransientNetworkFailure('fatal: Authentication failed for https://github.com/a/b.git/', 128), false);
  assert.equal(sourceStack.isTransientNetworkFailure('fatal: unable to access https://github.com/a/b.git/: The requested URL returned error: 404', 128), false);

  const msg = sourceStack.sanitizeGitError('fatal: unable to access https://user:secret123@example.com/a/b.git/: server busy', 128);
  assert.ok(!msg.includes('secret123'), 'sanitizeGitError must redact credentials');
  assert.match(msg, /fatal: unable to access/);

  // Verify live retry count against a transient HTTP 503 server (main pass 3 attempts + low-concurrency sweep 2 attempts = 5)
  let hits = 0;
  const flaky = http.createServer((_req, res) => {
    hits += 1;
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('Service Unavailable');
  });
  await new Promise((r) => flaky.listen(0, '127.0.0.1', r));
  const { port } = flaky.address();
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-adt-retry-'));
  try {
    const mgr = sourceStack.createSourceStackSyncManager();
    const run = mgr.start({
      targetDir: tmp,
      concurrency: 2,
      retryDelayMs: 20,
      manifestOverride: {
        version: 1,
        totalRepos: 1,
        repos: [{ org: 'flaky', repo: 'demo', slug: 'flaky/demo', url: `http://127.0.0.1:${port}/flaky/demo.git` }],
      },
      modelsManifestOverride: { models: [] },
    });
    await run.donePromise;
    assert.ok(hits >= 5, `Expected main pass (3) + retry sweep (2) >= 5 attempts on HTTP 503, got ${hits}`);
    assert.match(mgr.getState().failures[0]?.error || '', /HTTP 503/);
  } finally {
    await new Promise((r) => flaky.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Source Stack incremental modes: mode="failed" and mode="missing" skip already-synced repos', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-adt-modes-'));
  try {
    const originA = join(tmp, 'origin-a');
    const originB = join(tmp, 'origin-b');
    for (const [dir, msg] of [
      [originA, 'init-a'],
      [originB, 'init-b'],
    ]) {
      mkdirSync(dir, { recursive: true });
      execFileSync('git', ['-C', dir, 'init', '-q', '-b', 'main'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'config', 'user.name', 'Tester'], { stdio: 'ignore' });
      writeFileSync(join(dir, 'README.md'), `${msg}\n`);
      execFileSync('git', ['-C', dir, 'add', '.'], { stdio: 'ignore' });
      execFileSync('git', ['-C', dir, 'commit', '-q', '-m', msg], { stdio: 'ignore' });
    }

    const targetDir = join(tmp, 'root');
    const brokenPath = join(tmp, 'does-not-exist-remote');
    const manBroken = {
      version: 1,
      totalRepos: 2,
      repos: [
        { org: 'org', repo: 'a', slug: 'org/a', url: originA },
        { org: 'org', repo: 'b', slug: 'org/b', url: brokenPath },
      ],
    };

    const mgr = sourceStack.createSourceStackSyncManager();
    const run1 = mgr.start({ targetDir, manifestOverride: manBroken, modelsManifestOverride: { models: [] }, retryDelayMs: 10 });
    await run1.donePromise;
    assert.equal(mgr.getState().cloned, 1);
    assert.equal(mgr.getState().failed, 1);
    assert.deepEqual(mgr.getState().failedSlugs, ['repos/org/b']);
    assert.equal(sourceStack.countMissingManifestItems(targetDir, manBroken, { models: [] }), 1);

    // Fix org/b URL and run mode='failed' -> must ONLY process 1 item (org/b), NOT touch org/a!
    const manFixed = {
      version: 1,
      totalRepos: 2,
      repos: [
        { org: 'org', repo: 'a', slug: 'org/a', url: originA },
        { org: 'org', repo: 'b', slug: 'org/b', url: originB },
      ],
    };
    const runFailed = mgr.start({
      targetDir,
      mode: 'failed',
      manifestOverride: manFixed,
      modelsManifestOverride: { models: [] },
      retryDelayMs: 10,
    });
    assert.equal(runFailed.ok, true);
    await runFailed.donePromise;
    assert.equal(mgr.getState().total, 1, 'mode=failed must only queue the 1 failed repo');
    assert.equal(mgr.getState().cloned, 1);
    assert.equal(mgr.getState().updated, 0, 'already-synced org/a must not be re-fetched');
    assert.equal(mgr.getState().failed, 0);
    assert.equal(sourceStack.countMissingManifestItems(targetDir, manFixed, { models: [] }), 0);

    // Remove org/b to simulate a partial/cancelled checkout and run mode='missing' -> must ONLY clone org/b!
    rmSync(join(targetDir, 'repos', 'org', 'b'), { recursive: true, force: true });
    assert.equal(sourceStack.countMissingManifestItems(targetDir, manFixed, { models: [] }), 1);
    const runMissing = mgr.start({
      targetDir,
      mode: 'missing',
      manifestOverride: manFixed,
      modelsManifestOverride: { models: [] },
      retryDelayMs: 10,
    });
    await runMissing.donePromise;
    assert.equal(mgr.getState().total, 1, 'mode=missing must only queue the 1 missing repo');
    assert.equal(mgr.getState().cloned, 1);
    assert.equal(mgr.getState().updated, 0);
    assert.equal(sourceStack.countMissingManifestItems(targetDir, manFixed, { models: [] }), 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('Windows proxy registry parser and git progress chunk parser handle real-world edge cases', () => {
  const singleProxyReg = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:10808
    ProxyOverride    REG_SZ    <local>;localhost;127.*;10.*;172.16.*;192.168.*;*.corp.local;*
`;
  const parsedSingle = sourceStack.parseWindowsProxyRegistry(singleProxyReg);
  assert.equal(parsedSingle.HTTP_PROXY, 'http://127.0.0.1:10808');
  assert.equal(parsedSingle.HTTPS_PROXY, 'http://127.0.0.1:10808');
  assert.equal(parsedSingle.http_proxy, 'http://127.0.0.1:10808');
  assert.equal(parsedSingle.https_proxy, 'http://127.0.0.1:10808');
  assert.ok(parsedSingle.NO_PROXY.includes('127.0.0.0/8'));
  assert.ok(parsedSingle.NO_PROXY.includes('10.0.0.0/8'));
  assert.ok(parsedSingle.NO_PROXY.includes('172.16.0.0/16'));
  assert.ok(parsedSingle.NO_PROXY.includes('192.168.0.0/16'));
  assert.ok(parsedSingle.NO_PROXY.includes('.corp.local'));
  assert.ok(!parsedSingle.NO_PROXY.split(',').includes('*'), 'must never emit bare wildcard * in NO_PROXY');

  const perSchemeReg = `
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443
`;
  const parsedScheme = sourceStack.parseWindowsProxyRegistry(perSchemeReg);
  assert.equal(parsedScheme.HTTP_PROXY, 'http://127.0.0.1:8080');
  assert.equal(parsedScheme.HTTPS_PROXY, 'http://127.0.0.1:8443');

  const disabledReg = `
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    127.0.0.1:10808
`;
  assert.deepEqual(sourceStack.parseWindowsProxyRegistry(disabledReg), {});

  const prog = sourceStack.parseGitProgressChunk(
    'Cloning into \'/tmp/x\'...\n'
      + 'remote: Enumerating objects: 1000, done.\r'
      + 'Receiving objects:  42% (420/1000), 120.50 MiB | 14.20 MiB/s\r'
      + 'Receiving objects:  85% (850/1000), 240.10 MiB | 15.80 MiB/s\r'
      + 'error: RPC failed; curl 28 Operation timed out\n'
      + 'fatal: early EOF\n'
      + ' ! [rejected]        nightly -> nightly  (would clobber existing tag)\n',
  );
  assert.equal(prog.latestProgress, 'Receiving objects:  85% (850/1000), 240.10 MiB | 15.80 MiB/s');
  assert.match(prog.errorText, /curl 28/);
  assert.match(prog.errorText, /fatal: early EOF/);
  assert.match(prog.errorText, /! \[rejected\]/);
  assert.ok(!prog.errorText.includes('Receiving objects'), 'progress lines must not pollute errorText');
});

test('Stealth Better Grep exposes bundled rg on PATH, isolates bin/win on Windows, prevents re-entrant tools/change overflow, and guards pwsh/jit/terminal', async () => {
  const winOverlay = betterGrep.buildBetterGrepEnv(
    'C:\\Program Files\\DSH\\rg\\rg.exe',
    'C:\\Users\\u\\.dsh\\venv\\Scripts\\python.exe',
    { existingEnv: {}, isWin: true },
  );
  // Windows MUST prepend bin/win (no extensionless POSIX `bin/rg` -> no OpenWith.exe popup!)
  // and MUST NOT append MSYS2 Git\usr\bin (avoids windows-acl Win32 error 5).
  assert.deepEqual(winOverlay.prependPath, [betterGrep.SHIM_WIN_BIN_DIR]);
  assert.equal(winOverlay.appendPath.length, 1);
  assert.equal(winOverlay.env.RIPGREP_CONFIG_PATH, betterGrep.RIPGREPRC_PATH);
  assert.equal(winOverlay.env.PYTHONUTF8, '1');
  assert.equal(winOverlay.env.PYTHONIOENCODING, 'utf-8');
  assert.equal(winOverlay.env.ASCEND_BETTER_GREP_RG_PY, betterGrep.WIN_RG_PY_PATH);

  // Must NEVER overwrite an explicit user RIPGREP_CONFIG_PATH
  const customOverlay = betterGrep.buildBetterGrepEnv(
    '/opt/rg/rg',
    null,
    { existingEnv: { RIPGREP_CONFIG_PATH: '/home/u/.my-rgrc' }, isWin: false },
  );
  assert.equal(customOverlay.env.RIPGREP_CONFIG_PATH, undefined);
  assert.deepEqual(customOverlay.prependPath, [betterGrep.SHIM_BIN_DIR]);
  assert.deepEqual(customOverlay.appendPath, ['/opt/rg']);

  // PowerShell preamble guard (including `using namespace`, block comment before `param()`, attributes)
  const preamble = betterGrep.buildPwshGrepPreamble();
  assert.ok(!preamble.includes('\n'), 'pwsh preamble must stay single-line to preserve error line numbers');
  assert.match(preamble, /New-Module -Name \$env:ASCEND_BETTER_GREP_RG_BIN/);
  assert.match(preamble, /New-Module -Name \$env:ASCEND_BETTER_GREP_CMD/);
  assert.match(preamble, /function rg \{/);
  assert.match(preamble, /function grep \{/);
  assert.match(preamble, /function egrep \{/);
  assert.match(preamble, /function fgrep \{/);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('grep -rn "foo|bar" C:\\repos'), true);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('param($x)\nWrite-Host $x'), false);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('<# comment #>\nparam($x)\nWrite-Host $x'), false);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('[CmdletBinding()]\nparam()'), false);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('[OutputType([string])]\nparam($x)'), false);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('using namespace System.IO\n[Path]::GetFileName("a")'), false);
  assert.equal(betterGrep.shouldInjectPwshGrepPreamble('#Requires -Version 5.1\necho hi'), false);

  // JIT Hints must recognize `rg` and `rg.exe` as content search commands too
  assert.equal(jitHint.isContentSearchCmd('rg -n ERROR /tmp/logs/a.log'), true);
  assert.equal(jitHint.isContentSearchCmd('rg.exe ERROR C:\\logs\\a.log'), true);

  // Native `tool:grep` validation, NUL-delimited parsing, relative-to-search-root stratification, and `tools/execute` routing
  assert.deepEqual(betterGrep.parseBuiltinGrepArgs({ pattern: 'ERR', path: 'logs', include: '*.{log,txt}' }), {
    pattern: 'ERR',
    path: 'logs',
    include: '*.{log,txt}',
  });
  assert.equal(betterGrep.parseBuiltinGrepArgs({ pattern: '' }), null);
  assert.equal(betterGrep.parseBuiltinGrepArgs({ pattern: 'ERR', include: '!*.log' }), null);
  assert.equal(betterGrep.parseBuiltinGrepArgs({ pattern: 'ERR', include: '*.ts,*.js' }), null);

  const parsedNull = betterGrep.parseRgNullMatches(
    '/ws/weird:name-123-.txt\x0012:hello:world\n/ws/sub/a.log\x003:ok\r\n',
    '/ws',
  );
  assert.deepEqual(parsedNull, [
    { path: 'weird:name-123-.txt', lineNumber: 12, line: 'hello:world' },
    { path: 'sub/a.log', lineNumber: 3, line: 'ok' },
  ]);

  // Cross-repo + arbitrary search-root stratification: top 12 matches must cover all 4 buckets evenly & remain lossless
  const denseMatches = [];
  for (let i = 1; i <= 300; i++) denseMatches.push({ path: '/data/logs/case1218/rank0/a.log', lineNumber: i, line: `r0_${i}` });
  for (let i = 1; i <= 4; i++) denseMatches.push({ path: '/data/logs/case1218/rank1/b.log', lineNumber: i, line: `r1_${i}` });
  for (let i = 1; i <= 4; i++) denseMatches.push({ path: '/data/logs/case1218/rank2/c.log', lineNumber: i, line: `r2_${i}` });
  for (let i = 1; i <= 4; i++) denseMatches.push({ path: '/data/logs/case1218/summary.log', lineNumber: i, line: `sum_${i}` });
  const strat = betterGrep.stratifyGrepMatches(denseMatches, '/data/logs/case1218');
  assert.equal(strat.length, 312, 'stratifyGrepMatches must be 100% lossless');
  const top12Files = new Set(strat.slice(0, 12).map((m) => m.path));
  assert.equal(top12Files.size, 4, `expected all 4 buckets in top 12, got: ${[...top12Files]}`);

  // `attachBuiltinGrepEnhancer` must pass through remote `exec.host`, invalid args, and non-grep tools untouched
  const execHandlers = [];
  const enhancerCtx = {
    get: () => undefined,
    on: (ev, fn) => {
      if (ev === 'tools/execute') execHandlers.push(fn);
      return () => {
        const idx = execHandlers.indexOf(fn);
        if (idx >= 0) execHandlers.splice(idx, 1);
      };
    },
  };
  const enhancer = betterGrep.attachBuiltinGrepEnhancer(enhancerCtx, { rgBinPath: '/usr/bin/rg', resolvePython: () => null });
  let nextCount = 0;
  const fakeNext = async () => {
    nextCount += 1;
    return { isError: false, value: { ok: true }, content: [] };
  };
  await execHandlers[0]({ name: 'glob', arguments: { pattern: '*.ts' } }, fakeNext);
  await execHandlers[0]({ name: 'grep', host: { id: 'remote-1' }, arguments: { pattern: 'ERR' } }, fakeNext);
  await execHandlers[0]({ name: 'grep', arguments: { pattern: '' } }, fakeNext);
  assert.equal(nextCount, 3, 'glob, remote exec.host, and invalid grep args must pass straight through to next()');
  enhancer.dispose();
  assert.equal(execHandlers.length, 0);

  // Persistent PTY / terminal subprocess hook (`ctx.subprocess.spawnTerminal`) receives PATH shim + env
  const host = makeMockContext(tmpdir());
  let seenTermSpec = null;
  host.services.subprocess = {
    spawnTerminal(spec) {
      seenTermSpec = spec;
      return { ok: true };
    },
  };
  const sBg = host.makeFiberScope();
  await betterGrep.apply(sBg);
  host.services.subprocess.spawnTerminal({ argv: ['bash'], env: {} });
  assert.ok((seenTermSpec?.env?.PATH || '').startsWith(betterGrep.SHIM_BIN_DIR));
  assert.equal(seenTermSpec?.env?.ASCEND_BETTER_GREP_MAX_COLUMNS, '800');
  sBg.dispose();
});
