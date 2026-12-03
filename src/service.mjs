/**
 * Product service behind the DSH UI.
 *
 * It owns the two visible stores (`manual/` and `auto/`), the imported store,
 * the automatic schedule, settings persistence and the plugin inventory the
 * settings row renders. Lower-level modules only know file formats.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CODES,
  categoryDir,
  createRestorePoint,
  defaultRoot,
  estimateRestorePoint,
  importRestorePoint,
  inspectRestorePoint,
  listCategory,
  resolveRoot,
  rootIsDefaultable,
  selectSessions,
} from './point.mjs';
import { readProfilePlugins } from './plugins.mjs';
import { repairRestorePointGuides, resolveRepairTargets } from './guide-repair.mjs';
import { planRestore, restorePoint } from './restore.mjs';
import { normalizeRegistry } from './scan.mjs';
import { atomicWriteJson, ensureDir, readJson } from './util/fs.mjs';
import { profileDir, resolveDshHome } from './util/paths.mjs';
import { PLUGIN_VERSION } from './version.mjs';

export const DEFAULT_SETTINGS = Object.freeze({
  root: '',
  autoEnabled: false,
  autoTime: '22:00',
  keepManual: 2,
  keepAuto: 2,
  sessionScope: 'active',
  includeConfig: true,
  includePlugins: true,
  includeSessions: true,
  includePluginPackages: false,
  includeAttachments: true,
  profile: 'desktop',
});

function oneOf(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

function keepCount(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 && value <= 20 ? value : fallback;
}

/** Unknown keys are dropped; every value is range-checked. */
export function normalizeSettings(raw) {
  const value = raw !== null && typeof raw === 'object' ? raw : {};
  const time = typeof value.autoTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/u.test(value.autoTime)
    ? value.autoTime
    : DEFAULT_SETTINGS.autoTime;
  return {
    root: typeof value.root === 'string' ? value.root.trim() : DEFAULT_SETTINGS.root,
    autoEnabled: value.autoEnabled === true,
    autoTime: time,
    keepManual: keepCount(value.keepManual, DEFAULT_SETTINGS.keepManual),
    keepAuto: keepCount(value.keepAuto, DEFAULT_SETTINGS.keepAuto),
    sessionScope: oneOf(value.sessionScope, ['active', 'all', 'archived'], DEFAULT_SETTINGS.sessionScope),
    includeConfig: value.includeConfig !== false,
    includePlugins: value.includePlugins !== false,
    includeSessions: value.includeSessions !== false,
    includePluginPackages: value.includePluginPackages === true,
    includeAttachments: value.includeAttachments !== false,
    profile: typeof value.profile === 'string' && value.profile !== '' ? value.profile : DEFAULT_SETTINGS.profile,
  };
}

export function settingsFile(dshHome, profile = 'desktop') {
  return path.join(profileDir(dshHome, profile), '.timemachine', 'settings.json');
}

