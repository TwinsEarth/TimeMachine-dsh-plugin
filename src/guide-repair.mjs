/**
 * Repair RESTORE-GUIDE files inside existing restore points.
 *
 * A restore point can be created by an older plugin version without guide
 * files, a copied/imported archive can lose them, or a guide can become stale
 * after the archive metadata changes. The session log is authoritative; the
 * guide is rebuilt from the archive manifest and the point metadata.
 *
 * Repair is conservative:
 *   - every non-guide file is verified before anything is rewritten;
 *   - a point is rewritten only when a guide entry is missing or differs;
 *   - the replacement is verified with the normal archive reader before it
 *     replaces the original file.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { writeTar } from './archive/tar.mjs';
import {
  GUIDE_SCHEMA,
  guideMarkdown,
  readArchive,
  writeSidecar,
} from './point.mjs';
import {
  isInside,
  isSafeArchiveName,
  sha256,
} from './util/fs.mjs';

const SESSION_RE = /^sessions\/([^/]+)\/([^/]+)\/session\.v4\.jsonl\.zstd$/u;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGuideRel(rel) {
  return typeof rel === 'string' && (rel.endsWith('/RESTORE-GUIDE.json') || rel.endsWith('/RESTORE-GUIDE.md'));
}

function decodeSegment(value) {
  return String(value ?? '').replace(/~([0-9A-Fa-f]{4})/gu, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function pointSession(point, sessionId) {
  return (point?.sessions ?? []).find((row) => row?.session_id === sessionId) ?? null;
}

function registryWorkspace(point, sessionId) {
  return (point?.workspaces ?? []).find((row) => Array.isArray(row?.sessionIds) && row.sessionIds.includes(sessionId)) ?? null;
}

function currentGuide(map, rel) {
  const data = map.get(rel);
  if (data === undefined) return null;
  try {
    const parsed = JSON.parse(data.toString('utf8'));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Verify all non-guide manifest entries. Guide entries are intentionally
 * skipped: a missing or stale guide is the condition this module repairs.
 */
function verifyBackbone(archive) {
  const rows = Array.isArray(archive.manifest?.files) ? archive.manifest.files : [];
  const seen = new Set();
  for (const row of rows) {
    if (!isPlainObject(row) || !isSafeArchiveName(row.rel)) {
      return `manifest entry has an unsafe path: ${JSON.stringify(row?.rel)}`;
    }
    if (seen.has(row.rel)) return `duplicate manifest entry ${row.rel}`;
    seen.add(row.rel);
    if (isGuideRel(row.rel)) continue;
    const data = archive.map.get(row.rel);
    if (data === undefined) return `missing entry ${row.rel}`;
    if (typeof row.size === 'number' && row.size !== data.length) {
      return `${row.rel}: size ${data.length} != manifest ${row.size}`;
    }
    if (typeof row.sha256 === 'string' && sha256(data) !== row.sha256) {
      return `${row.rel}: sha256 mismatch`;
    }
  }
  return null;
}

function collectSessions(archive) {
  const rows = [];
  const known = new Set();
  for (const row of archive.manifest.files ?? []) {
    if (row?.kind !== 'session') continue;
    const match = SESSION_RE.exec(row.rel);
    if (match === null) continue;
    const data = archive.map.get(row.rel);
    if (data === undefined) continue;
    rows.push({
      sessionId: typeof row.session_id === 'string' && row.session_id !== '' ? row.session_id : decodeSegment(match[2]),
      project: match[1],
      rel: row.rel,
      data,
    });
    known.add(row.rel);
  }
  for (const entry of archive.entries) {
    const match = SESSION_RE.exec(entry.name);
    if (match === null || known.has(entry.name)) continue;
    rows.push({
      sessionId: decodeSegment(match[2]),
      project: match[1],
      rel: entry.name,
      data: entry.data,
    });
    known.add(entry.name);
  }
  return rows;
}

