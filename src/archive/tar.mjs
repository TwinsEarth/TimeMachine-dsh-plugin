/**
 * Minimal ustar reader/writer.
 *
 * The archive needs exactly two operations: write regular-file entries and
 * read them back. ustar is a 512-byte header format, so this file replaces a
 * dependency. GNU long-name (`L`) entries are written and read for paths that
 * do not fit the 100+155 byte split; PAX, symlinks and sparse files are not
 * supported and are rejected instead of silently misread.
 */

const BLOCK = 512;
const REGULAR = '0';

function octal(number, length) {
  const text = Math.max(0, Math.floor(number)).toString(8);
  if (text.length > length - 1) throw new Error(`tar field overflow: ${number} does not fit in ${length - 1} octal digits`);
  return `${text.padStart(length - 1, '0')}\0`;
}

function writeString(target, offset, value, length) {
  const bytes = Buffer.from(String(value), 'utf8');
  if (bytes.length > length) throw new Error(`tar field overflow: ${JSON.stringify(String(value))} is longer than ${length}`);
  bytes.copy(target, offset, 0, bytes.length);
}

function splitName(name) {
  if (name.length <= 100) return { name, prefix: '' };
  for (let index = name.length - 100; index <= name.length; index += 1) {
    if (name[index] === '/') {
      const prefix = name.slice(0, index);
      const rest = name.slice(index + 1);
      if (prefix.length <= 155 && rest.length <= 100) return { name: rest, prefix };
    }
  }
  throw new Error(`tar path too long: ${name}`);
}

function headerFor(name, prefix, dataLength, mode, mtimeMs, typeFlag) {
  const header = Buffer.alloc(BLOCK, 0);
  writeString(header, 0, name, 100);
  writeString(header, 100, octal(mode, 8), 8);
  writeString(header, 108, octal(0, 8), 8);
  writeString(header, 116, octal(0, 8), 8);
  writeString(header, 124, octal(dataLength, 12), 12);
  writeString(header, 136, octal(Math.floor(mtimeMs / 1000), 12), 12);
  writeString(header, 148, '        ', 8);
  writeString(header, 156, typeFlag, 1);
  writeString(header, 257, 'ustar\0', 6);
  writeString(header, 263, '00', 2);
  writeString(header, 345, prefix, 155);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  writeString(header, 148, `${checksum.toString(8).padStart(6, '0')}\0 `, 8);
  return header;
}

/**
 * Build a tar archive from regular-file entries.
 * @param {Array<{name: string, data: Buffer|string, mode?: number, mtimeMs?: number}>} entries
 * @returns {Buffer}
 */
export function writeTar(entries) {
  const blocks = [];
  let total = 0;
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    let name;
    let prefix = '';
    let longName = null;
    try {
      ({ name, prefix } = splitName(entry.name));
    } catch {
      longName = entry.name;
      name = '././@LongLink';
    }
    if (longName !== null) {
      const payload = Buffer.from(`${longName}\0`, 'utf8');
      blocks.push(headerFor('././@LongLink', '', payload.length, 0o644, entry.mtimeMs ?? 0, 'L'));
      blocks.push(payload);
      const longPad = (BLOCK - (payload.length % BLOCK)) % BLOCK;
      if (longPad > 0) blocks.push(Buffer.alloc(longPad, 0));
      total += BLOCK + payload.length + longPad;
    }
    blocks.push(headerFor(name, prefix, data.length, entry.mode ?? 0o644, entry.mtimeMs ?? 0, REGULAR));
    blocks.push(data);
    const padding = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (padding > 0) blocks.push(Buffer.alloc(padding, 0));
    total += BLOCK + data.length + padding;
  }
  blocks.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(blocks, total + BLOCK * 2);
}

function readString(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString('utf8');
}

function readOctal(buffer, offset, length) {
  const text = readString(buffer, offset, length).trim();
  return text === '' ? 0 : Number.parseInt(text, 8);
}

/**
 * Read a ustar archive of regular files.
 * @param {Buffer} buffer
 * @returns {Array<{name: string, data: Buffer, mode: number, mtimeMs: number}>}
 */
export function readTar(buffer) {
  const entries = [];
  let offset = 0;
  let longName = null;
  while (offset + BLOCK <= buffer.length) {
    const header = buffer.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const name = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const size = readOctal(header, 124, 12);
    const mode = readOctal(header, 100, 8);
    const mtimeMs = readOctal(header, 136, 12) * 1000;
    const typeFlag = readString(header, 156, 1) || REGULAR;
    const full = prefix === '' ? name : `${prefix}/${name}`;
    const start = offset + BLOCK;
    const end = start + size;
    if (end > buffer.length) throw new Error(`tar entry ${full} claims ${size} bytes past the end of the archive`);
    if (typeFlag === 'L') {
      longName = buffer.subarray(start, end).toString('utf8').replace(/\0+$/u, '');
      offset = end + ((BLOCK - (size % BLOCK)) % BLOCK);
      continue;
    }
    if (typeFlag !== REGULAR) throw new Error(`unsupported tar entry type ${JSON.stringify(typeFlag)} for ${full}`);
    entries.push({ name: longName ?? full, data: buffer.subarray(start, end), mode, mtimeMs });
    longName = null;
    offset = end + ((BLOCK - (size % BLOCK)) % BLOCK);
  }
  return entries;
}
