/**
 * Workspace-registry merge.
 *
 * A restore must not replace `storages/workspace.json`: that file belongs to the
 * live client and may already contain workspaces created after the point. The
 * merge adds the restored workspaces and session ids, preserves everything
 * else, and is idempotent.
 */

import { normalizeRegistry } from './scan.mjs';

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A mutable registry document with the shape DSH 0.2.x–0.3.x writes. */
export function registryDocument(raw) {
  const base = isObject(raw) ? JSON.parse(JSON.stringify(raw)) : {};
  if (!isObject(base.unit)) base.unit = { name: 'workspace', version: 2 };
  if (!isObject(base.global)) base.global = {};
  if (!isObject(base.tables)) base.tables = {};
  if (Array.isArray(base.tables.workspaces)) {
    const map = {};
    for (const row of base.tables.workspaces) {
      if (isObject(row) && typeof row.id === 'string') map[row.id] = row;
    }
    base.tables.workspaces = map;
  }
  if (!isObject(base.tables.workspaces)) base.tables.workspaces = {};
  const global = base.global;
  if (!Array.isArray(global.workspaceIds)) global.workspaceIds = Object.keys(base.tables.workspaces);
  if (!Array.isArray(global.archivedSessionIds)) global.archivedSessionIds = [];
  if (!Array.isArray(global.pinnedSessionIds)) global.pinnedSessionIds = [];
  if (global.initialized !== true) global.initialized = true;
  if (typeof global.defaultWorkspaceId !== 'string') global.defaultWorkspaceId = null;
  return base;
}

function unique(values) {
  return [...new Set(values.filter((value) => typeof value === 'string' && value !== ''))];
}

/**
 * Merge restored workspaces and session flags into a target registry.
 *
 * @param {{
 *   target: object|null,
 *   workspaces: Array<{target_id: string, target_path: string, title: string, session_ids: string[], created_at?: string|null}>,
 *   sessions: Array<{session_id: string, archived: boolean, pinned: boolean}>,
 *   now?: string,
 * }} input
 * @returns {{document: object, added_workspaces: string[], added_sessions: string[], changed: boolean}}
 */
export function mergeRegistry(input) {
  const document = registryDocument(input.target);
  const global = document.global;
  const table = document.tables.workspaces;
  const now = input.now ?? new Date().toISOString();
  const addedWorkspaces = [];
  const addedSessions = [];

  for (const workspace of input.workspaces ?? []) {
    if (typeof workspace.target_id !== 'string' || workspace.target_id === '') continue;
    if (typeof workspace.target_path !== 'string' || workspace.target_path === '') continue;
    const existing = isObject(table[workspace.target_id]) ? table[workspace.target_id] : null;
    const sessionIds = unique([
      ...(Array.isArray(existing?.sessionIds) ? existing.sessionIds : []),
      ...(workspace.session_ids ?? []),
    ]);
    const row = {
      ...(existing ?? {}),
      path: workspace.target_path,
      title: typeof workspace.title === 'string' && workspace.title !== ''
        ? workspace.title
        : (existing?.title ?? workspace.target_path),
      sessionIds,
      createdAt: existing?.createdAt ?? workspace.created_at ?? now,
      updatedAt: now,
    };
    if (existing === null) addedWorkspaces.push(workspace.target_id);
    for (const id of workspace.session_ids ?? []) {
      if (!(Array.isArray(existing?.sessionIds) && existing.sessionIds.includes(id))) addedSessions.push(id);
    }
    table[workspace.target_id] = row;
  }

  global.workspaceIds = unique([...global.workspaceIds, ...Object.keys(table)]);
  const archived = new Set(global.archivedSessionIds);
  const pinned = new Set(global.pinnedSessionIds);
  for (const session of input.sessions ?? []) {
    if (typeof session.session_id !== 'string' || session.session_id === '') continue;
    if (session.archived === true) archived.add(session.session_id);
    else archived.delete(session.session_id);
    if (session.pinned === true) pinned.add(session.session_id);
    else pinned.delete(session.session_id);
  }
  global.archivedSessionIds = [...archived];
  global.pinnedSessionIds = [...pinned];
  if (typeof global.defaultWorkspaceId !== 'string' || global.defaultWorkspaceId === '' || !table[global.defaultWorkspaceId]) {
    global.defaultWorkspaceId = Object.keys(table)[0] ?? null;
  }
  return {
    document,
    added_workspaces: addedWorkspaces,
    added_sessions: unique(addedSessions),
    changed: addedWorkspaces.length > 0 || addedSessions.length > 0 || (input.sessions ?? []).length > 0,
  };
}

/** A compact view for the plan UI. */
export function registrySummary(raw) {
  const normalized = normalizeRegistry(raw);
  return {
    ok: raw !== null,
    workspaces: normalized.workspaces,
    default_workspace_id: normalized.defaultWorkspaceId,
    archived_session_ids: normalized.archivedSessionIds,
    pinned_session_ids: normalized.pinnedSessionIds,
  };
}
