import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Resolve this machine's DSH home. `DSH_HOME` wins; otherwise `~/.dsh`. */
export function resolveDshHome(explicit) {
  if (typeof explicit === 'string' && explicit.trim() !== '') return path.resolve(explicit.trim());
  const env = process.env.DSH_HOME;
  if (typeof env === 'string' && env.trim() !== '') return path.resolve(env.trim());
  return path.join(os.homedir(), '.dsh');
}

/** The profile directory under a DSH home. */
export function profileDir(dshHome, profile = 'desktop') {
  return path.join(dshHome, 'profiles', profile);
}

/**
 * DSH's project directory key (dsh-session-persistence-jsonl/src/format.ts).
 * Kept byte-for-byte compatible: separators collapse to one `-`, unsafe code
 * units become `~XXXX`, leading dashes are dropped, and the slug is bounded.
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('cannot encode an empty project path');
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/u, '') || 'root';
  return `--${slug.slice(0, 251)}--`;
}

/** DSH's session-id path segment encoder. */
export function encodeSegment(raw) {
  const text = String(raw ?? '');
  if (text.length === 0) throw new Error('cannot encode an empty path segment');
  if (text === '.') return '~002E';
  if (text === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/u.test(ch)) out += ch;
    else out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return out;
}

/** `~/.dsh/sessions/<project-key>/<encoded-session-id>`. */
export function sessionDir(dshHome, cwd, sessionId) {
  return path.join(dshHome, 'sessions', projectKey(cwd), encodeSegment(sessionId));
}

/** The session log file name shared by DSH 0.2.x and 0.3.x. */
export const SESSION_LOG = 'session.v4.jsonl.zstd';

/** Platform label used by the UI. */
export function platformLabel(platform = process.platform) {
  return platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : 'Linux';
}

/** True when a path is a Windows drive path (imported from a Windows machine). */
export function isWindowsPath(value) {
  return typeof value === 'string' && (/^[A-Za-z]:[\\/]/u.test(value) || value.startsWith('\\\\') || value.startsWith('//'));
}

/**
 * Return `D:` when a Windows path points at a drive that is not mounted on
 * this machine. Non-Windows platforms and relative paths never report a
 * missing drive. The injectable `exists`/`platform` pair keeps this testable
 * on every CI runner.
 */
export function missingDriveForPath(value, options = {}) {
  if (typeof value !== 'string') return null;
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const match = /^([A-Za-z]):(?:[\\/]|$)/u.exec(value.trim());
  if (match === null) return null;
  const drive = `${match[1].toUpperCase()}:`;
  const exists = options.exists ?? fs.existsSync;
  try {
    return exists(`${drive}\\`) ? null : drive;
  } catch {
    return drive;
  }
}

/** Normalize a user-entered path for comparisons; case-insensitive on Windows. */
export function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
