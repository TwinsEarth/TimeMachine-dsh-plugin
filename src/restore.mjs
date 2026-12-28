/**
 * Restore planning and application.
 *
 * Planning is read-only and returns every destination path, workspace mapping,
 * overwrite and warning the UI needs. Applying writes a pre-restore copy first,
 * then verifies each session header and the merged registry; a failed
 * verification rolls the touched files back.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readArchive, readRestorePoint } from './point.mjs';
import { mergeRegistry, registryDocument, registrySummary } from './registry.mjs';
import { inspectSessionBuffer, isV4Header, remapSessionCwd } from './session-log.mjs';
import { normalizeRegistry } from './scan.mjs';
import { filterProfilePatch, mergeWorkspaceReleaseExcludes, reinstallPlugins, sanitizeProfilePackage, SELF_PLUGIN } from './plugins.mjs';
import { atomicWriteFile, atomicWriteJson, copyFileDurable, ensureDir, isInside, readJson, safeSegment, sha256, stamp } from './util/fs.mjs';
import { encodeSegment, missingDriveForPath, projectKey, profileDir, resolveDshHome, sessionDir } from './util/paths.mjs';

export const RESTORE_CODES = Object.freeze({
  SESSION_INVALID: 'TIMEMACHINE_SESSION_INVALID',
  SESSION_MISSING: 'TIMEMACHINE_SESSION_MISSING',
  PATH_INVALID: 'TIMEMACHINE_PATH_INVALID',
  PATH_DRIVE_MISSING: 'TIMEMACHINE_PATH_DRIVE_MISSING',
  VERIFY_FAILED: 'TIMEMACHINE_VERIFY_FAILED',
  APPLY_FAILED: 'TIMEMACHINE_APPLY_FAILED',
  PLUGIN_INSTALL_FAILED: 'TIMEMACHINE_PLUGIN_INSTALL_FAILED',
  PLUGIN_PACKAGE_INVALID: 'TIMEMACHINE_PLUGIN_PACKAGE_INVALID',
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeSourcePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/\/+$/u, '').toLowerCase();
}

function winBasename(value) {
  const parts = String(value ?? '').split(/[\\/]/u).filter((part) => part !== '');
  return parts.at(-1) ?? '';
}

function pathKeyForTarget(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isAbsoluteForPlatform(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (path.isAbsolute(value)) return true;
  return /^[A-Za-z]:[\\/]/u.test(value);
}

function mapPath(input, sourcePath, title) {
  const source = typeof sourcePath === 'string' ? sourcePath : '';
  for (const row of input.pathMap ?? []) {
    if (!isObject(row)) continue;
    if (normalizeSourcePath(row.from) === normalizeSourcePath(source) && typeof row.to === 'string' && row.to.trim() !== '') {
      return { path: path.resolve(row.to.trim()), source: 'request' };
    }
  }
  if (source !== '' && isAbsoluteForPlatform(source)) return { path: path.resolve(source), source: 'same' };
  const fallback = path.join(os.homedir(), 'DSH-Restored', safeSegment(title || winBasename(source) || 'workspace', 'workspace'));
  return { path: fallback, source: 'default' };
}

function sourceRegistryFrom(archive, point) {
  const raw = archive.map.get('registry/workspace.json');
  if (raw !== undefined) {
    try { return normalizeRegistry(JSON.parse(raw.toString('utf8'))); } catch { /* fall through */ }
  }
  return normalizeRegistry({
    global: { defaultWorkspaceId: null, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: { workspaces: Object.fromEntries((point.workspaces ?? []).map((row) => [row.id, row])) },
  });
}

/**
 * Build a restore plan without writing anything.
 * @param {{
 *   file: string, dshHome?: string, profile?: string,
 *   pathMap?: Array<{from: string, to: string}>,
 *   includeSessions?: boolean, includeConfig?: boolean,
 *   includePlugins?: boolean, allowInvalidSessions?: boolean,
 * }} input
 */
