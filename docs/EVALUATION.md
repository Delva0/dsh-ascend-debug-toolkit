# Evaluation & Ablation Study

This document reports the core mechanics, real-LLM agent evaluation results, empirical feature-pruning ablations, and local deterministic parity checks of `dsh-ascend-debug-toolkit`. Every real-LLM benchmark prompt, public upstream source URL, and ground-truth checklist is preserved in [`BENCHMARK_TASKS.md`](./BENCHMARK_TASKS.md) for independent reproduction.

---

## Core Mechanics

Each tool mounts independently with zero domain-specific system prompts:

1. **Stealth Better Grep (`better-grep`)**
   - **Transparent execution:** Exposes a GNU-compatible `grep` / `egrep` / `fgrep` shim backed by ripgrep's parallel directory walker and linear-time NFA regex engine without altering model prompts or adding custom search tool schemas. Stdin pipes, plain single-file scans, unsupported flags, and backreferences pass directly through to GNU `grep`.
   - **Forensic log coverage:** Searches compressed logs (`.gz`, `.bz2`, `.xz`, `.zst` via `--search-zip`, explicitly excluding `.tar.*` archives) and NUL-padded text ring buffers via a two-phase guard (counting up to `1,500` entries and aborting with zero file opens on large source trees; on small bundles, promoting files without binary magic headers, `<5%` NUL bytes, and `>=85%` printable text to a NUL-stripped `--text` pass).
   - **Context-spill hygiene:** Caps single-line match output (`--max-columns=800 --max-columns-preview`) and applies lossless round-robin stratification across files/repositories so dense matches in one repository do not crowd out others in truncated output heads.

2. **Persistent Session `/tmp` (`persistent-tmp`)**
   - Under Linux `bwrap` `workspace-write` confinement, replaces ephemeral per-command `--tmpfs /tmp` with a private `0700` per-session bind mount so analysis scripts written under `/tmp` persist across commands (`read-only` mode mounts are strictly invariant). On Windows, binds per-session `TEMP` and `TMP` directories.

3. **JIT Hints (`jit-hint`)**
   - Per-session, 1-shot, domain-agnostic steering in `hybrid` mode with three independently configurable rules:
     - `sqliteDbSteer` (`pre-execute` steer): intercepts raw text reads or inline Python `import sqlite3` on `.db`/`.sqlite` files (ignoring `--exclude='*.db'` filters) and directs the command to `sqlite3 -readonly`.
     - `structuredDataHint` (non-blocking `post-execute` hint): appends a 1-line hint when reading large structured files (`>=200 KB` `.csv`/`.tsv`/`.json`/`.jsonl`/`.npz`) or directories with `>=4` distinct data filenames.
     - `largeLogTreeSteer` (`pre-execute` steer): triggers on the 3rd serial content scan (`grep`/`sed`/`awk`/`cat`/`Select-String`/`Get-Content`) over a non-repository directory with `>=50` files (`.git` repositories and active Source Stack trees are exempted).

4. **Read-Only Source Stack (`ascend-source-stack`)**
   - Disabled by default. Uses a single parent directory hosting read-only full-history non-shallow source checkouts (`<root>/repos/<owner>/<repo>`, `96` repositories including `hiascend/hiascend-docs`) and zero-weight model metadata checkouts (`<root>/models/<hub>/<owner>/<model>`, `256` HuggingFace/ModelScope repositories cloned with `GIT_LFS_SKIP_SMUDGE=1` and selective `<=64 MiB` metadata hydration). Injects read-only path lines into the session system prompt and exempts the entire parent root from JIT log-tree heuristics.

5. **Silent Supporting Runtime (Zero System-Prompt Overhead)**
   - Silently provisions upstream `sqlite3` CLI (with a signed-Python CLI fallback on Windows when unsigned executables are blocked by policy), an isolated `numpy`/`pandas` virtual environment, and `pci.ids`, adding zero tokens to the system prompt.

---

## Real-LLM Agent Evaluation (`v1.0.0` Reproducible Baseline)

> **Version Scope:** All real-LLM agent evaluation and ablation results below were measured on **`v1.0.0`** (offline reproducible baseline where search commands ran via the shell `grep` shim). Subsequent releases (`v1.0.1+`) preserve DSH's native `glob` tool and enhance DSH's native `grep` tool in place rather than restricting them; those post-`v1.0.0` changes are verified via deterministic parity and integration tests rather than re-claiming the `v1.0.0` LLM numbers below.

### Fixed Evaluation Setup

