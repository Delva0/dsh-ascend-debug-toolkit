#!/usr/bin/env node
/**
 * One-command installer for `dsh-ascend-debug-toolkit` into a DSH profile (`web`, `tui`, `headless`, or `all`).
 *
 * Usage:
 *   node scripts/install.mjs                     # installs into `web` (default)
 *   node scripts/install.mjs --profile headless  # installs into `headless`
 *   node scripts/install.mjs --profile all       # installs into web, tui, and headless
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    profile: { type: 'string', default: 'web' },
    dryRun: { type: 'boolean', default: false },
  },
});

const root = fileURLToPath(new URL('../', import.meta.url));
const distDir = join(root, '.pack-cache');
mkdirSync(distDir, { recursive: true });

const packedJson = execFileSync('npm', ['pack', '--json', '--pack-destination', distDir], {
  cwd: root,
  encoding: 'utf8',
});
const [{ filename }] = JSON.parse(packedJson);
const packed = join(distDir, filename);
const hash = createHash('sha256').update(readFileSync(packed)).digest('hex').slice(0, 12);
const artifact = packed.replace(/\.tgz$/, `-${hash}.tgz`);
copyFileSync(packed, artifact);

const profiles = values.profile === 'all' ? ['web', 'tui', 'headless'] : [values.profile];
for (const profile of profiles) {
  const args = ['plugin', '--profile', profile, 'add', `file:${artifact}`];
  if (values.dryRun) {
    console.log(`[dry-run] dsh ${args.join(' ')}`);
    continue;
  }
  execFileSync('dsh', args, { stdio: 'inherit' });
  console.log(`Installed dsh-ascend-debug-toolkit into DSH profile "${profile}".`);
}