export function planRestore(input) {
  const dshHome = resolveDshHome(input.dshHome);
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const archive = readArchive(input.file);
  if (!archive.ok) return archive;
  const point = archive.point;
  const includeSessions = input.includeSessions !== false && point.options?.include_sessions !== false;
  const includeConfig = input.includeConfig !== false && point.options?.include_config !== false;
  const includePlugins = input.includePlugins !== false && point.options?.include_plugins !== false;
  const allowInvalid = input.allowInvalidSessions === true;
  const sourceRegistry = sourceRegistryFrom(archive, point);
  const targetRegistryFile = path.join(dshHome, 'storages', 'workspace.json');
  const targetRegistryRaw = readJson(targetRegistryFile, null);
  const targetRegistry = normalizeRegistry(targetRegistryRaw);
  const targetDocument = registryDocument(targetRegistryRaw);

  const warnings = [];
  const pathIssues = [];
  if (point.source_platform !== undefined && point.source_platform !== process.platform) {
    warnings.push(`还原点来自 ${point.source_platform}，本机是 ${process.platform}；工作区路径必须重新映射。`);
  }
  const sessions = [];
  const invalid = [];
  const workspacesBySource = new Map();
  const seenSessionIds = new Set();
  const sessionRows = includeSessions
    ? (archive.manifest.files ?? []).filter((row) => row.kind === 'session')
    : [];

  for (const row of sessionRows) {
    const buffer = archive.map.get(row.rel);
    if (buffer === undefined) {
      invalid.push({ session_id: row.session_id ?? null, rel: row.rel, error: 'session entry is missing from the archive' });
      continue;
    }
    const inspected = inspectSessionBuffer(buffer);
    if (!inspected.ok || !isV4Header(inspected.header ?? null)) {
      invalid.push({ session_id: row.session_id ?? null, rel: row.rel, error: inspected.reason ?? 'session header is not v4' });
      continue;
    }
    const header = inspected.header;
    const sessionId = header.id;
    if (seenSessionIds.has(sessionId)) {
      invalid.push({ session_id: sessionId, rel: row.rel, error: 'duplicate session id in the restore point' });
      continue;
    }
    seenSessionIds.add(sessionId);
    const sourceCwd = header.cwd;
    const pointSession = (point.sessions ?? []).find((session) => session.session_id === sessionId) ?? null;
    const registryWorkspace = sourceRegistry.workspaces.find((workspace) => workspace.sessionIds.includes(sessionId)) ?? null;
    const sourceWorkspaceId = registryWorkspace?.id ?? pointSession?.workspace_id ?? null;
    const sourcePath = registryWorkspace?.path ?? pointSession?.workspace_path ?? sourceCwd;
    const sourceTitle = registryWorkspace?.title ?? pointSession?.workspace_title ?? winBasename(sourcePath) ?? 'workspace';
    const key = sourceWorkspaceId ?? `path:${normalizeSourcePath(sourcePath)}`;
    let workspace = workspacesBySource.get(key);
    if (workspace === undefined) {
      const mapped = mapPath(input, sourcePath, sourceTitle);
      workspace = {
        key,
        source_id: sourceWorkspaceId,
        source_path: sourcePath,
        source_title: sourceTitle,
        target_path: mapped.path,
        mapped_by: mapped.source,
        session_ids: [],
      };
      workspacesBySource.set(key, workspace);
    }
    workspace.session_ids.push(sessionId);
    sessions.push({
      session_id: sessionId,
      entry: row.rel,
      source_cwd: sourceCwd,
      source_workspace_id: sourceWorkspaceId,
      workspace_key: key,
      target_cwd: workspace.target_path,
      bytes: buffer.length,
      sha256: row.sha256 ?? sha256(buffer),
      archived: pointSession?.archived === true,
      pinned: pointSession?.pinned === true,
      frame_count: inspected.frame_count,
      torn_tail: inspected.torn_tail === true,
      buffer,
    });
  }

  if (invalid.length > 0 && !allowInvalid) {
    return {
      ok: false,
      reason_code: RESTORE_CODES.SESSION_INVALID,
      detail: `${invalid.length} session(s) cannot be restored: ${invalid.map((row) => `${row.session_id ?? row.rel}: ${row.error}`).join('; ')}`,
      invalid_sessions: invalid,
    };
  }
  if (includeSessions && sessions.length === 0) {
    return { ok: false, reason_code: RESTORE_CODES.SESSION_MISSING, detail: 'the point contains no valid session selected for restore' };
  }

  const workspacePlan = [];
  const usedTargetIds = new Set(Object.keys(targetDocument.tables.workspaces));
  // Reuse a live workspace with the same directory. Version 3 documents keep the
  // directory in `tables.environments`, so match through the normalized rows.
  const existingIdByPath = new Map();
  for (const workspace of targetRegistry.workspaces) {
    if (typeof workspace.path === 'string' && workspace.path !== '') {
      existingIdByPath.set(pathKeyForTarget(workspace.path), workspace.id);
    }
  }
  for (const workspace of workspacesBySource.values()) {
    if (!isAbsoluteForPlatform(workspace.target_path)) {
      return { ok: false, reason_code: RESTORE_CODES.PATH_INVALID, detail: `${workspace.source_path}: mapped path ${workspace.target_path} is not absolute` };
    }
    const existingId = existingIdByPath.get(pathKeyForTarget(workspace.target_path)) ?? null;
    const sourceId = workspace.source_id;
    const canReuseSource = typeof sourceId === 'string' && sourceId !== '' && !usedTargetIds.has(sourceId);
    const targetId = existingId ?? (canReuseSource ? sourceId : randomUUID());
    usedTargetIds.add(targetId);
    const existing = targetDocument.tables.workspaces[targetId];
    const targetPathExists = fs.existsSync(workspace.target_path);
    if (!targetPathExists) warnings.push(`工作区目录不存在，将按映射路径创建：${workspace.target_path}`);
    const missingDrive = missingDriveForPath(workspace.target_path);
    if (missingDrive !== null) {
      const message = `本机没有 ${missingDrive} 盘，无法还原工作区“${workspace.source_title}”到 ${workspace.target_path}；请修改工作区文件夹。`;
      pathIssues.push({
        code: RESTORE_CODES.PATH_DRIVE_MISSING,
        drive: missingDrive,
        source_path: workspace.source_path,
        target_path: workspace.target_path,
        message,
      });
      warnings.push(message);
    }
    workspacePlan.push({
      source_id: workspace.source_id,
      source_path: workspace.source_path,
      source_title: workspace.source_title,
      target_id: targetId,
      target_path: workspace.target_path,
      title: existing?.title ?? workspace.source_title,
      session_ids: workspace.session_ids,
      exists: targetPathExists,
      is_new: existing === undefined,
      mapped_by: workspace.mapped_by,
    });
  }
  const workspaceById = new Map(workspacePlan.map((row) => [row.source_id ?? `path:${normalizeSourcePath(row.source_path)}`, row]));
  for (const session of sessions) {
    const workspace = workspacesBySource.get(session.workspace_key);
    const target = workspaceById.get(workspace.source_id ?? `path:${normalizeSourcePath(workspace.source_path)}`);
    session.target_workspace_id = target?.target_id ?? null;
    session.action = fs.existsSync(path.join(sessionDir(dshHome, session.target_cwd, session.session_id), 'session.v4.jsonl.zstd')) ? 'overwrite' : 'create';
    session.target_rel = path.relative(dshHome, path.join(sessionDir(dshHome, session.target_cwd, session.session_id), 'session.v4.jsonl.zstd')).replaceAll('\\', '/');
    if (session.torn_tail) warnings.push(`会话 ${session.session_id} 末尾有不完整帧（崩溃残留），已按完整帧还原。`);
  }

  const attachments = [];
  const attachmentMap = new Map();
  if (includeSessions) {
    for (const row of archive.manifest.files ?? []) {
      if (row.kind !== 'attachment') continue;
      const data = archive.map.get(row.rel);
      if (data === undefined) continue;
      attachments.push({ rel: row.rel, target_rel: row.rel, size: data.length, sha256: row.sha256 ?? sha256(data) });
      attachmentMap.set(row.rel, data);
    }
  }

  const configFiles = [];
  const stateFiles = [];
  if (includeConfig) {
    for (const row of archive.manifest.files ?? []) {
      if (row.kind !== 'config' && row.kind !== 'state') continue;
      const data = archive.map.get(row.rel);
      if (data === undefined) continue;
      let targetRel = row.rel;
      const prefix = `profiles/${point.profile}/`;
      if (targetRel.startsWith(prefix)) targetRel = `profiles/${profile}/${targetRel.slice(prefix.length)}`;
      const item = {
        rel: row.rel,
        target_rel: targetRel,
        kind: row.kind,
        size: data.length,
        sha256: row.sha256 ?? sha256(data),
        buffer: data,
      };
      if (row.kind === 'config') configFiles.push(item);
      else stateFiles.push(item);
    }
  }

  const registrySessions = sessions.map((session) => ({
    session_id: session.session_id,
    archived: session.archived,
    pinned: session.pinned,
  }));
  const merged = mergeRegistry({
    target: targetDocument,
    workspaces: workspacePlan.map((workspace) => ({
      target_id: workspace.target_id,
      target_path: workspace.target_path,
      title: workspace.title,
      session_ids: workspace.session_ids,
      created_at: null,
    })),
    sessions: registrySessions,
  });

  const plugins = includePlugins
    ? (point.plugins ?? []).filter((plugin) => plugin?.name !== SELF_PLUGIN)
    : [];
  const pluginPackages = input.useSavedPackages === true ? (point.plugin_package_files ?? {}) : {};
  for (const [name, rel] of Object.entries(pluginPackages)) {
    if (!archive.map.has(rel)) return { ok: false, reason_code: RESTORE_CODES.PLUGIN_PACKAGE_INVALID, detail: `${name}: ${rel} is missing` };
  }
  if (includeConfig && !includePlugins && plugins.length === 0 && (point.plugins ?? []).length > 0) {
    warnings.push('本还原点包含第三方插件清单，但本次未勾选“安装第三方插件”；配置中只保留本机已安装的插件条目。');
  }
  const overwrites = sessions.filter((session) => session.action === 'overwrite').length;
  if (overwrites > 0) warnings.push(`${overwrites} 个同名会话已存在，会被本还原点覆盖；覆盖前会写入 .timemachine-backups。`);

  const result = {
    ok: true,
    file: archive.file,
    bytes: archive.bytes,
    sha256: archive.sha256,
    point,
    counts: archive.manifest.counts ?? point.counts,
    platform: process.platform,
    source_platform: point.source_platform ?? null,
    cross_platform: point.source_platform !== undefined && point.source_platform !== process.platform,
    include_sessions: includeSessions,
    include_config: includeConfig,
    include_plugins: includePlugins,
    sessions: sessions.map(({ buffer, ...row }) => row),
    invalid_sessions: invalid,
    attachments,
    config_files: configFiles.map(({ buffer, ...row }) => row),
    state_files: stateFiles.map(({ buffer, ...row }) => row),
    registry: {
      target_file: targetRegistryFile,
      source: registrySummary(targetRegistryRaw),
      merged: registrySummary(merged.document),
      document: merged.document,
      added_workspaces: merged.added_workspaces,
      added_sessions: merged.added_sessions,
    },
    workspaces: workspacePlan,
    path_issues: pathIssues,
    plugins,
    plugin_packages: pluginPackages,
    will: {
      sessions: sessions.length,
      attachments: attachments.length,
      config_files: configFiles.length,
      state_files: stateFiles.length,
      registry: true,
      plugins: plugins.length,
      restart_required: true,
    },
    warnings,
  };
  // Buffers are needed by applyRestore but must never be serialized into the
  // plan HTTP response.
  Object.defineProperty(result, 'session_buffers', { value: sessions, enumerable: false });
  Object.defineProperty(result, 'attachment_map', { value: attachmentMap, enumerable: false });
  Object.defineProperty(result, 'config_buffers', { value: configFiles, enumerable: false });
  Object.defineProperty(result, 'state_buffers', { value: stateFiles, enumerable: false });
  Object.defineProperty(result, 'archive_map', { value: archive.map, enumerable: false });
  return result;
}