- **Model:** `DeepSeek-V4.1-Flash` (snapshot `261017`), `512K` context window, `reasoningEffort: max`.
- **Prompting Discipline:** `0` domain-specific system prompts, `0` domain skills, `0` error-code knowledge cards.
- **Execution Environment:** Offline read-only `bwrap` sandbox mounting `/workspace/repos` (read-only full-history checkouts) and, for diagnostic suites, `/workspace/logs` (read-only unmodified observation bundles).
- **Timing Metric:** Monotonic active agent execution time (`elapsed_mono_s`), decomposed into LLM API latency (`llm_api_mono_s`) and tool execution overhead (`exec_overhead_s`).
- **Task Definitions & Public Data Sources:** All exact prompts, public GitHub / GitHub Actions / `msinsight` / `Sync-Share` / `openUBMC` links, and audit checklists are listed in [`BENCHMARK_TASKS.md`](./BENCHMARK_TASKS.md).

---

### 1. Stealth Better Grep: Agent Latency, Context Spills, and Reasoning Overhead

#### 1.1 Prompting `rg` vs. Default Baseline (`N = 6` Pairs: `T1`–`T6`, `max_calls = 60`, `timeout = 360 s`)

| Arm | `rc = 0` | Mean Wall (s) | Mean LLM API (s) | Mean LLM Calls | Sum Prompt Tokens | Sum Reasoning Tokens | `rg` Flag / Runtime Errors |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Default (no `rg` prompt) | 6 / 6 | 95.4 | 75.1 | 19.0 | 4.67M | **48.4K** | 0 |
| Explicit `prefer_rg` prompt | 6 / 6 | 109.6 (`+14.9%`) | 102.5 (`+36.5%`) | 21.2 (`+11.6%`) | 6.79M (`+45.4%`) | **76.2K (`+57.4%`)** | 4 |

#### 1.2 Stealth Better Grep vs. GNU `grep` (`N = 24` Pairs: `T1`–`T8` × `3` Seeds, `max_calls = 60`, `timeout = 360 s`)

Both arms executed the identical agent loop with zero prompt changes (`407` vs. `406` `bash grep` calls; `0` HTTP non-200 calls; `0` runs with `stderr_bytes > 0`). One GNU `grep` run timed out (Seed 3 `T4`); both intention-to-treat (`N = 24`) and completed-only (`N = 23`) paired statistics are reported.

| Metric | GNU `grep` Sum (Mean) | Stealth Better Grep Sum (Mean) | Delta | W / L / T | Paired `t` `p` | Exact Wilcoxon `p` |
| :--- | ---: | ---: | ---: | :---: | ---: | ---: |
| **ITT (`N = 24` pairs; `rc = 0`: `23/24 → 24/24`)** | | | | | | |
| Wall time (`s`) | 2,777.5 (115.73) | **2,232.4 (93.02)** | **-19.6%** | 15 / 9 / 0 | 0.16561 | 0.27682 |
| LLM API time (`s`) | 2,187.4 (91.14) | 2,020.0 (84.17) | -7.7% | 13 / 11 / 0 | 0.57316 | 0.78984 |
| Tool exec overhead (`s`) | 590.1 (24.59) | **212.4 (8.85)** | **-64.0%** | **20 / 4 / 0** | **0.00314** | **0.00024** |
| Prompt tokens | 23.72M (988.2K) | **19.12M (796.8K)** | **-19.4%** | 15 / 9 / 0 | 0.32533 | 0.20762 |
| Uncached tokens | 1.19M (49.5K) | **0.93M (38.8K)** | **-21.7%** | 15 / 9 / 0 | 0.14086 | 0.15150 |
| Completion tokens | 366.7K (15.3K) | 350.6K (14.6K) | -4.4% | 12 / 12 / 0 | 0.74703 | 0.96645 |
| **Reasoning tokens** | 223.7K (9.32K) | **206.6K (8.61K)** | **-7.7%** | 14 / 10 / 0 | 0.69860 | 0.87741 |
| LLM calls | 489 (20.38) | 521 (21.71) | +6.5% | 10 / 14 / 0 | 0.41967 | 0.52133 |
| True tool bytes | 3.43 MB (143.1 KB) | **2.72 MB (113.1 KB)** | **-20.9%** | 15 / 9 / 0 | 0.16443 | 0.15999 |
| 50 KB context spills | 15 (0.62) | **3 (0.12)** | **-80.0%** | **9 / 2 / 13** | **0.04919** | 0.07324 |
| `grep` errors / timeouts | 1 (0.04) | **0 (0.00)** | -100.0% | 1 / 0 / 23 | 0.32772 | 1.00000 |
| **Completed-Only (`N = 23` pairs, excl. Seed 3 `T4` baseline timeout)** | | | | | | |
| Wall time (`s`) | 2,416.9 (105.08) | **2,083.0 (90.56)** | **-13.8%** | 14 / 9 / 0 | 0.31719 | 0.42742 |
| Tool exec overhead (`s`) | 517.1 (22.48) | **201.8 (8.78)** | **-61.0%** | **19 / 4 / 0** | **0.00601** | **0.00048** |
| Prompt tokens | 19.73M (857.7K) | **18.01M (783.0K)** | **-8.7%** | 14 / 9 / 0 | 0.63912 | 0.32941 |
| **Reasoning tokens** | 195.6K (8.50K) | **190.7K (8.29K)** | **-2.5%** | 13 / 10 / 0 | 0.90926 | 0.91685 |
| 50 KB context spills | 12 (0.52) | **3 (0.13)** | **-75.0%** | 8 / 2 / 13 | 0.09515 | 0.14453 |

