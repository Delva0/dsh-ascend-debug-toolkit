#!/usr/bin/env python3
"""Layer 5: Real-corpus micro-benchmarks & sub-toggle ablation suite for `dsh-ascend-debug-toolkit`.

Measures warm-cache repeated latency (5 runs, median & p95), speedup vs GNU `/usr/bin/grep`,
recall recovery on real rotated `.gz` & NUL-padded Ascend/openUBMC forensic logs, cross-repo
round-robin stratification coverage, minified-blob spill reduction, and 2-phase small-tree
NUL-scan overhead on large codebases.

Uses real repositories and forensic log bundles when `BENCH_REPOS_DIR` / `BENCH_LOG_BUNDLE_DIR`
are supplied, falling back cleanly to deterministic synthetic corpora on CI/other hosts while
recording exact corpus provenance (with sanitized relative paths) in `results/microbench_results.json`.
"""

from __future__ import annotations

import gzip
import json
import os
import platform
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path

PKG_ROOT = Path(__file__).resolve().parents[2]
SHIM_GREP = PKG_ROOT / "bin" / "grep"
GNU_GREP = "/usr/bin/grep"
RESULTS_PATH = PKG_ROOT / "results" / "microbench_results.json"

REPOS_ROOT = Path(os.environ["BENCH_REPOS_DIR"]).expanduser() if os.environ.get("BENCH_REPOS_DIR") else None
BMC_BUNDLE = Path(os.environ["BENCH_LOG_BUNDLE_DIR"]).expanduser() if os.environ.get("BENCH_LOG_BUNDLE_DIR") else None

RUNS = 5
WARMUP = 1


def find_rg_binary() -> str:
    """Resolve DSH's bundled `@vscode/ripgrep` binary or host `rg`."""
    dsh = shutil.which("dsh")
    if dsh:
        dsh_root = Path(os.path.realpath(dsh)).resolve().parent.parent
        for cand in (
            dsh_root / "node_modules/@vscode/ripgrep-linux-x64/bin/rg",
            dsh_root / "node_modules/@vscode/ripgrep/bin/rg",
        ):
            if cand.is_file() and os.access(cand, os.X_OK):
                return str(cand)
    rg = shutil.which("rg")
    if rg:
        return rg
    raise RuntimeError("No ripgrep binary found for micro-benchmark")


