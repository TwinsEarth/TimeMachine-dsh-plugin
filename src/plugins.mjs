/**
 * Plugin inventory, third-party reinstall and optional package capture.
 *
 * A restore point records `dsh.profile.bundles` and `dependencies`, then
 * rebuilds code by installing `<name>@latest` (or a saved tarball). It never
 * copies `node_modules`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { readPackageManifestFromTarball, resolveDshRuntimeVersion, unmetDshRequirements } from './plugin-compat.mjs';

/** The package doing the restore must never reinstall itself while running. */
export const SELF_PLUGIN = '@twinsearth/timemachine-dsh-plugin';

const OFFICIAL_SCOPE = '@deepseek-ai/';

/** A package name safe to pass as one argv element. */
export function isSafePackageName(name) {
  return typeof name === 'string'
    && name.length > 0
    && name.length <= 214
    && /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/iu.test(name);
}

export function isThirdParty(name) {
  return isSafePackageName(name) && !name.startsWith(OFFICIAL_SCOPE) && name !== SELF_PLUGIN;
}

const KNOWN_EXPERIMENTAL = new Set([
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-experimental-forge-bundle',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-experimental-cot-translation-bundle',
  '@deepseek-ai/dsh-personalized-recommendations',
]);

export function pluginKind(name, row = null) {
  if (name === SELF_PLUGIN) return 'self';
  if (name.startsWith(OFFICIAL_SCOPE)) {
    return name.includes('experimental') || KNOWN_EXPERIMENTAL.has(name) || row?.experimental === true ? 'experimental' : 'official';
  }
  return 'third_party';
}

/** Parse the row headers of `cordis.patch.yml` without a YAML dependency. */
export function parsePluginRows(text) {
  const rows = [];
  let current = null;
  for (const raw of String(text ?? '').split(/\r?\n/u)) {
    const line = raw.trim();
    const id = /^-\s+id:\s*['"]?([^'"\s]+)['"]?\s*$/u.exec(line);
    if (id !== null) {
      if (current !== null) rows.push(current);
      current = { id: id[1], name: null, disabled: null };
      continue;
    }
    if (current === null) continue;
    const name = /^name:\s*['"]?([^'"\s]+)['"]?\s*$/u.exec(line);
    if (name !== null) {
      current.name = name[1];
      continue;
    }
    const disabled = /^disabled:\s*(true|false)\s*$/iu.exec(line);
    if (disabled !== null) current.disabled = disabled[1].toLowerCase() === 'true';
  }
  if (current !== null) rows.push(current);
  return rows;
}

/**
 * Read a profile's bundle list, dependency pins and patch rows.
 * @param {{dshHome: string, profile?: string}} input
 */
export function readProfilePlugins(input) {
  const dshHome = path.resolve(input.dshHome);
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const dir = path.join(dshHome, 'profiles', profile);
  const packageFile = path.join(dir, 'package.json');
  const pkg = (() => {
    try { return JSON.parse(fs.readFileSync(packageFile, 'utf8')); } catch { return null; }
  })();
  if (pkg === null) {
    return {
      ok: false,
      reason_code: 'RESTORE_PROFILE_NOT_FOUND',
      detail: `${packageFile} does not exist or is not valid JSON`,
      profile_dir: dir,
      bundles: [],
      dependencies: {},
      plugins: [],
      all_plugins: [],
      rows: [],
    };
  }
  const bundles = Array.isArray(pkg?.dsh?.profile?.bundles)
    ? pkg.dsh.profile.bundles.filter((value) => typeof value === 'string' && value !== '')
    : [];
  const dependencies = {};
  for (const [name, version] of Object.entries(pkg?.dependencies ?? {})) {
    if (typeof version === 'string') dependencies[name] = version;
  }
  let patchText = '';
  try { patchText = fs.readFileSync(path.join(dir, 'cordis.patch.yml'), 'utf8'); } catch { patchText = ''; }
  const rows = parsePluginRows(patchText);
  const byName = new Map();
  for (const row of rows) {
    if (typeof row.name === 'string' && isSafePackageName(row.name) && !byName.has(row.name)) byName.set(row.name, row);
  }
  const names = new Set(bundles);
  for (const row of rows) {
    if (typeof row.name === 'string' && isSafePackageName(row.name)) names.add(row.name);
  }
  const allPlugins = [];
  for (const name of names) {
    if (!isSafePackageName(name)) continue;
    const row = byName.get(name) ?? null;
    const inBundles = bundles.includes(name);
    const enabled = row?.disabled === null || row?.disabled === undefined
      ? (inBundles ? true : null)
      : row.disabled !== true;
    allPlugins.push({
      name,
      version: dependencies[name] ?? null,
      enabled,
      row_id: row?.id ?? null,
      source: inBundles ? 'bundle' : 'row',
      kind: pluginKind(name, row),
    });
  }
  allPlugins.sort((a, b) => a.name.localeCompare(b.name));
  const plugins = allPlugins.filter((row) => row.kind === 'third_party');
  return {
    ok: true,
    profile_dir: dir,
    bundles,
    dependencies,
    plugins,
    all_plugins: allPlugins,
    rows,
  };
}

