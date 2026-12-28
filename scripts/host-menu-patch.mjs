#!/usr/bin/env node
/**
 * DSH native application-menu integration.
 *
 * DSH desktop builds place the Windows/macOS application menu inside
 * `resources/app.asar/lib/main.js` (verified against 0.2.x–0.3.x). Plugins cannot append to that menu through
 * Cordis slots, so this opt-in host patch inserts one item directly after
 * "Developer tools" and points it at the plugin's `window` hook.
 *
 * The patcher is deliberately conservative:
 *   - it only replaces one exact, version-known menu block;
 *   - it refuses while a DSH desktop process is running unless --force;
 *   - it keeps a byte-for-byte backup next to app.asar;
 *   - it rebuilds the asar data section and updates the affected integrity hash;
 *   - --restore puts the backup back.
 *
 * Usage:
 *   node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar"
 *   node scripts/host-menu-patch.mjs --app-asar ... --dry-run
 *   node scripts/host-menu-patch.mjs --app-asar ... --restore
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const LABEL = 'DSH一键还原点';
const MARKER = 'twinsearth-timemachine-menu-v1';
const ORIGINAL_BLOCK = `\t\t{
\t\t\trole: "toggleDevTools",
\t\t\tlabel: currentDesktopLocale().messages.toggleDevToolsMenu
\t\t},`;
const PATCHED_BLOCK = `\t\t{
\t\t\trole: "toggleDevTools",
\t\t\tlabel: currentDesktopLocale().messages.toggleDevToolsMenu
\t\t},
\t\t{
\t\t\tid: "${MARKER}",
\t\t\tlabel: "${LABEL}",
\t\t\tvisible: true,
\t\t\tclick: () => {
\t\t\t\tconst window = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
\t\t\t\tif (window === void 0) return;
\t\t\t\twindow.show();
\t\t\t\twindow.focus();
\t\t\t\twindow.webContents.executeJavaScript("window.__DSH_TIMEMACHINE_OPEN__?.()").catch((error) => {
\t\t\t\t\tconsole.error("timemachine menu:", error);
\t\t\t\t});
\t\t\t}
\t\t},`;

function usage(message) {
  if (message) console.error(message);
  console.error('usage: node scripts/host-menu-patch.mjs --app-asar <path> [--dry-run] [--force] [--restore] [--check]');
  process.exit(2);
}

function parseArgs(argv) {
  const args = { appAsar: '', dryRun: false, force: false, restore: false, check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--app-asar') args.appAsar = argv[++index] ?? '';
    else if (value === '--dry-run') args.dryRun = true;
    else if (value === '--force') args.force = true;
    else if (value === '--restore') args.restore = true;
    else if (value === '--check') args.check = true;
    else if (value === '--help' || value === '-h') usage();
    else usage(`unknown argument: ${value}`);
  }
  if (args.appAsar === '') usage('--app-asar is required');
  return args;
}

function align8(value) {
  return Math.ceil(value / 8) * 8;
}

function walkFiles(node, prefix = '', out = []) {
  if (node?.files && typeof node.files === 'object') {
    for (const [name, child] of Object.entries(node.files)) walkFiles(child, `${prefix}/${name}`, out);
  } else {
    out.push({ path: prefix, entry: node });
  }
  return out;
}

function readAsar(file) {
  const buffer = fs.readFileSync(file);
  if (buffer.length < 16 || buffer.readUInt32LE(0) !== 4) throw new Error('not an asar archive');
  const headerSize = buffer.readUInt32LE(4);
  const jsonSize = buffer.readUInt32LE(12);
  if (headerSize < 4 || jsonSize < 2 || 16 + jsonSize > buffer.length) throw new Error('invalid asar header');
  const header = JSON.parse(buffer.subarray(16, 16 + jsonSize).toString('utf8'));
  const dataStart = 8 + headerSize;
  const files = walkFiles(header);
  return { buffer, header, headerSize, jsonSize, dataStart, files };
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function fileData(archive, row) {
  const offset = Number(row.entry.offset);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(`invalid offset for ${row.path}`);
  return archive.buffer.subarray(archive.dataStart + offset, archive.dataStart + offset + row.entry.size);
}

function createHeaderBuffer(header) {
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const headerSize = align8(4 + json.length);
  const buffer = Buffer.alloc(8 + headerSize);
  buffer.writeUInt32LE(4, 0);
  buffer.writeUInt32LE(headerSize, 4);
  buffer.writeUInt32LE(headerSize - 4, 8);
  buffer.writeUInt32LE(json.length, 12);
  json.copy(buffer, 16);
  return buffer;
}

function detectRunningDsh() {
  if (process.platform !== 'win32') {
    try {
      const output = execFileSync('pgrep', ['-fl', 'DSH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return output.trim().split(/\r?\n/u).filter(Boolean);
    } catch {
      return [];
    }
  }
  try {
    const output = execFileSync('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return output.trim().split(/\r?\n/u).filter((line) => line.toLowerCase().includes('deepseek harness.exe'));
  } catch {
    return [];
  }
}

function patchMainSource(source) {
  if (source.includes(`id: "${MARKER}"`)) return { source, changed: false };
  const first = source.indexOf(ORIGINAL_BLOCK);
  if (first < 0) {
    throw new Error('the Developer-tools menu block was not found; this DSH build is not supported by the patch');
  }
  if (source.indexOf(ORIGINAL_BLOCK, first + ORIGINAL_BLOCK.length) >= 0) {
    throw new Error('the Developer-tools menu block is not unique; refusing to patch');
  }
  return { source: source.replace(ORIGINAL_BLOCK, PATCHED_BLOCK), changed: true };
}

function buildPatchedAsar(archive, patchedMain) {
  const mainRows = archive.files.filter((row) => row.path === '/lib/main.js');
  if (mainRows.length !== 1) throw new Error('app.asar has no unique /lib/main.js');
  const mainRow = mainRows[0];
  if (mainRow.entry.unpacked === true) throw new Error('/lib/main.js is unpacked; this patcher only supports packed main.js');

  const oldMain = fileData(archive, mainRow);
  if (oldMain.length !== mainRow.entry.size) throw new Error('main.js is truncated');
  mainRow.entry.size = patchedMain.length;
  mainRow.entry.integrity = {
    algorithm: 'SHA256',
    hash: sha256(patchedMain),
    blockSize: 4194304,
    blocks: [sha256(patchedMain)],
  };

  const packed = archive.files
    .filter((row) => row.entry.unpacked !== true)
    .sort((left, right) => Number(left.entry.offset) - Number(right.entry.offset));
  const originalData = new Map();
  for (const row of packed) originalData.set(row.path, fileData(archive, row));
  let cursor = 0;
  for (const row of packed) {
    row.entry.offset = String(cursor);
    cursor += row.entry.size;
  }

  const header = createHeaderBuffer(archive.header);
  const out = Buffer.alloc(header.length + cursor);
  header.copy(out, 0);
  let writeAt = header.length;
  for (const row of packed) {
    const data = row.path === '/lib/main.js' ? patchedMain : originalData.get(row.path);
    if (data.length !== row.entry.size) throw new Error(`size mismatch for ${row.path}`);
    data.copy(out, writeAt);
    writeAt += data.length;
  }
  if (writeAt !== out.length) throw new Error('asar rebuild size mismatch');
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const appAsar = path.resolve(args.appAsar);
  if (!fs.existsSync(appAsar)) throw new Error(`app.asar not found: ${appAsar}`);
  const backup = `${appAsar}.timemachine-backup`;

  if (args.restore) {
    if (!fs.existsSync(backup)) throw new Error(`backup not found: ${backup}`);
    if (args.dryRun) {
      console.log(`[dry-run] would restore ${appAsar} from ${backup}`);
      return;
    }
    if (!args.force && detectRunningDsh().length > 0) {
      throw new Error('DSH is running. Close it completely before restoring app.asar, or pass --force.');
    }
    fs.copyFileSync(backup, appAsar);
    console.log(`restored ${appAsar}`);
    return;
  }

  const archive = readAsar(appAsar);
  const mainRow = archive.files.find((row) => row.path === '/lib/main.js');
  if (mainRow === undefined) throw new Error('/lib/main.js is missing from app.asar');
  const originalSource = fileData(archive, mainRow).toString('utf8');
  const { source: patchedSource, changed } = patchMainSource(originalSource);
  const already = !changed;

  if (args.check) {
    console.log(JSON.stringify({
      app_asar: appAsar,
      version: (() => {
        try {
          const pkg = archive.files.find((row) => row.path === '/package.json');
          return pkg === undefined ? null : JSON.parse(fileData(archive, pkg).toString('utf8')).version;
        } catch { return null; }
      })(),
      patched: already,
      running: detectRunningDsh(),
      backup_exists: fs.existsSync(backup),
    }, null, 2));
    return;
  }

  if (already) {
    console.log(`already patched: ${appAsar}`);
    return;
  }
  const running = detectRunningDsh();
  if (running.length > 0 && !args.force) {
    throw new Error(`DSH is running (${running.length} process(es)). Close it completely, then retry; or pass --force.`);
  }

  const patched = buildPatchedAsar(archive, Buffer.from(patchedSource, 'utf8'));
  const output = args.dryRun ? null : `${appAsar}.timemachine-new`;
  if (args.dryRun) {
    console.log(`[dry-run] would patch ${appAsar}: ${archive.buffer.length} -> ${patched.length} bytes, main.js ${mainRow.entry.size} bytes`);
    return;
  }
  if (!fs.existsSync(backup)) fs.copyFileSync(appAsar, backup);
  fs.writeFileSync(output, patched);
  try {
    fs.renameSync(output, appAsar);
  } catch (error) {
    try { fs.rmSync(output, { force: true }); } catch { /* ignore */ }
    throw new Error(`could not replace app.asar: ${error instanceof Error ? error.message : String(error)}. The original was not changed; backup: ${backup}`);
  }
  const verify = readAsar(appAsar);
  const verifyMain = verify.files.find((row) => row.path === '/lib/main.js');
  const verifySource = verifyMain === undefined ? '' : fileData(verify, verifyMain).toString('utf8');
  if (!verifySource.includes(`id: "${MARKER}"`)) throw new Error('patched app.asar did not verify; restore the backup');
  console.log(`patched ${appAsar}`);
  console.log(`backup  ${backup}`);
  console.log('Restart DSH once. The menu item appears under Application → Developer tools.');
}

try {
  main();
} catch (error) {
  console.error(`host-menu-patch: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