def run_timed(argv: list[str], env: dict[str, str], runs: int = RUNS, warmup: int = WARMUP) -> dict:
    """Execute `argv` repeatedly on warm page cache and return median/mean/p95/min/max ms + output stats."""
    for _ in range(warmup):
        subprocess.run(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    times_ms: list[float] = []
    last_stdout = b""
    last_stderr = b""
    last_rc = 0
    for _ in range(runs):
        t0 = time.perf_counter()
        p = subprocess.run(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        dt_ms = (time.perf_counter() - t0) * 1000.0
        times_ms.append(dt_ms)
        last_stdout = p.stdout
        last_stderr = p.stderr
        last_rc = p.returncode

    s_times = sorted(times_ms)
    lines = last_stdout.splitlines()
    return {
        "runs": runs,
        "rc": last_rc,
        "median_ms": round(statistics.median(s_times), 2),
        "mean_ms": round(statistics.mean(s_times), 2),
        "min_ms": round(s_times[0], 2),
        "max_ms": round(s_times[-1], 2),
        "p95_ms": round(s_times[min(len(s_times) - 1, int(0.95 * len(s_times)))], 2),
        "stdout_bytes": len(last_stdout),
        "stdout_lines": len(lines),
        "stderr_bytes": len(last_stderr),
        "sample_lines": [ln.decode("utf-8", errors="replace")[:160] for ln in lines[:5]],
        "_raw_stdout": last_stdout,
    }


def sanitize_lines(lines: list[str], replacements: list[tuple[str, str]]) -> list[str]:
    out = []
    for ln in lines:
        s = ln
        for prefix, token in replacements:
            if prefix:
                s = s.replace(prefix, token)
        out.append(s)
    return out


def strip_raw(rec: dict, replacements: list[tuple[str, str]] | None = None) -> dict:
    clean = {k: v for k, v in rec.items() if not k.startswith("_")}
    if replacements and "sample_lines" in clean:
        clean["sample_lines"] = sanitize_lines(clean["sample_lines"], replacements)
    return clean


def count_files(path: Path) -> int:
    total = 0
    for _, dirnames, filenames in os.walk(path):
        dirnames[:] = [d for d in dirnames if d not in (".git", "node_modules", "__pycache__")]
        total += len(filenames)
    return total


def build_synthetic_fallback(tmp_root: Path) -> dict[str, Path]:
    """Deterministic fallback corpus if local Ascend repos/bundles are unavailable."""
    synth_repo = tmp_root / "synth_repo"
    for i in range(40):
        d = synth_repo / f"pkg_{i}"
        d.mkdir(parents=True, exist_ok=True)
        for j in range(50):
            (d / f"mod_{j}.py").write_text(
                "\n".join(f"def fn_{k}(): return 'PagedAttention' if {k}=={j} else 'noop'" for k in range(30)) + "\n"
            )
    synth_bmc = tmp_root / "synth_bmc"
    synth_bmc.mkdir(parents=True, exist_ok=True)
    for i in range(10):
        with gzip.open(synth_bmc / f"Thermal.log.{i}.gz", "wb") as gz:
            gz.write(f"[2026-08-18] CoolingRequirement_1_20_010101 idx={i}\n".encode())
    (synth_bmc / "linux_kernel_log").write_bytes(
        b"2026-08-24 kernel: boot ok\n" + b"\x00" * 512 + b"2026-08-24 kernel: mctp_reset,1477,reset mctp ok!\n"
    )
    return {"repo": synth_repo, "bmc": synth_bmc}


def main() -> int:
    rg_bin = find_rg_binary()
    base_env = {**os.environ, "ASCEND_BETTER_GREP_RG_BIN": rg_bin}
    tmp_root = Path(tempfile.mkdtemp(prefix="dsh-adt-bench-"))
    benchmarks: list[dict] = []

    try:
        replacements: list[tuple[str, str]] = [(str(tmp_root), "<tmp>")]
        if REPOS_ROOT:
            replacements.append((str(REPOS_ROOT), "<repos>"))
        if BMC_BUNDLE:
            replacements.append((str(BMC_BUNDLE), "<log_bundle>"))

        synth = None
        def get_synth() -> dict[str, Path]:
            nonlocal synth
            if synth is None:
                synth = build_synthetic_fallback(tmp_root)
            return synth

        # ── B1: Large Python/C++ codebase (`vllm-project/vllm`) ────────────
        vllm_dir = (REPOS_ROOT / "vllm-project" / "vllm") if REPOS_ROOT else None
        b1_real = bool(vllm_dir and vllm_dir.is_dir())
        b1_target = vllm_dir if b1_real else get_synth()["repo"]
        b1_files = count_files(b1_target)
        b1_pat = r"PagedAttention\|AttentionBackend"
        b1_gnu = run_timed([GNU_GREP, "-rn", "--exclude-dir=.git", b1_pat, str(b1_target)], base_env)
        b1_shim = run_timed([str(SHIM_GREP), "-rn", b1_pat, str(b1_target)], base_env)
        benchmarks.append({
            "id": "B1_large_python_cpp_repo",
            "title": "Large Python/C++ Codebase Symbol Search (vllm-project/vllm)",
            "corpus_kind": "real" if b1_real else "synthetic_fallback",
            "corpus_label": "vllm-project/vllm" if b1_real else "synth_repo",
            "file_count": b1_files,
            "pattern": b1_pat,
            "gnu_grep": strip_raw(b1_gnu, replacements),
            "better_grep": strip_raw(b1_shim, replacements),
            "speedup_median_x": round(b1_gnu["median_ms"] / max(0.01, b1_shim["median_ms"]), 2),
        })

        # ── B2: Large C++ kernel/driver codebase (`cann/driver`) ───────────
        drv_dir = (REPOS_ROOT / "cann" / "driver") if REPOS_ROOT else None
        b2_real = bool(drv_dir and drv_dir.is_dir())
        b2_target = drv_dir if b2_real else get_synth()["repo"]
        b2_files = count_files(b2_target)
        b2_pat = r"devdrv_manager_ioctl\|DEVDRV_IOCTL" if b2_real else r"PagedAttention"
        b2_gnu = run_timed([GNU_GREP, "-rn", "--exclude-dir=.git", b2_pat, str(b2_target)], base_env)
        b2_shim = run_timed([str(SHIM_GREP), "-rn", b2_pat, str(b2_target)], base_env)
        benchmarks.append({
            "id": "B2_large_cpp_driver_repo",
            "title": "Large C++ Driver Repository Search (cann/driver)",
            "corpus_kind": "real" if b2_real else "synthetic_fallback",
            "corpus_label": "cann/driver" if b2_real else "synth_repo",
            "file_count": b2_files,
            "pattern": b2_pat,
            "gnu_grep": strip_raw(b2_gnu, replacements),
            "better_grep": strip_raw(b2_shim, replacements),
            "speedup_median_x": round(b2_gnu["median_ms"] / max(0.01, b2_shim["median_ms"]), 2),
        })

        # ── B3a: Small-tree docs regex (exposes Python shim startup break-even) ──
        docs_dir = (REPOS_ROOT / "cann" / "docs") if REPOS_ROOT else None
        if docs_dir and not docs_dir.is_dir():
            docs_dir = REPOS_ROOT / "cann" / "asc-devkit"
        b3_real = bool(docs_dir and docs_dir.is_dir())
        b3_target = docs_dir if b3_real else get_synth()["repo"]
        b3_files = count_files(b3_target)
        b3_pat = r".*aclrt.*Malloc.*\|.*hccl.*Init.*" if b3_real else r".*Paged.*Attention.*"
        b3_gnu = run_timed([GNU_GREP, "-rn", "--exclude-dir=.git", b3_pat, str(b3_target)], base_env)
        b3_shim = run_timed([str(SHIM_GREP), "-rn", b3_pat, str(b3_target)], base_env)
        benchmarks.append({
            "id": "B3a_small_tree_breakeven",
            "title": "Small Docs Tree Regex (Break-Even / Python Shim Startup Regime)",
            "corpus_kind": "real" if b3_real else "synthetic_fallback",
            "corpus_label": f"cann/{docs_dir.name}" if b3_real else "synth_repo",
            "file_count": b3_files,
            "pattern": b3_pat,
            "gnu_grep": strip_raw(b3_gnu, replacements),
            "better_grep": strip_raw(b3_shim, replacements),
            "speedup_median_x": round(b3_gnu["median_ms"] / max(0.01, b3_shim["median_ms"]), 2),
        })

        # ── B3b: Heavy Wildcard BRE Across Full `cann/` Org Tree (Linear Rust NFA vs GNU BRE) ─
        cann_org_dir = (REPOS_ROOT / "cann") if REPOS_ROOT else None
        b3b_real = bool(cann_org_dir and cann_org_dir.is_dir())
        b3b_target = cann_org_dir if b3b_real else get_synth()["repo"]
        b3b_files = count_files(b3b_target)
        b3b_pat = r".*aclrt.*Malloc.*\|.*hccl.*AllReduce.*" if b3b_real else r".*Paged.*Attention.*"
        b3b_shim = run_timed([str(SHIM_GREP), "-rn", b3b_pat, str(b3b_target)], base_env, runs=3, warmup=1)
        b3b_gnu = run_timed([GNU_GREP, "-rn", "--exclude-dir=.git", b3b_pat, str(b3b_target)], base_env, runs=1, warmup=0)
        benchmarks.append({
            "id": "B3b_heavy_bre_full_cann_org",
            "title": "Heavy Wildcard BRE Across Full CANN Org Tree (Linear Rust NFA vs GNU BRE)",
            "corpus_kind": "real" if b3b_real else "synthetic_fallback",
            "corpus_label": "cann/* (full org tree)" if b3b_real else "synth_repo",
            "file_count": b3b_files,
            "pattern": b3b_pat,
            "gnu_grep": strip_raw(b3b_gnu, replacements),
            "better_grep": strip_raw(b3b_shim, replacements),
            "speedup_median_x": round(b3b_gnu["median_ms"] / max(0.01, b3b_shim["median_ms"]), 2),
        })

        # ── B4: Cross-Repo Multi-Stack Stratification Coverage ─────────────
        multi_candidates = (
            [
                REPOS_ROOT / "vllm-project" / "vllm-ascend",
                REPOS_ROOT / "cann" / "ops-ras",
                REPOS_ROOT / "Ascend" / "op-plugin",
                REPOS_ROOT / "Ascend" / "pytorch",
            ]
            if REPOS_ROOT
            else []
        )
        b4_real = bool(multi_candidates) and all(p.is_dir() for p in multi_candidates)
        if b4_real:
            b4_targets = [str(p) for p in multi_candidates]
            b4_pat = r"aclrtMemcpy"
        else:
            b4_targets = [str(get_synth()["repo"])]
            b4_pat = r"PagedAttention"

        def distinct_repos_in_head(raw: bytes, head_n: int = 20) -> int:
            repos = set()
            for ln in raw.decode("utf-8", errors="replace").splitlines()[:head_n]:
                parts = ln.split(":")[0].split("/")
                for i, tok in enumerate(parts):
                    if tok in ("vllm-project", "cann", "Ascend") and i + 1 < len(parts):
                        repos.add(f"{tok}/{parts[i+1]}")
                        break
            return len(repos)

        b4_gnu = run_timed([GNU_GREP, "-rn", "--exclude-dir=.git", b4_pat, *b4_targets], base_env, runs=3)
        b4_strat_on = run_timed([str(SHIM_GREP), "-rn", b4_pat, *b4_targets], {**base_env, "ASCEND_BETTER_GREP_STRATIFY": "1"}, runs=3)
        b4_strat_off = run_timed([str(SHIM_GREP), "-rn", b4_pat, *b4_targets], {**base_env, "ASCEND_BETTER_GREP_STRATIFY": "0"}, runs=3)
        benchmarks.append({
            "id": "B4_cross_repo_stratification",
            "title": "Cross-Repo Search & Round-Robin Head-20 Coverage (4 Ascend Stack Repos)",
            "corpus_kind": "real" if b4_real else "synthetic_fallback",
            "corpus_label": "vllm-ascend + cann/ops-ras + Ascend/op-plugin + Ascend/pytorch" if b4_real else "synth_repo",
            "pattern": b4_pat,
            "gnu_grep": {**strip_raw(b4_gnu, replacements), "distinct_repos_in_head20": distinct_repos_in_head(b4_gnu["_raw_stdout"])},
            "better_grep_stratify_on": {**strip_raw(b4_strat_on, replacements), "distinct_repos_in_head20": distinct_repos_in_head(b4_strat_on["_raw_stdout"])},
            "better_grep_stratify_off": {**strip_raw(b4_strat_off, replacements), "distinct_repos_in_head20": distinct_repos_in_head(b4_strat_off["_raw_stdout"])},
            "speedup_median_x": round(b4_gnu["median_ms"] / max(0.01, b4_strat_on["median_ms"]), 2),
        })

        # ── B5: Real OpenUBMC / Ascend BMC Forensics (`.gz` + NUL kernel log) ─
        b5_real = bool(BMC_BUNDLE and BMC_BUNDLE.is_dir())
        b5_target = BMC_BUNDLE if b5_real else get_synth()["bmc"]
        b5_files = count_files(b5_target)
        b5_pat = r"CoolingRequirement_1_20_010101\|mctp_reset"
        b5_gnu = run_timed([GNU_GREP, "-rn", b5_pat, str(b5_target)], base_env)
        b5_forensics_off = run_timed(
            [str(SHIM_GREP), "-rn", b5_pat, str(b5_target)],
            {**base_env, "ASCEND_BETTER_GREP_SEARCH_ZIP": "0", "ASCEND_BETTER_GREP_NUL_TEXT": "0"},
        )
        b5_full_on = run_timed(
            [str(SHIM_GREP), "-rn", b5_pat, str(b5_target)],
            {**base_env, "ASCEND_BETTER_GREP_SEARCH_ZIP": "1", "ASCEND_BETTER_GREP_NUL_TEXT": "1"},
        )

        def forensic_breakdown(raw: bytes) -> dict:
            lines = raw.decode("utf-8", errors="replace").splitlines()
            gz_hits = sum(1 for ln in lines if ".gz:" in ln and ".tar.gz:" not in ln)
            nul_kl_hits = sum(1 for ln in lines if "linux_kernel_log" in ln.split(":")[0] and not ln.startswith("Binary file"))
            tar_gz_hits = sum(1 for ln in lines if ".tar.gz" in ln.split(":")[0])
            binary_notices = sum(1 for ln in lines if ln.startswith("Binary file") or ln.startswith("grep:"))
            return {
                "total_lines": len(lines),
                "gz_rotated_log_hits": gz_hits,
                "nul_kernel_log_hits": nul_kl_hits,
                "tar_gz_false_hits": tar_gz_hits,
                "gnu_binary_file_notices": binary_notices,
            }

        benchmarks.append({
            "id": "B5_real_bmc_forensics_gz_and_nul",
            "title": "OpenUBMC/Ascend Forensic Log Bundle (Rotated .gz Logs + NUL-Padded Kernel Logs)",
            "corpus_kind": "real" if b5_real else "synthetic_fallback",
            "corpus_label": "openubmc_bmc_dump" if b5_real else "synth_bmc",
            "file_count": b5_files,
            "pattern": b5_pat,
            "gnu_grep": {**strip_raw(b5_gnu, replacements), **forensic_breakdown(b5_gnu["_raw_stdout"])},
            "better_grep_forensics_off": {**strip_raw(b5_forensics_off, replacements), **forensic_breakdown(b5_forensics_off["_raw_stdout"])},
            "better_grep_full_on": {**strip_raw(b5_full_on, replacements), **forensic_breakdown(b5_full_on["_raw_stdout"])},
        })

        # ── B6: Minified Single-Line Blob Spill Protection ─────────────────
        blob_dir = tmp_root / "minified_blobs"
        blob_dir.mkdir()
        for i in range(4):
            (blob_dir / f"trace_dump_{i}.json").write_text(
                '{"pad":"' + ("x" * 32000) + f'","ERR_CODE_507011":{i},"tail":"' + ("y" * 32000) + '"}\n'
            )
        b6_gnu = run_timed([GNU_GREP, "-rn", "ERR_CODE_507011", str(blob_dir)], base_env)
        b6_cap800 = run_timed([str(SHIM_GREP), "-rn", "ERR_CODE_507011", str(blob_dir)], {**base_env, "ASCEND_BETTER_GREP_MAX_COLUMNS": "800"})
        b6_cap0 = run_timed([str(SHIM_GREP), "-rn", "ERR_CODE_507011", str(blob_dir)], {**base_env, "ASCEND_BETTER_GREP_MAX_COLUMNS": "0"})
        spill_reduction_pct = round((1.0 - b6_cap800["stdout_bytes"] / max(1, b6_gnu["stdout_bytes"])) * 100.0, 2)
        benchmarks.append({
            "id": "B6_minified_spill_protection",
            "title": "Minified Single-Line JSON Spill Protection (--max-columns=800 vs Uncapped)",
            "corpus_kind": "deterministic_controlled",
            "corpus_label": "4x 64KB single-line JSON blobs (256KB total)",
            "gnu_grep": strip_raw(b6_gnu, replacements),
            "better_grep_cap800": strip_raw(b6_cap800, replacements),
            "better_grep_cap0_disabled": strip_raw(b6_cap0, replacements),
            "stdout_byte_reduction_pct": spill_reduction_pct,
        })

        # ── B7: 2-Phase Zero-Open Small-Tree NUL Guard Overhead on Large Repo ─
        b7_nul_on = run_timed([str(SHIM_GREP), "-rn", b1_pat, str(b1_target)], {**base_env, "ASCEND_BETTER_GREP_NUL_TEXT": "1"})
        b7_nul_off = run_timed([str(SHIM_GREP), "-rn", b1_pat, str(b1_target)], {**base_env, "ASCEND_BETTER_GREP_NUL_TEXT": "0"})
        benchmarks.append({
            "id": "B7_nul_scan_guard_overhead",
            "title": "2-Phase Zero-Open Small-Tree NUL Scan Guard Overhead on Large Repo",
            "corpus_kind": "real" if b1_real else "synthetic_fallback",
            "corpus_label": "vllm-project/vllm" if b1_real else "synth_repo",
            "file_count": b1_files,
            "nul_text_on": strip_raw(b7_nul_on, replacements),
            "nul_text_off": strip_raw(b7_nul_off, replacements),
            "overhead_delta_ms": round(b7_nul_on["median_ms"] - b7_nul_off["median_ms"], 2),
        })

        rg_label = "@vscode/ripgrep (DSH bundled)" if "@vscode/ripgrep" in rg_bin else Path(rg_bin).name
        payload = {
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "platform": platform.platform(),
            "python_version": platform.python_version(),
            "ripgrep_source": rg_label,
            "runs_per_benchmark": RUNS,
            "warmup_runs": WARMUP,
            "benchmarks": benchmarks,
        }
        RESULTS_PATH.parent.mkdir(parents=True, exist_ok=True)
        RESULTS_PATH.write_text(json.dumps(payload, indent=2) + "\n")
        print(f"Wrote {len(benchmarks)} benchmarks to {RESULTS_PATH}")
        for b in benchmarks:
            if "speedup_median_x" in b:
                print(f"  {b['id']:<34} speedup={b['speedup_median_x']}x ({b['corpus_kind']})")
            elif b["id"] == "B5_real_bmc_forensics_gz_and_nul":
                g = b["gnu_grep"]
                off = b["better_grep_forensics_off"]
                on = b["better_grep_full_on"]
                print(
                    f"  {b['id']:<34} gnu_gz={g['gz_rotated_log_hits']}/nul={g['nul_kernel_log_hits']} "
                    f"off_gz={off['gz_rotated_log_hits']}/nul={off['nul_kernel_log_hits']} "
                    f"on_gz={on['gz_rotated_log_hits']}/nul={on['nul_kernel_log_hits']} tar_false={on['tar_gz_false_hits']}"
                )
            elif b["id"] == "B6_minified_spill_protection":
                print(f"  {b['id']:<34} byte_reduction={b['stdout_byte_reduction_pct']}% ({b['gnu_grep']['stdout_bytes']}B -> {b['better_grep_cap800']['stdout_bytes']}B)")
            elif b["id"] == "B7_nul_scan_guard_overhead":
                print(f"  {b['id']:<34} delta={b['overhead_delta_ms']}ms ({b['nul_text_off']['median_ms']}ms -> {b['nul_text_on']['median_ms']}ms)")
        return 0
    finally:
        shutil.rmtree(tmp_root, ignore_errors=True)


if __name__ == "__main__":
    raise SystemExit(main())