**Per-Seed Breakdown (`8` tasks per seed):**

| Seed | Wall Time (`s`) | Tool Exec Overhead (`s`) | Prompt Tokens | Reasoning Tokens | 50 KB Spills |
| :---: | :---: | :---: | :---: | :---: | :---: |
| Seed 1 | `870.3 → 761.5` (`-12.5%`) | `131.5 → 74.4` (`-43.4%`) | `7.59M → 7.18M` (`-5.3%`) | `85.6K → 67.6K` (`-21.0%`) | `7 → 1` |
| Seed 2 | `914.7 → 782.5` (`-14.4%`) | `210.3 → 78.2` (`-62.8%`) | `8.17M → 6.55M` (`-19.9%`) | `76.4K → 76.4K` (`+0.1%`) | `4 → 0` |
| Seed 3 | `992.6 → 688.4` (`-30.6%`) | `248.3 → 59.8` (`-75.9%`) | `7.96M → 5.39M` (`-32.2%`) | `61.8K → 62.6K` (`+1.2%`) | `4 → 2` |

**Per-Task Breakdown (`3` seeds per task):**

| Task | GNU Wall / Exec (`s`) | Stealth Wall / Exec (`s`) | GNU Prompt / Reas. | Stealth Prompt / Reas. | Spills (`GNU → Stealth`) | `rc = 0` (`GNU → Stealth`) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| `T1` | `206.4 / 57.2` | `124.7 / 14.1` | `8.14M / 45.7K` | `5.50M / 30.9K` | `4 → 0` | `3/3 → 3/3` |
| `T2` | `34.4 / 8.2` | `36.8 / 6.6` | `0.36M / 4.4K` | `0.41M / 4.6K` | `0 → 0` | `3/3 → 3/3` |
| `T3` | `209.3 / 42.0` | `126.2 / 8.7` | `4.32M / 62.1K` | `3.56M / 35.9K` | `0 → 0` | `3/3 → 3/3` |
| `T4` | `222.7 / 30.9` | `158.2 / 9.7` | `6.96M / 64.2K` | `3.28M / 53.4K` | `7 → 0` | `2/3 → 3/3` |
| `T5` | `41.0 / 7.9` | `38.2 / 3.8` | `0.46M / 6.8K` | `0.41M / 7.0K` | `0 → 0` | `3/3 → 3/3` |
| `T6` | `72.6 / 12.5` | `66.1 / 8.3` | `1.60M / 11.8K` | `1.53M / 11.4K` | `2 → 1` | `3/3 → 3/3` |
| `T7` | `52.1 / 17.4` | `71.0 / 10.2` | `0.51M / 10.8K` | `0.57M / 22.7K` | `2 → 2` | `3/3 → 3/3` |
| `T8` | `87.4 / 20.5` | `122.9 / 9.3` | `1.37M / 17.9K` | `3.86M / 40.7K` | `0 → 0` | `3/3 → 3/3` |

---

### 2. Read-Only Source Stack with Official Documentation (`N = 22` Pairs, `max_calls = 60`, `timeout = 360 s`)

Evaluates adding `hiascend/hiascend-docs` + `Ascend/mspti` to the read-only source stack across `6` documentation-gap positive tasks (`D1`–`D6`, `1` seed) and `16` regression runs (`T1`–`T8` × `2` seeds).

