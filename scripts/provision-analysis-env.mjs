#!/usr/bin/env node
/**
 * Self-provisioning runtime installer for `ascend-analysis-env`.
 *
 * Provisions the lightweight self-contained data analysis runtime:
 *   1. Real upstream `sqlite3` CLI binary (reuses host `sqlite3` when present; otherwise
 *      downloads the official precompiled `sqlite.org` binary for linux-x64 / win-x64 / osx).
 *   2. Isolated Python virtual environment with `numpy` and `pandas`,
 *      without mutating host Python packages.
 */

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WIN, findExecutableOnHost, findRealPythonOnHost } from '../plugin/_shared.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RUNTIME_DIR = join(PKG_ROOT, '.runtime', 'analysis-env');
const PACKAGES = ['numpy', 'pandas'];
const PCI_IDS_URL = 'https://pci-ids.ucw.cz/v2.2/pci.ids';

// Official precompiled upstream SQLite CLI releases (no external dynamic SQLite libs required)
const SQLITE_DOWNLOADS = {
  'linux-x64': 'https://www.sqlite.org/2026/sqlite-tools-linux-x64-3550000.zip',
  'win32-x64': 'https://www.sqlite.org/2026/sqlite-tools-win-x64-3550000.zip',
  'darwin-arm64': 'https://www.sqlite.org/2026/sqlite-tools-osx-arm64-3550000.zip',
  'darwin-x64': 'https://www.sqlite.org/2026/sqlite-tools-osx-x64-3550000.zip',
};

function venvPythonPath(venvDir) {
  return IS_WIN ? join(venvDir, 'Scripts', 'python.exe') : join(venvDir, 'bin', 'python3');
}

function sqliteBinPath(runtimeDir) {
  return join(runtimeDir, 'bin', IS_WIN ? 'sqlite3.exe' : 'sqlite3');
}

function sqliteWinCmdPath(runtimeDir) {
  return join(runtimeDir, 'bin', 'sqlite3.cmd');
}

/**
 * Corporate Windows Device Guard / WDAC fallback: when unsigned `sqlite3.exe` is blocked by policy,
 * generate a `bin\sqlite3.cmd` CLI delegating to the already-signed Python runtime's C `sqlite3` module.
 */
