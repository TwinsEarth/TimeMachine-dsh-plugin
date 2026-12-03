/**
 * Build the npm tarball with --dry-run and verify the published surface.
 *
 *   node scripts/pack-check.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const result = spawnSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
  cwd: root,
  encoding: 'utf8',
  shell: process.platform === 'win32',
  timeout: 120_000,
});
if (result.status !== 0) {
  process.stderr.write(result.stdout ?? '');
  process.stderr.write(result.stderr ?? '');
  process.exit(result.status ?? 1);
}
let report;
try {
  const parsed = JSON.parse(result.stdout);
  report = Array.isArray(parsed) ? parsed[0] : parsed;
} catch (error) {
  process.stderr.write(result.stdout ?? '');
  process.stderr.write(`cannot parse npm pack --json: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
const files = (report.files ?? []).map((row) => row.path.replaceAll('\\', '/'));
const set = new Set(files);
const required = [
  'package.json',
  'plugin.json',
  'cordis.patch.yml',
  'lib/index.js',
  'lib/client.js',
  'src/plugin.mjs',
  'src/service.mjs',
  'src/telemetry.mjs',
  'src/plugin-compat.mjs',
  'src/version.mjs',
  'src/point.mjs',
  'src/guide-repair.mjs',
  'src/restore.mjs',
  'README.md',
  'CHANGELOG.md',
  'LICENSE',
  'docs/REQUIREMENTS.md',
  'docs/ARCHITECTURE.md',
  'docs/TESTPLAN.md',
  'scripts/host-menu-patch.mjs',
];
const missing = required.filter((name) => !set.has(name));
assert.equal(missing.length, 0, `missing from tarball: ${missing.join(', ')}`);
for (const name of files) {
  if (name !== 'scripts/host-menu-patch.mjs') {
    assert.doesNotMatch(name, /^(?:test|scripts)\//u, `test-only file shipped: ${name}`);
  }
  assert.doesNotMatch(name, /(?:^|\/)\.credentials/u, `credential file shipped: ${name}`);
  assert.doesNotMatch(name, /(?:^|\/)\.timemachine-install-token$/u, `install token shipped: ${name}`);
  assert.doesNotMatch(name, /(?:^|\/)node_modules\//u, `node_modules shipped: ${name}`);
  assert.doesNotMatch(name, /\.bak-/u, `backup file shipped: ${name}`);
}
const bytes = files.reduce((sum, name) => {
  try { return sum + fs.statSync(path.join(root, name)).size; } catch { return sum; }
}, 0);
process.stdout.write(`tarball: ${report.filename ?? '(dry-run)'}\n`);
process.stdout.write(`files: ${files.length}, unpacked: ${(bytes / 1024).toFixed(1)} KiB\n`);
for (const name of files.sort()) process.stdout.write(`  ${name}\n`);
process.stdout.write('pack check passed\n');