| Suite (`N` pairs) | Arm | `rc = 0` | Mean Wall (`s`) | Mean LLM Calls | Sum Prompt Tokens | Sum Reasoning Tokens |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: |
| Positive (`D1`–`D6`, `N = 6`) | Base repos only | 3 / 6 | 280.6 | 54.3 | 28.76M | 116.8K |
| Positive (`D1`–`D6`, `N = 6`) | **+ Official docs** | **6 / 6** | **92.3 (`-67.1%`)** | **16.8 (`-69.1%`)** | **2.22M (`-92.3%`)** | **42.3K (`-63.8%`)** |
| Regression (`T1`–`T8` × 2, `N = 16`) | Base repos only | 16 / 16 | 93.3 | 19.0 | 11.68M | 135.5K |
| Regression (`T1`–`T8` × 2, `N = 16`) | + Official docs | 16 / 16 | 102.4 | 23.3 | 17.05M | 133.7K (`-1.3%`) |
| **Combined (`N = 22`)** | Base repos only | 19 / 22 | 144.4 | 28.6 | 40.44M | 252.3K |
| **Combined (`N = 22`)** | **+ Official docs** | **22 / 22** | **99.6 (`-31.0%`)** | **21.5 (`-24.8%`)** | **19.27M (`-52.4%`)** | **176.0K (`-30.2%`)** |

---

### 3. Full-Stack Root-Cause Diagnosis: JIT Hints, Persistent `/tmp`, and Supporting Runtime

All diagnostic runs below used `max_calls = 250`, `timeout = 1200 s`, `0` domain prompts, Stealth Better Grep, persistent `/tmp`, `sqlite3`, and `numpy`/`pandas`. Every run finished with `rc = 0`, `stderr = 0 B`, `http_non_200 = 0`, `timed_out = false`, and was graded on a `0–10` rubric by independent blind auditors against raw observation bundles and source repositories.

#### 3.1 JIT Hint Mode Ablation (`VA-01`, `VA-06`, `L8-02`)

| Task | Arm | Audit Score (0–10) | Δ vs. Vanilla | Wall (`s`) | LLM Turns | Tool Calls | Prompt Tokens | Reas. Tokens | Real `nz` / `tb` | `py` / `grep` | `pd` / `np` / `sql` | `/tmp` `.py` Files (Execs) |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: | ---: |
| `VA-01` (`165` logs) | Vanilla (no JIT) | 7.5 | — | 774.2 | 134 | 181 | 31.20M | 91.1K | 3 / 0 | 1 / 120 | 0 / 0 / 0 | 0 (0) |
| `VA-01` | `post_hint` | 8.8 | +1.3 | 654.8 | 111 | 144 | 29.54M | 79.1K | 2 / 0 | 8 / 87 | 0 / 0 / 0 | 0 (0) |
| `VA-01` | `pre_steer` | **8.9** | **+1.4** | **558.2** | **77** | **122** | **17.20M** | **69.2K** | **1 / 0** | 27 / 49 | 0 / 0 / 0 | 2 (4) |
| `VA-06` (`97.5 MiB`) | Vanilla (no JIT) | 8.8 | — | **668.2** | 114 | 127 | 15.69M | **59.8K** | 9 / 7 | 62 / 20 | 0 / 0 / 0 | 0 (11†) |
| `VA-06` | `post_hint` | 9.3 | +0.5 | 670.3 | 97 | **114** | 13.71M | 71.7K | 8 / 7 | 55 / 21 | 0 / 3 / 0 | 6 (7) |
| `VA-06` | `pre_steer` | **9.4** | **+0.6** | 706.9 | **89** | 124 | **11.81M** | 78.6K | **4 / 3** | 60 / 24 | 0 / 1 / 0 | 55 (85) |
| `L8-02` (`65 MiB` `.db`) | Vanilla (no JIT) | 7.8 | — | 671.8 | 76 | 94 | 9.36M | **75.0K** | 3 / 2 | 60 / 9 | 12 / 1 / 0 | 0 (0) |
| `L8-02` | `post_hint` | **9.2** | **+1.4** | **619.9** | **70** | **81** | **7.05M** | 81.1K | 5 / 5 | 44 / 15 | 18 / 0 / 4 | 0 (0) |
| `L8-02` | `pre_steer` | 8.3 | +0.5 | 639.2 | **70** | 90 | 8.13M | 79.4K | **1 / 0** | 37 / 20 | 12 / 2 / **14** | 14 (14) |
| **3-Task Mean / Sum** | **Vanilla** | **8.03** | — | 704.7 | 108.0 | 134.0 | 56.25M | 225.8K | 15 / 9 | 41 / 50 | — | 0 |
| **3-Task Mean / Sum** | **`post_hint`** | **9.10** | **+1.07** | 648.3 (`-8.0%`) | 92.7 (`-14.2%`) | 113.0 | 50.30M (`-10.6%`) | 231.8K (`+2.7%`) | 15 / 12 | 36 / 41 | — | 6 |
| **3-Task Mean / Sum** | **`pre_steer`** | **8.87** | **+0.83** | **634.8 (`-9.9%`)** | **78.7 (`-27.2%`)** | **112.0** | **37.13M (`-34.0%`)** | **227.1K (`+0.6%`)** | **6 / 3 (`-60%/-67%`)** | 41 / 31 | — | **71** |

