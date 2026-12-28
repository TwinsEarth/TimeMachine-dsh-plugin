/**
 * Read-only inventory of a DSH home.
 *
 * Everything the restore point writes is enumerated here first: sessions,
 * attachments, the workspace registry, profile configuration and plugin
 * metadata. Nothing in this module writes to the home.
 */

import fs from 'node:fs';
import path from 'node:path';

import { readJson } from './util/fs.mjs';
import { profileDir, resolveDshHome, SESSION_LOG } from './util/paths.mjs';
import { readSessionHeader } from './session-log.mjs';

/** Top-level files inside a profile that belong to DSH itself, not to plugin caches. */
const PROFILE_CONFIG_FILES = [
  'package.json',
  'cordis.patch.yml',
  'cordis.yml',
  'pnpm-workspace.yaml',
];

/** Never archive account material or generated caches even if a caller asks for "everything". */
export const CREDENTIAL_NAMES = new Set([
  '.credentials.yaml',
  '.credentials.yaml.bak',
  '.anonymous-user-id',
  'device.key',
  'device.json',
]);

/**
 * Normalize the `environments` table introduced by the workspace domain
 * version 3 (DSH 0.4.0+). Each record holds `resources`, whose first entry is
 * the workspace's main directory.
 */
export function normalizeEnvironments(document) {
  const table = document?.tables?.environments;
  const entries = Array.isArray(table)
    ? table.map((value) => [typeof value?.id === 'string' ? value.id : '', value])
    : table !== null && typeof table === 'object'
      ? Object.entries(table)
      : [];
  const environments = {};
  for (const [id, value] of entries) {
    if (id === '' || value === null || typeof value !== 'object') continue;
    const resources = (Array.isArray(value.resources) ? value.resources : [])
      .filter((resource) => resource !== null && typeof resource === 'object' && resource.kind === 'dir' && typeof resource.path === 'string')
      .map((resource) => ({ kind: 'dir', path: resource.path }));
    environments[id] = {
      resources,
      createdAt: value.createdAt ?? null,
      updatedAt: value.updatedAt ?? null,
    };
  }
  return environments;
}

/**
 * Normalize the registry shapes DSH has shipped: object map (v2 and v3) and
 * legacy array. In v3 a workspace's directory lives in the environment its
 * `defaultEnvironmentId` names, not on the row itself.
 */
export function normalizeRegistry(raw) {
  const document = raw !== null && typeof raw === 'object' ? raw : {};
  const environments = normalizeEnvironments(document);
  const table = document?.tables?.workspaces;
  const rows = Array.isArray(table)
    ? table
    : table !== null && typeof table === 'object'
      ? Object.entries(table).map(([id, value]) => ({ id, ...(value ?? {}) }))
      : [];
  const workspaces = rows
    .filter((row) => row !== null && typeof row === 'object')
    .map((row) => {
      const defaultEnvironmentId = typeof row.defaultEnvironmentId === 'string' ? row.defaultEnvironmentId : '';
      const environmentPath = defaultEnvironmentId !== ''
        ? (environments[defaultEnvironmentId]?.resources?.[0]?.path ?? '')
        : '';
      const rowPath = typeof row.path === 'string' ? row.path : '';
      return {
        id: typeof row.id === 'string' ? row.id : '',
        path: rowPath !== '' ? rowPath : environmentPath,
        title: typeof row.title === 'string' ? row.title : '',
        sessionIds: Array.isArray(row.sessionIds) ? row.sessionIds.filter((id) => typeof id === 'string') : [],
        createdAt: row.createdAt ?? null,
        updatedAt: row.updatedAt ?? null,
        defaultEnvironmentId: defaultEnvironmentId === '' ? null : defaultEnvironmentId,
      };
    })
    .filter((row) => row.id !== '');
  const global = document?.global !== null && typeof document?.global === 'object' ? document.global : {};
  return {
    document,
    version: Number(document?.unit?.version) === 3 ? 3 : 2,
    environments,
    workspaces,
    defaultWorkspaceId: typeof global.defaultWorkspaceId === 'string' ? global.defaultWorkspaceId : null,
    workspaceIds: Array.isArray(global.workspaceIds) ? global.workspaceIds.filter((id) => typeof id === 'string') : [],
    archivedSessionIds: Array.isArray(global.archivedSessionIds) ? global.archivedSessionIds.filter((id) => typeof id === 'string') : [],
    pinnedSessionIds: Array.isArray(global.pinnedSessionIds) ? global.pinnedSessionIds.filter((id) => typeof id === 'string') : [],
  };
}

function readRegistry(dshHome) {
  const file = path.join(dshHome, 'storages', 'workspace.json');
  const raw = readJson(file, null);
  if (raw === null) return { ok: false, file, ...normalizeRegistry({}) };
  return { ok: true, file, ...normalizeRegistry(raw) };
}

function listDirectories(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return [];
  }
}

/**
 * Enumerate session logs under `<home>/sessions/<project-key>/<session-dir>/`.
 * The session id and cwd come from the log header, which is authoritative; the
 * directory names are only a fallback for a log whose header cannot be read.
 */