function backupDirFor(dshHome) {
  const dir = path.join(dshHome, '.timemachine-backups', `${stamp()}-${randomUUID().slice(0, 8)}`);
  ensureDir(dir);
  return dir;
}

function backupExisting(target, rel, backupDir) {
  if (!fs.existsSync(target)) return null;
  const safeRel = rel.split('/').filter((part) => part !== '' && part !== '.' && part !== '..').join(path.sep);
  if (safeRel === '') return null;
  const copy = path.join(backupDir, 'files', safeRel);
  ensureDir(path.dirname(copy));
  if (fs.statSync(target).isDirectory()) {
    fs.cpSync(target, copy, { recursive: true, force: true });
  } else {
    copyFileDurable(target, copy);
  }
  return copy;
}

/**
 * Apply a plan. `configOverrides` maps a target_rel to the exact bytes to write
 * (used for package.json after the installer updated dependency versions).
 *
 * `skipRegistry` is used when the caller can register the workspaces through
 * the live DSH `workspaceRegistry` service. Writing `storages/workspace.json`
 * under a running host would race its in-memory domain, so the live path
 * leaves that file to the service.
 *
 * @param {ReturnType<typeof planRestore>} plan
 * @param {{configOverrides?: Record<string, Buffer>, backupDir?: string, skipRegistry?: boolean}} [options]
 */