/**
 * Whether a profile can resolve a package without asking the DSH installation.
 * Official DSH bundles live in the app and third-party packages live under the
 * profile's node_modules. We deliberately do not trust package.json alone: a
 * restore may have written an archived dependency that was never installed.
 */
export function isProfilePackageAvailable(profileDir, name) {
  if (!isSafePackageName(name)) return false;
  if (name === SELF_PLUGIN || name.startsWith(OFFICIAL_SCOPE)) return true;
  const segments = name.split('/');
  return fs.existsSync(path.join(profileDir, 'node_modules', ...segments, 'package.json'));
}

/**
 * Read the exact version installed in the target profile. The node_modules
 * copy is the only source that is guaranteed to exist on this machine; an
 * archived or restored package.json may still contain another machine's
 * `file:` tarball path for the same package.
 */
export function installedPackageVersion(profileDir, name) {
  if (!isSafePackageName(name)) return null;
  const manifest = path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json');
  try {
    const meta = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    return typeof meta?.version === 'string' && meta.version.trim() !== '' ? meta.version : null;
  } catch {
    return null;
  }
}

/**
 * Remove bundle/dependency entries that the target profile cannot resolve.
 * This keeps a restore from writing another machine's plugin manifest into a
 * profile where the plugin download failed or was skipped. The caller should
 * surface `dropped_*` as a yellow restore warning.
 */
export function sanitizeProfilePackage(input) {
  const profileDir = input?.profileDir;
  const source = input?.pkg;
  const installed = new Set(Array.isArray(input?.installed) ? input.installed : []);
  const pkg = JSON.parse(JSON.stringify(source ?? {}));
  const droppedBundles = [];
  const droppedDependencies = [];
  const normalizedDependencies = [];
  const available = (name) => isProfilePackageAvailable(profileDir, name) || installed.has(name);

  if (Array.isArray(pkg?.dsh?.profile?.bundles)) {
    pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((name) => {
      if (available(name)) return true;
      droppedBundles.push(name);
      return false;
    });
  }
  if (pkg.dependencies !== null && typeof pkg.dependencies === 'object' && !Array.isArray(pkg.dependencies)) {
    for (const name of Object.keys(pkg.dependencies)) {
      if (!available(name)) {
        droppedDependencies.push(name);
        delete pkg.dependencies[name];
        continue;
      }
      const installedVersion = installedPackageVersion(profileDir, name);
      if (installedVersion !== null) {
        pkg.dependencies[name] = installedVersion;
        normalizedDependencies.push(name);
      }
    }
  }
  return {
    pkg,
    dropped_bundles: droppedBundles,
    dropped_dependencies: droppedDependencies,
    normalized_dependencies: normalizedDependencies,
  };
}

/**
 * Drop top-level cordis.patch.yml rows whose `name` is a third-party package
 * that is not installed in the target profile. Rows without a name (pure
 * config overrides) are preserved.
 */
export function filterProfilePatch(input) {
  const profileDir = input?.profileDir;
  const lines = String(input?.text ?? '').split(/\r?\n/u);
  const output = [];
  const dropped = [];
  let block = [];
  let blockName = null;
  const flush = () => {
    if (block.length === 0) return;
    if (blockName !== null && isThirdParty(blockName) && !isProfilePackageAvailable(profileDir, blockName)) {
      dropped.push(blockName);
    } else {
      output.push(...block);
    }
    block = [];
    blockName = null;
  };
  for (const line of lines) {
    if (/^-\s/u.test(line)) {
      flush();
      block = [line];
      continue;
    }
    if (block.length > 0) {
      block.push(line);
      if (blockName === null) {
        const match = /^\s{2}name:\s*['"]?([^'"\s]+)['"]?/u.exec(line);
        if (match !== null) blockName = match[1];
      }
    } else {
      output.push(line);
    }
  }
  flush();
  return { text: output.join('\n'), dropped };
}