export function scanSessions(dshHome, registry) {
  const root = path.join(dshHome, 'sessions');
  const byId = new Map();
  for (const project of listDirectories(root)) {
    const projectDir = path.join(root, project.name);
    for (const session of listDirectories(projectDir)) {
      const file = path.join(projectDir, session.name, SESSION_LOG);
      let stat;
      try {
        stat = fs.statSync(file);
      } catch {
        continue;
      }
      if (!stat.isFile()) continue;
      const headerInfo = readSessionHeader(file);
      const sessionId = headerInfo.header?.id ?? session.name;
      const cwd = headerInfo.header?.cwd ?? null;
      const row = {
        session_id: sessionId,
        project_key: project.name,
        dir_name: session.name,
        file,
        rel: path.relative(dshHome, file).replaceAll('\\', '/'),
        size: stat.size,
        mtime_ms: stat.mtimeMs,
        cwd,
        header: headerInfo.header,
        header_error: headerInfo.error,
        frame_count: headerInfo.frame_count,
        torn_tail: headerInfo.torn_tail,
        flags: {
          archived: registry.archivedSessionIds.includes(sessionId),
          pinned: registry.pinnedSessionIds.includes(sessionId),
        },
        workspace_id: null,
        workspace_title: null,
        workspace_path: null,
      };
      for (const workspace of registry.workspaces) {
        if (workspace.sessionIds.includes(sessionId)) {
          row.workspace_id = workspace.id;
          row.workspace_title = workspace.title;
          row.workspace_path = workspace.path;
          break;
        }
      }
      const previous = byId.get(sessionId);
      if (previous === undefined || previous.mtime_ms < row.mtime_ms) byId.set(sessionId, row);
    }
  }
  return [...byId.values()].sort((a, b) => a.session_id.localeCompare(b.session_id));
}

/** Enumerate attachment objects under `<home>/attachments/<version>/objects/`. */
export function scanAttachments(dshHome) {
  const root = path.join(dshHome, 'attachments');
  const rows = [];
  for (const version of listDirectories(root)) {
    const objects = path.join(root, version.name, 'objects');
    const stack = [objects];
    while (stack.length > 0) {
      const dir = stack.pop();
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else if (entry.isFile()) {
          let stat;
          try { stat = fs.statSync(full); } catch { continue; }
          rows.push({
            file: full,
            rel: path.relative(dshHome, full).replaceAll('\\', '/'),
            size: stat.size,
            mtime_ms: stat.mtimeMs,
            attachment_id: path.relative(objects, full).replaceAll('\\', '/'),
          });
        }
      }
    }
  }
  return rows;
}

/**
 * Profile and state files that make up "DSH configuration".
 * Account material, plugin caches, node_modules, backups and lockfiles are
 * deliberately absent; see `exclusions` for the reason list written into the
 * restore point.
 */
export function scanConfig(dshHome, profile = 'desktop') {
  const pdir = profileDir(dshHome, profile);
  const files = [];
  for (const name of PROFILE_CONFIG_FILES) {
    const file = path.join(pdir, name);
    try {
      const stat = fs.statSync(file);
      if (!stat.isFile()) continue;
      files.push({
        file,
        rel: path.relative(dshHome, file).replaceAll('\\', '/'),
        kind: 'config',
        scope: 'config',
        reason: `DSH profile ${name}`,
        size: stat.size,
        mtime_ms: stat.mtimeMs,
      });
    } catch { /* absent is normal */ }
  }
  const storages = path.join(dshHome, 'storages');
  let entries = [];
  try { entries = fs.readdirSync(storages, { withFileTypes: true }); } catch { /* no storages */ }
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    if (entry.name === 'workspace.json' || entry.name.includes('.bak-')) continue;
    const file = path.join(storages, entry.name);
    let stat;
    try { stat = fs.statSync(file); } catch { continue; }
    files.push({
      file,
      rel: path.relative(dshHome, file).replaceAll('\\', '/'),
      kind: 'state',
      scope: 'state',
      reason: `DSH state ${entry.name}`,
      size: stat.size,
      mtime_ms: stat.mtimeMs,
    });
  }
  return files;
}

/** Full inventory; `includeConfig` is applied by the caller, not here. */
export function scanHome(input = {}) {
  const dshHome = resolveDshHome(input.dshHome);
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const registry = readRegistry(dshHome);
  return {
    dshHome,
    profile,
    profile_dir: profileDir(dshHome, profile),
    registry,
    sessions: scanSessions(dshHome, registry),
    attachments: scanAttachments(dshHome),
    config: scanConfig(dshHome, profile),
    exists: fs.existsSync(dshHome),
  };
}

/** Exclusions written into a restore point so a human knows what is intentionally absent. */
export function scanExclusions() {
  return [
    '账户与凭据：.credentials.yaml、.anonymous-user-id、xclient/device.key、llm-deepseek 会话令牌',
    '插件缓存与隔离区：plugin-quarantine、cache、logs、dsh-runtimes',
    'profile 的 node_modules、pnpm-lock.yaml 与 .bak-* 备份文件',
    '插件私有数据目录（w2m、fang、im、dshm、teams-v2 等）不纳入“DSH 配置”',
  ];
}
