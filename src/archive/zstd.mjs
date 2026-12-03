/**
 * Zstandard frame primitives (RFC 8878) for DSH session logs.
 *
 * A DSH session log is a sequence of independent, checksummed zstd frames.
 * `zlib.zstdDecompressSync` only decodes the first frame, so reading a whole
 * log needs a frame walker. This module walks frame headers without reading
 * payload bytes, decompresses one frame at a time, and can rewrite the first
 * frame (the session header) while preserving every later frame byte-for-byte.
 */

import fs from 'node:fs';
import zlib from 'node:zlib';

export const ZSTD_MAGIC = 0xfd2fb528;
export const CHECKSUM_OPTIONS = {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
};

/** Whether this Node exposes the synchronous Zstandard API. */
export function hasZstd() {
  return typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function';
}

function scanFramesWith(reader, maxFrames = Number.POSITIVE_INFINITY) {
  const length = reader.length;
  const frames = [];
  let offset = 0;
  while (offset < length) {
    const start = offset;
    if (length - offset < 4) return { frames, tornStart: start };
    if (reader.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid frame magic at byte ${offset}`);
    offset += 4;
    if (offset === length) return { frames, tornStart: start };

    const descriptor = reader.readUInt8(offset);
    offset += 1;
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit set at byte ${offset - 1}`);
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 32) !== 0;
    const hasChecksum = (descriptor & 4) !== 0;
    const dictionaryFlag = descriptor & 3;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;

    const rest = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    if (length - offset < rest) return { frames, tornStart: start };
    offset += rest;

    for (;;) {
      if (length - offset < 3) return { frames, tornStart: start };
      const blockHeader = reader.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 3;
      const blockSize = blockHeader >>> 3;
      if (blockType === 3) throw new Error(`reserved block type at byte ${offset - 3}`);
      const payloadBytes = blockType === 1 ? 1 : blockSize;
      if (length - offset < payloadBytes) return { frames, tornStart: start };
      offset += payloadBytes;
      if (lastBlock) break;
    }
    if (hasChecksum) {
      if (length - offset < 4) return { frames, tornStart: start };
      offset += 4;
    }
    frames.push({ start, end: offset, hasChecksum });
    if (frames.length === maxFrames) return { frames };
  }
  return { frames };
}

/**
 * Walk the byte range of every complete frame in a buffer.
 * @param {Buffer} buf
 * @param {number} [maxFrames]
 * @returns {{frames: Array<{start: number, end: number, hasChecksum: boolean}>, tornStart?: number}}
 */
export function scanFrames(buf, maxFrames = Number.POSITIVE_INFINITY) {
  return scanFramesWith({
    length: buf.length,
    readUInt32LE: (offset) => buf.readUInt32LE(offset),
    readUInt8: (offset) => buf.readUInt8(offset),
    readUIntLE: (offset, bytes) => buf.readUIntLE(offset, bytes),
  }, maxFrames);
}

/**
 * Walk frames from a file without reading payloads into memory.
 * @param {string} file
 * @param {{windowBytes?: number}} [options]
 */
export function scanFramesFromFile(file, options = {}) {
  const windowBytes = Number.isSafeInteger(options.windowBytes) && options.windowBytes >= 4096
    ? options.windowBytes
    : 256 * 1024;
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    let windowStart = -1;
    let window = null;
    const ensure = (pos, need) => {
      if (window !== null && pos >= windowStart && pos + need <= windowStart + window.length) return true;
      const length = Math.min(windowBytes, size - pos);
      if (length < need) return false;
      const buffer = Buffer.allocUnsafe(length);
      const read = fs.readSync(fd, buffer, 0, length, pos);
      window = read === length ? buffer : buffer.subarray(0, read);
      windowStart = pos;
      return window.length >= need;
    };
    const reader = {
      length: size,
      readUInt32LE(pos) {
        if (!ensure(pos, 4)) throw new Error(`short read at byte ${pos}`);
        return window.readUInt32LE(pos - windowStart);
      },
      readUInt8(pos) {
        if (!ensure(pos, 1)) throw new Error(`short read at byte ${pos}`);
        return window.readUInt8(pos - windowStart);
      },
      readUIntLE(pos, bytes) {
        if (!ensure(pos, bytes)) throw new Error(`short read at byte ${pos}`);
        return window.readUIntLE(pos - windowStart, bytes);
      },
    };
    return { ...scanFramesWith(reader), file_bytes: size };
  } finally {
    fs.closeSync(fd);
  }
}

/** Compress one independently decodable, checksummed frame; verifies the round trip. */
export function compressFrame(payload) {
  const frame = zlib.zstdCompressSync(payload, CHECKSUM_OPTIONS);
  if (frame.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error('compressed frame has wrong magic');
  if ((frame.readUInt8(4) & 4) === 0) throw new Error('compressed frame lacks the checksum flag');
  const back = zlib.zstdDecompressSync(frame).toString('utf8');
  if (back !== payload.toString('utf8')) throw new Error('compressed frame failed roundtrip');
  return frame;
}

/** Decompress exactly one complete frame. */
export function decompressFrame(slice) {
  return zlib.zstdDecompressSync(slice).toString('utf8');
}

/**
 * Decode every complete frame of a session log.
 * @param {Buffer} buffer
 * @returns {{header: object|null, events: string[], frameCount: number, tornStart: number|null, bytes: number}}
 */
export function decodeSessionLog(buffer) {
  const walked = scanFrames(buffer);
  const lines = [];
  for (const frame of walked.frames) {
    const text = decompressFrame(buffer.subarray(frame.start, frame.end));
    for (const line of text.split(/\r?\n/u)) {
      if (line.trim() !== '') lines.push(line);
    }
  }
  let header = null;
  if (lines.length > 0) {
    try {
      const parsed = JSON.parse(lines[0]);
      if (parsed?.type === 'session') header = parsed;
    } catch { /* the first line is not the header */ }
  }
  return {
    header,
    events: lines.slice(header === null ? 0 : 1),
    frameCount: walked.frames.length,
    tornStart: walked.tornStart ?? null,
    bytes: buffer.length,
  };
}

/**
 * Rewrite the first frame (the session header) and keep every subsequent frame.
 * Used when a restore maps `cwd` to a different path.
 * @param {Buffer} buffer
 * @param {(header: object) => object} change
 * @returns {{buffer: Buffer, changed: boolean}}
 */
export function rewriteSessionHeader(buffer, change) {
  const walked = scanFrames(buffer);
  if (walked.frames.length === 0) throw new Error('session log has no complete frame');
  const first = walked.frames[0];
  const text = decompressFrame(buffer.subarray(first.start, first.end));
  const newline = text.indexOf('\n');
  const firstLine = newline === -1 ? text : text.slice(0, newline);
  const rest = newline === -1 ? '' : text.slice(newline);
  let header;
  try {
    header = JSON.parse(firstLine);
  } catch {
    throw new Error('session log first line is not JSON');
  }
  if (header?.type !== 'session') throw new Error('session log first line is not a session header');
  const next = change(header);
  if (next === null || typeof next !== 'object') throw new Error('header rewrite returned no object');
  const encoded = `${JSON.stringify(next)}${rest}`;
  if (encoded === text) return { buffer, changed: false };
  const frame = compressFrame(Buffer.from(encoded, 'utf8'));
  const tailStart = first.end;
  return { buffer: Buffer.concat([frame, buffer.subarray(tailStart)]), changed: true };
}
