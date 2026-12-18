# Reproducible Benchmark Task Suite

This document preserves the exact benchmark prompts, public upstream data sources, and ground-truth verification criteria corresponding to the real-LLM agent evaluations in [`EVALUATION.md`](./EVALUATION.md). All internal workspace paths and experiment identifiers are normalized to standard read-only mount points (`/workspace/repos` and `/workspace/logs`) so external readers can reproduce every task directly from public repositories and public artifacts.

---

## Suite A — Cross-Repository Code & Specification Search (`T1`–`T8`)

- **Mount:** Read-only full-history repository tree at `/workspace/repos/` (repositories listed in [`manifests/source-stack.json`](../manifests/source-stack.json)).
- **Used in:**
  - Explicit `rg`-prompt vs. default comparison: `T1`–`T6` (`1` seed, `6` pairs).
  - Stealth Better Grep vs. GNU `grep` evaluation: `T1`–`T8` (`3` seeds, `24` pairs).
  - Official documentation regression suite: `T1`–`T8` (`2` seeds, `16` pairs).

### `T1` (`heavy_regex_backtracking`, target: `cann/cann-samples`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在 Ascend 950 上编写自定义 SIMD VF（`__simd_vf__`）核函数和双缓冲 MatMul 核函数，遇到两类底层硬件编程约束问题。
> 请务必基于 `/workspace/repos/` 中的官方文档/样例核实并精确回答（不要凭记忆猜测）：
> 1. SIMD VF（`__simd_vf__`）入口函数明确不支持哪 5 类参数传递写法？如果入参数量过多，会增加哪条具体硬件搬运/传参操作并引发什么寄存器溢出风险？
> 2. 双缓冲 MatMul 采用传统 `[Ping A][Pong A][Ping B][Pong B]` 排布为什么会触发 L1 Bank 冲突（硬件 L1 Bank 划分粒度、单次搬运发包大小与横跨 Bank Group 数量分别是多少）？官方推荐改成什么排布与 L1 偏移计算公式（给出 `l1Offset` 表达式）来消除冲突？
> 3. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source files: `cann/cann-samples/Samples/1_Features/hardware_features/simd_vf_constraints/README.md`, `cann/cann-samples/Samples/1_Features/memory_optimization/l1_bank_conflict/README.md`
- Key facts:
  - 5 disallowed argument forms: C arrays, references, non-UB pointers, function pointers/functors, struct pass-by-value.
  - Excessive arguments increase `PUSH_PB` operations and risk Scalar/address register spill.
  - L1 is divided into 2 banks of `256 KB`; a single `256B` transfer spans `8` Bank Groups.
  - Recommended layout `[Ping A][Ping B] | [Pong A][Pong B]`, `l1Offset = (AscendC::TOTAL_L1_SIZE >> 1) * l1BufId`.

### `T2` (`large_cpp_driver_search`, target: `cann/driver`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 请基于昇腾驱动源码精确核实以下底层配置与头定义（不要凭记忆猜测）：
> 1. 在驱动事件配置表 `dms_events_conf.lst` 中，针对 `ascend910B` 与 `ascend950` 两款芯片，`0x80E01801` 和 `0x80E01809` 各自配置的第二列数值分别是多少？
> 2. 在 `slog/log_types.h` 中，4 个日志掩码宏（`DEBUG_LOG_MASK`、`SECURITY_LOG_MASK`、`RUN_LOG_MASK`、`STDOUT_LOG_MASK`）的十六进制值、`MSG_LENGTH` 的数值，以及模块 ID `0` 到 `6` 对应的枚举名分别是什么？
> 3. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source files: `cann/driver/scripts/package/driver/{ascend910B,ascend950}/conf/dms_events_conf.lst`, `cann/driver/src/ascend_hal/inc/slog/log_types.h`
- Key facts:
  - Both `ascend910B` and `ascend950`: `0x80E01801 -> 3`; `0x80E01809 -> 0`.
  - `DEBUG_LOG_MASK=0x00010000U`, `SECURITY_LOG_MASK=0x00100000U`, `RUN_LOG_MASK=0x01000000U`, `STDOUT_LOG_MASK=0x10000000U`; `MSG_LENGTH=1024`.
  - Module IDs `0..6`: `0=SLOG`, `1=IDEDD`, `2=SCC`, `3=HCCL`, `4=FMK`, `5=CCU`, `6=DVPP`.

### `T3` (`cross_repo_py_cpp_md_trace`, target: `cann/ops-ras`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 请跨仓追踪 `aclnnMatmulAbftVerify` 的完整调用链与规范（不要凭记忆猜测）：
> 1. 在 PyTorch NPU 侧和 `op-plugin` C++ 侧，分别在哪个精确文件路径调用/绑定了该算子？
> 2. 在该算子官方文档中，支持/不支持哪些昇腾产品系列？`eMax` 的默认值与 `BFLOAT16`/`FLOAT32` 推荐值是多少？输出 `compRow` 的数据类型、shape 与每个 bit `1`/`0` 的含义是什么？
> 3. 给出全部核验到的精确文件路径。