function yamlScalar(value) {
  const text = String(value ?? '').trim();
  if ((text.startsWith("'") && text.endsWith("'")) || (text.startsWith('"') && text.endsWith('"'))) {
    return text.slice(1, -1);
  }
  return text;
}

function readReleaseExcludeEntries(text) {
  const entries = [];
  let active = false;
  for (const line of String(text ?? '').split(/\r?\n/u)) {
    if (/^minimumReleaseAgeExclude\s*:/u.test(line)) {
      active = true;
      continue;
    }
    if (!active) continue;
    const item = /^\s*-\s*(.+?)\s*$/u.exec(line);
    if (item !== null) {
      entries.push(yamlScalar(item[1]));
      continue;
    }
    if (/^\S/u.test(line)) break;
  }
  return entries;
}

function coversReleaseVersion(entry, name, version) {
  const text = String(entry ?? '').trim();
  if (!text.startsWith(`${name}@`)) return false;
  return text.slice(name.length + 1).split('||').some((part) => part.trim() === version);
}

function installedPolicyVersions(profileDir, installedRows) {
  const names = new Set();
  if (typeof profileDir === 'string' && profileDir !== '') {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
      for (const name of Object.keys(pkg?.dependencies ?? {})) names.add(name);
      for (const name of pkg?.dsh?.profile?.bundles ?? []) names.add(name);
    } catch { /* the profile may not have a manifest yet */ }
  }
  for (const row of Array.isArray(installedRows) ? installedRows : []) {
    const name = typeof row === 'string' ? row : row?.name;
    if (typeof name === 'string') names.add(name);
  }
  const versions = new Map();
  for (const name of names) {
    if (!isSafePackageName(name) || name.startsWith(OFFICIAL_SCOPE)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'));
      if (typeof meta?.version === 'string' && meta.version !== '') versions.set(name, meta.version);
    } catch { /* not installed */ }
  }
  return versions;
}

function insertReleaseExcludes(text, entries) {
  const source = String(text ?? '');
  if (entries.length === 0) return source;
  const lines = source.split(/\r?\n/u);
  const keyIndex = lines.findIndex((line) => /^minimumReleaseAgeExclude\s*:/u.test(line));
  const quote = (value) => `  - '${String(value).replaceAll("'", "''")}'`;
  const block = entries.map(quote);
  if (keyIndex >= 0) {
    const line = lines[keyIndex];
    const rest = line.slice(line.indexOf(':') + 1).trim();
    if (rest === '') {
      lines.splice(keyIndex + 1, 0, ...block);
      return lines.join('\n');
    }
    if (rest === '[]') {
      lines[keyIndex] = 'minimumReleaseAgeExclude:';
      lines.splice(keyIndex + 1, 0, ...block);
      return lines.join('\n');
    }
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const inside = rest.slice(1, -1).trim();
      const inline = inside === '' ? [] : inside.split(',').map(yamlScalar);
      lines[keyIndex] = 'minimumReleaseAgeExclude:';
      lines.splice(keyIndex + 1, 0, ...[...inline, ...entries].map(quote));
      return lines.join('\n');
    }
    return source;
  }
  const separator = source === '' || source.endsWith('\n') ? '' : '\n';
  return `${source}${separator}minimumReleaseAgeExclude:\n${block.join('\n')}\n`;
}

/**
 * Merge pnpm's `minimumReleaseAgeExclude` allowlist into an archived
 * `pnpm-workspace.yaml`.
 *
 * A restore point can come from a machine whose allowlist is older than the
 * exact plugin versions installed in the target profile. pnpm validates the
 * whole lockfile before an install/remove, so one missing exact version blocks
 * every plugin operation. Keep the archived policy, merge the target profile's
 * current entries, and add an exact `name@version` entry for every installed
 * third-party package. Returns the text plus the installed versions it added.
 *
 * @param {{profileDir?: string, archivedText?: string, currentText?: string, installed?: Array<string|{name: string}>}} input
 */