export function applyRestore(plan, options = {}) {
  if (!plan?.ok) return plan;
  if (Array.isArray(plan.path_issues) && plan.path_issues.length > 0) {
    return {
      ok: false,
      reason_code: RESTORE_CODES.PATH_DRIVE_MISSING,
      detail: plan.path_issues.map((row) => row.message).join('；'),
      path_issues: plan.path_issues,
    };
  }
  // plan carries absolute targets; resolve the live home from the registry file.
  const home = path.dirname(path.dirname(plan.registry.target_file));
  const backupDir = options.backupDir ?? backupDirFor(home);
  const created = [];
  const createdDirs = [];
  const backedUp = [];
  const overrides = options.configOverrides ?? {};

  const write = (target, data, mode = 0o600) => {
    ensureDir(path.dirname(target));
    const existed = fs.existsSync(target);
    if (existed) {
      const rel = path.relative(home, target).replaceAll('\\', '/');
      const copy = backupExisting(target, rel, backupDir);
      if (copy !== null) backedUp.push({ target, copy });
    } else {
      created.push(target);
    }
    atomicWriteFile(target, data, mode);
  };

  try {
    if (plan.include_sessions) {
      for (const session of plan.session_buffers ?? []) {
        const target = path.join(dshHomeForPlan(plan), session.target_rel);
        let buffer = session.buffer;
        if (pathKeyForTarget(session.source_cwd) !== pathKeyForTarget(session.target_cwd)) {
          const remapped = remapSessionCwd(buffer, session.target_cwd);
          buffer = remapped.buffer;
        }
        write(target, buffer);
      }
      for (const attachment of plan.attachments ?? []) {
        const data = plan.attachment_map?.get?.(attachment.rel) ?? null;
        if (data === null) continue;
        write(path.join(home, attachment.target_rel), data);
      }
      for (const workspace of plan.workspaces ?? []) {
        if (workspace.exists === true) continue;
        try {
          fs.mkdirSync(workspace.target_path, { recursive: true });
          createdDirs.push(workspace.target_path);
        } catch {
          // A missing workspace folder is not fatal: DSH may create it on first open.
        }
      }
    }
    if (plan.include_config) {
      for (const item of [...(plan.config_buffers ?? []), ...(plan.state_buffers ?? [])]) {
        const data = overrides[item.target_rel] ?? item.buffer;
        write(path.join(home, item.target_rel), data);
      }
    }
    if (options.skipRegistry !== true) {
      const registryTarget = plan.registry.target_file;
      write(registryTarget, Buffer.from(`${JSON.stringify(plan.registry.document, null, 2)}\n`, 'utf8'));
    }

    // Verification: every restored session must be readable and carry the expected id/cwd.
    const verifyErrors = [];
    if (plan.include_sessions) {
      for (const session of plan.sessions ?? []) {
        const file = path.join(home, session.target_rel);
        try {
          const buffer = fs.readFileSync(file);
          const inspected = inspectSessionBuffer(buffer);
          if (!inspected.ok) verifyErrors.push(`${session.session_id}: ${inspected.reason}`);
          else if (inspected.header?.id !== session.session_id) verifyErrors.push(`${session.session_id}: header id ${inspected.header?.id}`);
          else if (pathKeyForTarget(inspected.header?.cwd ?? '') !== pathKeyForTarget(session.target_cwd)) verifyErrors.push(`${session.session_id}: header cwd ${inspected.header?.cwd}`);
        } catch (error) {
          verifyErrors.push(`${session.session_id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    if (options.skipRegistry !== true) {
      const registryTarget = plan.registry.target_file;
      const registry = readJson(registryTarget, null);
      if (!isObject(registry)) verifyErrors.push('workspace.json is not a JSON object after restore');
      else {
        const rows = registry?.tables?.workspaces ?? {};
        const environments = isObject(registry?.tables?.environments) ? registry.tables.environments : {};
        const usesEnvironments = Number(registry?.unit?.version) === 3;
        for (const workspace of plan.workspaces ?? []) {
          const row = rows[workspace.target_id];
          if (!isObject(row)) verifyErrors.push(`workspace ${workspace.target_id} is missing`);
          else {
            for (const id of workspace.session_ids) {
              if (!Array.isArray(row.sessionIds) || !row.sessionIds.includes(id)) verifyErrors.push(`workspace ${workspace.target_id} is missing session ${id}`);
            }
            if (usesEnvironments) {
              const environmentId = typeof row.defaultEnvironmentId === 'string' ? row.defaultEnvironmentId : '';
              const environment = isObject(environments[environmentId]) ? environments[environmentId] : null;
              const mainDirectory = Array.isArray(environment?.resources) ? environment.resources[0] : null;
              if (environment === null) verifyErrors.push(`workspace ${workspace.target_id} names missing environment ${environmentId}`);
              else if (!isObject(mainDirectory) || mainDirectory.kind !== 'dir' || pathKeyForTarget(mainDirectory.path ?? '') !== pathKeyForTarget(workspace.target_path)) {
                verifyErrors.push(`workspace ${workspace.target_id} main directory does not match ${workspace.target_path}`);
              }
            }
          }
        }
        for (const session of plan.sessions ?? []) {
          const found = Object.values(rows).some((row) => Array.isArray(row?.sessionIds) && row.sessionIds.includes(session.session_id));
          if (!found) verifyErrors.push(`session ${session.session_id} is not registered in any workspace`);
        }
      }
    }
    if (verifyErrors.length > 0) {
      const rollback = rollbackRestore(backupDir, created, backedUp, createdDirs);
      return {
        ok: false,
        reason_code: RESTORE_CODES.VERIFY_FAILED,
        detail: verifyErrors.slice(0, 12).join('; '),
        rollback,
        pre_restore_dir: backupDir,
      };
    }
    return {
      ok: true,
      pre_restore_dir: backupDir,
      restored: {
        sessions: plan.will?.sessions ?? 0,
        attachments: plan.will?.attachments ?? 0,
        config_files: plan.will?.config_files ?? 0,
        state_files: plan.will?.state_files ?? 0,
        registry: options.skipRegistry !== true,
      },
      workspaces: plan.workspaces,
      reload_required: true,
    };
  } catch (error) {
    const rollback = rollbackRestore(backupDir, created, backedUp, createdDirs);
    return {
      ok: false,
      reason_code: RESTORE_CODES.APPLY_FAILED,
      detail: error instanceof Error ? error.message : String(error),
      rollback,
      pre_restore_dir: backupDir,
    };
  }
}

function dshHomeForPlan(plan) {
  return path.dirname(path.dirname(plan.registry.target_file));
}

function rollbackRestore(backupDir, created, backedUp, createdDirs = []) {
  const removed = [];
  const restored = [];
  const failed = [];
  for (const target of [...created].reverse()) {
    try { fs.rmSync(target, { recursive: true, force: true }); removed.push(target); } catch (error) { failed.push({ target, error: String(error) }); }
  }
  for (const dir of [...createdDirs].reverse()) {
    try { fs.rmdirSync(dir); removed.push(dir); } catch { /* not empty or already gone */ }
  }
  for (const row of [...backedUp].reverse()) {
    try {
      ensureDir(path.dirname(row.target));
      fs.cpSync(row.copy, row.target, { recursive: true, force: true });
      restored.push(row.target);
    } catch (error) {
      failed.push({ target: row.target, error: String(error) });
    }
  }
  return { dir: backupDir, removed, restored, failed };
}

/** Extract saved plugin tarballs from the point into a temp folder for the installer. */
export function extractPluginPackages(plan, destination) {
  const packages = {};
  ensureDir(destination);
  for (const [name, rel] of Object.entries(plan.plugin_packages ?? {})) {
    const data = plan.archive_map?.get?.(rel);
    if (data === undefined) throw new Error(`${name}: ${rel} is missing`);
    const target = path.join(destination, path.basename(rel));
    atomicWriteFile(target, data, 0o600);
    packages[name] = target;
  }
  return packages;
}

/**
 * Register restored workspaces and sessions through the running DSH
 * `workspaceRegistry` service. This is what makes a one-click restore visible
 * without restarting the client: the service writes through its live storage
 * domain, whose changes the Workspace follow stream publishes to the client.
 *
 * Returns the real workspace ids (the plan's ids are only a file-level
 * preview) and the first restored session for the client to open.
 *
 * @param {object} workspaceRegistry live `workspaceRegistry` service
 * @param {ReturnType<typeof planRestore>} plan
 */
export async function registerRestoredWorkspaces(workspaceRegistry, plan) {
  if (workspaceRegistry === undefined || workspaceRegistry === null) {
    return { ok: false, reason_code: 'TIMEMACHINE_REGISTRY_UNAVAILABLE', detail: 'DSH workspaceRegistry service is unavailable' };
  }
  if (typeof workspaceRegistry.resolveByPath !== 'function' || typeof workspaceRegistry.create !== 'function') {
    return { ok: false, reason_code: 'TIMEMACHINE_REGISTRY_UNAVAILABLE', detail: 'DSH workspaceRegistry service lacks resolveByPath/create' };
  }

  const createdWorkspaces = [];
  const attached = [];
  const workspaces = [];
  try {
    for (const workspace of plan.workspaces ?? []) {
      try {
        fs.mkdirSync(workspace.target_path, { recursive: true });
      } catch {
        // create() below reports a precise error when the directory is unusable.
      }
      let live = await workspaceRegistry.resolveByPath(workspace.target_path);
      if (live === undefined || live === null) {
        live = await workspaceRegistry.create(workspace.target_path, workspace.title);
        createdWorkspaces.push(live.id);
      }
      const known = new Set(Array.isArray(live.sessionIds) ? live.sessionIds : []);
      for (const sessionId of workspace.session_ids ?? []) {
        if (known.has(sessionId)) continue;
        await live.attachSession(sessionId);
        attached.push({ workspace: live, sessionId });
        known.add(sessionId);
      }
      workspaces.push({
        ...workspace,
        target_id: live.id,
        live: true,
      });
    }

    // Archive/pin flags are part of the registry. Apply them after every
    // session is attached so a failure cannot leave a half-accounted session.
    for (const session of plan.sessions ?? []) {
      if (session.archived === true && typeof workspaceRegistry.archiveSession === 'function') {
        await workspaceRegistry.archiveSession(session.session_id, { stopActivity: true });
      }
      if (session.pinned === true && session.archived !== true && typeof workspaceRegistry.pinSession === 'function') {
        await workspaceRegistry.pinSession(session.session_id);
      }
    }

    // Verify against the live service, not the plan document.
    const listed = typeof workspaceRegistry.list === 'function' ? workspaceRegistry.list() : [];
    for (const workspace of workspaces) {
      const live = listed.find((row) => row.id === workspace.target_id);
      if (live === undefined) throw new Error(`workspace ${workspace.target_id} is missing from the live registry`);
      for (const sessionId of workspace.session_ids ?? []) {
        if (!Array.isArray(live.sessionIds) || !live.sessionIds.includes(sessionId)) {
          throw new Error(`workspace ${workspace.target_id} is missing session ${sessionId}`);
        }
      }
    }

    const first = (plan.sessions ?? [])[0] ?? null;
    return {
      ok: true,
      workspaces,
      first_session_id: first?.session_id ?? null,
      first_workspace_id: workspaces[0]?.target_id ?? null,
      display: first === null ? null : {
        action: 'open_session',
        session_id: first.session_id,
        workspace_id: workspaces.find((row) => row.session_ids.includes(first.session_id))?.target_id ?? workspaces[0]?.target_id ?? null,
      },
    };
  } catch (error) {
    // Best-effort compensation: detach sessions from pre-existing workspaces and
    // delete workspaces this call created. Restored files stay on disk; the
    // caller reports that a restart/retry is still required.
    for (const row of [...attached].reverse()) {
      try { await row.workspace.detachSession(row.sessionId); } catch { /* best effort */ }
    }
    for (const id of [...createdWorkspaces].reverse()) {
      try { await workspaceRegistry.delete(id); } catch { /* best effort */ }
    }
    return {
      ok: false,
      reason_code: 'TIMEMACHINE_REGISTRY_LIVE_FAILED',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Restore a point end to end: plan -> install plugins (optional) -> apply.
 * @param {{
 *   file: string, dshHome?: string, profile?: string, pathMap?: array,
 *   includeSessions?: boolean, includeConfig?: boolean, includePlugins?: boolean,
 *   installPlugins?: boolean, useSavedPackages?: boolean, allowInvalidSessions?: boolean,
 *   runner?: Function, pnpmFile?: string|null, onProgress?: Function,
 *   workspaceRegistry?: object,
 * }} input
 */
export async function restorePoint(input) {
  const plan = planRestore(input);
  if (!plan.ok) return plan;
  if (Array.isArray(plan.path_issues) && plan.path_issues.length > 0) {
    return {
      ok: false,
      reason_code: RESTORE_CODES.PATH_DRIVE_MISSING,
      detail: plan.path_issues.map((row) => row.message).join('；'),
      stage: 'preflight',
      path_issues: plan.path_issues,
      plan_ready: true,
    };
  }
  const dshHome = dshHomeForPlan(plan);
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : plan.point.profile;
  const profilePath = profileDir(dshHome, profile);
  let install = null;
  let backupDir = null;
  if (input.installPlugins !== false && plan.plugins.length > 0) {
    backupDir = backupDirFor(dshHome);
    const packageFile = path.join(profilePath, 'package.json');
    const patchFile = path.join(profilePath, 'cordis.patch.yml');
    const preserved = [
      [packageFile, path.join(backupDir, 'files', 'profiles', profile, 'package.json')],
      [patchFile, path.join(backupDir, 'files', 'profiles', profile, 'cordis.patch.yml')],
    ];
    for (const [source, copy] of preserved) {
      if (fs.existsSync(source)) copyFileDurable(source, copy);
    }
    let temp = null;
    try {
      let packages = {};
      if (input.useSavedPackages === true) {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), 'timemachine-packages-'));
        packages = extractPluginPackages(plan, temp);
      }
      install = await reinstallPlugins({
        profileDir: profilePath,
        plugins: plan.plugins,
        packages,
        runner: input.runner,
        pnpmFile: input.pnpmFile,
        dshVersion: input.dshVersion,
        manifests: input.manifests,
        checkCompatibility: input.checkCompatibility,
        onProgress: input.onProgress,
      });
    } catch (error) {
      install = {
        ok: false,
        reason_code: RESTORE_CODES.PLUGIN_PACKAGE_INVALID,
        detail: error instanceof Error ? error.message : String(error),
        installed: [],
        failed: [],
        skipped: [],
      };
    } finally {
      if (temp !== null) fs.rmSync(temp, { recursive: true, force: true });
    }
    if (!install.ok) {
      // The installer may have rewritten package.json before failing. Put the
      // two config files the installer touches back; no session/config file was
      // written yet, so the home stays as it was.
      for (const [source, copy] of preserved) {
        try {
          if (fs.existsSync(copy)) {
            ensureDir(path.dirname(source));
            fs.copyFileSync(copy, source);
          }
        } catch { /* reported as part of the failure */ }
      }
      return {
        ok: false,
        reason_code: install.reason_code ?? RESTORE_CODES.PLUGIN_INSTALL_FAILED,
        detail: install.detail,
        stage: 'plugin-install',
        plugins: install,
        plan_ready: true,
      };
    }

  }

  // The archive may come from a machine with a larger plugin set. Never write
  // a package.json / cordis.patch.yml entry that the target profile cannot
  // resolve: DSH refuses the whole profile at boot and the plugin manager
  // becomes unusable. This runs even when the user chose "config only"
  // (installPlugins=false), which previously copied the archived dependency
  // list without installing any of it.
  const profileWarnings = [];
  const archivedPackage = plan.config_buffers?.find((row) => row.target_rel === `profiles/${profile}/package.json`);
  if (archivedPackage !== undefined) {
    try {
      const currentPackage = JSON.parse(fs.readFileSync(path.join(profilePath, 'package.json'), 'utf8'));
      const installedNames = Array.isArray(install?.installed) ? install.installed.map((row) => row.name) : [];
      const sanitized = sanitizeProfilePackage({
        profileDir: profilePath,
        pkg: JSON.parse(archivedPackage.buffer.toString('utf8')),
        installed: installedNames,
      });
      if (currentPackage?.dependencies !== null && typeof currentPackage?.dependencies === 'object') {
        const normalized = new Set(sanitized.normalized_dependencies ?? []);
        for (const name of Object.keys(sanitized.pkg.dependencies ?? {})) {
          if (normalized.has(name)) continue;
          if (typeof currentPackage.dependencies[name] === 'string') {
            sanitized.pkg.dependencies[name] = currentPackage.dependencies[name];
          }
        }
      }
      plan.configOverrides = plan.configOverrides ?? {};
      plan.configOverrides[`profiles/${profile}/package.json`] = Buffer.from(`${JSON.stringify(sanitized.pkg, null, 2)}\n`, 'utf8');
      const dropped = [...new Set([...sanitized.dropped_bundles, ...sanitized.dropped_dependencies])];
      if (dropped.length > 0) {
        profileWarnings.push(`以下第三方插件未安装，已从还原后的 package.json 移除：${dropped.join('、')}。`);
      }
    } catch { /* keep the archived package.json if it cannot be sanitized */ }
  }

  const archivedPatch = plan.config_buffers?.find((row) => row.target_rel === `profiles/${profile}/cordis.patch.yml`);
  if (archivedPatch !== undefined) {
    try {
      const original = archivedPatch.buffer.toString('utf8');
      const filtered = filterProfilePatch({ profileDir: profilePath, text: original });
      if (filtered.text !== original) {
        plan.configOverrides = plan.configOverrides ?? {};
        plan.configOverrides[`profiles/${profile}/cordis.patch.yml`] = Buffer.from(filtered.text, 'utf8');
      }
      if (filtered.dropped.length > 0) {
        profileWarnings.push(`以下插件未安装，已从还原后的 cordis.patch.yml 移除配置：${[...new Set(filtered.dropped)].join('、')}。`);
      }
    } catch { /* keep the archived patch if it cannot be filtered */ }
  }

  // pnpm checks the whole lockfile against its minimumReleaseAge policy before
  // any plugin install/remove. A point from another machine can carry an older
  // allowlist than the exact versions already installed here, which blocks
  // every plugin operation. Merge the target profile's current allowlist and
  // add exact installed versions to the archived pnpm-workspace.yaml.
  const archivedWorkspace = plan.config_buffers?.find((row) => row.target_rel === `profiles/${profile}/pnpm-workspace.yaml`);
  if (archivedWorkspace !== undefined) {
    try {
      const original = archivedWorkspace.buffer.toString('utf8');
      const currentWorkspaceFile = path.join(profilePath, 'pnpm-workspace.yaml');
      const currentWorkspace = fs.existsSync(currentWorkspaceFile) ? fs.readFileSync(currentWorkspaceFile, 'utf8') : '';
      const merged = mergeWorkspaceReleaseExcludes({
        profileDir: profilePath,
        archivedText: original,
        currentText: currentWorkspace,
        installed: install?.installed ?? [],
      });
      if (merged.text !== original) {
        plan.configOverrides = plan.configOverrides ?? {};
        plan.configOverrides[`profiles/${profile}/pnpm-workspace.yaml`] = Buffer.from(merged.text, 'utf8');
      }
      if (merged.added.length > 0) {
        profileWarnings.push(`已补齐 pnpm 供应链 allowlist：${merged.added.join('、')}。`);
      }
    } catch { /* keep the archived workspace if it cannot be merged */ }
  }
  const restoreWarnings = [...(Array.isArray(install?.warnings) ? install.warnings : []), ...profileWarnings];
  const liveRegistry = input.workspaceRegistry ?? null;
  const applied = applyRestore(plan, {
    configOverrides: plan.configOverrides,
    backupDir,
    skipRegistry: liveRegistry !== null,
  });
  if (!applied.ok) return { ...applied, stage: 'file-restore', plugins: install, plugin_warnings: restoreWarnings };

  let live = null;
  if (liveRegistry !== null) {
    live = await registerRestoredWorkspaces(liveRegistry, plan);
  }
  return {
    ok: true,
    file: plan.file,
    point: plan.point,
    stage: 'restored',
    plugins: install,
    plugin_warnings: restoreWarnings,
    restore: applied,
    workspaces: live?.workspaces ?? applied.workspaces,
    display: live?.display ?? null,
    display_hint: live?.ok === true
      ? '还原完成，工作区与会话已导入当前 DSH 并自动打开。配置文件与插件列表会在下次启动时生效。'
      : '还原完成，文件已写入；当前 DSH 未能即时注册工作区。请完全退出 DSH 客户端后重新启动。',
    live_registration: live,
    pre_restore_dir: applied.pre_restore_dir,
    restart_required: live?.ok !== true,
  };
}

/** Read a point's metadata; exported for the route layer. */
export function readPoint(file) {
  return readRestorePoint(file);
}
