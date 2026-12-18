/**
 * Bundle root entry for `dsh-ascend-debug-toolkit`.
 *
 * 1. Acts as the host anchor so DSH Web / Desktop loads `./client` (`plugin/client.js`).
 * 2. Silently provisions zero-prompt runtime tools (`sqlite3`, isolated `numpy`/`pandas` venv,
 *    and `pci.ids`) without adding UI switch clutter or touching `systemPrompt`.
 */

import { attachSilentRuntime } from './silent-runtime.mjs';

export const name = 'ascend-debug-toolkit';
export function apply(ctx, config = {}) {
  attachSilentRuntime(ctx, config);
}

export * as silentRuntime from './silent-runtime.mjs';