/** Settings live in the profile, never inside the restore-point root. */
export function readSettings(dshHome, profile = 'desktop') {
  const stored = readStoredSettings(dshHome, profile);
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

function readStoredSettings(dshHome, profile = 'desktop') {
  const file = settingsFile(dshHome, profile);
  const raw = readJson(file, null);
  if (raw === null || typeof raw !== 'object') return null;
  return normalizeSettings(raw);
}

export function writeSettings(dshHome, profile, patch) {
  const current = readSettings(dshHome, profile);
  const next = normalizeSettings({ ...current, ...patch, profile: current.profile });
  const file = settingsFile(dshHome, profile);
  ensureDir(path.dirname(file));
  atomicWriteJson(file, next);
  return next;
}

/**
 * Stored UI settings win over the plugin row config, except that an empty
 * stored root falls back to the configured root. This lets a user change a
 * value in the UI and still keep it after a host restart.
 */
function mergeSettings(rawConfig, dshHome) {
  const configured = normalizeSettings(rawConfig ?? {});
  const stored = readStoredSettings(dshHome, configured.profile);
  if (stored === null) return configured;
  const root = stored.root !== '' ? stored.root : (rawConfig?.root ?? '');
  return normalizeSettings({ ...configured, ...stored, root, profile: stored.profile });
}

/** Where a remembered root lives across restarts. */
function effectiveRoot(settings) {
  const fromSettings = typeof settings.root === 'string' ? settings.root.trim() : '';
  return resolveRoot(fromSettings);
}

function canWrite(root) {
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.timemachine-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function pluginInventory(dshHome, profile) {
  const info = readProfilePlugins({ dshHome, profile });
  if (!info.ok) return { ok: false, detail: info.detail, profile_dir: info.profile_dir, user: [], third_party: [] };
  let patchText = '';
  try { patchText = fs.readFileSync(path.join(profileDir(dshHome, profile), 'cordis.patch.yml'), 'utf8'); } catch { patchText = ''; }
  const user = info.all_plugins
    .filter((row) => row.kind === 'official' || row.kind === 'experimental' || row.kind === 'self')
    .map((row) => ({
      name: row.name,
      version: row.version,
      kind: row.kind,
      enabled: row.enabled,
      in_bundles: row.source === 'bundle',
      config_yaml: pluginSection(patchText, row.name),
    }));
  return {
    ok: true,
    profile_dir: info.profile_dir,
    patch_file: path.join(info.profile_dir, 'cordis.patch.yml'),
    user,
    third_party: info.plugins,
  };
}

/** The YAML block for one plugin name, shown read-only in the UI. */
export function pluginSection(text, name) {
  const lines = String(text ?? '').split(/\r?\n/u);
  const blocks = [];
  let current = null;
  for (const line of lines) {
    if (/^\s*-\s+id:/u.test(line)) {
      if (current !== null) blocks.push(current);
      current = [line];
    } else if (current !== null) {
      current.push(line);
    }
  }
  if (current !== null) blocks.push(current);
  for (const block of blocks) {
    if (block.some((line) => new RegExp(`^\\s*name:\\s*['"]?${escapeRegExp(name)}['"]?\\s*$`, 'u').test(line))) {
      return block.join('\n').trimEnd();
    }
  }
  return '';
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** Everything the settings row and the panel need in one call. */
export function getStatus(rawConfig, options = {}) {
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  const root = effectiveRoot(merged);
  const profile = merged.profile;
  const inventory = pluginInventory(dshHome, profile);
  const scan = estimateRestorePoint({ dshHome, profile, sessionScope: merged.sessionScope });
  const stores = {
    manual: root === '' ? [] : listCategory(root, 'manual'),
    auto: root === '' ? [] : listCategory(root, 'auto'),
    imported: root === '' ? [] : listCategory(root, 'imported'),
  };
  const registry = normalizeRegistry(readJson(path.join(dshHome, 'storages', 'workspace.json'), null));
  return {
    ok: true,
    version: PLUGIN_VERSION,
    platform: process.platform,
    platform_label: process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux',
    dsh_home: dshHome,
    profile,
    profile_ok: inventory.ok,
    profile_dir: inventory.profile_dir,
    root,
    root_default: defaultRoot(),
    root_is_default: root === defaultRoot(),
    root_chosen: root !== '',
    root_defaultable: rootIsDefaultable(),
    root_writable: root !== '' && canWrite(root),
    settings: merged,
    stores: {
      manual: { dir: root === '' ? null : categoryDir(root, 'manual'), points: stores.manual },
      auto: { dir: root === '' ? null : categoryDir(root, 'auto'), points: stores.auto },
      imported: { dir: root === '' ? null : categoryDir(root, 'imported'), points: stores.imported },
    },
    counts: {
      manual: stores.manual.length,
      auto: stores.auto.length,
      imported: stores.imported.length,
      sessions: scan.sessions,
      archived: scan.archived,
      plugins: inventory.third_party.length,
    },
    estimate: scan,
    plugins: {
      user: inventory.user,
      third_party: inventory.third_party,
    },
    workspaces: registry.workspaces.map((workspace) => ({
      id: workspace.id,
      title: workspace.title,
      path: workspace.path,
      sessions: workspace.sessionIds.length,
    })),
    last_auto: readLastAuto(dshHome, profile),
    advanced: { plugin_packages_supported: true },
  };
}

function readLastAuto(dshHome, profile) {
  const raw = readJson(path.join(profileDir(dshHome, profile), '.timemachine', 'last-auto.json'), null);
  return raw !== null && typeof raw === 'object' ? raw : null;
}

function writeLastAuto(dshHome, profile, value) {
  const file = path.join(profileDir(dshHome, profile), '.timemachine', 'last-auto.json');
  try {
    ensureDir(path.dirname(file));
    atomicWriteJson(file, value);
  } catch {
    // The point file itself is the artifact; a bookkeeping failure must not hide it.
  }
}

export function getEstimate(rawConfig, options = {}) {
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  return estimateRestorePoint({ dshHome, profile: merged.profile, sessionScope: merged.sessionScope });
}

function pointInput(merged, dshHome, kind, options) {
  return {
    dshHome,
    root: effectiveRoot(merged),
    kind,
    profile: merged.profile,
    sessionScope: merged.sessionScope,
    includeConfig: merged.includeConfig,
    includePlugins: merged.includePlugins,
    includeSessions: merged.includeSessions,
    includeAttachments: merged.includeAttachments,
    includePluginPackages: merged.includePluginPackages,
    keep: kind === 'auto' ? merged.keepAuto : merged.keepManual,
    runner: options.runner,
    onProgress: options.onProgress,
  };
}

/** One click from the settings row / panel. */
export async function createManual(rawConfig, options = {}) {
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  const root = effectiveRoot(merged);
  if (root === '') return { ok: false, reason_code: CODES.ROOT_REQUIRED, detail: '请先选择还原点保存文件夹' };
  return createRestorePoint(pointInput(merged, dshHome, 'manual', options));
}

export async function createAuto(rawConfig, options = {}) {
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  const root = effectiveRoot(merged);
  if (root === '') return { ok: false, reason_code: CODES.ROOT_REQUIRED, detail: '请先选择还原点保存文件夹' };
  const result = await createRestorePoint(pointInput(merged, dshHome, 'auto', options));
  const now = new Date().toISOString();
  writeLastAuto(dshHome, merged.profile, result.ok
    ? { at: now, file: result.file, bytes: result.bytes, ok: true }
    : { at: now, ok: false, error: result.detail ?? result.reason_code });
  return result;
}

/** Validate a point and return the restore plan without touching the live home. */
export function plan(rawConfig, body, options = {}) {
  const file = typeof body?.file === 'string' ? body.file.trim() : '';
  if (file === '') return { ok: false, reason_code: 'TIMEMACHINE_FILE_REQUIRED', detail: 'body.file is required' };
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  return planRestore({
    file,
    dshHome,
    profile: merged.profile,
    includeSessions: body?.includeSessions ?? merged.includeSessions,
    includeConfig: body?.includeConfig ?? merged.includeConfig,
    includePlugins: body?.includePlugins ?? merged.includePlugins,
    useSavedPackages: body?.useSavedPackages === true,
    pathMap: Array.isArray(body?.pathMap) ? body.pathMap : [],
    allowInvalidSessions: body?.allowInvalidSessions === true,
  });
}

/** Plan -> install plugins -> apply; caller must pass confirm. */
export async function restore(rawConfig, body, options = {}) {
  const file = typeof body?.file === 'string' ? body.file.trim() : '';
  if (file === '') return { ok: false, reason_code: 'TIMEMACHINE_FILE_REQUIRED', detail: 'body.file is required' };
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  return restorePoint({
    file,
    dshHome,
    profile: merged.profile,
    includeSessions: body?.includeSessions ?? merged.includeSessions,
    includeConfig: body?.includeConfig ?? merged.includeConfig,
    includePlugins: body?.includePlugins ?? merged.includePlugins,
    installPlugins: body?.installPlugins !== false,
    useSavedPackages: body?.useSavedPackages === true,
    pathMap: Array.isArray(body?.pathMap) ? body.pathMap : [],
    allowInvalidSessions: body?.allowInvalidSessions === true,
    runner: options.runner,
    pnpmFile: options.pnpmFile,
    onProgress: options.onProgress,
    workspaceRegistry: options.workspaceRegistry ?? options.getWorkspaceRegistry?.(),
  });
}

export function importPoint(rawConfig, body, options = {}) {
  const file = typeof body?.file === 'string' ? body.file.trim() : '';
  if (file === '') return { ok: false, reason_code: 'TIMEMACHINE_FILE_REQUIRED', detail: 'body.file is required' };
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  const root = effectiveRoot(merged);
  if (root === '') return { ok: false, reason_code: CODES.ROOT_REQUIRED, detail: '请先选择还原点保存文件夹' };
  return importRestorePoint({ root, file });
}

/** Persist settings and return the fresh status so both UI surfaces agree. */
export function saveSettings(rawConfig, patch, options = {}) {
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const base = mergeSettings(rawConfig, dshHome);
  const current = readSettings(dshHome, base.profile);
  const next = writeSettings(dshHome, base.profile, {
    ...current,
    ...patch,
    root: patch?.root ?? (current.root !== '' ? current.root : base.root),
  });
  return { ok: true, settings: next, status: getStatus({ ...(rawConfig ?? {}), profile: base.profile }, { dshHome }) };
}

export function pickerUnavailable(what) {
  return {
    ok: false,
    reason_code: 'TIMEMACHINE_PICKER_IN_CLIENT',
    detail: `${what} picker 在客户端弹窗（Electron 主进程不向插件开放目录对话框）`,
  };
}

/**
 * Repair the RESTORE-GUIDE files inside every healthy restore point under the
 * configured root. An explicit `body.file` limits the repair to one archive.
 */
export function repairGuides(rawConfig, body = {}, options = {}) {
  const dshHome = resolveDshHome(options.dshHome ?? rawConfig?.dshHome);
  const merged = mergeSettings(rawConfig, dshHome);
  const root = effectiveRoot(merged);
  if (root === '') return { ok: false, reason_code: CODES.ROOT_REQUIRED, detail: '请先选择还原点保存文件夹' };
  const targets = resolveRepairTargets(root, body?.file);
  if (!targets.ok) return targets;
  if (targets.files.length === 0) {
    return {
      ok: true,
      points: [],
      checked_points: 0,
      repaired_points: 0,
      unchanged_points: 0,
      failed_points: 0,
      guides_repaired: 0,
      detail: '没有可修复的还原点',
    };
  }
  const points = targets.files.map((file) => {
    try {
      return repairRestorePointGuides(file);
    } catch (error) {
      return {
        ok: false,
        file,
        reason_code: 'TIMEMACHINE_REPAIR_FAILED',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  });
  const repaired = points.filter((row) => row.ok === true && row.changed === true).length;
  const unchanged = points.filter((row) => row.ok === true && row.changed !== true).length;
  const failed = points.filter((row) => row.ok !== true).length;
  const guides = points.reduce((sum, row) => sum + (row.ok === true ? (row.guides_repaired ?? 0) : 0), 0);
  const sessions = points.reduce((sum, row) => sum + (row.ok === true ? (row.sessions ?? 0) : 0), 0);
  const detail = failed === points.length
    ? `检查 ${points.length} 个还原点，全部失败`
    : `检查 ${points.length} 个还原点：修复 ${repaired} 个（${guides} 份会话引导），无需修改 ${unchanged} 个${failed > 0 ? `，失败 ${failed} 个` : ''}`;
  if (failed === points.length) {
    return {
      ok: false,
      reason_code: 'TIMEMACHINE_REPAIR_FAILED',
      detail,
      points,
      checked_points: points.length,
      repaired_points: repaired,
      unchanged_points: unchanged,
      failed_points: failed,
      guides_repaired: guides,
      sessions,
    };
  }
  return {
    ok: true,
    partial: failed > 0,
    detail,
    points,
    checked_points: points.length,
    repaired_points: repaired,
    unchanged_points: unchanged,
    failed_points: failed,
    guides_repaired: guides,
    sessions,
  };
}

/** List one point's contents for the detail drawer. */
export function inspectPoint(rawConfig, body, options = {}) {  const file = typeof body?.file === 'string' ? body.file.trim() : '';
  if (file === '') return { ok: false, reason_code: 'TIMEMACHINE_FILE_REQUIRED', detail: 'body.file is required' };
  const row = inspectRestorePoint(file);
  if (!row.ok) return row;
  const names = new Set((row.manifest.files ?? []).filter((item) => item.kind === 'session').map((item) => item.session_id));
  return {
    ok: true,
    file: row.file,
    bytes: row.bytes,
    sha256: row.sha256,
    point: row.point,
    counts: row.counts,
    sessions: (row.point.sessions ?? []).filter((session) => names.has(session.session_id)),
    workspaces: row.point.workspaces ?? [],
    plugins: row.point.plugins ?? [],
    user_plugins: row.point.all_plugins ?? [],
    has_plugin_packages: Object.keys(row.point.plugin_package_files ?? {}).length > 0,
    tree: row.tree,
  };
}

export function selectForScope(sessions, scope) {
  return selectSessions(sessions, scope);
}

/**
 * Local-time scheduler. Fires once per matching minute, records the slot so a
 * restart inside the same minute does not create duplicates, and unrefs the
 * timer so it never keeps the host process alive.
 */
export function startAutoScheduler(input) {
  let timer = null;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    let delay = 30_000;
    try {
      const dshHome = resolveDshHome(input.dshHome);
      const merged = mergeSettings(input.getConfig?.() ?? {}, dshHome);
      if (merged.autoEnabled && effectiveRoot(merged) !== '') {
        const now = new Date();
        const hhmm = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
        const slot = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${hhmm}`;
        const marker = path.join(profileDir(dshHome, merged.profile), '.timemachine', 'auto-slot.txt');
        let last = '';
        try { last = fs.readFileSync(marker, 'utf8').trim(); } catch { last = ''; }
        if (hhmm === merged.autoTime && last !== slot) {
          ensureDir(path.dirname(marker));
          fs.writeFileSync(marker, slot, 'utf8');
          await input.onRun(merged);
          delay = 30_000;
        }
      }
    } catch (error) {
      input.onError?.(error);
    } finally {
      if (!stopped) {
        timer = setTimeout(tick, delay);
        timer.unref?.();
      }
    }
  };
  timer = setTimeout(tick, 2_000);
  timer.unref?.();
  return () => {
    stopped = true;
    if (timer !== null) clearTimeout(timer);
  };
}

export { os };