*†`VA-06` Vanilla cached source copies in `/tmp` without reusable analysis scripts.*

**Next-Turn Reasoning Overhead Across All `9` Measured JIT Trigger Events:**

| Run | Mode | Step | Rule | Trigger Status | Next-Turn Reasoning Tokens (vs. Run Mean) | Next-Turn Latency | Immediate Behavioral Shift |
| :--- | :---: | :---: | :--- | :--- | :---: | ---: | :--- |
| `VA-01` | post | 5 | `large_log_tree` | False positive (`find\|tail`, fixed in `hybrid`) | `62` (`0.09×`) | 1.90 s | Switched to `python3` (`8×` vs. `1×` Vanilla) |
| `VA-01` | post | 14 | `structured_data` | False positive (`.txt` mentioning `.json`, fixed) | `0` (`0.00×`) | 0.96 s | Ignored cleanly |
| `VA-01` | pre (deny) | 5 | `large_log_tree` | False positive (`find\|tail`, fixed in `hybrid`) | `46` (`0.05×`) | 1.83 s | Wrote `/tmp/rca/*.py` (`27` Python calls) |
| `VA-06` | post | 2 | `structured_data` | Valid | `0` (`0.00×`) | 1.10 s | Continued normally |
| `VA-06` | post | 7 | `large_log_tree` | Borderline (`find\|head`, fixed in `hybrid`) | `53` (`0.07×`) | 1.41 s | Switched to `/tmp/an/*.py` + `numpy` at step 10 |
| `VA-06` | pre (deny) | 8 | `structured_data` | False positive (already in `python3 -c`, fixed) | `74` (`0.08×`) | 1.80 s | Switched to `/tmp/*.py` (`55` files, `tb` halved) |
| `L8-02` | post | 3 | `sqlite_db` + `structured_data` | Valid | `181` (`0.16×`) | 3.17 s | Immediately invoked `sqlite3 -readonly` |
| `L8-02` | pre (deny) | 6 | `structured_data` | False positive (`cat` two `<3 KB` JSONs) | `1,205` (`1.06×`) | 8.04 s | Workaround detour (`1` wasted turn) — fixed by switching `structured_data` to `post-hint` only in `hybrid` |
| `L8-02` | pre (deny) | 10 | `sqlite_db` | Valid (`python3 import sqlite3`) | `352` (`0.31×`) | 3.64 s | Switched to `sqlite3` CLI (`14` calls, `0 tb`) |

#### 3.2 Paired & Brand-New Unseen Held-Out Validation (`6` Tasks × `3` Arms)

All `16` new runs completed with `rc = 0`, `0` timeouts, `0` HTTP non-200 calls. `VA-05_asof` enforced a strict historical cutoff (`as-of 2026-08-15T02:21:45Z`, `0` post-cutoff commits reachable or referenced across all runs). `HO-01`, `HO-02`, and `HO-03` were brand-new held-out tasks never run or inspected prior to evaluation.

**Paired Split (`VA-01`, `L8-02`, Leak-Free `VA-05_asof`):**