function guideForSession(input) {
  const {
    point, session, sessionId, project, rel, data, existing,
  } = input;
  const meta = pointSession(point, sessionId);
  const registry = registryWorkspace(point, sessionId);
  const workspace = {
    id: meta?.workspace_id ?? registry?.id ?? existing?.workspace_id ?? null,
    path: meta?.workspace_path ?? registry?.path ?? existing?.workspace_path ?? existing?.header?.cwd ?? null,
    title: meta?.workspace_title ?? registry?.title ?? existing?.workspace_title ?? null,
  };
  const archived = meta !== null && meta?.archived !== undefined
    ? meta.archived === true
    : existing?.archived === true;
  const pinned = meta !== null && meta?.pinned !== undefined
    ? meta.pinned === true
    : existing?.pinned === true;
  const header = isPlainObject(existing?.header)
    ? existing.header
    : (workspace.path === null || workspace.path === undefined || workspace.path === ''
      ? {}
      : { cwd: workspace.path });
  const guide = {
    schema: GUIDE_SCHEMA,
    session_id: sessionId,
    workspace_slug: project,
    workspace_id: workspace.id,
    workspace_path: workspace.path,
    workspace_title: workspace.title,
    source_machine: point?.source_machine ?? existing?.source_machine ?? '',
    source_dsh_home: point?.source_dsh_home ?? existing?.source_dsh_home ?? '',
    created_at: point?.created_at ?? existing?.created_at ?? '',
    session_file: rel,
    size: data.length,
    sha256: sha256(data),
    archived,
    pinned,
    header,
    restore_hint:
      'DSH -> 通用设置 -> DSH 一键还原点（或左侧“时间机器 / 一键还原点”）-> 还原这份。' +
      '还原会把本文件写回 sessions/<project-key>/<Session ID>/，并写入工作区注册表；显示工作区需要重启 DSH 客户端。',
  };
  if (typeof existing?.restore_hint === 'string' && existing.restore_hint !== '') {
    guide.restore_hint = existing.restore_hint;
  }
  return guide;
}

function setGuideRow(rows, rel, data, sessionId, now, existingReason) {
  const next = {
    rel,
    kind: 'guide',
    scope: 'sessions',
    reason: existingReason || 'restore guide rebuilt from the archive manifest',
    size: data.length,
    sha256: sha256(data),
    session_id: sessionId,
    attachment_id: null,
    flags: null,
    mtime_ms: now,
  };
  const index = rows.findIndex((row) => row?.rel === rel);
  if (index >= 0) rows[index] = { ...rows[index], ...next };
  else rows.push(next);
}

function guideRowMatches(row, data) {
  return isPlainObject(row)
    && row.kind === 'guide'
    && row.scope === 'sessions'
    && row.size === data.length
    && row.sha256 === sha256(data);
}

/**
 * Repair one restore point in place. The original is replaced only after a
 * complete archive read of the replacement succeeds.
 * @param {string} file
 * @returns {object}
 */