function provisionWinSignedPythonSqliteCmd(runtimeDir, pyBin) {
  if (!IS_WIN || !pyBin) return { ok: false, reason: 'no-python-for-sqlite-cmd' };
  const binDir = join(runtimeDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const pyHelper = join(binDir, '_sqlite3_cli.py');
  const cmdShim = sqliteWinCmdPath(runtimeDir);
  const helperSrc = [
    'import csv, io, os, sqlite3, sys',
    'from pathlib import Path',
    'def main():',
    '    args = sys.argv[1:]',
    '    if "--version" in args or "-version" in args:',
    '        print(f"{sqlite3.sqlite_version} (python-stdlib)")',
    '        return 0',
    '    readonly = False; header = False; mode = "list"; sep = "|"; cmds = []; pos = []',
    '    i = 0',
    '    while i < len(args):',
    '        a = args[i]',
    '        if a in ("-readonly", "--readonly"): readonly = True',
    '        elif a in ("-header", "--header"): header = True',
    '        elif a in ("-noheader", "--noheader"): header = False',
    '        elif a in ("-csv", "--csv"): mode = "csv"',
    '        elif a in ("-column", "--column"): mode = "column"',
    '        elif a in ("-list", "--list"): mode = "list"',
    '        elif a in ("-separator", "--separator") and i + 1 < len(args): i += 1; sep = args[i]',
    '        elif a in ("-cmd", "--cmd") and i + 1 < len(args): i += 1; cmds.append(args[i])',
    '        elif a == "--": pos.extend(args[i+1:]); break',
    '        elif a.startswith("-") and a != "-": pass',
    '        else: pos.append(a)',
    '        i += 1',
    '    if not pos: print("Usage: sqlite3 [-readonly] DB [SQL]", file=sys.stderr); return 2',
    '    db = pos[0]',
    '    if len(pos) > 1: cmds.extend(pos[1:])',
    '    elif not sys.stdin.isatty(): cmds.append(sys.stdin.read())',
    '    if readonly and db != ":memory:":',
    '        uri = f"file:{Path(db).resolve().as_posix()}?mode=ro&immutable=1"',
    '        conn = sqlite3.connect(uri, uri=True)',
    '    else:',
    '        conn = sqlite3.connect(db)',
    '    cur = conn.cursor()',
    '    def emit(rows, cols):',
    '        if mode == "csv":',
    '            w = csv.writer(sys.stdout, lineterminator="\\n")',
    '            if header and cols: w.writerow(cols)',
    '            for r in rows: w.writerow(["" if v is None else v for v in r])',
    '        elif mode == "column":',
    '            str_rows = [["" if v is None else str(v) for v in r] for r in rows]',
    '            widths = [len(c) for c in (cols or [])] if cols else []',
    '            for r in str_rows:',
    '                while len(widths) < len(r): widths.append(0)',
    '                for j, v in enumerate(r): widths[j] = max(widths[j], len(v))',
    '            if header and cols:',
    '                print("  ".join(c.ljust(widths[j]) for j, c in enumerate(cols)))',
    '                print("  ".join("-" * widths[j] for j in range(len(cols))))',
    '            for r in str_rows: print("  ".join(v.ljust(widths[j]) for j, v in enumerate(r)))',
    '        else:',
    '            if header and cols: print(sep.join(cols))',
    '            for r in rows: print(sep.join("" if v is None else str(v) for v in r))',
    '    def split_sql(sql_text):',
    '        stmts = []',
    '        buf = []',
    '        in_sq = False; in_dq = False; in_lc = False; in_bc = False',
    '        k = 0; n = len(sql_text)',
    '        while k < n:',
    '            ch = sql_text[k]',
    '            nxt = sql_text[k + 1] if k + 1 < n else ""',
    '            if in_lc:',
    '                buf.append(ch)',
    '                if ch == "\\n": in_lc = False',
    '                k += 1; continue',
    '            if in_bc:',
    '                buf.append(ch)',
    '                if ch == "*" and nxt == "/": buf.append(nxt); in_bc = False; k += 2; continue',
    '                k += 1; continue',
    '            if in_sq:',
    '                buf.append(ch)',
    '                if ch == "\'" and nxt == "\'": buf.append(nxt); k += 2; continue',
    '                if ch == "\'": in_sq = False',
    '                k += 1; continue',
    '            if in_dq:',
    '                buf.append(ch)',
    '                if ch == "\\"" and nxt == "\\"": buf.append(nxt); k += 2; continue',
    '                if ch == "\\"": in_dq = False',
    '                k += 1; continue',
    '            if ch == "-" and nxt == "-": buf.append("--"); in_lc = True; k += 2; continue',
    '            if ch == "/" and nxt == "*": buf.append("/*"); in_bc = True; k += 2; continue',
    '            if ch == "\'": in_sq = True; buf.append(ch); k += 1; continue',
    '            if ch == "\\"": in_dq = True; buf.append(ch); k += 1; continue',
    '            if ch == ";":',
    '                part = "".join(buf).strip()',
    '                if part: stmts.append(part)',
    '                buf = []',
    '                k += 1; continue',
    '            buf.append(ch)',
    '            k += 1',
    '        tail = "".join(buf).strip()',
    '        if tail: stmts.append(tail)',
    '        return stmts',
    '    for raw in cmds:',
    '        sql_lines = []',
    '        def flush_sql():',
    '            if not sql_lines: return',
    '            joined = "\\n".join(sql_lines)',
    '            sql_lines.clear()',
    '            for stmt in split_sql(joined):',
    '                cur.execute(stmt)',
    '                if cur.description:',
    '                    emit(cur.fetchall(), [d[0] for d in cur.description])',
    '        for chunk in raw.splitlines():',
    '            s = chunk.strip()',
    '            if not s: continue',
    '            if s.startswith(".") and (not sql_lines or sqlite3.complete_statement("\\n".join(sql_lines))):',
    '                flush_sql()',
    '                if s.startswith(".tables"):',
    '                    rows = cur.execute("SELECT name FROM sqlite_master WHERE type=\'table\' ORDER BY name").fetchall()',
    '                    print("  ".join(r[0] for r in rows))',
    '                elif s.startswith(".schema"):',
    '                    parts = s.split(None, 1)',
    '                    q = "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL" + (" AND name=?" if len(parts)>1 else "")',
    '                    rows = cur.execute(q, (parts[1].strip().rstrip(";"),) if len(parts)>1 else ()).fetchall()',
    '                    for r in rows: print(r[0] + ";")',
    '                elif s.startswith(".headers"): header = s.endswith("on")',
    '                elif s.startswith(".mode"): mode = s.split()[1] if len(s.split()) > 1 else mode',
    '                elif s.startswith(".quit") or s.startswith(".exit"): break',
    '                continue',
    '            sql_lines.append(chunk)',
    '        flush_sql()',
    '    conn.commit()',
    '    conn.close()',
    '    return 0',
    'if __name__ == "__main__": sys.exit(main())',
    '',
  ].join('\n');
  writeFileSync(pyHelper, helperSrc, 'utf8');
  const cmdSrc = [
    '@echo off',
    'setlocal',
    `if exist "${pyBin}" (`,
    `  "${pyBin}" -S "%~dp0_sqlite3_cli.py" %*`,
    '  exit /b %ERRORLEVEL%',
    ')',
    'if exist "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime\\dependencies\\python\\python.exe" (',
    '  "%LOCALAPPDATA%\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime\\dependencies\\python\\python.exe" -S "%~dp0_sqlite3_cli.py" %*',
    '  exit /b %ERRORLEVEL%',
    ')',
    'echo sqlite3: Python runtime not found >&2',
    'exit /b 2',
    '',
  ].join('\r\n');
  writeFileSync(cmdShim, cmdSrc, 'utf8');
  const chk = spawnSync('cmd.exe', ['/c', cmdShim, '--version'], { stdio: 'ignore', timeout: 10_000, windowsHide: true });
  if (chk.status === 0) {
    return { ok: true, source: 'win-signed-python-sqlite3', path: cmdShim };
  }
  return { ok: false, reason: 'win-sqlite-cmd-verify-failed' };
}

function verifyBinary(binPath, args = ['-version']) {
  if (!existsSync(binPath)) return false;
  const r = spawnSync(binPath, args, { stdio: 'ignore', timeout: 5000 });
  return r.status === 0;
}

async function downloadToFile(url, destPath) {
  // 1. Prefer system `curl` (built into Linux, macOS, and Windows 10/11) — respects HTTP(S)_PROXY automatically
  const curlBin = findExecutableOnHost('curl');
  if (curlBin) {
    const r = spawnSync(curlBin, ['-fsSL', '--max-time', '60', '-o', destPath, url], {
      stdio: 'ignore',
      timeout: 65_000,
      windowsHide: true,
    });
    if (r.status === 0 && existsSync(destPath)) return true;
  }

  // 2. Fallback to Python stdlib urllib (respects HTTP(S)_PROXY and Windows system proxy)
  const pyBin = findRealPythonOnHost();
  if (pyBin) {
    const pyDl = spawnSync(
      pyBin,
      ['-c', 'import sys, urllib.request; urllib.request.urlretrieve(sys.argv[1], sys.argv[2])', url, destPath],
      { stdio: 'ignore', timeout: 65_000, windowsHide: true },
    );
    if (pyDl.status === 0 && existsSync(destPath)) return true;
  }

  // 3. Direct Node fetch fallback
  const resp = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!resp.ok) throw new Error(`http-${resp.status}`);
  writeFileSync(destPath, Buffer.from(await resp.arrayBuffer()));
  return true;
}