| Task | Arm | Calib Score | Wall (`s`) | LLM Turns | Prompt Tokens | Reas. Tokens | Real `py / grep / sql / git` | `nz` / `tb` | PTC `redecl` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | :---: | :---: | ---: |
| `VA-01` | `hybrid_base` | **9.0** | 986.1 | 195 | 56.14M | 107.1K | `66 / 75 / 0 / —` | 2 / 1 | — |
| `VA-01` | `ptc_percall_hybrid` | **9.0** | 662.2 | **106** | **21.80M** | **66.0K** | `22 / 41 / 0 / 2` | 1 / 3 | 0 |
| `VA-01` | `hybrid_deer` | 8.6 | **637.6** | 128 | 27.47M | 70.2K | `10 / 74 / 0 / 1` | **0 / 0** | — |
| `L8-02` | `hybrid_base` *(ctrl)* | **8.7** *(9.0)* | 577.1 *(588.4)* | 68 *(52)* | 6.02M *(5.57M)* | 68.0K *(69.9K)* | `43 / 17 / 11 / 0` *(sql=13)* | 5 / 3 | — |
| `L8-02` | `ptc_percall_hybrid` | 8.4 | 597.0 | **55** | 5.27M | 73.6K | `30 / 6 / 6 / 0` | 1 / 0 | 0 |
| `L8-02` | `hybrid_deer` | 8.3 | **466.6** | 60 | **5.02M** | **53.4K** | `24 / 10 / 24 / 0` | **0 / 0** | — |
| `VA-05_asof` | `hybrid_base` | 6.3 | 1,050.1 | **113** | 28.47M | 149.4K | `21 / 51 / 0 / 15` | **0 / 0** | — |
| `VA-05_asof` | `ptc_percall_hybrid` | 9.0 | 975.8 | 118 | **23.02M** | 133.4K | `3 / 88 / 0 / 55` | 2 / 1 | 0 |
| `VA-05_asof` | `hybrid_deer` | **9.6** | **927.6** | 141 | 38.14M | **116.8K** | `3 / 102 / 0 / 106` | 3 / 0 | — |
| **Paired Mean / Sum** | `hybrid_base` *(w/ ctrl)* | 8.00 *(8.10)* | 871.1 *(874.9)* | 125.3 *(120.0)* | 90.63M *(90.18M)* | 324.5K *(326.4K)* | — | — | — |
| **Paired Mean / Sum** | `ptc_percall_hybrid` | 8.80 | 745.0 (`-14.5%`) | **93.0** | **50.08M (`-44.7%`)** | 272.9K | — | 4 / 4 | 0 |
| **Paired Mean / Sum** | `hybrid_deer` | 8.83 | **677.3 (`-22.2%`)** | 109.7 | 70.64M (`-22.1%`) | **240.4K** | — | 3 / 0 | — |

**Brand-New Unseen Held-Out Split (`HO-01`, `HO-02`, `HO-03`):**

| Task | Arm | Calib Score | Wall (`s`) | Δ Wall vs. Base | LLM Turns | Prompt Tokens | Reas. Tokens | Real `py / grep / sql / git` | `nz` / `tb` | PTC `redecl` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | ---: |
| `HO-01` | **`hybrid_base`** | **9.6** | 760.0 | — | 155 | 41.49M | 83.7K | `20 / 100 / 0 / 45` | 2 / 0 | — |
| `HO-01` | `ptc_percall_hybrid` | 8.7 | 748.4 | -1.5% | 186 | 36.14M | 71.7K | `1 / 109 / 0 / 4` | 1 / 0 | 0 |
| `HO-01` | `hybrid_deer` | 8.5 | **530.8** | -30.2% | **82** | **17.02M** | **66.2K** | `73 / 7 / 0 / 3` | 4 / 2 | — |
| `HO-02` | **`hybrid_base`** | **9.6** | 647.4 | — | 99 | 15.73M | 81.7K | `1 / 82 / 0 / 16` | 3 / 0 | — |
| `HO-02` | `ptc_percall_hybrid` | 9.2 | **297.9** | **-54.0%** | 78 | **6.49M** | **27.0K** | `1 / 37 / 0 / 10` | 1 / 0 | 0 |
| `HO-02` | `hybrid_deer` | 9.0 | 399.5 | -38.3% | **68** | 6.99M | 46.4K | `7 / 49 / 0 / 18` | 3 / 0 | — |
| `HO-03` | `hybrid_base` | 9.4 | 678.9 | — | 55 | 7.61M | 89.1K | `32 / 28 / 0 / 0` | 3 / 3 | — |
| `HO-03` | **`ptc_percall_hybrid`** | **9.5** | 637.3 | -6.1% | 58 | 6.80M | 81.1K | `15 / 17 / 0 / 0` | 3 / 3 | 0 |
| `HO-03` | `hybrid_deer` | 8.4 | **588.2** | -13.4% | **43** | **4.66M** | 81.1K | `9 / 16 / 0 / 0` | **0 / 0** | — |
| **Held-Out Mean / Sum** | **`hybrid_base`** | **9.53** | 695.4 | — | 103.0 | 64.83M | 254.5K | — | 8 / 3 | — |
| **Held-Out Mean / Sum** | `ptc_percall_hybrid` | 9.13 (`-0.40`) | 561.2 | **-19.3%** | 107.3 | 49.43M (`-23.8%`) | **179.8K** | — | 5 / 3 | **0** |
| **Held-Out Mean / Sum** | `hybrid_deer` | 8.63 (`-0.90`) | 506.2 | -27.2% | 64.3 | 28.66M (`-55.8%`) | 193.7K | — | 7 / 2 | — |