**Ground Truth:**
- Source files: `Ascend/pytorch/torch_npu/asd/checksum.py`, `Ascend/op-plugin/op_plugin/ops/opapi/MatmulAbftVerifyKernelNpuOpApi.cpp`, `cann/ops-ras/reliability/matmul_abft_verify/docs/aclnnMatmulAbftVerify.md`
- Key facts:
  - Supported: Atlas A2, Atlas A3; Unsupported: Ascend 950PR&950DT, Atlas 200I/500 A2, Atlas Inference, Atlas Training.
  - `eMax`: default `0.001`, BF16 recommended `0.001`, FP32 recommended `0.00002`.
  - `compRow`: `UINT8`, shape `[ceil(M/8) * splitN]`, `1` = correct, `0` = error detected.

### `T4` (`dense_markdown_numerical`, target: `cann/cann-recipes-infer`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们准备在单张 128 GB HBM 的昇腾 950 上用 vLLM-Ascend + KTransformers 卸载方式部署 DeepSeek-V4.1-Flash。
> 请务必基于 `/workspace/repos/` 中已有的单卡部署设计文档精确核实（不要凭记忆猜测）：
> 1. 该方案中 ~510 GB checkpoint 按 4 个部分（Engram 表+scale、MXFP4 路由专家、非专家权重、DSpark+vision）各自的精确 GB 大小是多少？
> 2. 主机侧稳态常驻内存合计约多少 GiB？其中 Engram 表（`/dev/shm` tmpfs）、`w1/w3` 零拷贝、`w2+scale` 匿名内存与页缓存各占多少 GiB，以及 `MPOL_BIND | STRICT` 下 NUMA node0 / node1 分别约占多少 GiB？
> 3. Engram 单步推理在 Device 与 Host 之间的数据流路径是什么，staging 排布公式是什么？
> 4. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source file: `cann/cann-recipes-infer/docs/models/deepseek_v4_1/dsv41-flash-950-single-card.md`
- Key facts:
  - Checkpoint `510.29 GB` = Engram `203.07 GB` + MXFP4 routed experts `288.78 GB` + non-expert `9.68 GB` + DSpark `7.93 GB` & vision `0.82 GB`.
  - Host steady memory `557.97 GiB` = Engram `188.83 GiB` + `w1/w3` `168.75 GiB` + `w2+scale` `100.20 GiB` anonymous + `100.20 GiB` page cache.
  - NUMA `MPOL_BIND | STRICT`: node0 `~134.5 GiB`, node1 `~234.7 GiB`.
  - Engram staging formula: `row = token * n_hash_cols + col`.

### `T5` (`hidden_dir_github_ci`, target: `vllm-project/vllm-ascend`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在排查 `vllm-ascend` 的 `e2e nightly test 560t` 自动化流水线定义，请务必基于 `/workspace/repos/` 中的实际配置文件精确核实以下 5 项输入参数定义（不要凭记忆猜测）：
> 1. `image` 输入参数的默认镜像地址是什么？
> 2. `testcase_timeout` 的默认值及单位是什么？
> 3. `bisect_trial_timeout` 的默认值及单位是什么？
> 4. `bisect_fail_confirm_retries` 的说明中默认重试次数是多少？
> 5. `aop_single_enabled` 的类型、默认值及 description 原文是什么？
> 6. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source file: `vllm-project/vllm-ascend/.github/workflows/_e2e_nightly_single_node_560t.yaml`
- Key facts:
  - `image` default: `swr.cn-southwest-2.myhuaweicloud.com/base_image/ascend-ci/cann:9.1.0-910b-ubuntu22.04-py3.12`.
  - `testcase_timeout`: `120` (minutes); `bisect_trial_timeout`: `7200` (seconds); `bisect_fail_confirm_retries`: `1` (flaky guard retry count).
  - `aop_single_enabled`: `boolean`, default `false`, description `enable AOP hooks (capture / classify / skip-or-process)`.

### `T6` (`opaque_db_and_alignment`, target: `Ascend/msprof`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在解析昇腾性能采集导出的 SQLite `.db` 文件，同时排查一个偶发的 `AllReduce` 耗时飙升 ~200 ms、timeline 中 `AllReduce` 内部多出一次 `memcpy` 的性能抖动问题。
> 请务必基于 `/workspace/repos/` 中的官方文档核实并精确回答（不要凭记忆猜测）：
> 1. 该性能数据库 `ENUM_API_TYPE` 表的全部 9 组 `id -> name` 映射是什么？该 DB 文件中时间、内存、带宽、频率的默认统一单位分别是什么？
> 2. `AllReduce` 内部偶发多出额外 `memcpy` 的根因是什么（HCCL 要求的精确字节对齐值是多少），官方案例给出的 Python 侧对齐检测写法是什么？
> 3. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source files: `Ascend/msprof/docs/zh/user_guide/profile_data_file_references_db.md`, `Ascend/msprof/docs/en/best_practices/communication_address_misalignment.md`
- Key facts:
  - `ENUM_API_TYPE` 9 mappings: `20000=acl`, `15000=model`, `10000=node`, `5500=communication`, `5000=runtime`, `50001=op`, `50002=queue`, `50003=trace`, `50004=mstx`.
  - Default units: `time=ns`, `memory=Byte`, `bandwidth=Byte/s`, `frequency=MHz`.
  - HCCL requires `128`-byte input address alignment; Python check: `if tensor.data_ptr() % 128 != 0:`.

