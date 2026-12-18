#!/usr/bin/env node
/**
 * Layer 3: Browser row config UI (`plugin/client.js`) verification.
 * Verifies native DSH primitives integration (`Input`, `Button`, `Tag`, `Switch`),
 * `plugins.row.config` registrations for both `ascend-source-stack` and `jit-hint`,
 * and DSH native `directory.browser` slot delegation.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { EventEmitter } from 'node:events';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const clientSrc = readFileSync(join(root, 'plugin/client.js'), 'utf8');

function loadClientModule() {
  let registered = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          registered = spec;
        },
      },
    },
  };
  vm.runInNewContext(clientSrc, sandbox, { filename: 'plugin/client.js' });
  assert.ok(registered, 'client.js must call window.__ModuleLoader__.load');
  assert.equal(registered.id, 'dsh-ascend-debug-toolkit');

  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      return [init, () => {}];
    },
    useEffect() {},
    useRef(init) {
      return { current: init };
    },
  };

  const fakePrimitives = {
    Button: function NativeButton(props) {
      return props;
    },
    Input: function NativeInput(props) {
      return props;
    },
    Tag: function NativeTag(props) {
      return props;
    },
    Switch: function NativeSwitch(props) {
      return props;
    },
    SegmentedControl: function NativeSegmentedControl(props) {
      return props;
    },
  };

  const mod = registered.factory((id) => {
    if (id === 'react') return fakeReact;
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return fakePrimitives;
    throw new Error(`Unexpected require: ${id}`);
  });
  return { mod, fakePrimitives };
}

function collectNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (pred(node)) out.push(node);
  for (const ch of node.children || []) collectNodes(ch, pred, out);
  return out;
}

test('client.js registers Source Stack and JIT Hints plugins.row.config using native DSH primitives', () => {
  const { mod, fakePrimitives } = loadClientModule();
  assert.deepEqual([...mod.inject], ['slots', 'locale', 'configForms']);

  const locales = new Map();
  const slots = new Map();
  const writes = new Map();
  const makeForm = (ns) => {
    const arr = [];
    writes.set(ns, arr);
    return {
      set: (k, v) => {
        arr.push([k, v]);
        return true;
      },
    };
  };

  const ctx = {
    effect: (fn) => fn(),
    locale: {
      register: (ns, dicts) => {
        locales.set(ns, dicts);
        return () => {};
      },
    },
    configForms: {
      get: (ns) => makeForm(ns),
    },
    slots: {
      inject: (name, fn) => {
        assert.equal(name, 'plugins.row.config');
        return fn();
      },
      register: (meta, Comp) => {
        slots.set(meta.key, { meta, Comp });
        return () => {};
      },
    },
  };

  mod.apply(ctx);

  // 1. Source Stack row config
  const ssDicts = locales.get('ascendSourceStack.settings');
  assert.ok(ssDicts?.zh && ssDicts?.en);
  assert.ok(!JSON.stringify(ssDicts).includes('--depth'), 'UI copy must never advertise --depth');
  assert.ok(!JSON.stringify(ssDicts).includes('浅克隆'), 'UI copy must not mention shallow cloning');
  assert.match(ssDicts.zh.syncHint, /完整克隆/);
  assert.match(ssDicts.en.syncHint, /full history, branches, and tags/i);

  const ssSlot = slots.get('dsh-ascend-debug-toolkit#ascend-source-stack');
  assert.ok(ssSlot, 'Expected plugins.row.config entry for ascend-source-stack');
  const ssInjected = ssSlot.meta.inject();

  const disabledTree = ssSlot.Comp({
    view: 'page',
    t: (k) => ssDicts.en[k] || k,
    useSourceStackForm: (sel) => sel({ status: 'unavailable', writable: false, value: {} }),
    setField: ssInjected.setField,
  });
  assert.match(String(disabledTree.children[0]), /Enable the/);

  const factoryCalls = [];
  const renderFactorySlot = (name, props) => {
    factoryCalls.push({ name, props });
    return { type: 'FactorySlot', props: { name, ...props }, children: [] };
  };

  const ssTree = ssSlot.Comp({
    view: 'page',
    t: (k) => ssDicts.en[k] || k,
    useSourceStackForm: (sel) => sel({ status: 'ready', writable: true, value: { sourceStackDir: '' } }),
    setField: ssInjected.setField,
    renderFactorySlot,
  });

  assert.equal(collectNodes(ssTree, (n) => n.type === fakePrimitives.Input).length, 1);
  assert.equal(collectNodes(ssTree, (n) => n.type === fakePrimitives.Button).length, 2);
  assert.equal(collectNodes(ssTree, (n) => n.type === fakePrimitives.Tag).length, 1);
  const segs = collectNodes(ssTree, (n) => n.type === fakePrimitives.SegmentedControl);
  assert.equal(segs.length, 1, 'Expected 1 native SegmentedControl for syncConcurrency');
  assert.equal(segs[0].props.value, '16');
  segs[0].props.onChange('32');
  assert.equal(factoryCalls.length, 1);
  assert.equal(factoryCalls[0].name, 'directory.browser');

  factoryCalls[0].props.onPicked('/opt/ascend-source-stack');
  assert.deepEqual(writes.get('ascend-source-stack'), [
    ['syncConcurrency', 32],
    ['sourceStackDir', '/opt/ascend-source-stack'],
  ]);

  // 2. JIT Hints row config
  const jitDicts = locales.get('ascendJitHint.settings');
  assert.ok(jitDicts?.zh && jitDicts?.en);
  assert.ok(!JSON.stringify(jitDicts).includes('三条规则'), 'JIT UI copy must not hardcode rule counts');

  const jitSlot = slots.get('dsh-ascend-debug-toolkit#jit-hint');
  assert.ok(jitSlot, 'Expected plugins.row.config entry for jit-hint');
  const jitInjected = jitSlot.meta.inject();

  const jitTree = jitSlot.Comp({
    view: 'page',
    t: (k) => jitDicts.zh[k] || k,
    useJitHintForm: (sel) => sel({
      status: 'ready',
      writable: true,
      value: { sqliteDbSteer: true, structuredDataHint: false, largeLogTreeSteer: true },
    }),
    setField: jitInjected.setField,
  });

  const switches = collectNodes(jitTree, (n) => n.type === fakePrimitives.Switch);
  assert.equal(switches.length, 3, 'Expected 3 native DSH Switch controls for JIT rules');
  assert.equal(switches[0].props.checked, true);
  assert.equal(switches[1].props.checked, false);
  assert.equal(switches[2].props.checked, true);

  switches[0].props.onChange(false);
  assert.deepEqual(writes.get('jit-hint'), [['sqliteDbSteer', false]]);
});

function createStatefulHarness(fetchImpl) {
  let registered = null;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          registered = spec;
        },
      },
    },
    globalThis: { fetch: fetchImpl },
    fetch: fetchImpl,
    setInterval,
    clearInterval,
  };
  vm.runInNewContext(clientSrc, sandbox, { filename: 'plugin/client.js' });

  let states = [];
  let refs = [];
  let effects = [];
  let effectCleanups = [];
  let stateIdx = 0;
  let refIdx = 0;
  let effectIdx = 0;
  let pendingEffects = [];
  let renderFn = null;

  const depsChanged = (prev, next) => {
    if (!prev || !next) return true;
    if (prev.length !== next.length) return true;
    return next.some((v, i) => !Object.is(v, prev[i]));
  };

  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(init) {
      const idx = stateIdx++;
      if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
      const setVal = (next) => {
        const prev = states[idx];
        const resolved = typeof next === 'function' ? next(prev) : next;
        if (!Object.is(prev, resolved)) {
          states[idx] = resolved;
          if (renderFn) queueMicrotask(renderFn);
        }
      };
      return [states[idx], setVal];
    },
    useRef(init) {
      const idx = refIdx++;
      if (!(idx in refs)) refs[idx] = { current: init };
      return refs[idx];
    },
    useEffect(cb, deps) {
      const idx = effectIdx++;
      const prev = effects[idx];
      if (!prev || depsChanged(prev.deps, deps)) {
        effects[idx] = { deps };
        pendingEffects.push({ idx, cb });
      }
    },
  };

  const fakePrimitives = {
    Button: (p) => p,
    Input: (p) => p,
    Tag: (p) => p,
    Switch: (p) => p,
    SegmentedControl: (p) => p,
  };

  const mod = registered.factory((id) => {
    if (id === 'react') return fakeReact;
    if (id === '@deepseek-ai/dsh-client-ui-primitives/client') return fakePrimitives;
    throw new Error(`Unexpected require: ${id}`);
  });

  const slots = new Map();
  const locales = new Map();
  mod.apply({
    effect: (fn) => fn(),
    locale: { register: (ns, dicts) => { locales.set(ns, dicts); return () => {}; } },
    configForms: { get: () => ({ set: () => true }) },
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta, Comp) => { slots.set(meta.key, { meta, Comp }); return () => {}; },
    },
  });

  function mount(Comp, getProps) {
    states = [];
    refs = [];
    effects = [];
    effectCleanups = [];
    let lastTree = null;
    const render = () => {
      stateIdx = 0;
      refIdx = 0;
      effectIdx = 0;
      pendingEffects = [];
      lastTree = Comp(getProps());
      const toRun = pendingEffects;
      pendingEffects = [];
      for (const { idx, cb } of toRun) {
        if (typeof effectCleanups[idx] === 'function') effectCleanups[idx]();
        effectCleanups[idx] = cb();
      }
      return lastTree;
    };
    renderFn = render;
    render();
    return {
      rerender: render,
      unmount: () => {
        renderFn = null;
        for (const fn of effectCleanups) {
          if (typeof fn === 'function') fn();
        }
        effectCleanups = [];
      },
      getTree: () => lastTree,
    };
  }

  return { slots, locales, mount };
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

test('SourceStackConfig and JitHintConfig persist edits via flicker-free Host config endpoints without setField loops', async () => {
  const fetchCalls = [];
  const makeStatusPayload = ({ configuredDir, resolvedConfiguredDir, targetDir, finishedAt, syncConcurrency = 16 }) => ({
    configuredDir,
    resolvedConfiguredDir: resolvedConfiguredDir ?? configuredDir,
    syncConcurrency,
    envDir: '',
    suggestedDir: targetDir,
    manifestTotal: 96,
    modelsManifestTotal: 256,
    missingCount: 0,
    sourceStack: {
      path: targetDir,
      exists: true,
      isDirectory: true,
      layout: 'parent',
      totalRepos: 96,
      shallowRepos: 0,
      totalModels: 256,
      shallowModels: 0,
    },
    sync: {
      status: 'completed',
      targetDir,
      total: 1,
      completed: 1,
      cloned: 1,
      updated: 0,
      repaired: 0,
      failed: 0,
      retrying: false,
      currentRepos: [],
      failures: [],
      finishedAt,
    },
  });

  // Case 1: Already configured (exact POSIX path) — repeated mounts must emit 0 setField / 0 POST /config
  let currentPayload = makeStatusPayload({
    configuredDir: '/tmp/dsh-adt-stack',
    targetDir: '/tmp/dsh-adt-stack',
    finishedAt: 1797583279190,
  });
  let jitRules = { sqliteDbSteer: true, structuredDataHint: true, largeLogTreeSteer: true };
  const h1 = createStatefulHarness(async (url, opts) => {
    const method = opts?.method || 'GET';
    const body = opts?.body ? JSON.parse(opts.body) : null;
    fetchCalls.push({ url, method, body });
    if (url === '/ascend-debug-toolkit/config' && method === 'POST') {
      const nextDir = typeof body.sourceStackDir === 'string' ? body.sourceStackDir : currentPayload.configuredDir;
      const nextConc = Number(body.syncConcurrency) || currentPayload.syncConcurrency;
      currentPayload = makeStatusPayload({
        configuredDir: nextDir,
        resolvedConfiguredDir: nextDir,
        targetDir: currentPayload.sync.targetDir,
        finishedAt: currentPayload.sync.finishedAt,
        syncConcurrency: nextConc,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          configuredDir: nextDir,
          resolvedConfiguredDir: nextDir,
          syncConcurrency: nextConc,
        }),
      };
    }
    if (url === '/ascend-debug-toolkit-jit/config') {
      if (method === 'POST' && body) jitRules = { ...jitRules, ...body };
      return { ok: true, status: 200, json: async () => ({ ok: true, rules: { ...jitRules } }) };
    }
    return { ok: true, status: 200, json: async () => currentPayload };
  });
  const ssSlot = h1.slots.get('dsh-ascend-debug-toolkit#ascend-source-stack');
  const jitSlot = h1.slots.get('dsh-ascend-debug-toolkit#jit-hint');
  const en = h1.locales.get('ascendSourceStack.settings').en;
  const jitEn = h1.locales.get('ascendJitHint.settings').en;
  const setCalls = [];
  const makeProps = (configuredDir, view = 'page') => ({
    view,
    t: (k) => en[k] || k,
    useSourceStackForm: (sel) => sel({
      status: 'ready',
      writable: true,
      value: { sourceStackDir: configuredDir, syncConcurrency: 16 },
    }),
    setField: (k, v) => {
      setCalls.push([k, v]);
      return true;
    },
  });

  for (let i = 0; i < 3; i++) {
    const inst = h1.mount(ssSlot.Comp, () => makeProps('/tmp/dsh-adt-stack'));
    await flushMicrotasks();
    inst.unmount();
  }
  assert.equal(setCalls.length, 0, 'Must never call setField when configuredDir already equals sync.targetDir');
  assert.equal(fetchCalls.filter((c) => c.method === 'POST').length, 0, 'Must never POST /config when already configured');
  assert.equal(fetchCalls.length, 3, 'Expected exactly 1 /status fetch per mount without extra refetch');

  // Case 2: Switching concurrency uses POST /ascend-debug-toolkit/config with 0 setField calls (zero client reload)
  fetchCalls.length = 0;
  let inst = h1.mount(ssSlot.Comp, () => makeProps('/tmp/dsh-adt-stack'));
  await flushMicrotasks();
  const seg = collectNodes(inst.getTree(), (n) => typeof n.props?.onChange === 'function' && n.props?.id === 'adt-ss-concurrency')[0];
  assert.ok(seg, 'Expected SegmentedControl for concurrency');
  seg.props.onChange('32');
  await flushMicrotasks();
  assert.equal(setCalls.length, 0, 'Changing concurrency must not call setField / settings/mutate');
  assert.deepEqual(
    fetchCalls.filter((c) => c.url === '/ascend-debug-toolkit/config'),
    [{ url: '/ascend-debug-toolkit/config', method: 'POST', body: { syncConcurrency: 32 } }],
  );
  // Clicking already-selected 32 again is a no-op
  const segAfter = collectNodes(inst.getTree(), (n) => typeof n.props?.onChange === 'function' && n.props?.id === 'adt-ss-concurrency')[0];
  assert.equal(segAfter.props.value, '32');
  segAfter.props.onChange('32');
  await flushMicrotasks();
  assert.equal(fetchCalls.filter((c) => c.url === '/ascend-debug-toolkit/config').length, 1);
  inst.unmount();

  // Case 3: Windows path casing/slash difference & tilde path resolvedConfiguredDir — 0 writes
  fetchCalls.length = 0;
  currentPayload = makeStatusPayload({
    configuredDir: 'C:/Users/Delva/AppData/Local/dsh-ascend-source-stack/',
    targetDir: 'C:\\Users\\Delva\\AppData\\Local\\dsh-ascend-source-stack',
    finishedAt: 1797583279191,
  });
  inst = h1.mount(ssSlot.Comp, () => makeProps('C:/Users/Delva/AppData/Local/dsh-ascend-source-stack/'));
  await flushMicrotasks();
  inst.unmount();
  assert.equal(setCalls.length, 0);
  assert.equal(fetchCalls.filter((c) => c.method === 'POST').length, 0, 'Windows slash/case variant must not POST /config');

  currentPayload = makeStatusPayload({
    configuredDir: '~/dsh-ascend-source-stack',
    resolvedConfiguredDir: '/home/tester/dsh-ascend-source-stack',
    targetDir: '/home/tester/dsh-ascend-source-stack',
    finishedAt: 1797583279192,
  });
  inst = h1.mount(ssSlot.Comp, () => makeProps('~/dsh-ascend-source-stack'));
  await flushMicrotasks();
  inst.unmount();
  assert.equal(setCalls.length, 0);
  assert.equal(fetchCalls.filter((c) => c.method === 'POST').length, 0, 'Tilde configuredDir matching resolvedConfiguredDir must not POST /config');

  // Case 4: Empty configuredDir persists sync.targetDir ONCE via POST /config (0 setField), then stops on remount
  fetchCalls.length = 0;
  currentPayload = makeStatusPayload({
    configuredDir: '',
    resolvedConfiguredDir: '',
    targetDir: '/tmp/dsh-adt-first-sync',
    finishedAt: 1797583279193,
  });
  inst = h1.mount(ssSlot.Comp, () => makeProps(''));
  await flushMicrotasks();
  inst.unmount();
  assert.equal(setCalls.length, 0, 'First-sync auto-save must use /config instead of setField');
  assert.deepEqual(
    fetchCalls.filter((c) => c.url === '/ascend-debug-toolkit/config'),
    [{ url: '/ascend-debug-toolkit/config', method: 'POST', body: { sourceStackDir: '/tmp/dsh-adt-first-sync' } }],
  );

  // Remount after auto-save: 0 further POST /config calls
  inst = h1.mount(ssSlot.Comp, () => makeProps(''));
  await flushMicrotasks();
  inst.unmount();
  assert.equal(fetchCalls.filter((c) => c.url === '/ascend-debug-toolkit/config').length, 1);

  // Case 5: JitHintConfig toggles rules via POST /ascend-debug-toolkit-jit/config with 0 setField calls
  fetchCalls.length = 0;
  inst = h1.mount(jitSlot.Comp, () => ({
    view: 'page',
    t: (k) => jitEn[k] || k,
    useJitHintForm: (sel) => sel({
      status: 'ready',
      writable: true,
      value: { sqliteDbSteer: true, structuredDataHint: true, largeLogTreeSteer: true },
    }),
    setField: (k, v) => {
      setCalls.push([k, v]);
      return true;
    },
  }));
  await flushMicrotasks();
  const switches = collectNodes(inst.getTree(), (n) => typeof n.props?.checked === 'boolean' && typeof n.props?.onChange === 'function');
  assert.equal(switches.length, 3);
  switches[0].props.onChange(false);
  await flushMicrotasks();
  assert.equal(setCalls.length, 0, 'Toggling JIT rule must not call setField / settings/mutate');
  assert.deepEqual(
    fetchCalls.filter((c) => c.url === '/ascend-debug-toolkit-jit/config' && c.method === 'POST'),
    [{ url: '/ascend-debug-toolkit-jit/config', method: 'POST', body: { sqliteDbSteer: false } }],
  );
  inst.unmount();

  // Case 6: summary view must not issue any fetch or setField calls
  fetchCalls.length = 0;
  inst = h1.mount(ssSlot.Comp, () => makeProps('/tmp/dsh-adt-stack', 'summary'));
  await flushMicrotasks();
  inst.unmount();
  assert.equal(fetchCalls.length, 0, 'summary view must not fetch /status');
  assert.equal(setCalls.length, 0, 'summary view must not call setField');
});

test('Host /config endpoints persist Source Stack and JIT prefs across restarts and enforce owner auth', async () => {
  const sourceStackMod = await import('../../plugin/source-stack.mjs');
  const jitHintMod = await import('../../plugin/jit-hint.mjs');
  const tmpProfile = mkdtempSync(join(tmpdir(), 'adt-prefs-test-'));

  const makeMockCtx = () => {
    const routes = [];
    const services = new Map();
    const ctx = {
      fiber: {},
      effect: () => {},
      on: () => () => {},
      provide: (k, v) => services.set(k, v),
      get: (k) => (k === 'profileContext' ? { dir: tmpProfile } : services.get(k)),
      inject: (deps, fn) => {
        if (deps.includes('webServer')) {
          fn({
            effect: (cb) => cb(),
            webServer: {
              register: (spec) => {
                routes.push(spec);
                return () => {};
              },
            },
          });
        }
      },
    };
    return { ctx, routes, services };
  };

  const invokeRoute = async (route, { method, url, body, owner = true }) => {
    const req = new EventEmitter();
    req.method = method;
    req.url = url;
    let statusCode = 0;
    let rawRes = '';
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk) {
        rawRes += String(chunk || '');
      },
    };
    const p = route.handler(req, res, { principal: { kind: owner ? 'owner' : 'guest' } });
    if (body !== undefined) req.emit('data', Buffer.from(JSON.stringify(body)));
    req.emit('end');
    await p;
    return { statusCode, data: JSON.parse(rawRes) };
  };

  try {
    const first = makeMockCtx();
    await sourceStackMod.apply(first.ctx, { sourceStackDir: '/initial/dir', syncConcurrency: 16 });
    await jitHintMod.apply(first.ctx, { sqliteDbSteer: true, structuredDataHint: true, largeLogTreeSteer: true });
    const ssRoute = first.routes.find((r) => r.path === '/ascend-debug-toolkit');
    const jitRoute = first.routes.find((r) => r.path === '/ascend-debug-toolkit-jit');
    assert.ok(ssRoute && jitRoute);

    // Non-owner rejected with 403
    const denied = await invokeRoute(ssRoute, { method: 'POST', url: '/ascend-debug-toolkit/config', body: { syncConcurrency: 32 }, owner: false });
    assert.equal(denied.statusCode, 403);
    const jitDenied = await invokeRoute(jitRoute, { method: 'POST', url: '/ascend-debug-toolkit-jit/config', body: { sqliteDbSteer: false }, owner: false });
    assert.equal(jitDenied.statusCode, 403);

    // Owner updates concurrency only — sourceStackDir falls back to rawConfig
    const r1 = await invokeRoute(ssRoute, { method: 'POST', url: '/ascend-debug-toolkit/config', body: { syncConcurrency: 32 } });
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.data.syncConcurrency, 32);
    assert.equal(r1.data.configuredDir, '/initial/dir');

    // Owner updates directory and JIT rule
    const r2 = await invokeRoute(ssRoute, { method: 'POST', url: '/ascend-debug-toolkit/config', body: { sourceStackDir: '/updated/dir' } });
    assert.equal(r2.statusCode, 200);
    assert.equal(r2.data.configuredDir, '/updated/dir');
    assert.equal(first.services.get('ascendSourceStack').getDir(), '/updated/dir');

    const r3 = await invokeRoute(jitRoute, { method: 'POST', url: '/ascend-debug-toolkit-jit/config', body: { sqliteDbSteer: false } });
    assert.equal(r3.statusCode, 200);
    assert.deepEqual(r3.data.rules, { sqliteDbSteer: false, structuredDataHint: true, largeLogTreeSteer: true });

    // Simulated restart: fresh apply() with old rawConfig still loads persisted prefs
    const second = makeMockCtx();
    await sourceStackMod.apply(second.ctx, { sourceStackDir: '/initial/dir', syncConcurrency: 16 });
    await jitHintMod.apply(second.ctx, { sqliteDbSteer: true, structuredDataHint: true, largeLogTreeSteer: true });
    const ssRoute2 = second.routes.find((r) => r.path === '/ascend-debug-toolkit');
    const jitRoute2 = second.routes.find((r) => r.path === '/ascend-debug-toolkit-jit');

    const st2 = await invokeRoute(ssRoute2, { method: 'GET', url: '/ascend-debug-toolkit/status' });
    assert.equal(st2.statusCode, 200);
    assert.equal(st2.data.configuredDir, '/updated/dir');
    assert.equal(st2.data.syncConcurrency, 32);

    const jit2 = await invokeRoute(jitRoute2, { method: 'GET', url: '/ascend-debug-toolkit-jit/config' });
    assert.equal(jit2.statusCode, 200);
    assert.deepEqual(jit2.data.rules, { sqliteDbSteer: false, structuredDataHint: true, largeLogTreeSteer: true });
  } finally {
    rmSync(tmpProfile, { recursive: true, force: true });
  }
});
