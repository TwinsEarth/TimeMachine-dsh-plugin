import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** SHA-256 of a Buffer, lowercase hex. */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** Read JSON, returning `fallback` for a missing or malformed file. */
export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/** Create a directory and return it. */
export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Write a file through a sibling temp file and rename, so a crash cannot leave half a config. */
export function atomicWriteFile(file, data, mode = 0o600) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data, { mode });
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw error;
  }
  return file;
}

/** Atomic JSON write with a trailing newline. */
export function atomicWriteJson(file, value, mode = 0o600) {
  return atomicWriteFile(file, `${JSON.stringify(value, null, 2)}\n`, mode);
}

/** Whether `child` is inside `parent` (or equal to it). Both paths must be absolute. */
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Reject archive entry names that could escape the extraction root. */
export function isSafeArchiveName(name) {
  if (typeof name !== 'string' || name === '' || name.length > 4096) return false;
  if (name.includes('\0')) return false;
  const normalized = name.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) return false;
  const parts = normalized.split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

/** A filesystem-safe single path segment from a display name. */
export function safeSegment(value, fallback = 'item') {
  const text = String(value ?? '').replace(/[<>:"/\\|?*\u0000-\u001f]/gu, '_').replace(/[. ]+$/u, '').trim();
  const clipped = text.slice(0, 120);
  return clipped === '' || clipped === '.' || clipped === '..' ? fallback : clipped;
}

/** Human byte count used by CLI logs and README generation. */
export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${value} B`;
}

/** Local compact timestamp: 20261203-221500. */
export function stamp(now = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** Copy a file preserving mtime, creating parent directories. */
export function copyFileDurable(source, target) {
  ensureDir(path.dirname(target));
  fs.copyFileSync(source, target);
  try {
    const stat = fs.statSync(source);
    fs.utimesSync(target, stat.atime, stat.mtime);
  } catch { /* mtime is cosmetic */ }
  return target;
}