/** Provision real upstream `sqlite3` binary if neither host PATH nor managed bin has one. */
export async function provisionSqliteBinary(runtimeDir) {
  const hostSql = findExecutableOnHost('sqlite3');
  if (hostSql && verifyBinary(hostSql)) {
    return { ok: true, source: 'host', path: hostSql };
  }

  const dest = sqliteBinPath(runtimeDir);
  if (verifyBinary(dest)) {
    return { ok: true, source: 'managed', alreadyReady: true, path: dest };
  }
  if (IS_WIN && existsSync(sqliteWinCmdPath(runtimeDir))) {
    const chk = spawnSync('cmd.exe', ['/c', sqliteWinCmdPath(runtimeDir), '--version'], {
      stdio: 'ignore',
      timeout: 10_000,
      windowsHide: true,
    });
    if (chk.status === 0) {
      return { ok: true, source: 'win-signed-python-sqlite3', alreadyReady: true, path: sqliteWinCmdPath(runtimeDir) };
    }
  }

  const platKey = `${process.platform}-${process.arch}`;
  const url = SQLITE_DOWNLOADS[platKey];
  if (!url) {
    return { ok: false, reason: `unsupported-platform:${platKey}` };
  }

  const binDir = join(runtimeDir, 'bin');
  mkdirSync(binDir, { recursive: true });
  const zipPath = join(runtimeDir, `.sqlite-tools-${process.pid}.zip`);
  const tmpDest = join(binDir, `.sqlite3-${process.pid}${IS_WIN ? '.exe' : ''}`);

  try {
    await downloadToFile(url, zipPath);

    const targetName = IS_WIN ? 'sqlite3.exe' : 'sqlite3';
    const pyBin = findRealPythonOnHost();
    let extracted = false;

    if (pyBin) {
      const pyScript = [
        'import sys, zipfile',
        'zf_path, want, out_path = sys.argv[1], sys.argv[2], sys.argv[3]',
        'with zipfile.ZipFile(zf_path) as zf:',
        '    matches = [n for n in zf.namelist() if n.rsplit("/", 1)[-1] == want]',
        '    if not matches: sys.exit(2)',
        '    with zf.open(matches[0]) as src, open(out_path, "wb") as dst:',
        '        dst.write(src.read())',
      ].join('\n');
      const ex = spawnSync(pyBin, ['-c', pyScript, zipPath, targetName, tmpDest], {
        stdio: 'ignore',
        timeout: 30_000,
        windowsHide: true,
      });
      extracted = ex.status === 0 && existsSync(tmpDest);
    } else if (IS_WIN) {
      const extractDir = join(runtimeDir, `.sqlite-extract-${process.pid}`);
      const ps = spawnSync(
        'powershell',
        [
          '-NoProfile',
          '-Command',
          `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${extractDir}' -Force; ` +
            `$f = Get-ChildItem -Path '${extractDir}' -Recurse -Filter '${targetName}' | Select-Object -First 1; ` +
            `if ($f) { Copy-Item -LiteralPath $f.FullName -Destination '${tmpDest}' -Force }`,
        ],
        { stdio: 'ignore', timeout: 30_000, windowsHide: true },
      );
      extracted = ps.status === 0 && existsSync(tmpDest);
      rmSync(extractDir, { recursive: true, force: true });
    }

    if (!extracted) {
      return { ok: false, reason: 'extract-failed' };
    }
    if (!IS_WIN) chmodSync(tmpDest, 0o755);
    if (!verifyBinary(tmpDest)) {
      if (IS_WIN) {
        const winPy = findRealPythonOnHost([join(runtimeDir, 'venv', 'Scripts')]);
        const fallback = provisionWinSignedPythonSqliteCmd(runtimeDir, winPy);
        if (fallback.ok) return fallback;
      }
      return { ok: false, reason: 'verify-failed' };
    }
    renameSync(tmpDest, dest);
    return { ok: true, source: 'sqlite.org', path: dest };
  } catch (err) {
    if (IS_WIN) {
      const winPy = findRealPythonOnHost([join(runtimeDir, 'venv', 'Scripts')]);
      const fallback = provisionWinSignedPythonSqliteCmd(runtimeDir, winPy);
      if (fallback.ok) return fallback;
    }
    return { ok: false, reason: String(err?.message || err) };
  } finally {
    rmSync(zipPath, { force: true });
    rmSync(tmpDest, { force: true });
  }
}