export function mergeWorkspaceReleaseExcludes(input) {
  const archivedText = String(input?.archivedText ?? '');
  if (archivedText.trim() === '') return { text: archivedText, added: [], merged: 0 };
  const entries = readReleaseExcludeEntries(archivedText);
  const additions = [];
  for (const entry of readReleaseExcludeEntries(input?.currentText)) {
    if (entries.includes(entry)) continue;
    entries.push(entry);
    additions.push(entry);
  }
  const installedAdded = [];
  const installed = installedPolicyVersions(input?.profileDir, input?.installed);
  for (const [name, version] of [...installed.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (entries.some((entry) => coversReleaseVersion(entry, name, version))) continue;
    const entry = `${name}@${version}`;
    if (entries.includes(entry)) continue;
    entries.push(entry);
    additions.push(entry);
    installedAdded.push(entry);
  }
  if (additions.length === 0) return { text: archivedText, added: [], merged: 0 };
  const text = insertReleaseExcludes(archivedText, additions);
  if (text === archivedText) return { text: archivedText, added: [], merged: 0 };
  return { text, added: installedAdded, merged: additions.length };
}

/** A filesystem-safe stem for a plugin tarball name. */
export function packageFileStem(name) {
  return String(name).replace(/^@/u, '').replace(/[\\/]/gu, '-').replace(/[^a-z0-9._-]/giu, '_');
}

/**
 * Run a child process with bounded output.
 * @param {string} command
 * @param {string[]} args
 * @param {{cwd: string, env?: Record<string,string>, timeout_ms?: number}} options
 */
export function runProcess(command, args, options) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: { ...process.env, CI: 'true', npm_config_yes: 'true', npm_config_fund: 'false', npm_config_audit: 'false', ...options.env },
        shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(command),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', timed_out: false, error: error instanceof Error ? error.message : String(error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const cap = 256 * 1024;
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { if (stdout.length < cap) stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { if (stderr.length < cap) stderr += String(chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, options.timeout_ms ?? 240_000);
    timer.unref?.();
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, timed_out: timedOut, error: error.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timed_out: timedOut });
    });
  });
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

/**
 * Find the pnpm that ships with DSH, so a pnpm-managed profile is not rewritten
 * by npm. Returns `null` when this host does not expose one.
 */
