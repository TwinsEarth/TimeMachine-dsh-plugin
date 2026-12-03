/**
 * Restore-point archives.
 *
 * A point is one self-contained `.tar.zst`:
 *
 *   manifest.json                         file list, digests, product metadata
 *   RESTORE-POINT.json                    metadata the UI and importer read first
 *   README.txt                            human inspection instructions
 *   sessions/<project-key>/<session-id>/session.v4.jsonl.zstd
 *   sessions/<project-key>/<session-id>/RESTORE-GUIDE.json
 *   sessions/<project-key>/<session-id>/RESTORE-GUIDE.md
 *   attachments/<version>/objects/...     attachment objects
 *   profile/...                           DSH profile configuration
 *   state/...                             DSH state JSON
 *   registry/workspace.json               workspace registry snapshot
 *   plugin-packages/*.tgz                 only when the user asks to save them
 *
 * `manual/`, `auto/` and `imported/` are separate stores under the chosen root.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { readTar, writeTar } from './archive/tar.mjs';
import { inspectSessionBuffer } from './session-log.mjs';
import { scanExclusions, scanHome } from './scan.mjs';
import { packPluginTarballs, readProfilePlugins, SELF_PLUGIN } from './plugins.mjs';
import { buildPointTree } from './tree.mjs';
import { atomicWriteFile, ensureDir, formatBytes, isSafeArchiveName, readJson, sha256, stamp } from './util/fs.mjs';
import { encodeSegment, missingDriveForPath, profileDir, projectKey, resolveDshHome } from './util/paths.mjs';

export const POINT_SCHEMA = 'twinsearth-timemachine-point/1';
export const MANIFEST_SCHEMA = 'twinsearth-timemachine-manifest/1';
export const GUIDE_SCHEMA = 'twinsearth-timemachine-guide/1';
export const SIDECAR_SCHEMA = 'twinsearth-timemachine-sidecar/1';
export const POINT_EXT = '.tar.zst';
export const WINDOWS_DEFAULT_ROOT = 'D:\\ToFuture';

export const MAX_SESSION_BYTES = 1024 * 1024 * 1024;
export const MAX_POINT_BYTES = 2.5 * 1024 * 1024 * 1024;
export const MAX_ARCHIVE_READ_BYTES = 3 * 1024 * 1024 * 1024;

export const CODES = Object.freeze({
  ROOT_REQUIRED: 'TIMEMACHINE_ROOT_REQUIRED',
  ROOT_UNWRITABLE: 'TIMEMACHINE_ROOT_UNWRITABLE',
  NO_SESSION: 'TIMEMACHINE_NO_SESSION',
  FILE_TOO_LARGE: 'TIMEMACHINE_FILE_TOO_LARGE',
  TOTAL_TOO_LARGE: 'TIMEMACHINE_TOTAL_TOO_LARGE',
  WRITE_FAILED: 'TIMEMACHINE_WRITE_FAILED',
  ARCHIVE_INVALID: 'TIMEMACHINE_ARCHIVE_INVALID',
  ARCHIVE_TOO_LARGE: 'TIMEMACHINE_ARCHIVE_TOO_LARGE',
  IMPORT_FAILED: 'TIMEMACHINE_IMPORT_FAILED',
  PROFILE_NOT_FOUND: 'TIMEMACHINE_PROFILE_NOT_FOUND',
  PLUGIN_PACK_FAILED: 'TIMEMACHINE_PLUGIN_PACK_FAILED',
});

export function defaultRoot(platform = process.platform) {
  return platform === 'win32' ? WINDOWS_DEFAULT_ROOT : '';
}

export function rootIsDefaultable(platform = process.platform) {
  return platform === 'win32';
}

/** `''` means "not chosen"; Windows falls back to D:\ToFuture. */
export function resolveRoot(value, platform = process.platform) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text === '') return defaultRoot(platform);
  return path.resolve(text.replace(/^~(?=$|[\\/])/u, os.homedir()));
}

export function categoryDir(root, kind) {
  const folder = kind === 'auto' ? 'auto' : kind === 'imported' ? 'imported' : 'manual';
  return path.join(root, folder);
}

