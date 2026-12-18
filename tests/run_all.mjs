#!/usr/bin/env node
/**
 * Unified 5-layer verification runner for `dsh-ascend-debug-toolkit`.
 *
 * Usage:
 *   node tests/run_all.mjs              # Run Layers 1–4 (unit + GNU diff + UI + live DSH 0.3.0-rc.3)
 *   node tests/run_all.mjs --with-bench # Also run Layer 5 real-corpus micro-benchmarks
 */

import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const withBench = process.argv.includes('--with-bench');

const stages = [
  { name: 'Layer 1 — Stealth Better Grep CLI GNU Differential', cmd: 'python3', args: ['tests/unit/test_grep_cli.py'] },
  { name: 'Layer 2 — Independent Tool Isolation & Hook Lifecycle', cmd: 'node', args: ['--test', 'tests/unit/test_plugin_unit.mjs'] },
  { name: 'Layer 3 — Native Row Config UI & Directory Picker Integration', cmd: 'node', args: ['--test', 'tests/unit/test_client_panel.mjs'] },
  { name: 'Layer 4 — Live DSH End-to-End Install & Per-Tool ON/OFF Matrix', cmd: 'node', args: ['--test', 'tests/integration/test_dsh_live_install.mjs'] },
];

if (withBench) {
  stages.push({ name: 'Layer 5 — Real-Corpus Micro-Benchmarks', cmd: 'python3', args: ['tests/integration/bench_micro.py'] });
}

const t0All = Date.now();
for (const s of stages) {
  const t0 = Date.now();
  console.log(`\n=== ${s.name} ===`);
  const res = spawnSync(s.cmd, s.args, { cwd: PKG_ROOT, stdio: 'inherit', env: process.env });
  const dt = ((Date.now() - t0) / 1000).toFixed(2);
  if (res.status !== 0) {
    console.error(`FAIL (${dt}s): ${s.name}`);
    process.exit(res.status || 1);
  }
  console.log(`PASS (${dt}s): ${s.name}`);
}

console.log(`\nALL ${stages.length} VERIFICATION LAYERS PASSED in ${((Date.now() - t0All) / 1000).toFixed(2)}s.`);
