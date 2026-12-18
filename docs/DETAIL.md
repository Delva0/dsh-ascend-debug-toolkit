Modular troubleshooting toolkit for the Ascend ecosystem. Each component below can be toggled independently, while supporting analysis tools (`sqlite3`, an isolated `numpy`/`pandas` environment, and `pci.ids`) are provisioned silently with zero system-prompt footprint and without modifying host Python packages.

### Usage

- Toggle individual components on or off in the list below; components with configuration pages can be opened for per-item settings.
- **Read-Only Source Stack** is off by default. Enable it and open its detail page to choose a single parent directory hosting both full-history source repositories (`repos/`) and zero-weight model metadata (`models/`), either pointing to an existing checkout or syncing with one click.