function ensureWritableRoot(root) {
  try {
    fs.mkdirSync(root, { recursive: true });
    const probe = path.join(root, `.timemachine-write-${process.pid}-${Date.now()}`);
    fs.writeFileSync(probe, 'ok');
    fs.rmSync(probe, { force: true });
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** Archived sessions are excluded from the default `active` scope. */
export function selectSessions(sessions, scope) {
  if (scope === 'all') return [...sessions];
  if (scope === 'archived') return sessions.filter((row) => row.flags?.archived === true);
  return sessions.filter((row) => row.flags?.archived !== true);
}

function workspaceFor(registry, session) {
  const id = session.session_id;
  for (const workspace of registry?.workspaces ?? []) {
    if (workspace.sessionIds.includes(id)) {
      return { id: workspace.id, path: workspace.path, title: workspace.title };
    }
  }
  return { id: null, path: session.header?.cwd ?? null, title: null };
}

export function guideFor(input) {
  return {
    schema: GUIDE_SCHEMA,
    session_id: input.session.session_id,
    workspace_slug: input.session.project_key,
    workspace_id: input.workspace.id,
    workspace_path: input.workspace.path,
    workspace_title: input.workspace.title,
    source_machine: input.source_machine,
    source_dsh_home: input.dsh_home,
    created_at: input.created_at,
    session_file: input.session_file,
    size: input.size,
    sha256: input.digest,
    archived: input.session.flags?.archived === true,
    pinned: input.session.flags?.pinned === true,
    header: input.header,
    restore_hint:
      'DSH -> 通用设置 -> DSH 一键还原点（或左侧“时间机器 / 一键还原点”）-> 还原这份。' +
      '还原会把本文件写回 sessions/<project-key>/<Session ID>/，并写入工作区注册表；显示工作区需要重启 DSH 客户端。',
  };
}

export function guideMarkdown(guide) {
  return [
    `# 会话还原引导：${guide.session_id}`,
    '',
    `- 工作区：${guide.workspace_title ?? '(未命名)'} (${guide.workspace_id ?? '未注册'})`,
    `- 工作区路径：${guide.workspace_path ?? '(未知)'}`,
    `- 会话文件：${guide.session_file}`,
    `- 大小：${formatBytes(guide.size)}`,
    `- SHA-256：${guide.sha256}`,
    `- 已归档：${guide.archived ? '是' : '否'}`,
    `- 已置顶：${guide.pinned ? '是' : '否'}`,
    `- 来源机器：${guide.source_machine}`,
    `- 来源 DSH home：${guide.source_dsh_home}`,
    `- 创建时间：${guide.created_at}`,
    '',
    '## 一键还原',
    '',
    '1. 打开 DSH 客户端，进入 通用设置 -> DSH 一键还原点。',
    '2. 在列表中选择包含本会话的还原点，点击“还原”。',
    '3. 还原完成后按提示重启 DSH 客户端；工作区与会话会自动出现在左侧。',
    '',
    '## 手工还原',
    '',
    '把 `session.v4.jsonl.zstd` 放到：',
    '',
    '```text',
    `<DSH_HOME>/sessions/${guide.workspace_slug}/${encodeSegment(guide.session_id)}/session.v4.jsonl.zstd`,
    '```',
    '',
    '并确保 `storages/workspace.json` 的对应工作区 `sessionIds` 包含本 Session ID。',
    '',
  ].join('\n');
}

function safeReadSession(file) {
  const stat = fs.statSync(file);
  if (!stat.isFile()) return { ok: false, reason: 'not a regular file' };
  if (stat.size > MAX_SESSION_BYTES) return { ok: false, reason: `session is ${stat.size} bytes, over the per-file ceiling`, size: stat.size };
  return { ok: true, buffer: fs.readFileSync(file), size: stat.size };
}

/**
 * Create one restore point.
 * @param {{
 *   dshHome?: string, root: string, kind?: 'manual'|'auto', profile?: string,
 *   sessionScope?: 'active'|'all'|'archived', includeConfig?: boolean,
 *   includePlugins?: boolean, includeSessions?: boolean, includePluginPackages?: boolean,
 *   keep?: number, now?: Date, sourceMachine?: string, runner?: Function,
 *   onProgress?: (event: object) => void,
 * }} input
 */
export async function createRestorePoint(input) {
  const now = input.now ?? new Date();
  const dshHome = resolveDshHome(input.dshHome);
  const root = resolveRoot(input.root);
  if (root === '') {
    return { ok: false, reason_code: CODES.ROOT_REQUIRED, detail: 'macOS/Linux needs a folder chosen by the user; Windows defaults to D:\\ToFuture' };
  }
  const writable = ensureWritableRoot(root);
  if (writable !== null) return { ok: false, reason_code: CODES.ROOT_UNWRITABLE, detail: `${root}: ${writable}` };

  const kind = input.kind === 'auto' ? 'auto' : 'manual';
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const includeSessions = input.includeSessions !== false;
  const includeConfig = input.includeConfig !== false;
  const includePlugins = input.includePlugins !== false;
  const sessionScope = input.sessionScope === 'all' || input.sessionScope === 'archived' ? input.sessionScope : 'active';
  const keep = Number.isSafeInteger(input.keep) && input.keep > 0 ? input.keep : 2;
  const sourceMachine = input.sourceMachine ?? os.hostname();
  const createdAt = now.toISOString();

  const scan = scanHome({ dshHome, profile });
  const selected = includeSessions ? selectSessions(scan.sessions, sessionScope) : [];
  if (includeSessions && selected.length === 0) {
    return { ok: false, reason_code: CODES.NO_SESSION, detail: `no ${sessionScope} session under ${dshHome}` };
  }

  const entries = [];
  const files = [];
  const guides = [];
  let total = 0;
  const add = (rel, data, mtimeMs, meta = {}) => {
    if (!isSafeArchiveName(rel)) throw new Error(`unsafe archive entry name ${JSON.stringify(rel)}`);
    total += data.length;
    if (total > MAX_POINT_BYTES) {
      const error = new Error(`restore point exceeds ${MAX_POINT_BYTES} bytes`);
      error.code = CODES.TOTAL_TOO_LARGE;
      throw error;
    }
    entries.push({ name: rel, data, mtimeMs });
    files.push({
      rel,
      kind: meta.kind ?? 'file',
      scope: meta.scope ?? null,
      reason: meta.reason ?? null,
      size: data.length,
      sha256: sha256(data),
      session_id: meta.session_id ?? null,
      attachment_id: meta.attachment_id ?? null,
      flags: meta.flags ?? null,
      mtime_ms: mtimeMs,
    });
  };

  try {
    for (const session of selected) {
      const read = safeReadSession(session.file);
      if (!read.ok) {
        return {
          ok: false,
          reason_code: read.reason?.includes('ceiling') === true ? CODES.FILE_TOO_LARGE : CODES.WRITE_FAILED,
          detail: `${session.rel}: ${read.reason}`,
        };
      }
      const inspected = inspectSessionBuffer(read.buffer);
      const header = inspected.header ?? session.header;
      if (!inspected.ok) {
        return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${session.rel}: ${inspected.reason}` };
      }
      const cwd = typeof header?.cwd === 'string' && header.cwd !== '' ? header.cwd : (session.cwd ?? '');
      if (cwd === '') return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${session.rel}: session header has no cwd` };
      const project = projectKey(cwd);
      const inner = encodeSegment(session.session_id);
      const sessionRel = `sessions/${project}/${inner}/session.v4.jsonl.zstd`;
      const digest = sha256(read.buffer);
      add(sessionRel, read.buffer, session.mtime_ms, {
        kind: 'session',
        scope: 'sessions',
        reason: 'session log selected for the restore point',
        session_id: session.session_id,
        flags: session.flags ?? null,
      });
      const workspace = workspaceFor(scan.registry, session);
      const guide = guideFor({
        session,
        workspace,
        source_machine: sourceMachine,
        dsh_home: dshHome,
        created_at: createdAt,
        session_file: sessionRel,
        size: read.size,
        digest,
        header,
      });
      const guideJsonRel = `sessions/${project}/${inner}/RESTORE-GUIDE.json`;
      const guideMdRel = `sessions/${project}/${inner}/RESTORE-GUIDE.md`;
      add(guideJsonRel, Buffer.from(`${JSON.stringify(guide, null, 2)}\n`, 'utf8'), now.getTime(), {
        kind: 'guide', scope: 'sessions', session_id: session.session_id,
      });
      add(guideMdRel, Buffer.from(guideMarkdown(guide), 'utf8'), now.getTime(), {
        kind: 'guide', scope: 'sessions', session_id: session.session_id,
      });
      guides.push({ session_id: session.session_id, rel: guideJsonRel, markdown: guideMdRel });
    }

    if (includeSessions && input.includeAttachments !== false) {
      for (const attachment of scan.attachments) {
        if (attachment.size > MAX_SESSION_BYTES) continue;
        const buffer = fs.readFileSync(attachment.file);
        add(attachment.rel, buffer, attachment.mtime_ms, {
          kind: 'attachment',
          scope: 'attachments',
          reason: 'attachment object in the DSH attachment store',
          attachment_id: attachment.attachment_id,
        });
      }
    }

    if (includeConfig) {
      for (const row of scan.config) {
        const buffer = fs.readFileSync(row.file);
        add(row.rel, buffer, row.mtime_ms, {
          kind: row.kind, scope: row.scope, reason: row.reason,
        });
      }
      if (scan.registry.ok) {
        const registryFile = path.join(dshHome, 'storages', 'workspace.json');
        const buffer = fs.readFileSync(registryFile);
        add('registry/workspace.json', buffer, fs.statSync(registryFile).mtimeMs, {
          kind: 'registry', scope: 'registry', reason: 'workspace and archived-session registry',
        });
      }
    }

    const profileInfo = readProfilePlugins({ dshHome, profile });
    if (!profileInfo.ok) return { ok: false, reason_code: CODES.PROFILE_NOT_FOUND, detail: profileInfo.detail };
    const plugins = includePlugins ? profileInfo.plugins : [];
    const allPlugins = profileInfo.all_plugins.filter((row) => row.kind !== 'self');
    const packages = {};
    if (includePlugins && input.includePluginPackages === true && plugins.length > 0) {
      const temp = path.join(root, `.pack-${process.pid}-${Date.now()}`);
      try {
        const packed = await packPluginTarballs({
          profileDir: profileDir(dshHome, profile),
          plugins,
          destination: temp,
          runner: input.runner,
        });
        for (const file of packed.files) {
          const buffer = fs.readFileSync(file.file);
          const rel = `plugin-packages/${path.basename(file.file)}`;
          add(rel, buffer, now.getTime(), {
            kind: 'plugin_package', scope: 'plugins', reason: `offline package for ${file.name}`,
          });
          packages[file.name] = rel;
        }
        if (!packed.ok && packed.files.length === 0) {
          return { ok: false, reason_code: CODES.PLUGIN_PACK_FAILED, detail: `npm pack failed for ${packed.failed.map((row) => row.name).join(', ')}` };
        }
      } finally {
        fs.rmSync(temp, { recursive: true, force: true });
      }
    }

    const counts = {
      sessions: files.filter((file) => file.kind === 'session').length,
      attachments: files.filter((file) => file.kind === 'attachment').length,
      config: files.filter((file) => file.kind === 'config').length,
      state: files.filter((file) => file.kind === 'state').length,
      registry: files.filter((file) => file.kind === 'registry').length,
      plugins: plugins.length,
      guides: guides.length,
    };
    const point = {
      schema: POINT_SCHEMA,
      kind,
      created_at: createdAt,
      source_machine: sourceMachine,
      source_platform: process.platform,
      source_dsh_home: dshHome,
      profile,
      session_scope: sessionScope,
      options: {
        include_config: includeConfig,
        include_plugins: includePlugins,
        include_sessions: includeSessions,
        include_plugin_packages: input.includePluginPackages === true,
      },
      counts,
      plugins,
      all_plugins: allPlugins,
      plugin_packages: Object.keys(packages),
      plugin_package_files: packages,
      workspaces: scan.registry.workspaces,
      sessions: selected.map((session) => ({
        session_id: session.session_id,
        workspace_id: session.workspace_id,
        workspace_path: session.workspace_path ?? session.header?.cwd ?? null,
        workspace_title: session.workspace_title,
        archived: session.flags?.archived === true,
        pinned: session.flags?.pinned === true,
        cwd: session.header?.cwd ?? null,
        size: session.size,
      })),
      guides,
      exclusions: scanExclusions(),
    };
    const manifest = {
      schema: MANIFEST_SCHEMA,
      created_at: createdAt,
      dsh_home: dshHome,
      profile,
      scope: sessionScope,
      counts,
      files,
      notes: [
        'Plaintext tar + zstd. It contains session logs, attachments and DSH configuration.',
        'Credentials and account material are excluded; see point.exclusions.',
        'Extract with: zstd -d <file>.tar.zst && tar -xf <file>.tar',
        'Every file digest is recorded here; restore verifies them before writing.',
      ],
      restore_point: point,
    };
    const readme = [
      'DSH 一键还原点 / DSH Time Machine restore point',
      '',
      `created_at : ${createdAt}`,
      `kind       : ${kind}`,
      `source     : ${sourceMachine} (${process.platform})`,
      `dsh_home   : ${dshHome}`,
      `sessions   : ${counts.sessions}`,
      `attachments: ${counts.attachments}`,
      `config     : ${counts.config}`,
      `state      : ${counts.state}`,
      `plugins    : ${counts.plugins}`,
      '',
      '每个会话在 sessions/<project-key>/<Session ID>/ 下独立存放，并带有 RESTORE-GUIDE.json / .md。',
      '在 DSH 中打开：通用设置 -> DSH 一键还原点，或左侧「时间机器 / 一键还原点」，选择本文件还原。',
      '',
      'Excluded on purpose:',
      ...point.exclusions.map((line) => `- ${line}`),
      '',
    ].join('\n');

    add('manifest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'), now.getTime(), { kind: 'manifest' });
    add('README.txt', Buffer.from(readme, 'utf8'), now.getTime(), { kind: 'readme' });
    add('RESTORE-POINT.json', Buffer.from(`${JSON.stringify(point, null, 2)}\n`, 'utf8'), now.getTime(), { kind: 'point' });

    const tar = writeTar(entries);
    const zst = zlib.zstdCompressSync(tar);
    const folder = categoryDir(root, kind);
    ensureDir(folder);
    let file = path.join(folder, `restore-${stamp(now)}${POINT_EXT}`);
    for (let n = 2; fs.existsSync(file); n += 1) {
      file = path.join(folder, `restore-${stamp(now)}-${n}${POINT_EXT}`);
    }
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, zst, { flag: 'wx' });
    fs.renameSync(tmp, file);
    const digest = sha256(zst);
    writeSidecar(file, { point, counts, sha256: digest, bytes: zst.length });
    const pruned = pruneCategory(folder, keep, file);
    input.onProgress?.({ phase: 'created', file, bytes: zst.length });
    return { ok: true, file, kind, bytes: zst.length, sha256: digest, point, counts, pruned, tree: buildPointTree(manifest, point, entries) };
  } catch (error) {
    if (error?.code === CODES.TOTAL_TOO_LARGE) return { ok: false, reason_code: error.code, detail: error.message };
    return { ok: false, reason_code: CODES.WRITE_FAILED, detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Keep only the newest `keep` files this module owns. */
export function pruneCategory(folder, keep, keepFile = null) {
  let names;
  try {
    names = fs.readdirSync(folder).filter((name) => /^restore-.*\.tar\.zst$/u.test(name));
  } catch {
    return [];
  }
  const rows = names
    .map((name) => {
      const file = path.join(folder, name);
      try { return { file, mtime_ms: fs.statSync(file).mtimeMs }; } catch { return null; }
    })
    .filter((row) => row !== null)
    .sort((a, b) => b.mtime_ms - a.mtime_ms);
  const pruned = [];
  for (const row of rows.slice(keep)) {
    if (keepFile !== null && path.resolve(row.file) === path.resolve(keepFile)) continue;
    try {
      fs.rmSync(row.file, { force: true });
      fs.rmSync(sidecarPath(row.file), { force: true });
      pruned.push(row.file);
    } catch { /* a failed prune is reported by the next list */ }
  }
  return pruned;
}

export function sidecarPath(file) {
  return `${file}.json`;
}

export function writeSidecar(file, value) {
  const target = sidecarPath(file);
  atomicWriteFile(target, `${JSON.stringify({ schema: SIDECAR_SCHEMA, ...value }, null, 2)}\n`, 0o600);
  return target;
}

function readSidecar(file) {
  const parsed = readJson(sidecarPath(file), null);
  if (parsed?.schema !== SIDECAR_SCHEMA) return null;
  if (parsed?.point?.schema !== POINT_SCHEMA) return null;
  return parsed;
}

/**
 * Read and verify a restore point. All manifest entries must be present, every
 * digest must match, and every name must be relative and traversal-free.
 * @param {string} file
 * @param {{verify?: boolean}} [options]
 */
export function readArchive(file, options = {}) {
  const target = path.resolve(file);
  let stat;
  try { stat = fs.statSync(target); } catch { return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${target} does not exist` }; }
  if (!stat.isFile()) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${target} is not a file` };
  if (stat.size > MAX_ARCHIVE_READ_BYTES) {
    return { ok: false, reason_code: CODES.ARCHIVE_TOO_LARGE, detail: `${target} is ${formatBytes(stat.size)}` };
  }
  let raw;
  try { raw = fs.readFileSync(target); } catch (error) {
    return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${target}: ${error instanceof Error ? error.message : String(error)}` };
  }
  let tar;
  try {
    tar = zlib.zstdDecompressSync(raw);
  } catch (error) {
    return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `zstd: ${error instanceof Error ? error.message : String(error)}` };
  }
  let entries;
  try {
    entries = readTar(tar);
  } catch (error) {
    return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `tar: ${error instanceof Error ? error.message : String(error)}` };
  }
  const map = new Map();
  for (const entry of entries) {
    if (!isSafeArchiveName(entry.name)) {
      return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `unsafe entry name ${JSON.stringify(entry.name)}` };
    }
    if (map.has(entry.name)) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `duplicate entry ${entry.name}` };
    map.set(entry.name, entry.data);
  }
  const manifestBuffer = map.get('manifest.json');
  if (manifestBuffer === undefined) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: 'manifest.json is missing' };
  let manifest;
  try { manifest = JSON.parse(manifestBuffer.toString('utf8')); } catch { return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: 'manifest.json is not JSON' }; }
  if (manifest?.schema !== MANIFEST_SCHEMA) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `unknown manifest schema ${JSON.stringify(manifest?.schema)}` };
  if (manifest?.restore_point?.schema !== POINT_SCHEMA) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: 'restore_point metadata is missing or has an unknown schema' };
  if (options.verify !== false) {
    for (const row of manifest.files ?? []) {
      if (!isSafeArchiveName(row.rel)) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `unsafe manifest entry ${JSON.stringify(row.rel)}` };
      const data = map.get(row.rel);
      if (data === undefined) return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `missing entry ${row.rel}` };
      if (typeof row.size === 'number' && row.size !== data.length) {
        return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${row.rel}: size ${data.length} != manifest ${row.size}` };
      }
      if (typeof row.sha256 === 'string' && sha256(data) !== row.sha256) {
        return { ok: false, reason_code: CODES.ARCHIVE_INVALID, detail: `${row.rel}: sha256 mismatch` };
      }
    }
  }
  return {
    ok: true,
    file: target,
    bytes: stat.size,
    sha256: sha256(raw),
    manifest,
    point: manifest.restore_point,
    entries,
    map,
  };
}