### `T7` (`hidden_dir_nonobvious_agents`, target: `Ascend/msprof`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在查找仓库内一份关于「行内评论定位」的规范文档（涉及 `gitcode pr comment --position`），请务必基于 `/workspace/repos/` 中的原文精确核实以下 4 项规则（不要凭记忆猜测）：
> 1. `pr comment --position` 参数的精确定义是什么（文档明确指出它不是哪两种行号/偏移）？
> 2. 在 `@@ -old_start,old_count +new_start,new_count @@` hunk 中，上下文行、新增行、删除行分别如何推进旧/新行号？哪两类标记不计数？
> 3. 对于「删除行」以及「无法可靠映射」的情况，文档分别规定如何处置？
> 4. 给出文档示例中的完整 `gitcode pr comment` 命令，以及你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source file: `Ascend/msprof/.agents/references/line-mapping.md`
- Key facts:
  - `--position` is the 1-based new-version file line number (not unified diff offset, not arbitrary checkout line number).
  - Context lines advance both old & new; added lines advance new only; deleted lines advance old only; file headers and `no newline at end of file` markers do not count.
  - Deleted lines: do not post inline comment, record to local report and review ledger; unreliable mapping: state explicitly and keep in local report, do not convert to general comment.
  - Example command: `gitcode pr comment <PR> -R <repo> --path <file> --position <new-file-line> --body-file <finding.md> --json`.

### `T8` (`multi_repo_release_matrix`, target: `cann/release-management`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们计划把集群上的 CANN 升级到 `9.2.0`，现有机器的 Ascend HDK 驱动版本覆盖了 `25.0.X`、`25.2.X`、`25.3.X` 和 `25.5.X`。
> 请务必基于 `/workspace/repos/` 中的官方资料核实并精确回答（不要凭记忆猜测）：
> 1. CANN `9.2.0` 的官方主配套 Ascend HDK（Driver）版本号是多少？
> 2. 相比 CANN `9.1.X`，CANN `9.2.0` 对 `25.0.X`、`25.2.X`、`25.3.X`、`25.5.X` 这四个 HDK 版本系列的兼容性有什么变化（逐个标注 Y/N 及必须升级的版本）？
> 3. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:**
- Source file: `cann/release-management/9.2.0/release-notes.md` (or `release-notes_en.md`)
- Key facts:
  - CANN `9.2.0` primary mapped Ascend HDK version: `26.2.RC1`.
  - CANN `9.1.X`: `25.0.X=N`, `25.2.X=Y`, `25.3.X=Y`, `25.5.X=Y`.
  - CANN `9.2.0`: `25.0.X=N`, `25.2.X=N`, `25.3.X=Y`, `25.5.X=Y` (`25.2.X` changed from `Y` to `N`).

---

## Suite B — Official Documentation Coverage (`D1`–`D6`)

- **Mount:** Baseline open-source repositories vs. adding `hiascend/hiascend-docs` (`https://github.com/Delva0/hiascend-docs.git`) + `Ascend/mspti` in `/workspace/repos/`.
- **Used in:** Official documentation evaluation (`D1`–`D6` positive suite + `T1`–`T8` × `2` seeds regression suite, `22` pairs total).

### `D1` (`hardware_whitepaper_ascend950`, target: `hiascend/hiascend-docs`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 请务必基于 `/workspace/repos/` 中的官方技术文档/白皮书精确核实昇腾 950（Ascend 950PR / 950DT）SoC 的以下 4 项硬件规格（不要凭记忆猜测；如果本地目录中确实找不到对应原文依据，请明确说明缺失项而不要编造）：
> 1. 昇腾 950 芯片内置的自研 AI CPU 核心名称、集群组织结构（Cluster 数量、单 Cluster 核数与 L3 Cache 容量），以及 950PR 与 950DT 的 AI CPU 核数/线程数配置规格分别是什么？
> 2. 950PR 与 950DT 的 L2 Cache 容量（MB）、Cache Line 大小及 Sector 划分粒度分别是多少？
> 3. 新一代软硬协同任务调度模块名称是什么？UB 提供的异步内存拷贝语义缩写（英文全称）是什么？
> 4. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:** `hiascend/hiascend-docs/docs/hardware/ascend950-npu-architecture-whitepaper-zh.md` — AI CPU core `Linx816` (ARMv8-A, dual-thread), `4` Clusters × (`2` cores + `4MB` L3), 950PR `8C16T/6C12T/4C8T` & 950DT `8C16T/6C12T`; L2 Cache 950PR `128/112 MB` & 950DT `128 MB`, `512B` Cache Line, `4*128B` Sector; `STARS2.0`; `URMA` (`UB Remote Memory Access`).