**Combined `6`-Task Grand Summary:**

| Arm | Paired (`3`) | Held-Out (`3`) | 6-Task Mean | Mean Wall (`s`) | Δ Wall | Sum Prompt Tokens | Δ Prompt Tokens | PTC `redecl` Errors | Disposition |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :--- |
| **`hybrid_base`** *(w/ ctrl)* | 8.00 *(8.10)* | **9.53** | 8.77 *(8.82)* | 783.3 *(785.2)* | — | 155.46M *(155.01M)* | — | — | **Kept (default toolkit config)** |
| **`ptc_percall_hybrid`** | 8.80 | 9.13 | **8.97** | **653.1** | **-16.6%** | **99.51M** | **-36.0%** | **0 / 595** | **Compatible (optional `per-call` PTC)** |
| `hybrid_deer` | 8.83 | 8.63 (`-0.90`) | 8.73 | 591.7 | -24.5% | 99.30M | -36.1% | — | **Excluded** |

#### 3.3 Empirical Feature Pruning (Evaluated and Excluded Candidates)

| Candidate Tool / Mechanism | Evaluation Scope | Observed Measurement | Disposition |
| :--- | :--- | :--- | :--- |
| `torch+cpu` + `pytest` venv (`1.9 GB`) | Leak-free `VA-05_asof` | `0` `torch` calls, `0` `pytest` calls, `0` thinking mentions | **Excluded** |
| Passive `msprof-analyze`, `duckdb`, `pyelftools`, `capstone` | `L8-02` & `HW-02` (`6` runs) | `0 / 6` real executions when mounted passively (`sqlite3` with `hybrid` JIT: `26` calls across `L8-02` + `HW-02`) | **Excluded** |
| `jq` in JIT hint text | `VA-01`, `VA-06`, `L8-02` (`9` runs) | `0 / 9` executions across all runs | **Removed from hints** |
| Persistent `python_repl` tool | `VA-01`, `VA-06`, `L8-02`, `HW-02` (`4` runs) | `97.0%` (`98/101`) memory reuse (`2.71 s` total CPU), but `101/101` serial micro-cells (`11–17.5` lines/cell) added `+708.7 s` LLM API overhead; `0` calls on `VA-01`; `4`-task mean `8.45` vs. `hybrid_base` `8.98` | **Excluded** |
| Early-exit steering (`agentic-deer`) | `6`-task Paired + Held-Out | Held-out score regressed on `3/3` tasks (`9.53 → 8.63`, `-0.90`); false-triggered on `HO-03` step 30 | **Excluded** |
| Ephemeral full-context tool-call rewrite (`jit-rewrite`, `none` & `max`) | `VA-01`, `L8-02`, `HO-01`, `HO-03` (`8` runs) | Lost `4/4` tasks to persistent 1-line `hybrid_base` (`8.35` / `8.38` vs. `9.18`, `-0.80`) | **Excluded** |

---

## Local Deterministic Parity & Runtime Verification (Zero External LLM Calls)

The checks below execute locally with zero external LLM API calls to verify CLI parity, forensic recall, component isolation, and live sandbox behavior. Raw local outputs are saved in [`results/microbench_results.json`](../results/microbench_results.json) and [`results/integration_matrix_results.json`](../results/integration_matrix_results.json).