/** Metadata only (still verifies every digest). */
export function readRestorePoint(file) {
  const archive = readArchive(file);
  if (!archive.ok) return archive;
  return {
    ok: true,
    file: archive.file,
    bytes: archive.bytes,
    sha256: archive.sha256,
    point: archive.point,
    counts: archive.manifest.counts ?? archive.point.counts,
    manifest: archive.manifest,
  };
}

/** Metadata plus the human-readable archive tree used by the full panel. */
export function inspectRestorePoint(file) {
  const archive = readArchive(file);
  if (!archive.ok) return archive;
  return {
    ok: true,
    file: archive.file,
    bytes: archive.bytes,
    sha256: archive.sha256,
    point: archive.point,
    counts: archive.manifest.counts ?? archive.point.counts,
    manifest: archive.manifest,
    tree: buildPointTree(archive.manifest, archive.point, archive.entries),
  };
}

/** List one store, newest first. Unreadable files become `ok:false` rows, not omissions. */
export function listCategory(root, kind) {
  const folder = categoryDir(root, kind);
  if (!fs.existsSync(folder)) return [];
  return fs.readdirSync(folder)
    .filter((name) => /^restore-.*\.tar\.zst$/u.test(name))
    .map((name) => {
      const file = path.join(folder, name);
      let bytes = 0;
      try { bytes = fs.statSync(file).size; } catch { return { ok: false, kind, file, bytes: 0, error: 'file disappeared' }; }
      const sidecar = readSidecar(file);
      if (sidecar !== null && sidecar.bytes === bytes) {
        return {
          ok: true,
          kind,
          file,
          bytes,
          sha256: sidecar.sha256,
          point: sidecar.point,
          counts: sidecar.counts ?? sidecar.point.counts,
          metadata_source: 'sidecar',
        };
      }
      const row = readRestorePoint(file);
      if (!row.ok) return { ok: false, kind, file, bytes, error: row.detail };
      try { writeSidecar(file, { point: row.point, counts: row.counts, sha256: row.sha256, bytes: row.bytes }); } catch { /* read-only folder */ }
      return { ...row, kind, metadata_source: 'archive' };
    })
    .sort((a, b) => (b.point?.created_at ?? '').localeCompare(a.point?.created_at ?? ''));
}

