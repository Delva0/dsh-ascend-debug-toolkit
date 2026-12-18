# dsh-ascend-debug-toolkit

[English](README.md) | 中文

面向昇腾生态的模块化 DSH（`>=0.3.0-rc.1 <0.4.0`）排障工具集。各能力均作为独立组件挂载，可在 DSH 插件页使用原生开关独立启停；底层零提示词分析运行时（`sqlite3`、独立 `numpy`/`pandas` 虚拟环境与 `pci.ids`）在安装启用后静默自动预置，不占用系统提示词。

## 一行命令安装

请先将 DSH 升级至最新版本（`npm i -g @deepseek-ai/dsh@latest`），再通过 `dsh plugin` 直接安装（无需预先 `git clone`）：

```bash
dsh plugin --profile web add github:Delva0/dsh-ascend-debug-toolkit
```

- 按需将 `--profile web` 替换为 `desktop`、`tui` 或 `headless`。
- `dsh plugin add` 同样支持 npm 包名（`dsh-ascend-debug-toolkit`）、`git+https://...` 地址、`.tgz` 压缩包链接或本地目录路径。

## 组件概览

| 组件 | 默认状态 | 说明 |
| --- | :---: | --- |
| **隐式增强 Grep** (`better-grep`) | 开启 | 基于 ripgrep 的 `rg`/`grep`/`egrep`/`fgrep` 加速垫片，并原地增强 DSH 原生 `grep` 工具（完整保留原生 `glob`），透明支持压缩日志、含 NUL 文本日志、超长行截断与跨仓均衡输出。 |
| **会话持久临时目录** (`persistent-tmp`) | 开启 | 按会话隔离并在命令间保持持久化临时工作目录，只读模式保持严格不变。 |
| **JIT 环境提示** (`jit-hint`) | 开启 | 按会话单次触发的按需工具引导，支持在详情页按规则独立开关。 |
| **只读全栈源码树** (`ascend-source-stack`) | 关闭 | 单一父目录统一管理只读全历史源码仓（`repos/`）与零权重模型元数据仓（`models/`），支持原生目录选择与一键完整同步/更新。 |

## 测试与评测

```bash
npm test   # 运行 CLI 差分、组件隔离、UI 与真实 DSH 安装联调测试
npm run bench
```

核心机制与评测结果详见 [docs/EVALUATION.md](docs/EVALUATION.md)。
