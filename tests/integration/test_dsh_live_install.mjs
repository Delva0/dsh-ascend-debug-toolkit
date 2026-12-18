#!/usr/bin/env node
/**
 * Layer 4: Real End-to-End DSH 0.3.0-rc.3 Live Installation & 7-Scenario Multi-Tool Suite.
 *
 * Installs `dsh-ascend-debug-toolkit` via real `dsh plugin --profile headless add file:<tgz>`,
 * verifies all 4 independent tool rows in `--dump-config` / `--dump-config-schema`, and runs
 * 7 multi-scenario workflows with per-row native ON/OFF toggling against real `dsh --profile headless`
 * (including Linux `bwrap` `workspace-write` & `read-only` sandboxing).
 *
 * Writes structured evidence to `results/integration_matrix_results.json`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { provisionSqliteBinary } from '../../scripts/provision-analysis-env.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const RESULTS_DIR = join(PKG_ROOT, 'results');
const RESULTS_PATH = join(RESULTS_DIR, 'integration_matrix_results.json');

function startScriptedLlmServer(scriptedTurns) {
  const recordedRequests = [];
  let turnIdx = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let parsed = {};
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        // ignore
      }
      const toolNames = (parsed.tools || []).map((t) => t.function?.name || t.name).filter(Boolean).sort();
      const systemMsgs = (parsed.messages || [])
        .filter((m) => m.role === 'system')
        .map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
      const toolMsgs = (parsed.messages || [])
        .filter((m) => m.role === 'tool')
        .map((m) => ({
          tool_call_id: m.tool_call_id,
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        }));
      recordedRequests.push({
        turn: turnIdx,
        toolNames,
        systemText: systemMsgs.join('\n'),
        toolResultsCount: toolMsgs.length,
        lastToolResult: toolMsgs.length > 0 ? toolMsgs[toolMsgs.length - 1].content : null,
      });

      const step = scriptedTurns[turnIdx] || { finalText: 'DONE' };
      turnIdx += 1;

      const stream = Boolean(parsed.stream);
      const id = `chatcmpl-test-${turnIdx}`;
      const model = parsed.model || 'mock-ds';

      if (!stream) {
        const message = step.toolCalls
          ? {
              role: 'assistant',
              content: '',
              tool_calls: step.toolCalls.map((tc, i) => ({
                id: `call_${turnIdx}_${i}`,
                type: 'function',
                function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
              })),
            }
          : { role: 'assistant', content: step.finalText || 'DONE' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message, finish_reason: step.toolCalls ? 'tool_calls' : 'stop' }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }),
        );
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const emit = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      if (step.toolCalls) {
        emit({
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: step.toolCalls.map((tc, i) => ({
                  index: i,
                  id: `call_${turnIdx}_${i}`,
                  type: 'function',
                  function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
                })),
              },
              finish_reason: null,
            },
          ],
        });
        emit({
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        });
      } else {
        emit({
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: step.finalText || 'DONE' }, finish_reason: null }],
        });
        emit({
          id,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
        });
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });

  return new Promise((resolveStart) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolveStart({
        port: addr.port,
        baseURL: `http://127.0.0.1:${addr.port}/v1`,
        recordedRequests,
        close: () =>
          new Promise((r) => {
            server.closeAllConnections?.();
            server.close(r);
          }),
      });
    });
  });
}

function buildOverlayPatch(baseURL, rowPatches = []) {
  const lines = [
    '- id: agent-default-model',
    '  config:',
    '    provider: mock-local',
    '    model: mock-ds',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      mock-local:',
    '        api: openai-completions',
    '        apiKeyEnv: MOCK_LLM_KEY',
    `        baseURL: ${baseURL}`,
    '        defaultMaxTokens: 4096',
    '        compat:',
    '          supportsDeveloperRole: false',
    '          supportsStore: false',
    '          supportsUsageInStreaming: true',
    '          maxTokensField: max_tokens',
    '        models:',
    '          - id: mock-ds',
    '            contextWindow: 131072',
    '            maxTokens: 4096',
    '- {id: otel, disabled: true}',
    '- {id: session-telemetry-otel, disabled: true}',
    '- {id: session-title-llm, disabled: true}',
    '- {id: tool-web, disabled: true}',
    '- {id: web, disabled: true}',
    '- {id: web-fetch-http, disabled: true}',
    '- {id: web-search-deepseek, disabled: true}',
    '- {id: web-deepseek-api, disabled: true}',
    '- {id: permission, disabled: true}',
    '- id: approval',
    '  config:',
    '    policy: never',
  ];
  for (const patch of rowPatches) {
    lines.push(`- id: ${patch.id}`);
    if (typeof patch.disabled === 'boolean') {
      lines.push(`  disabled: ${patch.disabled}`);
    }
    if (patch.config && Object.keys(patch.config).length > 0) {
      lines.push('  config:');
      for (const [k, v] of Object.entries(patch.config)) {
        lines.push(`    ${k}: ${JSON.stringify(v)}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function runDshHeadless({ dshHome, cwd, patchPath, prompt, permissionMode = 'workspace-write', timeoutMs = 45000 }) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn('dsh', ['--profile', 'headless', '--patch', patchPath, '--json', prompt], {
      cwd,
      env: {
        ...process.env,
        DSH_HOME: dshHome,
        DSH_PERMISSION_MODE: permissionMode,
        MOCK_LLM_KEY: 'local-test-key',
        ASCEND_ANALYSIS_ENV_NO_AUTO_INSTALL: '1',
        DSH_OTEL_ENABLED: 'false',
        OTEL_SDK_DISABLED: 'true',
        NO_PROXY: '127.0.0.1,localhost',
        no_proxy: '127.0.0.1,localhost',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectRun(new Error(`dsh headless timed out after ${timeoutMs}ms\nstderr: ${Buffer.concat(errChunks).toString('utf8')}`));
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const events = stdout
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return { raw: l };
          }
        });
      resolveRun({ code, stdout, stderr, events });
    });
  });
}

function toolResultsFromEvents(events) {
  return events
    .filter((e) => e.type === 'tool_result')
    .map((e) => ({
      tool: e.tool,
      status: e.status,
      result: typeof e.result === 'string' ? e.result : JSON.stringify(e.result || ''),
    }));
}

test('Real DSH 0.3.0-rc.3 install + 7 multi-scenario workflows + per-tool native row ablations', { timeout: 240000 }, async () => {
  const workRoot = mkdtempSync(join(tmpdir(), 'dsh-adt-live-'));
  const dshHome = join(workRoot, 'dsh-home');
  const packDir = join(workRoot, 'pack');
  const wsDir = join(workRoot, 'workspace');
  mkdirSync(dshHome, { recursive: true });
  mkdirSync(packDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });

  const evidence = {
    generated_at: new Date().toISOString(),
    dsh_version: execFileSync('dsh', ['--version'], { encoding: 'utf8' }).trim(),
    node_version: process.version,
    scenarios: [],
  };

  try {
    // ── Step 0: Pack and install into isolated DSH 0.3.0-rc.3 headless profile ──
    const t0Install = Date.now();
    const [{ filename }] = JSON.parse(
      execFileSync('npm', ['pack', '--json', '--pack-destination', packDir], {
        cwd: PKG_ROOT,
        encoding: 'utf8',
      }),
    );
    const tgzPath = join(packDir, filename);
    execFileSync('dsh', ['plugin', '--profile', 'headless', 'add', `file:${tgzPath}`], {
      env: { ...process.env, DSH_HOME: dshHome, ASCEND_ANALYSIS_ENV_NO_AUTO_INSTALL: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const installMs = Date.now() - t0Install;

    const dumpedConfig = execFileSync('dsh', ['--profile', 'headless', '--dump-config'], {
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
    });
    for (const rowId of ['better-grep', 'persistent-tmp', 'jit-hint', 'ascend-source-stack']) {
      assert.match(dumpedConfig, new RegExp(`id:\\s*${rowId}`), `${rowId} must appear in composed config`);
    }

    const schemaRun = spawnSync('dsh', ['--profile', 'headless', '--dump-config-schema'], {
      env: { ...process.env, DSH_HOME: dshHome },
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const dumpedSchema = schemaRun.stdout || '';
    assert.ok(
      dumpedSchema.length > 1000
      && dumpedSchema.includes('sourceStackDir')
      && dumpedSchema.includes('sqliteDbSteer')
      && dumpedSchema.includes('structuredDataHint')
      && dumpedSchema.includes('largeLogTreeSteer'),
      'Expected sourceStackDir and 3 JIT rule toggle schemas',
    );
    JSON.parse(dumpedSchema);
    evidence.install = {
      status: 'PASS',
      install_ms: installMs,
      artifact: filename,
      rows_verified: ['better-grep', 'persistent-tmp', 'jit-hint', 'ascend-source-stack'],
    };

    // ── Build realistic multi-scenario workspace fixtures ───────────────────
    const reposDir = join(wsDir, 'repos');
    for (const [idx, rel] of ['orgA/repo1', 'orgA/repo2', 'orgB/repo3', 'orgB/repo4'].entries()) {
      const rd = join(reposDir, rel);
      mkdirSync(join(rd, '.git'), { recursive: true });
      writeFileSync(join(rd, '.git', 'HEAD'), 'ref: refs/heads/main\nMATCH_TOKEN git_internal\n');
      const lines = Array.from({ length: idx === 0 ? 60 : 2 }, (_, k) => `MATCH_TOKEN line_${k} in ${rel}`);
      writeFileSync(join(rd, 'mod.py'), lines.join('\n') + '\n');
    }
    mkdirSync(join(reposDir, 'orgA/repo1/.github/workflows'), { recursive: true });
    writeFileSync(join(reposDir, 'orgA/repo1/.github/workflows/ci.yml'), 'aop_single_enabled: false\ntimeout: 120\n');
    const blobDir = join(wsDir, 'blobs');
    mkdirSync(blobDir, { recursive: true });
    writeFileSync(
      join(blobDir, 'minified.json'),
      `{"pad":"${'a'.repeat(15000)}","NEEDLE_HIT":99,"tail":"${'b'.repeat(15000)}"}\n`,
    );

    const logForensicsDir = join(wsDir, 'forensics_logs');
    mkdirSync(logForensicsDir, { recursive: true });
    writeFileSync(
      join(logForensicsDir, 'Thermal.log.1.gz'),
      gzipSync(Buffer.from('2026-12-10 INFO ok\n2026-12-10 ERROR ThermalTrip temp=105C\n')),
    );
    writeFileSync(
      join(logForensicsDir, 'linux_kernel_log'),
      Buffer.concat([
        Buffer.from('[  12.000] ascend_drv: ready\n'),
        Buffer.alloc(128, 0),
        Buffer.from('[  14.555] mctp_pcie: link down err=-110\n'),
        Buffer.alloc(256, 0),
      ]),
    );
    writeFileSync(
      join(logForensicsDir, 'driver.elf'),
      Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]), Buffer.from('ThermalTrip mctp_pcie'), Buffer.alloc(256, 0)]),
    );

    const profDir = join(wsDir, 'profiling');
    mkdirSync(profDir, { recursive: true });
    const dbPath = join(profDir, 'ascend_prof.db');
    execFileSync(
      'python3',
      [
        '-c',
        `import sqlite3; c=sqlite3.connect(${JSON.stringify(dbPath)}); ` +
          `c.execute("CREATE TABLE ENUM_API_TYPE(id INT, name TEXT)"); ` +
          `c.execute("INSERT INTO ENUM_API_TYPE VALUES (20000,'acl'),(5500,'communication')"); c.commit(); c.close()`,
      ],
      { encoding: 'utf8' },
    );
    writeFileSync(join(profDir, 'metrics_dump.json'), '{"rows":[' + '"entry",'.repeat(35000) + '"end"]}');

    const plogDir = join(wsDir, 'plog_60');
    mkdirSync(plogDir, { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(plogDir, `plog_${i}.log`), `INFO rank=${i} ok\n`);

    const clonedGitDir = join(wsDir, 'cloned_git_60');
    mkdirSync(join(clonedGitDir, '.git'), { recursive: true });
    for (let i = 0; i < 60; i++) writeFileSync(join(clonedGitDir, `src_${i}.py`), `val = ${i}\n`);

    // 5. External read-only Source Stack directory (outside workspace, NO .git dirs)
    const extSourceStack = join(workRoot, 'source_stack_ro');
    const extRepoDir = join(extSourceStack, 'cann', 'runtime');
    mkdirSync(extRepoDir, { recursive: true });
    for (let i = 0; i < 55; i++) writeFileSync(join(extRepoDir, `rt_${i}.cc`), `const int RT_CODE_${i} = ${i};\n`);

    const runScenario = async (name, rowPatches, turns, verifyFn, permMode = 'workspace-write') => {
      const t0 = Date.now();
      const srv = await startScriptedLlmServer(turns);
      const patchPath = join(workRoot, `patch-${name}.yml`);
      writeFileSync(patchPath, buildOverlayPatch(srv.baseURL, rowPatches));
      try {
        const res = await runDshHeadless({
          dshHome,
          cwd: wsDir,
          patchPath,
          prompt: `Run verification scenario ${name}.`,
          permissionMode: permMode,
        });
        assert.equal(res.code, 0, `${name} exited with ${res.code}\nstderr: ${res.stderr}`);
        const toolResults = toolResultsFromEvents(res.events);
        const metrics = verifyFn({ res, toolResults, requests: srv.recordedRequests });
        const sanitizedPatches = JSON.parse(JSON.stringify(rowPatches).replaceAll(workRoot, '<workRoot>'));
        evidence.scenarios.push({
          scenario: name,
          status: 'PASS',
          elapsed_ms: Date.now() - t0,
          permission_mode: permMode,
          row_patches: sanitizedPatches,
          ...metrics,
        });
      } finally {
        await srv.close();
      }
    };

    // ── S1: Stealth Better Grep + Native `tool:grep` & `tool:glob` Preserved (ON vs OFF) ──
    await runScenario(
      'S1_better_grep_ON',
      [],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Verify shim PATH, hidden CI search, and .git skip',
                command:
                  'which grep; which egrep; which fgrep; which rg; ' +
                  'egrep -rn "aop_single_enabled|timeout" repos; echo "---GIT---"; ' +
                  'grep -rl "git_internal" repos || echo "GIT_SKIPPED"',
              },
            },
            {
              name: 'glob',
              arguments: { pattern: '*', path: 'forensics_logs' },
            },
            {
              name: 'grep',
              arguments: { pattern: 'ThermalTrip|mctp_pcie', path: 'forensics_logs' },
            },
            {
              name: 'grep',
              arguments: { pattern: 'MATCH_TOKEN', path: 'repos' },
            },
            {
              name: 'grep',
              arguments: { pattern: 'NEEDLE_HIT', path: 'blobs' },
            },
          ],
        },
        { finalText: 'S1_ON_OK' },
      ],
      ({ toolResults, requests }) => {
        const offered = requests[0].toolNames;
        assert.ok(offered.includes('grep') && offered.includes('glob'), 'native grep and glob must remain enabled');
        const bashOut = toolResults[0].result;
        assert.match(bashOut, /dsh-ascend-debug-toolkit\/bin\/grep/);
        assert.match(bashOut, /dsh-ascend-debug-toolkit\/bin\/egrep/);
        assert.match(bashOut, /dsh-ascend-debug-toolkit\/bin\/fgrep/);
        assert.match(bashOut, /dsh-ascend-debug-toolkit\/bin\/rg/);
        assert.match(bashOut, /aop_single_enabled: false/);
        assert.match(bashOut, /GIT_SKIPPED/);
        const globOut = toolResults[1].result;
        assert.match(globOut, /linux_kernel_log|Thermal\.log\.1\.gz/, `native tool:glob failed: ${globOut}`);
        const toolGrepForensic = toolResults[2].result;
        assert.match(toolGrepForensic, /ThermalTrip/, `native tool:grep missed .gz: ${toolGrepForensic}`);
        assert.match(toolGrepForensic, /mctp_pcie/, `native tool:grep missed NUL log: ${toolGrepForensic}`);
        const toolGrepRepo = toolResults[3].result;
        assert.match(toolGrepRepo, /Found 66 matches/, `native tool:grep fast path count mismatch: ${toolGrepRepo}`);
        for (const repo of ['orgA/repo1', 'orgA/repo2', 'orgB/repo3', 'orgB/repo4']) {
          assert.ok(toolGrepRepo.includes(repo), `native tool:grep missed ${repo}`);
        }
        const toolGrepBlob = toolResults[4].result;
        assert.match(toolGrepBlob, /omitted end of long line/, `native tool:grep did not cap minified line: ${toolGrepBlob}`);
        assert.ok(toolGrepBlob.length < 1500, `native tool:grep blob output too big: ${toolGrepBlob.length}`);
        return { native_grep_glob_preserved: true, tool_grep_enhanced: true, shim_active: true };
      },
    );

    await runScenario(
      'S1_better_grep_OFF',
      [{ id: 'better-grep', disabled: true }],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: { description: 'Verify GNU grep path when tool row disabled', command: 'which grep' },
            },
            {
              name: 'grep',
              arguments: { pattern: 'ThermalTrip|mctp_pcie', path: 'forensics_logs' },
            },
          ],
        },
        { finalText: 'S1_OFF_OK' },
      ],
      ({ toolResults, requests }) => {
        const offered = requests[0].toolNames;
        assert.ok(offered.includes('grep') && offered.includes('glob'));
        assert.match(toolResults[0].result, /\/usr\/bin\/grep/);
        assert.match(toolResults[1].result, /No matches found/, 'stock tool:grep without better-grep should miss .gz/NUL logs');
        return { native_grep_glob_preserved: true, tool_grep_enhanced: false, shim_active: false };
      },
    );

    // ── S2: Compressed .gz & NUL-Padded Logs (ON vs OFF) ────────────────────
    await runScenario(
      'S2_compressed_and_nul_logs_ON',
      [],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: { description: 'Search forensics logs', command: 'grep -rn "ThermalTrip\\|mctp_pcie" forensics_logs' },
            },
          ],
        },
        { finalText: 'S2_ON_OK' },
      ],
      ({ toolResults }) => {
        const out = toolResults[0].result;
        assert.match(out, /Thermal\.log\.1\.gz:2:.*ThermalTrip/);
        assert.match(out, /linux_kernel_log:2:.*mctp_pcie/);
        assert.ok(!out.includes('driver.elf'));
        return { gz_matched: true, nul_log_matched: true, elf_skipped: true };
      },
    );

    await runScenario(
      'S2_compressed_and_nul_logs_OFF',
      [{ id: 'better-grep', disabled: true }],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: { description: 'Confirm GNU grep misses .gz and NUL logs', command: 'grep -rn "ThermalTrip\\|mctp_pcie" forensics_logs || echo "NO_MATCH"' },
            },
          ],
        },
        { finalText: 'S2_OFF_OK' },
      ],
      ({ toolResults }) => {
        const out = toolResults[0].result;
        assert.ok(!out.includes('ThermalTrip') && !out.includes('mctp_pcie'));
        return { gz_matched: false, nul_log_matched: false };
      },
    );

    // ── S3: Cross-Repo Stratification & Minified Spill Cap ──────────────────
    await runScenario(
      'S3_stratification_and_spill_cap_ON',
      [],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Verify round-robin stratification and line cap',
                command: 'grep -rn "MATCH_TOKEN" repos | head -n 8; echo "===BLOB==="; grep -rn "NEEDLE_HIT" blobs | wc -c',
              },
            },
          ],
        },
        { finalText: 'S3_ON_OK' },
      ],
      ({ toolResults }) => {
        const [headPart, blobBytesStr] = toolResults[0].result.split('===BLOB===');
        for (const repo of ['orgA/repo1', 'orgA/repo2', 'orgB/repo3', 'orgB/repo4']) {
          assert.ok(headPart.includes(repo), `Expected ${repo} in head-8`);
        }
        const blobBytes = Number(blobBytesStr.trim().split(/\s+/)[0]);
        assert.ok(blobBytes > 0 && blobBytes < 1200);
        return { repos_in_head8: 4, capped_blob_bytes: blobBytes };
      },
    );

    // ── S4: Persistent /tmp Under Real bwrap (ON vs OFF vs read-only) ───────
    await runScenario(
      'S4_persistent_tmp_bwrap_ON',
      [],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Write /tmp script',
                command: "cat > /tmp/probe_state.py <<'PY'\nprint('PERSIST_OK_42')\nPY",
              },
            },
          ],
        },
        {
          toolCalls: [
            { name: 'bash', arguments: { description: 'Run /tmp script in next call', command: 'python3 /tmp/probe_state.py' } },
          ],
        },
        { finalText: 'S4_ON_OK' },
      ],
      ({ toolResults }) => {
        assert.match(toolResults[1].result, /PERSIST_OK_42/);
        return { persisted_across_bwrap_calls: true };
      },
    );

    await runScenario(
      'S4_persistent_tmp_bwrap_OFF',
      [{ id: 'persistent-tmp', disabled: true }],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Write to ephemeral /tmp',
                command: "cat > /tmp/probe_state_off.py <<'PY'\nprint('VANISH')\nPY",
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Confirm /tmp vanished',
                command: 'test -f /tmp/probe_state_off.py && echo "STILL_THERE" || echo "EPHEMERAL_WIPED"',
              },
            },
          ],
        },
        { finalText: 'S4_OFF_OK' },
      ],
      ({ toolResults }) => {
        assert.match(toolResults[1].result, /EPHEMERAL_WIPED/);
        return { persisted_across_bwrap_calls: false };
      },
    );

    await runScenario(
      'S4_readonly_security_invariant',
      [],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Verify read-only mode keeps /tmp read-only',
                command: 'touch /tmp/must_fail_ro 2>&1 || echo "RO_BLOCKED"',
              },
            },
          ],
        },
        { finalText: 'S4_RO_OK' },
      ],
      ({ toolResults }) => {
        assert.match(toolResults[0].result, /Read-only file system|RO_BLOCKED/i);
        return { readonly_tmp_blocked: true };
      },
      'read-only',
    );

    // Provision real official sqlite.org sqlite3 binary into dshHome/ascend-analysis-env
    const sqlProv = await provisionSqliteBinary(join(dshHome, 'ascend-analysis-env'));
    assert.equal(sqlProv.ok, true, `Expected real sqlite3 provisioning to succeed: ${JSON.stringify(sqlProv)}`);

    // ── S5: SQLite (real provisioned sqlite3 CLI) + Large JSON Hybrid JIT ───
    await runScenario(
      'S5_sqlite_and_structured_jit_ON',
      [],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Ad-hoc Python sqlite3 connect',
                command: `python3 -c "import sqlite3; print(sqlite3.connect('${dbPath}').execute('SELECT * FROM ENUM_API_TYPE').fetchall())"`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Steered real sqlite3 -readonly CLI (auto-provisioned upstream binary)',
                command: `sqlite3 --version; sqlite3 -readonly ${dbPath} "SELECT id, name FROM ENUM_API_TYPE ORDER BY id;"`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: { description: 'Peek large JSON', command: `cat ${join(profDir, 'metrics_dump.json')} | head -c 64` },
            },
          ],
        },
        { finalText: 'S5_ON_OK' },
      ],
      ({ toolResults }) => {
        assert.match(toolResults[0].result, /\[tool-lint\].*sqlite3 -readonly/);
        assert.match(toolResults[1].result, /^3\./m);
        assert.match(toolResults[1].result, /5500\|communication/);
        assert.match(toolResults[1].result, /20000\|acl/);
        assert.match(toolResults[2].result, /\[env-hint\]/);
        return { sqlite_pre_steer_fired: true, sqlite_cli_succeeded: true, structured_post_hint_fired: true };
      },
    );

    await runScenario(
      'S5_jit_OFF',
      [{ id: 'jit-hint', disabled: true }],
      [
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: {
                description: 'Python sqlite3 runs unblocked when jit row disabled',
                command: `python3 -c "import sqlite3; print(sqlite3.connect('${dbPath}').execute('SELECT count(*) FROM ENUM_API_TYPE').fetchone()[0])"`,
              },
            },
          ],
        },
        {
          toolCalls: [
            {
              name: 'bash',
              arguments: { description: 'Large JSON has no env-hint', command: `cat ${join(profDir, 'metrics_dump.json')} | head -c 64` },
            },
          ],
        },
        { finalText: 'S5_OFF_OK' },
      ],
      ({ toolResults }) => {
        assert.ok(!toolResults[0].result.includes('[tool-lint]') && toolResults[0].result.trim().startsWith('2'));
        assert.ok(!toolResults[1].result.includes('[env-hint]'));
        return { sqlite_pre_steer_fired: false, structured_post_hint_fired: false };
      },
    );

    // ── S6: Large Non-Repo Log Dir vs Cloned .git Repo (trigger = 3) ───────
    await runScenario(
      'S6_large_log_tree_vs_git_repo_ON',
      [],
      [
        { toolCalls: [{ name: 'bash', arguments: { description: 'git grep 1', command: `grep val ${clonedGitDir}/src_0.py` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'git grep 2', command: `grep val ${clonedGitDir}/src_1.py` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'git grep 3', command: `grep val ${clonedGitDir}/src_2.py` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'plog grep 1', command: `grep INFO ${plogDir}/plog_0.log` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'plog grep 2', command: `grep INFO ${plogDir}/plog_1.log` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'plog grep 3 (1-shot deny)', command: `grep INFO ${plogDir}/plog_2.log` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'plog grep 4 (passes)', command: `grep INFO ${plogDir}/plog_3.log` } }] },
        { finalText: 'S6_ON_OK' },
      ],
      ({ toolResults }) => {
        assert.ok(!toolResults[0].result.includes('[tool-lint]'));
        assert.ok(!toolResults[1].result.includes('[tool-lint]'));
        assert.ok(!toolResults[2].result.includes('[tool-lint]'));
        assert.ok(!toolResults[3].result.includes('[tool-lint]'));
        assert.ok(!toolResults[4].result.includes('[tool-lint]'));
        assert.match(toolResults[5].result, /\[tool-lint\].*large multi-file directory/);
        assert.ok(!toolResults[6].result.includes('[tool-lint]') && toolResults[6].result.includes('rank=3'));
        const jitLog = join(dshHome, 'jit-hint-events.jsonl');
        assert.ok(existsSync(jitLog) && readFileSync(jitLog, 'utf8').includes('large_log_tree'));
        return { git_repo_false_denies: 0, log_dir_pre_steer_step: 3, subsequent_call_allowed: true, jit_audit_log_written: true };
      },
    );

    // ── S7: Read-Only Full-Stack Source Tree (ON vs OFF) ────────────────────
    await runScenario(
      'S7_source_stack_ON',
      [{ id: 'ascend-source-stack', disabled: false, config: { sourceStackDir: extSourceStack } }],
      [
        { toolCalls: [{ name: 'bash', arguments: { description: 'Verify env and read-only grep 1', command: `echo "STACK=$DSH_ASCEND_SOURCE_STACK_DIR"; grep RT_CODE_0 ${extRepoDir}/rt_0.cc` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'Verify non-.git Source Stack exempt on grep 2', command: `grep RT_CODE_1 ${extRepoDir}/rt_1.cc` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'Verify non-.git Source Stack exempt on grep 3', command: `grep RT_CODE_2 ${extRepoDir}/rt_2.cc` } }] },
        { toolCalls: [{ name: 'bash', arguments: { description: 'Verify read-only protection under bwrap', command: `touch ${extRepoDir}/must_fail 2>&1 || echo "STACK_RO_OK"` } }] },
        { finalText: 'S7_ON_OK' },
      ],
      ({ toolResults, requests }) => {
        assert.ok(requests[0].systemText.includes(extSourceStack), 'systemPrompt must contain sourceStackDir');
        assert.match(requests[0].systemText, /ordinary Git clones, read-only at/);
        assert.match(toolResults[0].result, /STACK=.*source_stack_ro/);
        assert.match(toolResults[0].result, /RT_CODE_0/);
        assert.ok(!toolResults[1].result.includes('[tool-lint]') && toolResults[1].result.includes('RT_CODE_1'));
        assert.ok(!toolResults[2].result.includes('[tool-lint]') && toolResults[2].result.includes('RT_CODE_2'));
        assert.match(toolResults[3].result, /Read-only file system|STACK_RO_OK/i);
        return { system_prompt_injected: true, jit_exempt: true, bwrap_readonly_enforced: true };
      },
    );

    await runScenario(
      'S7_source_stack_OFF',
      [{ id: 'ascend-source-stack', disabled: true, config: { sourceStackDir: extSourceStack } }],
      [
        {
          toolCalls: [
            { name: 'bash', arguments: { description: 'Verify env absent when disabled', command: 'echo "STACK=${DSH_ASCEND_SOURCE_STACK_DIR:-NONE}"' } },
          ],
        },
        { finalText: 'S7_OFF_OK' },
      ],
      ({ toolResults, requests }) => {
        assert.ok(!requests[0].systemText.includes(extSourceStack), 'systemPrompt must omit sourceStackDir when OFF');
        assert.match(toolResults[0].result, /STACK=NONE/);
        return { system_prompt_injected: false };
      },
    );

    if (!existsSync(RESULTS_DIR)) mkdirSync(RESULTS_DIR, { recursive: true });
    writeFileSync(RESULTS_PATH, JSON.stringify(evidence, null, 2) + '\n');
  } finally {
    rmSync(workRoot, { recursive: true, force: true });
  }
});