/** Copy a point from another machine into `imported/`; never move the source. */
export function importRestorePoint(input) {
  const root = resolveRoot(input.root);
  if (root === '') return { ok: false, reason_code: CODES.ROOT_REQUIRED, detail: 'choose a restore point folder first' };
  const source = path.resolve(input.file);
  const row = readRestorePoint(source);
  if (!row.ok) return row;
  if (source.startsWith(`${path.resolve(root)}${path.sep}`)) {
    return { ok: false, reason_code: CODES.IMPORT_FAILED, detail: 'the source file is already inside the restore-point root' };
  }
  const pathIssues = [];
  const seenDrives = new Set();
  for (const workspace of row.point?.workspaces ?? []) {
    const workspacePath = typeof workspace?.path === 'string' ? workspace.path : '';
    const drive = missingDriveForPath(workspacePath);
    if (drive === null || seenDrives.has(`${drive}|${workspacePath}`)) continue;
    seenDrives.add(`${drive}|${workspacePath}`);
    pathIssues.push({
      code: 'TIMEMACHINE_PATH_DRIVE_MISSING',
      drive,
      source_path: workspacePath,
      target_path: workspacePath,
      message: `本机没有 ${drive} 盘，还原点中的工作区“${workspace.title ?? workspacePath}”无法直接落到 ${workspacePath}；请修改工作区文件夹。`,
    });
  }
  const writable = ensureWritableRoot(root);
  if (writable !== null) return { ok: false, reason_code: CODES.ROOT_UNWRITABLE, detail: writable };
  const folder = categoryDir(root, 'imported');
  ensureDir(folder);
  const base = path.basename(source).replace(/[^a-z0-9._-]/giu, '_');
  let target = path.join(folder, base.startsWith('restore-') ? base : `restore-imported-${base}`);
  for (let n = 2; fs.existsSync(target); n += 1) {
    target = path.join(folder, `${path.basename(target, POINT_EXT)}-${n}${POINT_EXT}`);
  }
  try {
    fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    writeSidecar(target, { point: row.point, counts: row.counts, sha256: row.sha256, bytes: row.bytes });
  } catch (error) {
    return { ok: false, reason_code: CODES.IMPORT_FAILED, detail: error instanceof Error ? error.message : String(error) };
  }
  return {
    ok: true,
    file: target,
    source,
    point: row.point,
    bytes: row.bytes,
    sha256: row.sha256,
    path_issues: pathIssues,
    warnings: pathIssues.map((issue) => issue.message),
  };
}