export function repairRestorePointGuides(file) {
  const target = path.resolve(file);
  let stat;
  try { stat = fs.statSync(target); } catch {
    return { ok: false, file: target, reason_code: 'TIMEMACHINE_ARCHIVE_INVALID', detail: `${target} does not exist` };
  }
  if (!stat.isFile()) {
    return { ok: false, file: target, reason_code: 'TIMEMACHINE_ARCHIVE_INVALID', detail: `${target} is not a file` };
  }
  const archive = readArchive(target, { verify: false });
  if (!archive.ok) return { ok: false, file: target, reason_code: archive.reason_code, detail: archive.detail };
  const backboneError = verifyBackbone(archive);
  if (backboneError !== null) {
    return { ok: false, file: target, reason_code: 'TIMEMACHINE_ARCHIVE_INVALID', detail: backboneError };
  }

  const sessions = collectSessions(archive);
  if (sessions.length === 0) {
    return {
      ok: true,
      file: target,
      changed: false,
      sessions: 0,
      guides_repaired: 0,
      detail: '没有会话日志，无需修复',
      bytes_before: stat.size,
      bytes_after: stat.size,
    };
  }

  const now = Date.now();
  const entriesByName = new Map(archive.entries.map((entry) => [entry.name, { ...entry }]));
  const manifestRows = [...(archive.manifest.files ?? [])];
  const guideRows = new Map(manifestRows.filter((row) => isGuideRel(row?.rel)).map((row) => [row.rel, row]));
  let repairedGuides = 0;
  let changedSessions = 0;

  for (const session of sessions) {
    const dir = path.posix.dirname(session.rel);
    const jsonRel = `${dir}/RESTORE-GUIDE.json`;
    const mdRel = `${dir}/RESTORE-GUIDE.md`;
    const existing = currentGuide(archive.map, jsonRel);
    const guide = guideForSession({
      point: archive.point,
      session,
      sessionId: session.sessionId,
      project: session.project,
      rel: session.rel,
      data: session.data,
      existing,
    });
    const jsonData = Buffer.from(`${JSON.stringify(guide, null, 2)}\n`, 'utf8');
    const mdData = Buffer.from(guideMarkdown(guide), 'utf8');
    const currentJson = archive.map.get(jsonRel);
    const currentMd = archive.map.get(mdRel);
    const jsonNeedsWrite = currentJson === undefined || !currentJson.equals(jsonData);
    const mdNeedsWrite = currentMd === undefined || !currentMd.equals(mdData);
    const jsonRow = guideRows.get(jsonRel);
    const mdRow = guideRows.get(mdRel);
    const rowNeedsWrite = (jsonRow !== undefined && !guideRowMatches(jsonRow, jsonData))
      || (mdRow !== undefined && !guideRowMatches(mdRow, mdData))
      || jsonRow === undefined
      || mdRow === undefined;
    if (!jsonNeedsWrite && !mdNeedsWrite && !rowNeedsWrite) continue;

    changedSessions += 1;
    repairedGuides += 1;
    if (jsonNeedsWrite) {
      entriesByName.set(jsonRel, { name: jsonRel, data: jsonData, mode: 0o644, mtimeMs: now });
    }
    if (mdNeedsWrite) {
      entriesByName.set(mdRel, { name: mdRel, data: mdData, mode: 0o644, mtimeMs: now });
    }
    setGuideRow(manifestRows, jsonRel, jsonData, session.sessionId, now, jsonRow?.reason);
    setGuideRow(manifestRows, mdRel, mdData, session.sessionId, now, mdRow?.reason);
  }

  if (changedSessions === 0) {
    return {
      ok: true,
      file: target,
      changed: false,
      sessions: sessions.length,
      guides_repaired: 0,
      detail: '会话引导完整，无需修复',
      bytes_before: stat.size,
      bytes_after: stat.size,
      sha256: archive.sha256,
    };
  }

  const point = archive.point;
  const counts = {
    ...(point.counts ?? {}),
    ...(archive.manifest.counts ?? {}),
    sessions: sessions.length,
    guides: sessions.length,
  };
  point.counts = counts;
  point.guides = sessions.map((session) => ({
    session_id: session.sessionId,
    rel: `${path.posix.dirname(session.rel)}/RESTORE-GUIDE.json`,
    markdown: `${path.posix.dirname(session.rel)}/RESTORE-GUIDE.md`,
  }));
  archive.manifest.counts = counts;
  archive.manifest.files = manifestRows;
  archive.manifest.restore_point = point;

  const manifestData = Buffer.from(`${JSON.stringify(archive.manifest, null, 2)}\n`, 'utf8');
  const pointData = Buffer.from(`${JSON.stringify(point, null, 2)}\n`, 'utf8');
  entriesByName.set('manifest.json', { name: 'manifest.json', data: manifestData, mode: 0o644, mtimeMs: now });
  const pointEntry = entriesByName.get('RESTORE-POINT.json');
  entriesByName.set('RESTORE-POINT.json', {
    name: 'RESTORE-POINT.json',
    data: pointData,
    mode: pointEntry?.mode ?? 0o644,
    mtimeMs: now,
  });

  const entries = [...entriesByName.values()];
  const zst = zlib.zstdCompressSync(writeTar(entries));
  const tmp = `${target}.repair-${process.pid}-${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, zst, { flag: 'wx', mode: stat.mode });
    const verified = readArchive(tmp);
    if (!verified.ok) throw new Error(`replacement archive failed verification: ${verified.detail}`);
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    return {
      ok: false,
      file: target,
      reason_code: 'TIMEMACHINE_WRITE_FAILED',
      detail: error instanceof Error ? error.message : String(error),
      bytes_before: stat.size,
    };
  }

  const digest = sha256(zst);
  let sidecarError = null;
  try {
    writeSidecar(target, { point, counts, sha256: digest, bytes: zst.length });
  } catch (error) {
    sidecarError = error instanceof Error ? error.message : String(error);
  }
  return {
    ok: true,
    file: target,
    changed: true,
    sessions: sessions.length,
    guides_repaired: repairedGuides,
    changed_sessions: changedSessions,
    bytes_before: stat.size,
    bytes_after: zst.length,
    sha256: digest,
    ...(sidecarError === null ? {} : { sidecar_error: sidecarError }),
    detail: `已重建 ${repairedGuides} 份会话引导`,
  };
}

/** Resolve the restore-point files under a root without trusting a caller path. */
export function resolveRepairTargets(root, file = '') {
  const base = path.resolve(root);
  if (typeof file === 'string' && file.trim() !== '') {
    const target = path.resolve(file.trim());
    if (!isInside(base, target)) {
      return { ok: false, reason_code: 'TIMEMACHINE_FILE_OUTSIDE_ROOT', detail: '还原点文件必须位于当前保存文件夹内' };
    }
    if (!target.endsWith('.tar.zst')) {
      return { ok: false, reason_code: 'TIMEMACHINE_FILE_REQUIRED', detail: '只支持 .tar.zst 还原点' };
    }
    return { ok: true, files: [target] };
  }
  const files = [];
  for (const kind of ['manual', 'auto', 'imported']) {
    const folder = path.join(base, kind);
    let names = [];
    try { names = fs.readdirSync(folder); } catch { names = []; }
    for (const name of names) {
      if (!/^restore-.*\.tar\.zst$/u.test(name)) continue;
      files.push(path.join(folder, name));
    }
  }
  return { ok: true, files };
}