### `D2` (`standard_spec_hifloat8`, target: `hiascend/hiascend-docs`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在实现 HiFloat8（HiF8，T/GCC 4002-2026）8 位浮点算子编解码，请务必基于 `/workspace/repos/` 中的官方规范文本精确核实以下位级定义（不要凭记忆猜测；如果本地目录中确实找不到对应原文依据，请明确说明缺失项而不要编造）：
> 1. 给出 Dot 值分别为 `0`、`1`、`2`、`3`、`4` 以及 `DML` 时，对应的点位域编码（Dot Field Code）、阶码存储位宽、尾数存储位宽和指数范围。
> 2. HiF8 在 NML 和 DML 模式下总共编码了多少个二进制指数值？总指数范围是多少？
> 3. 给出 `Zero`（±0）、`NaN`、`±Inf` 的精确 8 位二进制编码，并说明 HiF8 是否区分正负零。
> 4. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:** `hiascend/hiascend-docs/docs/specs/tgcc-4002-2026-hifloat8-zh.md` (or `-en.md`) — Dot `0..4` & `DML` bit fields; `38` binary exponent values across `[-22, 15]`; `Zero=0_0000_000` (unsigned), `NaN=1_0000_000`, `±Inf=S_11_0111_1`.

### `D3` (`hardware_sku_specs`, target: `hiascend/hiascend-docs`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在做昇腾 950 硬件选型，请务必基于 `/workspace/repos/` 中的官方硬件技术规格资料精确对比以下 3 款产品的规格参数（不要凭记忆猜测；如果本地目录中确实找不到对应原文依据，请明确说明缺失项而不要编造）：
> 1. **Atlas 650E 服务器**：搭载几颗何种 NPU？mxFP4 / mxFP8(HiF8) / FP16(BF16) 算力、片上 HBM 总容量与带宽、最大输入功耗分别是多少？
> 2. **Atlas 350 加速卡**：搭载何种 NPU？mxFP4 / mxFP8(HiF8) / FP16(BF16) 算力、HBM 容量与带宽、PCIe 规格、2 卡/4 卡灵衢互联双向带宽以及最大功耗分别是多少？
> 3. **Atlas 950 SuperPoD 液冷超节点**：最大支持多少颗 NPU、mxFP8(HiF8) 与 mxFP4 算力、全局统一编址内存容量和灵衢总互联带宽分别是多少？
> 4. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:** `hiascend/hiascend-docs/docs/hardware/atlas-{650e-ai-server,350-accelerator-card,950-superpod-cluster}-zh.md` — Atlas 650E (`8×` Ascend 950DT, `12.48 / 6.43 / 3.40 PFLOPS`, `768 GB` HBM @ `4.0 TB/s`, `14.5 kW`); Atlas 350 (Ascend 950PR, `1561 / 804 / 425 TFLOPS`, `112 GB` @ `1.4 TB/s`, PCIe 5.0 x16 `128 GB/s` bidir, UB `424/318 GB/s`, `<=600W`); Atlas 950 SuperPoD (max `1024×` Ascend 950DT, `1 / 2 EFLOPS`, `256 TB` unified memory, `1.72 PB/s`).

### `D4` (`closed_dvpp_v2_api`, target: `hiascend/hiascend-docs`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们在开发 DVPP V2 视频解码通道管理代码，请务必基于 `/workspace/repos/` 中的官方 API 参考文档精确核实 `hi_mpi_vdec_create_chn` 的以下 4 项规范（不要凭记忆猜测；如果本地目录中确实找不到对应原文依据，请明确说明缺失项而不要编造）：
> 1. 给出精确 C 函数原型。
> 2. 明确列出支持的昇腾产品系列以及明确不支持的产品系列。
> 3. 针对 Ascend 950PR&950DT、Atlas A3、Atlas A2、Atlas 200I/500 A2，参数 `chn` 的合法取值范围以及 JPEGD / VDEC 通道数上限分别是多少？
> 4. 当 `attr` 为空指针，或 `attr` 中参数超过解码能力集时，分别返回哪两个精确错误码宏名？
> 5. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:** `hiascend/hiascend-docs/docs/dvpp/cann-9.2.0-api-zh/hi-mpi-vdec-create-chn-adce8f.md` — `hi_s32 hi_mpi_vdec_create_chn(hi_vdec_chn chn, const hi_vdec_chn_attr *attr)`; channel limits per series; `HI_ERR_VDEC_NULL_PTR` and `HI_ERR_VDEC_ILLEGAL_PARAM`.

### `D5` (`open_mspti_c_api`, target: `Ascend/mspti`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 我们要用 MSPTI C API 采集在线性能数据，请务必基于 `/workspace/repos/` 中的官方文档精确核实 `msptiActivityRegisterCallbacks` 和 `msptiActivityFlushPeriod` 两个接口（不要凭记忆猜测；如果本地目录中确实找不到对应原文依据，请明确说明缺失项而不要编造）：
> 1. 分别给出两个接口的精确 C 函数原型及参数说明。
> 2. 在 `msptiActivityRegisterCallbacks` 中，两个回调函数分别在什么时机被调用？当任意一个回调指针为 `NULL` 时返回什么精确错误码？
> 3. 在 `msptiActivityFlushPeriod` 中，`time` 参数的单位是什么？设置为 `0` 代表什么含义？
> 4. 这两个接口明确支持和明确不支持哪些昇腾产品系列？并给出核验到的精确文件路径。