/** Estimate what a point will contain, without writing. */
export function estimateRestorePoint(input) {
  const dshHome = resolveDshHome(input.dshHome);
  const profile = typeof input.profile === 'string' && input.profile !== '' ? input.profile : 'desktop';
  const scan = scanHome({ dshHome, profile });
  const sessions = selectSessions(scan.sessions, input.sessionScope ?? 'active');
  const plugins = readProfilePlugins({ dshHome, profile });
  return {
    ok: true,
    sessions: sessions.length,
    session_bytes: sessions.reduce((sum, row) => sum + row.size, 0),
    all_sessions: scan.sessions.length,
    archived: scan.sessions.filter((row) => row.flags?.archived === true).length,
    attachments: scan.attachments.length,
    attachment_bytes: scan.attachments.reduce((sum, row) => sum + row.size, 0),
    config_files: scan.config.length,
    plugins: plugins.ok ? plugins.plugins.length : 0,
    plugin_list: plugins.ok ? plugins.all_plugins : [],
    workspace_count: scan.registry.workspaces.length,
  };
}

/**
 * The client owns the folder/file pickers (`__DSH_DIRECTORY_PICKER__` and an
 * `<input type=file>`); Electron dialogs are not available in the DSH host.
 */
export function pickerUnavailable(what) {
  return {
    ok: false,
    reason_code: 'TIMEMACHINE_PICKER_IN_CLIENT',
    detail: `the ${what} picker runs in the DSH client; call it from the panel UI`,
  };
}

export { SELF_PLUGIN };