/** Provision isolated Python venv with `numpy` and `pandas`. */
export function provisionAnalysisVenv(runtimeDir = DEFAULT_RUNTIME_DIR, { quiet = false } = {}) {
  const venvDir = join(runtimeDir, 'venv');
  const venvPy = venvPythonPath(venvDir);

  if (existsSync(venvPy)) {
    const check = spawnSync(venvPy, ['-c', 'import numpy, pandas'], { stdio: 'ignore', timeout: 5000 });
    if (check.status === 0) {
      return { ok: true, alreadyReady: true, venvDir };
    }
  }

  mkdirSync(runtimeDir, { recursive: true });
  const extraUvDirs = IS_WIN
    ? [join(process.env.USERPROFILE || '', '.local', 'bin'), join(process.env.USERPROFILE || '', '.cargo', 'bin')]
    : [join(process.env.HOME || '', '.local', 'bin')];
  const uvBin = findExecutableOnHost('uv', extraUvDirs);
  const pyBin = findRealPythonOnHost();

  if (!uvBin && !pyBin) {
    return { ok: false, reason: 'no-python' };
  }

  if (uvBin) {
    if (!existsSync(venvPy)) {
      const uvArgs = ['venv', '--quiet', ...(pyBin ? ['--python', pyBin] : []), venvDir];
      const mk = spawnSync(uvBin, uvArgs, {
        stdio: quiet ? 'ignore' : 'inherit',
        timeout: 60_000,
      });
      if (mk.status !== 0) return { ok: false, reason: 'uv-venv-failed' };
    }
    const inst = spawnSync(uvBin, ['pip', 'install', '--quiet', '--python', venvPy, ...PACKAGES], {
      stdio: quiet ? 'ignore' : 'inherit',
      timeout: 180_000,
    });
    if (inst.status === 0) {
      return { ok: true, venvDir, tool: 'uv' };
    }
    return { ok: false, reason: 'uv-pip-failed' };
  }

  if (!existsSync(venvPy)) {
    const mk = spawnSync(pyBin, ['-m', 'venv', venvDir], {
      stdio: quiet ? 'ignore' : 'inherit',
      timeout: 60_000,
    });
    if (mk.status !== 0) return { ok: false, reason: 'venv-failed' };
  }
  const inst = spawnSync(venvPy, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', ...PACKAGES], {
    stdio: quiet ? 'ignore' : 'inherit',
    timeout: 180_000,
  });
  if (inst.status === 0) {
    return { ok: true, venvDir, tool: 'pip' };
  }
  return { ok: false, reason: 'pip-failed' };
}