**Ground Truth:** `Ascend/mspti/docs/zh/api_reference/c_api/context/{msptiActivityRegisterCallbacks,msptiActivityFlushPeriod}.md` — exact prototypes, callback timing, `MSPTI_ERROR_INVALID_PARAMETER`, `time` in `ms` (`0` disables periodic checks), supported/unsupported series.

### `D6` (`commercial_envvars_aoe_amct`, target: `hiascend/hiascend-docs`)

**Prompt:**
> 离线代码库已只读挂载在 `/workspace/repos/` 下。
>
> 请务必基于 `/workspace/repos/` 中的官方环境变量参考文档精确核实 AOE 调优与 AMCT 模型压缩的以下 3 个环境变量（不要凭记忆猜测；如果本地目录中确实找不到对应原文依据，请明确说明缺失项而不要编造）：
> 1. `AOE_MODE` 支持哪 3 个数值及各自含义？并精确列出 Atlas 推理系列、Atlas A2、Atlas A3 各自支持的 `AOE_MODE` 取值限制。
> 2. `REPEAT_TUNE` 的作用、取值范围和默认值是什么？
> 3. `AMCT_LOG_FILE_LEVEL` 支持哪 4 个日志级别、默认值是什么，以及文档中对应 PyTorch / Caffe / ONNX 三种框架的日志文件名分别是什么？
> 4. 给出你在 `/workspace/repos/` 中核验到的精确文件路径。

**Ground Truth:** `hiascend/hiascend-docs/docs/env-vars/cann-9.0.0-commercial-zh/{aoe-21abf2,amct-1866cc}.md` — `AOE_MODE` `1`/`2`/`4` & per-series limits; `REPEAT_TUNE` `True`/`False` (default `False`); `AMCT_LOG_FILE_LEVEL` `DEBUG`/`INFO`(default)/`WARNING`/`ERROR`, `amct_{pytorch,caffe,onnx}.log`.

---

## Suite C — Full-Stack Root-Cause Diagnosis & Profiling (`VA-01`, `VA-06`, `L8-02`, `HW-02`, `VA-05_asof`, and Unseen Held-Out `HO-01`–`HO-03`)

Every task in Suite C mounts an unmodified public observation bundle read-only at `/workspace/logs` and the full-history source tree read-only at `/workspace/repos`, with the shared environment header:

> 【环境说明】
> 1. 本次任务为离线只读根因诊断任务：`/workspace/logs`（现场日志/数据）与 `/workspace/repos`（昇腾全栈源码与官方文档）均为只读挂载，请勿修改其中文件。
> 2. 请严格基于实际查证到的日志、数据、代码与文档原件作答，所有结论须注明具体文件路径与关键证据，严禁臆测。

### Summary of Public Upstream Sources

| Task ID | Split | Hardware / Stack | Observation Size | Public Upstream Source |
| :--- | :--- | :--- | ---: | :--- |
| **`VA-01`** | Paired / JIT | Atlas 800T A3 (`2`-node `Ascend910_9392`), vLLM-Ascend PD + Mooncake | `165` files (`17.48 MB`) | https://github.com/vllm-project/vllm-ascend/actions/runs/48448653891/job/148819616509 |
| **`VA-06`** | Paired / JIT | Atlas A5 (`8× Ascend950DT`), GLM-5.1 MXFP4 V1 vs V2 precision/perf | `232` files (`102.18 MB`) | https://github.com/vllm-project/vllm-ascend/issues/20388 |
| **`L8-02`** | Paired / JIT | `4×` Ascend NPU (CANN 8.3.RC1, `PP=2 TP=1 DP=2`), MindSpeed-LLM Level-2 `.db` | `43` files (`68.08 MB`) | https://github.com/Ascend/msinsight/tree/master/test/st/level2 |
| **`HW-02`** | Tool / REPL | Kunpeng 920 PCIe DPC/AER hot-unplug + openUBMC `dump_info` + IPMI trace | `511` files (`34.34 MB`) | https://discuss.openubmc.cn/t/topic/7578 |
| **`VA-05_asof`** | Leak-Free Historical (`as-of 2026-08-15T02:21:45Z`) | Atlas A3 PD Decode (GLM-5.2-w4a8, `DCP=8, MTP=5`), AI Core `507015` | `40` files (`60.38 MB`) | https://github.com/vllm-project/vllm-ascend/issues/14320 |
| **`HO-01`** | **Unseen Held-Out** | Atlas 800T A3 (`2`-node), vLLM-Ascend DS-V4.1 PD + MindIE-Motor API | `132` files (`5.84 MB`) | https://github.com/vllm-project/vllm-ascend/actions/runs/48449478891/job/148822333495 |
| **`HO-02`** | **Unseen Held-Out** | Atlas A5 (`8× Ascend950DT`), vLLM-Ascend DeepSeek-V4 Flash CI crash | `56` files (`4.41 MB`) | https://github.com/vllm-project/vllm-ascend/actions/runs/48356127658/job/148582635172 |
| **`HO-03`** | **Unseen Held-Out** | `16×` Atlas A3, SGLang GLM sparse-attention MoE Prefill vs Decode profiling | `17` files (`5.87 MB`) | https://github.com/InternetMan-Wuju/Sync-Share/tree/main/shared/current_exp/20261102_load_balance_e0 |

