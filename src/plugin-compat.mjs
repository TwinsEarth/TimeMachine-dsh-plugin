/**
 * DSH plugin compatibility checks used before a third-party install.
 *
 * DSH itself refuses to load a plugin whose `engines.dsh` (or DSH peer
 * dependency) does not include the running runtime. A restore must not install
 * such a plugin only for the next boot to reject it, so this module evaluates
 * the same declaration before invoking the package manager.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { readTar } from './archive/tar.mjs';

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

/** Parse a complete semantic version, preserving prerelease identifiers. */
export function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER.exec(value.trim());
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

function compareIdentifier(left, right) {
  const leftNumeric = /^\d+$/u.test(left);
  const rightNumeric = /^\d+$/u.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left.localeCompare(right);
}

/** semver precedence, including prerelease ordering; build metadata is ignored. */
export function compareSemver(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] - right[key];
  }
  if (left.prerelease.length === 0 && right.prerelease.length === 0) return 0;
  if (left.prerelease.length === 0) return 1;
  if (right.prerelease.length === 0) return -1;
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const a = left.prerelease[index];
    const b = right.prerelease[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const compared = compareIdentifier(a, b);
    if (compared !== 0) return compared;
  }
  return 0;
}

function partialVersion(value) {
  const text = String(value ?? '').trim();
  const match = /^v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?$/u.exec(text);
  if (match === null) return null;
  const minor = match[2] === undefined || /^[xX*]$/u.test(match[2]) ? null : Number(match[2]);
  const patch = match[3] === undefined || /^[xX*]$/u.test(match[3]) ? null : Number(match[3]);
  return {
    major: Number(match[1]),
    minor,
    patch,
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

function floorVersion(parts) {
  return { major: parts.major, minor: parts.minor ?? 0, patch: parts.patch ?? 0, prerelease: parts.prerelease };
}

function comparatorMatches(version, operator, parts) {
  const base = floorVersion(parts);
  const compared = compareSemver(version, base);
  if (operator === '>=') return compared >= 0;
  if (operator === '>') return compared > 0;
  if (operator === '<=') return compared <= 0;
  if (operator === '<') return compared < 0;
  return compared === 0;
}

function caretRange(parts) {
  const low = floorVersion(parts);
  let high;
  if (parts.minor === null) high = { major: parts.major + 1, minor: 0, patch: 0, prerelease: [] };
  else if (parts.major > 0) high = { major: parts.major + 1, minor: 0, patch: 0, prerelease: [] };
  else if (parts.minor > 0) high = { major: 0, minor: parts.minor + 1, patch: 0, prerelease: [] };
  else if (parts.patch === null) high = { major: 0, minor: 1, patch: 0, prerelease: [] };
  else high = { major: 0, minor: 0, patch: parts.patch + 1, prerelease: [] };
  return { low, high };
}

function tildeRange(parts) {
  const low = floorVersion(parts);
  const high = parts.minor === null
    ? { major: parts.major + 1, minor: 0, patch: 0, prerelease: [] }
    : { major: parts.major, minor: parts.minor + 1, patch: 0, prerelease: [] };
  return { low, high };
}

function matchesComparator(version, raw) {
  const token = raw.trim();
  if (token === '' || token === '*' || /^[xX]$/u.test(token)) return true;
  const operatorMatch = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/u.exec(token);
  if (operatorMatch === null) return false;
  const operator = operatorMatch[1] ?? '';
  const parts = partialVersion(operatorMatch[2]);
  if (parts === null) return false;
  if (operator === '^') {
    const range = caretRange(parts);
    return compareSemver(version, range.low) >= 0 && compareSemver(version, range.high) < 0;
  }
  if (operator === '~') {
    const range = tildeRange(parts);
    return compareSemver(version, range.low) >= 0 && compareSemver(version, range.high) < 0;
  }
  if (parts.minor === null || parts.patch === null) {
    const low = floorVersion(parts);
    const high = parts.minor === null
      ? { major: parts.major + 1, minor: 0, patch: 0, prerelease: [] }
      : { major: parts.major, minor: parts.minor + 1, patch: 0, prerelease: [] };
    if (operator === '>=') return compareSemver(version, low) >= 0;
    if (operator === '>') return compareSemver(version, high) >= 0;
    if (operator === '<') return compareSemver(version, low) < 0;
    if (operator === '<=') return compareSemver(version, high) < 0;
    return compareSemver(version, low) >= 0 && compareSemver(version, high) < 0;
  }
  return comparatorMatches(version, operator === '' ? '=' : operator, parts);
}

/**
 * A dependency-free subset of semver that covers every range shape used by DSH
 * plugins: exact, comparators, `||`, caret, tilde, wildcards and hyphen ranges.
 * Prereleases participate, matching DSH's `includePrerelease: true`.
 */
export function satisfiesRange(version, range) {
  const parsedVersion = parseSemver(version);
  if (parsedVersion === null || typeof range !== 'string' || range.trim() === '') return false;
  for (const alternative of range.split('||')) {
    const text = alternative.trim().replace(/(>=|<=|>|<|=|\^|~)\s+/gu, '$1');
    if (text === '') continue;
    const hyphen = /^(\S+)\s+-\s+(\S+)$/u.exec(text);
    if (hyphen !== null) {
      const low = partialVersion(hyphen[1]);
      const high = partialVersion(hyphen[2]);
      if (low === null || high === null) continue;
      const lowVersion = floorVersion(low);
      const highVersion = floorVersion(high);
      if (compareSemver(parsedVersion, lowVersion) >= 0 && compareSemver(parsedVersion, highVersion) <= 0) return true;
      continue;
    }
    const comparators = text.split(/\s+/u).filter((token) => token !== '');
    if (comparators.every((token) => matchesComparator(parsedVersion, token))) return true;
  }
  return false;
}

/**
 * Return the DSH requirements a manifest does not satisfy. An own
 * `engines.dsh` decides alone, matching DSH's app-boot behavior.
 */
export function unmetDshRequirements(manifest, runtimeVersion) {
  if (manifest === null || typeof manifest !== 'object') return {};
  const engines = manifest.engines;
  if (engines !== null && typeof engines === 'object' && Object.hasOwn(engines, 'dsh')) {
    const range = engines.dsh;
    if (typeof range !== 'string') return { 'engines.dsh': String(range) };
    return satisfiesRange(runtimeVersion, range) ? {} : { 'engines.dsh': range };
  }
  const peers = manifest.peerDependencies;
  if (peers === null || typeof peers !== 'object') return {};
  const unmet = {};
  for (const [name, range] of Object.entries(peers)) {
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue;
    if (typeof range !== 'string') {
      unmet[name] = String(range);
      continue;
    }
    const effective = ['workspace:^', 'workspace:~', 'workspace:*'].includes(range) ? runtimeVersion : range;
    if (!satisfiesRange(runtimeVersion, effective)) unmet[name] = range;
  }
  return unmet;
}

/** Read `package/package.json` from an npm `.tgz` without spawning tar. */
export function readPackageManifestFromTarball(file) {
  const archive = zlib.gunzipSync(fs.readFileSync(file));
  for (const entry of readTar(archive)) {
    if (entry.name === 'package/package.json' || entry.name.endsWith('/package/package.json')) {
      return JSON.parse(entry.data.toString('utf8'));
    }
  }
  throw new Error('the saved package has no package/package.json');
}

function runtimeVersionFromJson(file) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const value = typeof raw?.desktopVersion === 'string' ? raw.desktopVersion : raw?.version;
    return parseSemver(value) === null ? null : value;
  } catch {
    return null;
  }
}

