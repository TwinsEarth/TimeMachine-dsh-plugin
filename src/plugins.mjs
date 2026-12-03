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
 * @param {{
 *   profileDir: string, plugins: Array<{name: string, version?: string|null}>,
 *   packages?: Record<string,string>, runner?: typeof runProcess,
 *   timeout_ms?: number, pnpmFile?: string|null, onProgress?: (event: object) => void,
 * }} input
 */
export async function reinstallPlugins(input) {
  const runner = input.runner ?? runProcess;
  const packages = input.packages ?? {};
  const installed = [];
  const failed = [];
  const skipped = [];
  const plugins = Array.isArray(input.plugins) ? input.plugins : [];
  if (plugins.length === 0) return { ok: true, manager: 'none', installed, failed, skipped };
  if (!fs.existsSync(input.profileDir)) {
    return { ok: false, reason_code: 'RESTORE_PROFILE_NOT_FOUND', detail: input.profileDir, manager: 'none', installed, failed, skipped };
  }
  const pnpmFile = input.pnpmFile === undefined ? resolvePnpm() : input.pnpmFile;
  const manager = pnpmFile !== null && pnpmFile !== undefined ? 'pnpm' : 'npm';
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
    const args = manager === 'pnpm'
      ? ['--dir', input.profileDir, 'add', spec, '--reporter=append-only', '--prefer-online']
      : ['install', '--no-save', '--package-lock=false', '--omit=dev', '--prefer-online', spec];
    const command = manager === 'pnpm' ? process.execPath : npmCommand();
    const argv = manager === 'pnpm' ? [pnpmFile, ...args] : args;
    input.onProgress?.({ phase: 'install', name, spec, manager });
    const result = await runner(command, argv, {
      cwd: input.profileDir,
      timeout_ms: input.timeout_ms ?? 240_000,
    });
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
      return {
        ok: false,
        reason_code: 'RESTORE_PLUGIN_INSTALL_FAILED',
        detail: `${name}: ${manager} exited ${String(result.code)}${result.timed_out === true ? ' (timeout)' : ''}`,
        manager,
        installed,
        failed,
        skipped,
      };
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
  return { ok: true, manager, installed, failed, skipped };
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