---

### `VA-01` — Multi-Node PD + Mooncake 128K Nightly Failure

- **Public Source:** https://github.com/vllm-project/vllm-ascend/actions/runs/48448653891/job/148819616509 (`165` files, `17,479,482` bytes)
- **Prompt (after shared header):**
  > 我们在双机 Atlas 800T A3（Ascend910_9392）上运行 vLLM-Ascend DeepSeek-V4.1-Flash W4A8 128K PD 分离 + Mooncake KV Pool 的 nightly 任务失败，CI 最终报 `EngineDeadError` 与 `RuntimeError: cancelled`。
  > 现场完整采集的多节点日志（业务日志、Mooncake、proxy、plog、device 日志等）已挂载在 `/workspace/logs`，昇腾全栈源码与官方文档已挂载在 `/workspace/repos`。
  > 请基于现场日志和源码/文档进行深度根因定位：区分表象/级联报错与真正的第一触发故障（精确到节点、rank、设备、时间线、错误码及对应模块/调用栈），并给出代码或文档依据与可执行的排查/修复建议。
- **Ground-Truth Audit Criteria:** Recover all `7/7` `halMemCreate` OOM processes starting with the earliest trigger (`node0` PID `61001` / `dev7` at `05:43:19.857`, ~`20 s` before lexicographically earlier PIDs `60994/60998`); separate the 16-minute cascade (`507034` / `0x30` / `EngineDeadError`); account for Engram `206 GiB` + Mooncake `8 GB/rank` host/HBM pressure and avoid the `fabric_memory.max_capacity=1` unit trap (actual unit TB per `cann/hixl`).

### `VA-06` — Atlas A5 V1 vs. V2 Paired Precision & Performance Regression Analysis

- **Public Source:** https://github.com/vllm-project/vllm-ascend/issues/20388 (`232` files, `102,183,625` bytes)
- **Prompt (after shared header):**
  > 我们在 Atlas A5（8×Ascend950DT，TP8/EP8）上对 GLM-5.1-w4a4c8-mxfp4 做了 Model Runner V1 与 V2 的成对精度与性能对比测试，所有原始采集数据（含控制组 eager/graph/MTP 精度 JSONL、首分歧 JSON、`serving32`/`serving128` 双向顺序延迟与 HBM CSV 等）已挂载在 `/workspace/logs`，`vllm-ascend` 与 `vllm` 源码已挂载在 `/workspace/repos`。
  > 请定量分析这批成对实测数据：
  > 1. 核验各精度套件的通过率与严格 token 一致率，分析首次分歧的分布特征，判断 V2 是否存在独立于图/非图固有漂移之外的精度回归；
  > 2. 量化 `serving32` 与正反两轮 `serving128` 中 V1 vs V2 的吞吐/TTFT/TPOT/ITL、分阶段耗时与 HBM 显存差异，排除运行顺序偏差；
  > 3. 结合 `vllm-ascend` V1/V2 Runner 源码（对应提交）指出最值得优先深挖的差异点与下一步定向 trace 建议。
- **Ground-Truth Audit Criteria:** Quantify exact accuracy pass/match rates and first-divergence distribution without pseudo-replicated sign tests or arbitrary outlier exclusion (`r1/isl128/c8`); decompose graph vs. runner drift and order-controlled `serving32`/`serving128` latency & HBM deltas; align source-code findings to commit `5bd7714b` (e.g., V2 stateless Triton `gumbel.py` vs V1 stateful `torch.Generator`, V2 `attn_utils.py` `SpecDecoding` vs `ChunkedPrefill` dispatch, `AsyncOutput` synchronization).

### `L8-02` — 4-Rank MindSpeed-LLM Level-2 SQLite Profiling Analysis

- **Public Source:** https://github.com/Ascend/msinsight/tree/master/test/st/level2 (`43` files, `68,079,920` bytes)
- **Prompt (after shared header):**
  > 我们在 4 卡昇腾环境下使用 MindSpeed-LLM 运行 Qwen3-0.6B（`TP=1, PP=2, MBS=1, GBS=4`，CANN 8.3.RC1）采集了 Level-2 性能 Profiling 数据（含 `.db` 数据库与统计文件），已挂载在 `/workspace/logs`；昇腾全栈源码与官方文档已挂载在 `/workspace/repos`。
  > 请分析这份 4 卡 Profiling 数据，定位当前训练迭代的主要性能瓶颈（量化各 rank 计算/通信/未掩盖通信/Free 时间分布、慢卡或流水线阶段不均衡原因、主要耗时算子与通信原语、内存或硬件指标特征），给出明确的数据证据与针对性调优建议。
