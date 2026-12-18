# dsh-ascend-debug-toolkit

English | [中文](README.zh.md)

A modular DSH (`>=0.3.0-rc.1 <0.4.0`) troubleshooting toolkit for the Ascend ecosystem. Each capability mounts as an independent component with its own native switch in DSH; zero-prompt supporting tools (`sqlite3`, isolated `numpy`/`pandas` virtualenv, and `pci.ids`) are provisioned silently on first activation.

## One-Line Install

Upgrade DSH first (`npm i -g @deepseek-ai/dsh@latest`), then install directly via `dsh plugin` (no prior `git clone` required):

```bash
dsh plugin --profile web add github:Delva0/dsh-ascend-debug-toolkit
```

- Replace `--profile web` with `desktop`, `tui`, or `headless` as needed.
- `dsh plugin add` also accepts a published npm package name (`dsh-ascend-debug-toolkit`), a `git+https://...` URL, a `.tgz` URL, or a local directory path.

## Components

| Component | Default | Summary |
| --- | :---: | --- |
| **Stealth Better Grep** (`better-grep`) | ON | Ripgrep-backed `rg`/`grep`/`egrep`/`fgrep` shim and in-place enhancement of DSH's native `grep` tool (preserving native `glob`) with compressed/NUL log search, 800-byte line previews, and cross-repo balanced output. |
| **Persistent Session `/tmp`** (`persistent-tmp`) | ON | Per-session persistent scratch storage across commands while keeping read-only mode strictly unchanged. |
| **JIT Hints** (`jit-hint`) | ON | Per-session, one-shot on-demand command steering with independent per-rule toggles on its detail page. |
| **Read-Only Source Stack** (`ascend-source-stack`) | OFF | Single parent directory managing full-history source repositories (`repos/`) and zero-weight model metadata (`models/`), with native folder picking and one-click sync/update. |

## Verification & Evaluation

```bash
npm test   # run CLI differential, component isolation, UI, and live DSH integration tests
npm run bench
```

Detailed mechanics and evaluation results are documented in [docs/EVALUATION.md](docs/EVALUATION.md).