export function resolvePnpm(execPath = process.execPath) {
  const candidates = [];
  const dir = path.dirname(execPath);
  candidates.push(path.resolve(dir, '..', '..', 'pnpm', 'dist', 'pnpm.mjs'));
  candidates.push(path.resolve(dir, '..', 'pnpm', 'dist', 'pnpm.mjs'));
  for (let up = dir, index = 0; index < 5; index += 1) {
    candidates.push(path.join(up, 'resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'dist', 'pnpm.mjs'));
    candidates.push(path.join(up, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'dist', 'pnpm.mjs'));
    up = path.dirname(up);
  }
  for (const file of candidates) {
    try {
      if (fs.statSync(file).isFile()) return file;
    } catch { /* next */ }
  }
  return null;
}

/**
 * Install third-party plugins. pnpm is preferred; npm is a fallback that uses
 * `--no-save` so the archived package.json is not rewritten by an installer.
 *
 * One package failing must not abort the whole restore: every package is
 * attempted, failures are collected for the yellow UI warning, and the caller
 * continues with the file/config restore.
 *
 * @param {{
 *   profileDir: string, plugins: Array<{name: string, version?: string|null}>,
 *   packages?: Record<string,string>, dshVersion?: string|null, manifests?: Record<string, object>,
 *   checkCompatibility?: boolean, runner?: typeof runProcess,
 *   timeout_ms?: number, pnpmFile?: string|null, onProgress?: (event: object) => void,
 * }} input
 */
export async function reinstallPlugins(input) {
  const runner = input.runner ?? runProcess;
  const packages = input.packages ?? {};
  const installed = [];
  const failed = [];
  const skipped = [];
  const warnings = [];
  const plugins = Array.isArray(input.plugins) ? input.plugins : [];
  if (plugins.length === 0) return { ok: true, complete: true, manager: 'none', runtime_version: null, installed, failed, skipped, warnings };
  if (!fs.existsSync(input.profileDir)) {
    return { ok: false, reason_code: 'RESTORE_PROFILE_NOT_FOUND', detail: input.profileDir, manager: 'none', installed, failed, skipped, warnings };
  }
  const pnpmFile = input.pnpmFile === undefined ? resolvePnpm() : input.pnpmFile;
  const manager = pnpmFile !== null && pnpmFile !== undefined ? 'pnpm' : 'npm';
  const runtimeVersion = input.dshVersion ?? resolveDshRuntimeVersion({ profileDir: input.profileDir });
  for (const plugin of plugins) {
    const name = plugin?.name;
    if (!isSafePackageName(name)) {
      skipped.push({ name: String(name), reason: 'unsafe package name' });
      continue;
    }
    if (name === SELF_PLUGIN) {
      skipped.push({ name, reason: 'the running plugin is not reinstalled' });
      continue;
    }
    const tarball = packages[name];
    const spec = typeof tarball === 'string' && tarball !== '' ? `file:${tarball}` : `${name}@latest`;

    if (input.checkCompatibility !== false) {
      let manifest = input.manifests?.[name];
      if (manifest === undefined && typeof tarball === 'string' && tarball !== '') {
        try {
          manifest = readPackageManifestFromTarball(tarball);
        } catch (error) {
          warnings.push(`${name}：无法读取离线安装包的版本要求（${error instanceof Error ? error.message : String(error)}），继续安装。`);
        }
      }
      if (manifest === undefined && (typeof tarball !== 'string' || tarball === '')) {
        const viewed = await readRegistryManifest(runner, input.profileDir, name, input.timeout_ms, manager === 'pnpm' ? pnpmFile : null);
        if (viewed.ok) manifest = viewed.manifest;
        else warnings.push(`${name}：无法读取 npm 版本要求（${viewed.detail}），继续安装。`);
      }
      if (manifest !== undefined && manifest !== null) {
        if (runtimeVersion === null) {
          warnings.push(`${name}：无法确认当前 DSH 客户端版本，未做兼容性检查。`);
        } else {
          const unmet = unmetDshRequirements(manifest, runtimeVersion);
          if (Object.keys(unmet).length > 0) {
            const requirement = Object.entries(unmet).map(([field, range]) => `${field} ${range}`).join('、');
            const detail = `要求 ${requirement}，当前 DSH ${runtimeVersion}`;
            skipped.push({
              name,
              spec,
              reason_code: 'PLUGIN_DSH_INCOMPATIBLE',
              reason: detail,
              manifest_version: typeof manifest.version === 'string' ? manifest.version : null,
              requirements: unmet,
              runtime_version: runtimeVersion,
            });
            warnings.push(`${name}：与当前 DSH 不兼容（${detail}），已跳过安装。`);
            continue;
          }
        }
      }
    }

    const args = manager === 'pnpm'
      ? ['--dir', input.profileDir, 'add', spec, '--reporter=append-only']
      : ['install', '--no-save', '--package-lock=false', '--omit=dev', spec];
    const command = manager === 'pnpm' ? process.execPath : npmCommand();
    const argv = manager === 'pnpm' ? [pnpmFile, ...args] : args;
    input.onProgress?.({ phase: 'install', name, spec, manager });
    let result;
    try {
      result = await runner(command, argv, {
        cwd: input.profileDir,
        timeout_ms: input.timeout_ms ?? 240_000,
      });
    } catch (error) {
      result = { code: null, stdout: '', stderr: '', error: error instanceof Error ? error.message : String(error) };
    }
    result = result ?? { code: null, stdout: '', stderr: '' };
    const row = {
      name,
      spec,
      manager,
      code: result.code,
      timed_out: result.timed_out === true,
      stdout_tail: String(result.stdout ?? '').slice(-2000),
      stderr_tail: String(result.stderr ?? '').slice(-2000),
    };
    if (result.code === 0) {
      installed.push(row);
    } else {
      failed.push({ ...row, error: result.error ?? null });
      warnings.push(`${name}：安装失败，请自行手动安装！`);
    }
  }
  if (manager === 'npm') {
    // npm --no-save leaves package.json at the archived pins. Record what was
    // actually installed so the next DSH boot and a later restore agree.
    try {
      const pkgFile = path.join(input.profileDir, 'package.json');
      const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
      pkg.dependencies = pkg.dependencies !== null && typeof pkg.dependencies === 'object' ? pkg.dependencies : {};
      for (const row of installed) {
        const installedPkg = path.join(input.profileDir, 'node_modules', ...row.name.split('/'), 'package.json');
        try {
          const meta = JSON.parse(fs.readFileSync(installedPkg, 'utf8'));
          if (typeof meta.version === 'string') pkg.dependencies[row.name] = meta.version;
        } catch { /* keep the archived pin */ }
      }
      fs.writeFileSync(pkgFile, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    } catch { /* a package.json write failure is reported by the next status, not here */ }
  }
  return { ok: true, complete: failed.length === 0, manager, runtime_version: runtimeVersion, installed, failed, skipped, warnings };
}

async function readRegistryManifest(runner, cwd, name, timeoutMs, pnpmFile = null) {
  const attempts = [];
  if (typeof pnpmFile === 'string' && pnpmFile !== '') {
    attempts.push({
      command: process.execPath,
      argv: [pnpmFile, 'view', `${name}@latest`, 'version', 'engines', 'peerDependencies', '--json'],
    });
  }
  attempts.push({
    command: npmCommand(),
    argv: ['view', `${name}@latest`, 'version', 'engines', 'peerDependencies', '--json'],
  });
  let lastDetail = 'npm view failed';
  for (const attempt of attempts) {
    let result;
    try {
      result = await runner(attempt.command, attempt.argv, {
        cwd,
        timeout_ms: Math.min(timeoutMs ?? 60_000, 60_000),
      });
    } catch (error) {
      lastDetail = `npm view failed: ${error instanceof Error ? error.message : String(error)}`;
      continue;
    }
    if (result?.code !== 0) {
      lastDetail = `npm view exited ${String(result?.code)}${result?.timed_out === true ? ' (timeout)' : ''}`;
      continue;
    }
    try {
      const parsed = JSON.parse(String(result.stdout ?? '').trim());
      const manifest = Array.isArray(parsed) ? parsed[0] : parsed;
      if (manifest === null || typeof manifest !== 'object') {
        lastDetail = 'npm view returned no manifest';
        continue;
      }
      return { ok: true, manifest };
    } catch {
      lastDetail = 'npm view returned invalid JSON';
    }
  }
  return { ok: false, detail: lastDetail };
}

/**
 * Save plugin tarballs only when the user ticks "also save install packages".
 * @param {{profileDir: string, plugins: Array<{name: string, version?: string|null}>, destination: string, runner?: typeof runProcess, timeout_ms?: number}} input
 */
export async function packPluginTarballs(input) {
  const runner = input.runner ?? runProcess;
  const packages = {};
  const files = [];
  const failed = [];
  fs.mkdirSync(input.destination, { recursive: true });
  for (const plugin of input.plugins ?? []) {
    if (!isSafePackageName(plugin.name) || plugin.name === SELF_PLUGIN) continue;
    const spec = `${plugin.name}@${typeof plugin.version === 'string' && plugin.version !== '' ? plugin.version : 'latest'}`;
    const result = await runner(npmCommand(), ['pack', spec, '--pack-destination', input.destination, '--json'], {
      cwd: input.profileDir,
      timeout_ms: input.timeout_ms ?? 240_000,
    });
    if (result.code !== 0) {
      failed.push({ name: plugin.name, spec, stderr_tail: String(result.stderr ?? '').slice(-2000) });
      continue;
    }
    const found = findPackedFile(result.stdout, input.destination, plugin.name);
    if (found === null) {
      failed.push({ name: plugin.name, spec, detail: 'npm pack produced no tarball' });
      continue;
    }
    const bytes = fs.statSync(found).size;
    packages[plugin.name] = found;
    files.push({ name: plugin.name, file: found, bytes });
  }
  return { ok: failed.length === 0, packages, files, failed };
}

function findPackedFile(stdout, destination, name) {
  let parsed = null;
  try { parsed = JSON.parse(String(stdout)); } catch { parsed = null; }
  if (Array.isArray(parsed) && typeof parsed[0]?.filename === 'string') {
    const candidate = path.join(destination, parsed[0].filename);
    if (fs.existsSync(candidate)) return candidate;
  }
  const stem = packageFileStem(name).toLowerCase();
  for (const entry of fs.existsSync(destination) ? fs.readdirSync(destination) : []) {
    const lower = entry.toLowerCase();
    if (lower.startsWith(`${stem}-`) && lower.endsWith('.tgz')) return path.join(destination, entry);
  }
  return null;
}