- **GNU Differential Compatibility:** `65 / 65` assertions pass (`46` GNU BRE/ERE/fixed-string flag and syntax cases including `-i/-w/-x/-v/-c/-l/-L/-o/-h/-H/-n/-A/-B/-C/-m/-e`, `\|`, `\(..\)`, `\+`, `\?`, `\{m,n\}`, `\1` backref passthrough, stdin pipe passthrough, `egrep`/`fgrep`, dangling symlink stderr normalization, `.git` exclusion, `.gz`/`.xz`/`.tar.gz`, NUL-padded logs, ELF/SQLite binary skipping, stratification, and spill capping).
- **Deterministic CLI Mechanism Checks (Linux x86_64, warm page cache):**
  - **Cross-repo stratification (`B4`, `4` repositories, `aclrtMemcpy`):** identical `278` lines (`63,386 B`); distinct repositories in `head -n 20` rose from `1 / 4` (GNU `grep`) and `2 / 4` (`Stratify=OFF`) to `4 / 4` (`Stratify=ON`, `+6.31 ms` median over unstratified ripgrep).
  - **Forensic compressed & NUL-padded log recall (`B5`, `511`-file `openUBMC` dump, `CoolingRequirement_1_20_010101\|mctp_reset`):** GNU `grep` matched `180` lines (`0` `.gz`, `86` NUL kernel log, `1,015 B` stderr); Better Grep (`SearchZip=ON, NulText=ON`) matched `1,944` lines (`10.8×`; `64` rotated `.gz` hits, `1,782` NUL kernel-log hits, `0` `.tar.gz` false hits, `0 B` stderr).
  - **Minified-line spill cap (`B6`, `4 × 64 KB` minified JSON):** stdout reduced by `-98.6%` (`256,416 B → 3,580 B`) with all `4` matching lines preserved.
  - **Two-phase NUL guard overhead (`B7`, `vllm-project/vllm`, `9,998` files):** `+4.39 ms` median (`73.66 ms` vs. `69.27 ms`, `0` file opens).
- **Per-Component Isolation Matrix:** All $2^4 = 16$ ON/OFF combinations across `better-grep`, `persistent-tmp`, `jit-hint`, and `ascend-source-stack` plus out-of-order teardown verify zero cross-component leakage, and `jit-hint` per-rule toggles (`sqliteDbSteer`, `structuredDataHint`, `largeLogTreeSteer`) isolate independently.
- **Scripted-Mock Live Integration Matrix (`13 / 13` PASS, `0` external LLM calls):**

| Check | ON Behavior Verified | OFF Behavior Verified |
| :--- | :--- | :--- |
| **`S1` Stealth Better Grep** | `grep`/`egrep`/`fgrep` resolve to shim; `.github` matched, `.git` skipped; built-in `grep`/`glob` routed to shell | Native `/usr/bin/grep` active; built-in `grep`/`glob` restored |
| **`S2` Compressed & NUL Logs** | Matched `Thermal.log.1.gz` & NUL-padded `linux_kernel_log`; skipped `driver.elf` | Native GNU `grep` missed both `.gz` and NUL-padded logs |
| **`S3` Stratification & Spill Cap** | `4/4` repos in `head -n 8`; `30 KB` minified line capped to `<1.2 KB` | Verified via `B4` (`Stratify=OFF`) & `B6` (`MaxColumns=0`) |
| **`S4` Persistent Session `/tmp`** | `/tmp/probe_state.py` persisted across separate `bwrap` `workspace-write` commands; `read-only` mode kept `/tmp` strictly read-only | Ephemeral `--tmpfs /tmp` wiped scratch file between commands |
| **`S5` SQLite & Structured JIT** | 1-shot pre-steer redirected Python `sqlite3` to auto-provisioned `sqlite3 -readonly`; `--exclude='*.db'` not mis-triggered; 1-shot post-hint appended on `250 KB` JSON | Python `sqlite3` ran unblocked; zero hints emitted |
| **`S6` Large Log Dir vs. `.git` Repo** | `0` false denies on 60-file `.git` repo; 1-shot steer fired at step 3 on 60-file log dir (`jit-hint-events.jsonl` recorded), step 4 allowed | Verified via `S5_jit_OFF` |
| **`S7` Read-Only Source Stack** | Parent root `repos/` and `models/` path lines injected into `systemPrompt`; non-`.git` source snapshot exempted from JIT; `bwrap` enforced read-only | Omitted from `systemPrompt` and environment |

---

## Limitations

- **External decompression utilities:** `--search-zip` relies on host `gzip`, `bzip2`, `xz`, or `zstd` executables for their respective formats (`.bz2` and `.zst` require those utilities on `PATH`).
- **Offline first-time runtime provisioning:** Auto-provisioning upstream `sqlite3` and the isolated `numpy`/`pandas` virtualenv requires network access on first activation (or an existing host `sqlite3` / local wheel cache); offline hosts degrade cleanly to standard-library `python3` and suppress unavailable-tool hints.
- **Small-directory CLI startup floor:** Recursive searches where native GNU `grep` finishes in `<40 ms` incur `~30–40 ms` Python wrapper startup overhead (`B3a`: `18.10 ms → 55.98 ms` on `2,350` files); stdin pipes and plain single files bypass this via direct `os.execv` passthrough.
- **Sandbox platform scope:** Persistent `/tmp` mount rewriting applies to Linux `bwrap` `workspace-write` confinement (`read-only` mode is never altered); Windows sessions isolate per-session scratch via `TEMP`/`TMP`.