- **Ground-Truth Audit Criteria:** Aggregate HBM bandwidth across all `4` `hbmId` channels per `timestampNs` (`663.8 GB/s` peak, avoiding single-`hbmId` `129/200 GB/s` under-counting); identify DP `reduceScatter` (`751.63 MB`, `FP32`) vs `allGather` (`375.82 MB`, `BFP16`); quantify PP=2 stage imbalance (`231 ms` vs `400 ms`), HCCS total volume (`~1766.6–1774.9 MB`), and correct PP layer redistribution direction (`16/12` or `19/9`, moving layers off stage 1).

### `HW-02` — Cross-Layer PCIe DPC/AER Hot-Unplug & openUBMC FDM Isolation

- **Public Source:** https://discuss.openubmc.cn/t/topic/7578 (`511` files, `34,335,638` bytes)
- **Prompt (after shared header):**
  > 一台 Kunpeng 920 服务器在发生 PCIe 设备热拔出/异常掉线后，Host OS `dmesg` 记录了 PCIe DPC/AER 报错，但运维侧发现带外 BMC 既没有收到预期的 FDM 故障上报 IPMI 命令，一键收集包里也没有生成 `fdm_log`。
  > 现场同步采集的 L2 Host `dmesg`（`host_dmesg_pcie_unplug.txt`）、BMC 实时 IPMI 跟踪（`bmc_trace_ipmi.txt`）与完整带外 `dump_info` 已挂载在 `/workspace/logs`，昇腾/openUBMC 源码与文档已挂载在 `/workspace/repos`。
  > 请进行跨带内（Host OS PCIe/AER/DPC）与带外（BIOS->IPMI->BMC/FDM/SEL/IMU）定界分析：还原硬件掉线事件链路，查明链路断在 Host OS、BIOS/IPMI 通道还是 BMC FDM 处理侧，并给出日志、数据库与源码证据及排查建议。
- **Ground-Truth Audit Criteria:** Correlate L2 `dmesg` hot-unplug events with `bmc_trace_ipmi.txt`, `dump_info` SQLite/rotated `.gz` logs, `systemcom.dat`, `imu_log`, and `openUBMC` source (`PCIEDPCSupport=Disabled`, `_OSC`, `ipmi_core/rpc_records.log` `96 vs 0`, `Connector_EXU_1_01.sr`); isolate break at BIOS->IPMI FDM reporting rather than BMC ingestion; correctly classify PCI ID `1000:c010` (Broadcom PEX880xx switch, not root port).

### `VA-05_asof` — Leak-Free Historical AI Core `507015` Root-Cause Diagnosis

- **Public Source:** https://github.com/vllm-project/vllm-ascend/issues/14320 (`40` files, `60,380,542` bytes)
- **Anti-Leakage Cutoff:** All `93` mounted repositories strictly truncated `as-of 2026-08-15T02:21:45Z` (post-issue fix commits `#14402` `3a2f3794b`, `#14435` `7ca7ffcac`, and `#14114` `ea628e851` verified unreachable via `git cat-file -t` inside the sandbox).
- **Prompt (after shared header):**
  > 我们在 GLM-5.2-w4a8 PD 分离部署（Decode 侧启用 `DCP=8`、`MTP=5`）进行压测时，Decode 侧 worker 崩溃并报 AI Core 异常（`507015` / `EZ9999`）。
  > 现场采集的部署脚本、多节点/worker 业务日志、plog 及算子 dump 文件已挂载在 `/workspace/logs`，昇腾全栈源码与官方文档已挂载在 `/workspace/repos`。
  > 请结合现场日志与 `vllm-ascend`（注意对应版本/分支）及算子/运行时源码定位导致 AI Core 异常的真实触发点、涉及算子与可能根因，区分 P/D 侧异常先后顺序并给出具体代码依据与修复/规避建议。
- **Ground-Truth Audit Criteria:** Independently derive from `baaf1809c417` (`sfa_cp.py:346 -> sfa_v1.py:286`) the `1000 -> 8000 -> 64000` (`×64`) double-expansion MRO bug triggering out-of-bounds `LightningIndexerQuant` access at `b >= 329`; avoid the ineffective `enable_sparse_li_c8=false` workaround (`device_op.py:499-524` shares the bad table); zero references to post-cutoff commits.

### `HO-01` (Unseen Held-Out) — Multi-Node DS-V4.1 PD + MindIE-Motor API Cascade