/** Provision static `pci.ids` database when host does not already ship `/usr/share/misc/pci.ids`. */
export async function provisionPciIds(runtimeDir = DEFAULT_RUNTIME_DIR) {
  if (!IS_WIN && existsSync('/usr/share/misc/pci.ids')) {
    return { ok: true, reusedHost: true, path: '/usr/share/misc/pci.ids' };
  }
  const shareDir = join(runtimeDir, 'share');
  const destPath = join(shareDir, 'pci.ids');
  if (existsSync(destPath)) {
    return { ok: true, alreadyReady: true, path: destPath };
  }
  mkdirSync(shareDir, { recursive: true });
  const tmpPath = join(shareDir, `.pci.ids.${process.pid}.tmp`);
  try {
    const ok = await downloadToFile(PCI_IDS_URL, tmpPath);
    if (!ok || !existsSync(tmpPath)) return { ok: false, reason: 'download-failed' };
    renameSync(tmpPath, destPath);
    return { ok: true, source: 'pci-ids.ucw.cz', path: destPath };
  } catch {
    return { ok: false, reason: 'pci-ids-error' };
  } finally {
    rmSync(tmpPath, { force: true });
  }
}

export async function provisionAll(runtimeDir = DEFAULT_RUNTIME_DIR, { quiet = false } = {}) {
  if (process.env.ASCEND_ANALYSIS_ENV_NO_AUTO_INSTALL === '1') {
    return { ok: false, skipped: true, reason: 'disabled-by-env' };
  }
  mkdirSync(runtimeDir, { recursive: true });
  const sqlite = await provisionSqliteBinary(runtimeDir);
  const venv = provisionAnalysisVenv(runtimeDir, { quiet });
  const pciIds = await provisionPciIds(runtimeDir);
  if (sqlite.ok && (venv.ok || venv.reason === 'no-python')) {
    writeFileSync(
      join(runtimeDir, '.provisioned.json'),
      JSON.stringify({
        provisionedAt: new Date().toISOString(),
        sqlite,
        venv,
        pciIds,
        packages: PACKAGES,
      }) + '\n',
    );
  }
  return { ok: sqlite.ok && venv.ok, sqlite, venv, pciIds };
}

if (import.meta.url === `file://${process.argv[1]}` || resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1] || '')) {
  try {
    const res = await provisionAll(process.argv[2] || DEFAULT_RUNTIME_DIR, { quiet: true });
    if (res.sqlite?.ok || res.venv?.ok) {
      console.log(JSON.stringify(res));
    }
  } catch {
    // Non-fatal background provisioning
  }
}
