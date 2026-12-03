/**
 * Reading and validating DSH v4 session logs (multi-frame zstd).
 */

import fs from 'node:fs';

import { decodeSessionLog, decompressFrame, scanFrames, scanFramesFromFile, rewriteSessionHeader } from './archive/zstd.mjs';

const HEADER_WINDOW = 512 * 1024;
const FULL_READ_LIMIT = 64 * 1024 * 1024;

function parseFirstLine(text) {
  const newline = text.indexOf('\n');
  const line = newline === -1 ? text : text.slice(0, newline);
  try {
    const parsed = JSON.parse(line);
    return parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Read only enough of a session log to learn its header, plus a header-only
 * frame walk for the frame count and torn tail.
 * @param {string} file
 * @returns {{header: object|null, error: string|null, frame_count: number, torn_tail: boolean}}
 */
export function readSessionHeader(file) {
  let walk = null;
  try {
    walk = scanFramesFromFile(file);
  } catch (error) {
    return { header: null, error: error instanceof Error ? error.message : String(error), frame_count: 0, torn_tail: false };
  }
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (walk.frames.length === 0) {
      return { header: null, error: 'no complete zstd frame', frame_count: 0, torn_tail: walk.tornStart !== undefined };
    }
    const first = walk.frames[0];
    const length = Math.min(size, Math.max(HEADER_WINDOW, first.end));
    const buffer = Buffer.allocUnsafe(length);
    const read = fs.readSync(fd, buffer, 0, length, 0);
    const prefix = buffer.subarray(0, read);
    const frames = scanFrames(prefix, 1).frames;
    if (frames.length === 0) {
      return { header: null, error: 'first frame is incomplete within the header window', frame_count: walk.frames.length, torn_tail: walk.tornStart !== undefined };
    }
    const text = decompressFrame(prefix.subarray(frames[0].start, frames[0].end));
    const header = parseFirstLine(text);
    return {
      header,
      error: header?.type === 'session' ? null : 'first line is not a session header',
      frame_count: walk.frames.length,
      torn_tail: walk.tornStart !== undefined,
    };
  } catch (error) {
    return { header: null, error: error instanceof Error ? error.message : String(error), frame_count: walk.frames.length, torn_tail: walk.tornStart !== undefined };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

/**
 * Fully decode a session log and report structural problems without throwing.
 * A torn tail (a crash during append) is tolerated; a bad frame in the middle
 * is an error.
 * @param {Buffer} buffer
 */
export function inspectSessionBuffer(buffer) {
  try {
    const decoded = decodeSessionLog(buffer);
    if (decoded.header === null) {
      return { ok: false, reason: 'session header missing or not JSON', decoded };
    }
    return {
      ok: true,
      header: decoded.header,
      events: decoded.events.length,
      frame_count: decoded.frameCount,
      torn_tail: decoded.tornStart !== null,
      bytes: decoded.bytes,
    };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), decoded: null };
  }
}

/**
 * Rewrite `header.cwd` for a cross-platform restore and keep all later frames.
 * @param {Buffer} buffer
 * @param {string} cwd
 */
export function remapSessionCwd(buffer, cwd) {
  return rewriteSessionHeader(buffer, (header) => ({ ...header, cwd }));
}

/**
 * Read a session file with a size ceiling.
 * @param {string} file
 * @param {number} maxBytes
 */
export function readSessionFile(file, maxBytes) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) return { ok: false, reason: 'not a regular file', size: 0 };
  if (stat.size > maxBytes) return { ok: false, reason: `file is ${stat.size} bytes, over the ${maxBytes} byte ceiling`, size: stat.size };
  return { ok: true, buffer: fs.readFileSync(file), size: stat.size };
}

/** Whether a session header looks like the v4 shape DSH writes. */
export function isV4Header(header) {
  return header !== null
    && typeof header === 'object'
    && header.type === 'session'
    && header.version === 4
    && typeof header.id === 'string'
    && typeof header.cwd === 'string';
}