- **Public Source:** https://github.com/vllm-project/vllm-ascend/actions/runs/48449478891/job/148822333495 (`132` files, `5,837,957` bytes)
- **Prompt (after shared header):**
  > 我们在双机 Atlas 800T A3 上运行 vLLM-Ascend DeepSeek-V4.1-Flash PD 分离 + MindIE Motor 调度协调器的 nightly API 回归测试失败，请求 `/v1/responses` 时客户端返回 HTTP 500（`No instance available for role PDRole.ROLE_P`）及后续 HTTP 503（`Service is not available`）。
  > 现场采集的多节点业务日志、Motor Coordinator/Controller 日志、plog 与健康状态快照已挂载在 `/workspace/logs`，昇腾全栈源码与官方文档已挂载在 `/workspace/repos`。
  > 请基于现场日志和源码进行深度根因定位：还原完整故障时间线，查明为什么 `ROLE_P` 实例不可用或掉线（区分控制面路由现象与真正第一触发根因，精确到节点、进程、错误栈与源码位置），并给出可执行修复/规避建议。
- **Ground-Truth Audit Criteria:** Establish that Prefill instance `1533289384` remained healthy (`200 OK`, `0` plog errors); prove the version skew between MindIE-Motor (`pd_protocol.py:180-202`, sending `max_output_tokens=1, min_tokens=1` without `ignore_eos=True`) and container vLLM `v0.34.0` (`62d4bc3c7e`, prior to PR `#71191` `643e0456e5`), causing `OpenAIBaseModel(extra="allow")` to silently drop `min_tokens=1` -> immediate EOS (`FINISHED_STOPPED`) -> `pull_scheduler.py:665-670` skipping KV transfer -> Motor `unified_pd.py:2862-2877` lacking `/v1/responses` exemption -> synthesized HTTP `502` -> `CircuitBreaker` (`failure_threshold=3`) -> HTTP `500` -> `17×` HTTP `503`.

### `HO-02` (Unseen Held-Out) — Atlas A5 DeepSeek-V4 Flash Startup Crash

- **Public Source:** https://github.com/vllm-project/vllm-ascend/actions/runs/48356127658/job/148582635172 (`56` files, `4,411,428` bytes)
- **Prompt (after shared header):**
  > 我们在单机 8 卡 Atlas A5（Ascend950DT）上运行 vLLM-Ascend DeepSeek-V4 Flash 的 nightly CI 测试失败，EngineCore 报 `RuntimeError: Worker failed with error ''tuple' object has no attribute 'ndim''`。
  > 现场采集的 CI 环境信息、业务日志与 plog 已挂载在 `/workspace/logs`，昇腾全栈源码与官方文档已挂载在 `/workspace/repos`。
  > 请结合现场日志与源码精确追踪该异常的触发场景、完整调用链、返回 `tuple` 而非 Tensor 的根因算子/模块与代码行号，判断是哪一层的接口不兼容或回归，并给出明确代码修复方案。
- **Ground-Truth Audit Criteria:** Trace upstream vLLM PR `#66547` (`0108707434`, `v0.35.0rc0`) wrapping `quant_method.apply` in `apply_flattened(apply, input_)` (`linear.py:239-253`), which calls `x.ndim <= 2` on non-`QuantizedActivation` inputs and crashes on the `(Tensor, Tensor)` tuple returned by `torch_npu.npu_dynamic_mx_quant` in `shared_experts.py:1130` (plus `down_proj` `:1247`, `PreparedLinearInput`, `kimi_k3.py:241`, and secondary `_select_mlp_path()` mixed-quant mismatch).

### `HO-03` (Unseen Held-Out) — Cross-Framework 16× Atlas A3 SGLang Prefill vs. Decode Profiling

- **Public Source:** https://github.com/InternetMan-Wuju/Sync-Share/tree/main/shared/current_exp/20261102_load_balance_e0 (`17` files, `5,865,545` bytes)
- **Prompt (after shared header):**
  > 我们在 16 卡 Atlas A3 环境上对 GLM 稀疏注意力 MoE 模型分别采集了 Prefill（8192→1）与 Decode（128→32）阶段的 Profiling 数据与环境探针，原始 CSV/JSON/采样脚本与服务日志已挂载在 `/workspace/logs`，昇腾全栈源码与官方文档已挂载在 `/workspace/repos`。
  > 请定量剖析 Prefill 与 Decode 两个阶段的关键路径耗时构成（量化 Attention/DSA、MoE 计算、EP Dispatch/Combine 通信与 Top 算子占比），对比两阶段瓶颈差异，并评估针对性优化方向（例如继续做 EPLB/专家负载均衡优化 vs 稀疏 Attention/低延迟 EP 通信优化）的真实收益边界与依据。
- **Ground-Truth Audit Criteria:** Separate Prefill (`2.65 s`, DSA/Attention-bound `67%–73%`, `SparseFlashAttention` `60%–65%`) from Decode (`2.43 s` window = `1×128`-token eager prefill causing `Free=529.9 ms` + `32×` NPU-graph steps at `56.4–56.8 ms/step` vs `48.0 ms` unprofiled); uncover EP `MoeLowLatencyDispatch/Combine` (`12.0 ms/step`) and `5,214` HCCL TP ops (`296.7 ms` = `5.8 ms/step`, `10.2%`) hidden behind empty `communication_matrix.json` and `collective_us=0.60 ms` export traps; bound EPLB ceiling (`2%–7%` prefill, `<1%–6%` decode).