/**
 * Resolve the running DSH version. The desktop runtime writes it to
 * `resources/runtime/primary-runtime/runtime.json`; tests and embedders can
 * pass an explicit version. Returns `null` when no trustworthy version exists.
 */
export function resolveDshRuntimeVersion(input = {}) {
  const explicit = input.version ?? process.env.DSH_VERSION ?? process.env.DSH_CLIENT_VERSION;
  if (parseSemver(explicit) !== null) return String(explicit).trim();
  const execPath = input.execPath ?? process.execPath;
  const dir = path.dirname(execPath);
  const candidates = [
    path.join(dir, 'resources', 'runtime', 'primary-runtime', 'runtime.json'),
    path.join(dir, 'runtime', 'primary-runtime', 'runtime.json'),
    // The DSH host may run the plugin under the bundled Node binary:
    // resources/runtime/primary-runtime/node/node.exe -> ../runtime.json
    path.join(dir, '..', 'runtime.json'),
    path.join(dir, '..', '..', 'runtime', 'primary-runtime', 'runtime.json'),
  ];
  if (typeof input.profileDir === 'string' && input.profileDir !== '') {
    candidates.push(
      path.join(input.profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'),
      path.join(input.profileDir, 'node_modules', '@deepseek-ai', 'dsh-app-boot', 'package.json'),
    );
  }
  for (const file of candidates) {
    const version = runtimeVersionFromJson(file);
    if (version !== null) return version;
  }
  return null;
}
