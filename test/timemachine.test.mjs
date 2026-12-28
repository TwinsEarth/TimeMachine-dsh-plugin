import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { writeTar } from '../src/archive/tar.mjs';
import { repairRestorePointGuides } from '../src/guide-repair.mjs';
import { readArchive, inspectRestorePoint } from '../src/point.mjs';
import { createRestorePoint, importRestorePoint, listCategory, pruneCategory, selectSessions } from '../src/point.mjs';
import { planRestore, applyRestore, registerRestoredWorkspaces, restorePoint } from '../src/restore.mjs';
import { filterProfilePatch, mergeWorkspaceReleaseExcludes, reinstallPlugins, sanitizeProfilePackage } from '../src/plugins.mjs';
import { readPackageManifestFromTarball, satisfiesRange, unmetDshRequirements } from '../src/plugin-compat.mjs';
import { createManual, getStatus, readSettings, saveSettings, writeSettings } from '../src/service.mjs';
import { registerRoutes } from '../src/plugin.mjs';
import { missingDriveForPath } from '../src/util/paths.mjs';
import { PLUGIN_VERSION } from '../src/version.mjs';
import { normalizeRegistry } from '../src/scan.mjs';
import { mergeRegistry, registrySummary } from '../src/registry.mjs';
import { makeHome, makeTemp, writeProfile, writeRegistry, writeRegistryV3 } from './helpers.mjs';

function writeInstalledPackage(profileDir, name, version) {
  const dir = path.join(profileDir, 'node_modules', ...name.split('/'));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ name, version })}\n`);
}

test('creates one manual point with sessions, guides, config and third-party list', async () => {
  const env = makeHome();
  const root = makeTemp('timemachine-root-');
  try {
    const result = await createRestorePoint({
      dshHome: env.home,
      root: root.dir,
      kind: 'manual',
      profile: env.profile,
      sessionScope: 'active',
      includeConfig: true,
      includePlugins: true,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(result.ok, true, result.detail);
    assert.ok(fs.existsSync(result.file));
    assert.equal(result.counts.sessions, 1, 'active scope must exclude the archived session');
    assert.equal(result.counts.guides, 1);
    assert.ok(result.counts.config >= 2);
    assert.ok(result.counts.attachments >= 1);
    assert.ok(result.point.plugins.some((row) => row.name === 'dshmarket'));
    assert.ok(listCategory(root.dir, 'manual').length === 1);
    assert.equal(listCategory(root.dir, 'auto').length, 0, 'manual and auto stores are separate');

    const archive = readArchive(result.file);
    assert.equal(archive.ok, true, archive.detail);
    const sessionEntry = [...archive.map.keys()].find((name) => name.endsWith('session.v4.jsonl.zstd'));
    assert.ok(sessionEntry, 'session file is stored under sessions/<project>/<session>/');
    assert.ok(sessionEntry.startsWith('sessions/'));
    assert.ok(archive.map.has(`${path.posix.dirname(sessionEntry)}/RESTORE-GUIDE.json`));
    assert.ok(archive.map.has(`${path.posix.dirname(sessionEntry)}/RESTORE-GUIDE.md`));
    assert.ok(archive.map.has('registry/workspace.json'));
    assert.ok(archive.map.has('manifest.json'));
    assert.ok(![...archive.map.keys()].some((name) => name.includes('.credentials')), 'credentials are excluded');

    assert.equal(result.tree.name, '还原点根目录');
    const topLevel = new Map(result.tree.children.map((node) => [node.name, node]));
    assert.ok(topLevel.has('manifest.json'), 'tree includes the top-level manifest');
    assert.ok(topLevel.has('README.txt'), 'tree includes the human README');
    assert.ok(topLevel.has('RESTORE-POINT.json'), 'tree includes the point metadata');
    assert.match(topLevel.get('manifest.json').description, /清单文件/u);
    assert.match(topLevel.get('sessions').description, /会话目录/u);
    assert.match(topLevel.get('storages').description, /状态存储/u);
    assert.ok(topLevel.get('manifest.json').bytes > 0, 'tree carries exact file sizes');
    assert.ok(topLevel.get('sessions').children.length >= 1);
    const inspected = inspectRestorePoint(result.file);
    assert.equal(inspected.ok, true, inspected.detail);
    assert.ok(inspected.tree, 'inspect returns the same tree for existing points');
    assert.equal(inspected.tree.name, '还原点根目录');
  } finally {
    env.temp.remove();
    root.remove();
  }
});

test('selectSessions honours active, all and archived scopes', () => {
  const rows = [{ flags: { archived: false } }, { flags: { archived: true } }];
  assert.equal(selectSessions(rows, 'active').length, 1);
  assert.equal(selectSessions(rows, 'all').length, 2);
  assert.equal(selectSessions(rows, 'archived').length, 1);
});

test('prune keeps only the newest N points in one store', async () => {
  const env = makeHome();
  const root = makeTemp('timemachine-prune-');
  try {
    for (let index = 0; index < 3; index += 1) {
      const result = await createRestorePoint({
        dshHome: env.home,
        root: root.dir,
        kind: 'auto',
        profile: env.profile,
        includeConfig: false,
        includePlugins: false,
        includeSessions: true,
        includeAttachments: false,
        keep: 2,
        now: new Date(Date.now() + index * 1000),
      });
      assert.equal(result.ok, true, result.detail);
    }
    assert.equal(listCategory(root.dir, 'auto').length, 2);
    assert.equal(pruneCategory(path.join(root.dir, 'auto'), 2).length, 0);
  } finally {
    env.temp.remove();
    root.remove();
  }
});

test('plans and applies a restore into a different DSH home', async () => {
  const source = makeHome();
  const target = makeHome({ workspacePath: path.join(makeTemp('timemachine-target-').dir, 'restored') });
  const root = makeTemp('timemachine-restore-');
  try {
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: true,
      includePlugins: true,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);

    const plan = planRestore({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: true,
      includePlugins: true,
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.sessions.length, 2);
    assert.equal(plan.workspaces.length, 1);
    assert.equal(plan.workspaces[0].target_path, target.workspacePath);
    assert.equal(plan.will.config_files >= 2, true);
    assert.equal(JSON.stringify(plan).includes('"buffer"'), false, 'plan JSON must not carry file buffers');

    const applied = applyRestore(plan);
    assert.equal(applied.ok, true, applied.detail);
    for (const session of plan.sessions) {
      const file = path.join(target.home, session.target_rel);
      assert.ok(fs.existsSync(file), `restored ${session.session_id}`);
    }
    const registryText = fs.readFileSync(path.join(target.home, 'storages', 'workspace.json'), 'utf8');
    const registered = JSON.parse(registryText);
    const workspaceRows = Object.values(registered.tables.workspaces);
    assert.ok(workspaceRows.some((row) => row.path === target.workspacePath && row.sessionIds.includes(source.sessionA)));
    assert.ok(workspaceRows.some((row) => row.sessionIds.includes(source.sessionB)));
    const restoredPatch = fs.readFileSync(path.join(target.home, 'profiles', target.profile, 'cordis.patch.yml'), 'utf8');
    assert.match(restoredPatch, /fontSize: 16/u);
    assert.ok(fs.existsSync(path.join(target.home, 'storages', 'ui.json')));
    const sessionFile = path.join(target.home, plan.sessions[0].target_rel);
    const headerLine = fs.readFileSync(sessionFile).toString('latin1');
    assert.ok(headerLine.length > 0);
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('restorePoint skips plugin installation when installPlugins is false and writes the workspace', async () => {
  const source = makeHome();
  const target = makeHome();
  const root = makeTemp('timemachine-transaction-');
  try {
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: true,
      includePlugins: true,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);
    const result = await restorePoint({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: true,
      includePlugins: true,
      installPlugins: false,
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.stage, 'restored');
    assert.ok(result.pre_restore_dir && fs.existsSync(result.pre_restore_dir));
    const targetPackage = JSON.parse(fs.readFileSync(path.join(target.home, 'profiles', target.profile, 'package.json'), 'utf8'));
    assert.equal(targetPackage.dsh.profile.bundles.includes('dshmarket'), false, 'config-only restore must not add an uninstalled bundle');
    assert.equal(targetPackage.dependencies?.dshmarket, undefined, 'config-only restore must not add an uninstalled dependency');
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('restorePoint merges the archived pnpm allowlist with installed plugin versions', async () => {
  const plugins = ['@deepseek-ai/dsh-base', '@twinsearth/fang-dsh-plugin'];
  const source = makeHome({ plugins });
  const target = makeHome({ plugins });
  const root = makeTemp('timemachine-workspace-allowlist-');
  try {
    const sourceProfile = path.join(source.home, 'profiles', source.profile);
    const targetProfile = path.join(target.home, 'profiles', target.profile);
    fs.writeFileSync(path.join(sourceProfile, 'pnpm-workspace.yaml'), "packages:\n  - '.'\n");
    fs.writeFileSync(path.join(targetProfile, 'pnpm-workspace.yaml'), [
      'packages:',
      "  - '.'",
      'minimumReleaseAgeExclude:',
      "  - '@twinsearth/fang-dsh-plugin@3.12.1'",
      '',
    ].join('\n'));
    writeInstalledPackage(targetProfile, '@twinsearth/fang-dsh-plugin', '3.12.3');
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: true,
      includePlugins: true,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);
    const result = await restorePoint({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: true,
      includePlugins: true,
      installPlugins: false,
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
    });
    assert.equal(result.ok, true, result.detail);
    const workspace = fs.readFileSync(path.join(targetProfile, 'pnpm-workspace.yaml'), 'utf8');
    assert.match(workspace, /@twinsearth\/fang-dsh-plugin@3\.12\.1/u, 'the target current allowlist must survive');
    assert.match(workspace, /@twinsearth\/fang-dsh-plugin@3\.12\.3/u, 'the installed exact version must be added');
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('restorePoint continues file restore when a third-party plugin install fails', async () => {
  const source = makeHome();
  const target = makeHome();
  const root = makeTemp('timemachine-plugin-failure-');
  try {
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: true,
      includePlugins: true,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);
    const result = await restorePoint({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: true,
      includePlugins: true,
      installPlugins: true,
      checkCompatibility: false,
      pnpmFile: null,
      runner: async () => ({ code: 1, stdout: '', stderr: 'pnpm exited 1' }),
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.stage, 'restored');
    assert.ok(result.plugins.failed.length >= 1);
    assert.match(result.plugin_warnings.join('\n'), /安装失败，请自行手动安装！/u);
    assert.ok(fs.existsSync(target.workspacePath), 'the workspace must still be restored');
    const targetPackage = JSON.parse(fs.readFileSync(path.join(target.home, 'profiles', target.profile, 'package.json'), 'utf8'));
    assert.equal(targetPackage.dsh.profile.bundles.includes('dshmarket'), false, 'failed bundles must not be written to the profile');
    assert.equal(targetPackage.dependencies?.dshmarket, undefined, 'failed dependencies must not be written to the profile');
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('restores through the live workspaceRegistry and returns a session to display', async () => {
  const source = makeHome();
  const target = makeHome();
  const root = makeTemp('timemachine-live-registry-');
  try {
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: false,
      includePlugins: false,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);

    const rows = [];
    const registry = {
      async resolveByPath(candidate) {
        return rows.find((row) => row.path === candidate);
      },
      async create(candidate, title) {
        const row = {
          id: `live-${rows.length + 1}`,
          path: candidate,
          title,
          sessionIds: [],
          async attachSession(sessionId) {
            if (!this.sessionIds.includes(sessionId)) this.sessionIds.unshift(sessionId);
          },
          async detachSession(sessionId) {
            this.sessionIds = this.sessionIds.filter((id) => id !== sessionId);
          },
        };
        rows.push(row);
        return row;
      },
      list() { return rows; },
      async delete(id) {
        const index = rows.findIndex((row) => row.id === id);
        if (index >= 0) rows.splice(index, 1);
      },
      async archiveSession() {},
      async pinSession() {},
    };

    const result = await restorePoint({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: false,
      includePlugins: false,
      installPlugins: false,
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
      workspaceRegistry: registry,
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.live_registration.ok, true, result.live_registration.detail);
    assert.equal(result.restart_required, false);
    assert.equal(result.display.action, 'open_session');
    assert.ok([source.sessionA, source.sessionB].includes(result.display.session_id));
    assert.equal(rows.length, 1);
    assert.deepEqual(new Set(rows[0].sessionIds), new Set([source.sessionA, source.sessionB]));
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('normalizes workspace domain version 3 rows through their environment', () => {
  const mainDir = path.join('/Users', 'example', 'repo');
  const raw = {
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: ['w1'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        w1: { title: 'Repo', defaultEnvironmentId: 'e1', sessionIds: ['s1'], createdAt: 'c1', updatedAt: 'u1' },
      },
      environments: {
        e1: {
          resources: [{ kind: 'dir', path: mainDir }, { kind: 'dir', path: path.join('/Users', 'example', 'extra') }],
          createdAt: 'c1',
          updatedAt: 'u1',
        },
      },
    },
  };
  const normalized = normalizeRegistry(raw);
  assert.equal(normalized.version, 3);
  assert.equal(normalized.workspaces.length, 1);
  assert.equal(normalized.workspaces[0].path, mainDir, 'the first environment resource is the main directory');
  assert.equal(normalized.workspaces[0].defaultEnvironmentId, 'e1');
  assert.equal(normalized.defaultWorkspaceId, null);

  const v2 = normalizeRegistry({
    unit: { name: 'workspace', version: 2 },
    global: { initialized: true, defaultWorkspaceId: 'w1', workspaceIds: ['w1'] },
    tables: { workspaces: { w1: { path: mainDir, title: 'Repo', sessionIds: [] } } },
  });
  assert.equal(v2.version, 2);
  assert.equal(v2.workspaces[0].path, mainDir);
});

test('mergeRegistry writes version 3 rows with environments into a version 3 document', () => {
  const existingPath = '/data/existing';
  const newPath = '/data/new';
  const target = {
    unit: { name: 'workspace', version: 3 },
    global: { initialized: true, workspaceIds: ['w-old'], archivedSessionIds: [], pinnedSessionIds: [] },
    tables: {
      workspaces: {
        'w-old': { title: 'Old', defaultEnvironmentId: 'env-old', sessionIds: ['s-old'], createdAt: 'c', updatedAt: 'u' },
      },
      environments: {
        'env-old': { resources: [{ kind: 'dir', path: existingPath }], createdAt: 'c', updatedAt: 'u' },
      },
    },
  };
  const merged = mergeRegistry({
    target,
    workspaces: [{ target_id: 'w-new', target_path: newPath, title: 'New', session_ids: ['s-new'], created_at: null }],
    sessions: [{ session_id: 's-new', archived: false, pinned: true }],
    now: '2026-12-28T00:00:00.000Z',
  });
  const document = merged.document;
  assert.equal(document.unit.version, 3);
  const row = document.tables.workspaces['w-new'];
  assert.equal('path' in row, false, 'version 3 rows do not carry path');
  assert.equal(typeof row.defaultEnvironmentId, 'string');
  assert.deepEqual(document.tables.environments[row.defaultEnvironmentId], {
    resources: [{ kind: 'dir', path: newPath }],
    createdAt: '2026-12-28T00:00:00.000Z',
    updatedAt: '2026-12-28T00:00:00.000Z',
  });
  assert.equal(document.tables.environments['env-old'].resources[0].path, existingPath, 'existing environment is untouched');
  assert.deepEqual(document.global.workspaceIds, ['w-old', 'w-new']);
  assert.deepEqual(document.global.pinnedSessionIds, ['s-new']);
  assert.equal(merged.added_workspaces.includes('w-new'), true);
  assert.equal(document.global.defaultWorkspaceId, 'w-old');
  const summary = registrySummary(document);
  assert.equal(summary.version, 3);
  assert.deepEqual(summary.workspaces.map((workspace) => [workspace.id, workspace.path]), [['w-old', existingPath], ['w-new', newPath]]);

  const again = mergeRegistry({
    target: document,
    workspaces: [{ target_id: 'w-new', target_path: newPath, title: 'New', session_ids: ['s-new'], created_at: null }],
    sessions: [],
    now: '2026-12-28T00:00:01.000Z',
  });
  assert.equal(Object.keys(again.document.tables.environments).length, 2, 'merging twice keeps one environment per workspace');
  assert.equal(again.added_workspaces.length, 0);
  assert.equal(again.document.tables.workspaces['w-new'].defaultEnvironmentId, row.defaultEnvironmentId);

  const v2 = mergeRegistry({
    target: {
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: [], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: {} },
    },
    workspaces: [{ target_id: 'w-one', target_path: newPath, title: 'One', session_ids: ['s1'] }],
    sessions: [],
    now: '2026-12-28T00:00:00.000Z',
  });
  assert.equal(v2.document.unit.version, 2);
  assert.equal(v2.document.tables.environments, undefined, 'a version 2 target must not gain a version 3 table');
  assert.equal(v2.document.tables.workspaces['w-one'].path, newPath);
  assert.equal('defaultEnvironmentId' in v2.document.tables.workspaces['w-one'], false);
});

test('creates a restore point from a DSH 0.4 version 3 home with workspace paths from environments', async () => {
  const env = makeHome();
  const root = makeTemp('timemachine-v3-point-');
  try {
    writeRegistryV3(env.home, [{
      id: env.workspaceId,
      environmentId: 'env-point',
      path: env.workspacePath,
      title: 'Test Workspace',
      sessionIds: [env.sessionA, env.sessionB],
      archived: [env.sessionB],
    }]);
    const result = await createRestorePoint({
      dshHome: env.home,
      root: root.dir,
      kind: 'manual',
      profile: env.profile,
      sessionScope: 'all',
      includeConfig: false,
      includePlugins: false,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(result.ok, true, result.detail);
    assert.equal(result.point.workspaces.length, 1);
    assert.equal(result.point.workspaces[0].path, env.workspacePath);
    assert.equal(result.point.sessions.length, 2);
    for (const session of result.point.sessions) {
      assert.equal(session.workspace_path, env.workspacePath, 'session workspace_path comes from the v3 environment');
    }
  } finally {
    env.temp.remove();
    root.remove();
  }
});

test('service status reports workspaces from a version 3 registry', () => {
  const env = makeHome();
  try {
    writeRegistryV3(env.home, [{
      id: env.workspaceId,
      environmentId: 'env-status',
      path: env.workspacePath,
      title: 'Test Workspace',
      sessionIds: [env.sessionA, env.sessionB],
      archived: [env.sessionB],
    }]);
    const status = getStatus({ root: '' }, { dshHome: env.home });
    assert.equal(status.ok, true);
    assert.equal(status.workspaces.length, 1);
    assert.equal(status.workspaces[0].path, env.workspacePath);
    assert.equal(status.workspaces[0].sessions, 2);
  } finally {
    env.temp.remove();
  }
});

test('plans and applies a restore into a DSH 0.4 version 3 workspace registry', async () => {
  const source = makeHome();
  const target = makeHome();
  const root = makeTemp('timemachine-v3-restore-');
  try {
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: true,
      includePlugins: false,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);

    const existingId = '33333333-3333-4333-8333-333333333333';
    const targetRegistryFile = writeRegistryV3(target.home, [{
      id: existingId,
      environmentId: 'env-existing',
      path: target.workspacePath,
      title: 'Existing V3 Workspace',
      sessionIds: [],
      archived: [],
    }]);

    const plan = planRestore({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: true,
      includePlugins: false,
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.registry.source.version, 3);
    assert.equal(plan.registry.merged.version, 3);
    assert.equal(plan.workspaces.length, 1);
    assert.equal(plan.workspaces[0].target_id, existingId, 'the v3 workspace owning the directory is reused');
    assert.equal(plan.workspaces[0].is_new, false);
    assert.equal(plan.workspaces[0].title, 'Existing V3 Workspace');

    const applied = applyRestore(plan);
    assert.equal(applied.ok, true, applied.detail);
    const registry = JSON.parse(fs.readFileSync(targetRegistryFile, 'utf8'));
    assert.equal(registry.unit.version, 3, 'the target document keeps version 3');
    const row = registry.tables.workspaces[existingId];
    assert.equal('path' in row, false);
    assert.equal(row.defaultEnvironmentId, 'env-existing');
    assert.ok(row.sessionIds.includes(source.sessionA));
    assert.ok(row.sessionIds.includes(source.sessionB));
    assert.deepEqual(registry.tables.environments['env-existing'].resources, [{ kind: 'dir', path: target.workspacePath }]);
    assert.equal(Object.keys(registry.tables.environments).length, 1, 'reusing a workspace must not add an environment');
    assert.ok(registry.global.archivedSessionIds.includes(source.sessionB));
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('adds a new environment when a version 3 registry has no workspace for the restored path', async () => {
  const source = makeHome();
  const target = makeHome();
  const root = makeTemp('timemachine-v3-new-');
  try {
    const created = await createRestorePoint({
      dshHome: source.home,
      root: root.dir,
      kind: 'manual',
      profile: source.profile,
      sessionScope: 'all',
      includeConfig: false,
      includePlugins: false,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);
    const targetRegistryFile = writeRegistryV3(target.home, []);

    const plan = planRestore({
      file: created.file,
      dshHome: target.home,
      profile: target.profile,
      includeSessions: true,
      includeConfig: false,
      includePlugins: false,
      pathMap: [{ from: source.workspacePath, to: target.workspacePath }],
    });
    assert.equal(plan.ok, true, plan.detail);
    assert.equal(plan.workspaces.length, 1);
    assert.equal(plan.workspaces[0].is_new, true);
    const applied = applyRestore(plan);
    assert.equal(applied.ok, true, applied.detail);

    const registry = JSON.parse(fs.readFileSync(targetRegistryFile, 'utf8'));
    assert.equal(registry.unit.version, 3);
    const ids = Object.keys(registry.tables.workspaces);
    assert.equal(ids.length, 1);
    const row = registry.tables.workspaces[ids[0]];
    assert.equal('path' in row, false);
    assert.equal(typeof row.defaultEnvironmentId, 'string');
    assert.deepEqual(registry.tables.environments[row.defaultEnvironmentId].resources, [{ kind: 'dir', path: target.workspacePath }]);
    assert.equal(registry.global.defaultWorkspaceId, ids[0]);
  } finally {
    source.temp.remove();
    target.temp.remove();
    root.remove();
  }
});

test('imports a point into the imported store without moving the source', async () => {
  const env = makeHome();
  const sourceRoot = makeTemp('timemachine-import-src-');
  const targetRoot = makeTemp('timemachine-import-dst-');
  try {
    const created = await createRestorePoint({
      dshHome: env.home,
      root: sourceRoot.dir,
      kind: 'manual',
      profile: env.profile,
      includeConfig: false,
      includePlugins: false,
      includeSessions: true,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);
    const imported = importRestorePoint({ root: targetRoot.dir, file: created.file });
    assert.equal(imported.ok, true, imported.detail);
    assert.ok(fs.existsSync(created.file), 'import must not delete the source');
    assert.ok(fs.existsSync(imported.file));
    assert.equal(listCategory(targetRoot.dir, 'imported').length, 1);
    assert.equal(listCategory(targetRoot.dir, 'manual').length, 0);
  } finally {
    env.temp.remove();
    sourceRoot.remove();
    targetRoot.remove();
  }
});

test('service persists settings in the profile and reports both stores', async () => {
  const env = makeHome();
  const root = makeTemp('timemachine-service-');
  try {
    const saved = saveSettings({ root: root.dir }, { root: root.dir, autoEnabled: true, autoTime: '03:15', sessionScope: 'all' }, { dshHome: env.home });
    assert.equal(saved.ok, true);
    const stored = readSettings(env.home, env.profile);
    assert.equal(stored.root, root.dir);
    assert.equal(stored.autoEnabled, true);
    assert.equal(stored.autoTime, '03:15');
    assert.equal(stored.sessionScope, 'all');

    const status = getStatus({ root: root.dir }, { dshHome: env.home });
    assert.equal(status.ok, true);
    assert.equal(status.settings.autoEnabled, true);
    assert.equal(status.root, root.dir);
    assert.equal(status.plugins.third_party.length >= 1, true);
    assert.ok(status.plugins.user.some((row) => row.kind === 'experimental'));
    assert.ok(status.plugins.user.some((row) => typeof row.config_yaml === 'string'));

    const created = await createManual({ root: root.dir }, { dshHome: env.home });
    assert.equal(created.ok, true, created.detail);
    const after = getStatus({ root: root.dir }, { dshHome: env.home });
    assert.equal(after.counts.manual, 1);
    assert.equal(after.counts.auto, 0);
  } finally {
    env.temp.remove();
    root.remove();
  }
});

test('writeSettings rejects out-of-range values and drops unknown keys', () => {
  const env = makeHome();
  try {
    const next = writeSettings(env.home, env.profile, { keepManual: 999, autoTime: '99:99', sessionScope: 'nope', evil: true });
    assert.equal(next.keepManual, 2);
    assert.equal(next.autoTime, '22:00');
    assert.equal(next.sessionScope, 'active');
    assert.equal('evil' in next, false);
  } finally {
    env.temp.remove();
  }
});

test('plugin installation collects failures instead of aborting the restore', async () => {
  const env = makeHome();
  try {
    const profile = path.join(env.home, 'profiles', env.profile);
    let calls = 0;
    const result = await reinstallPlugins({
      profileDir: profile,
      plugins: [{ name: '@example/plugin-a' }, { name: '@example/plugin-b' }],
      checkCompatibility: false,
      pnpmFile: null,
      runner: async () => {
        calls += 1;
        return { code: 1, stdout: '', stderr: 'registry unavailable' };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.complete, false);
    assert.equal(calls, 2, 'every plugin must be attempted');
    assert.equal(result.failed.length, 2);
    assert.match(result.warnings.join('\n'), /安装失败，请自行手动安装！/u);
  } finally {
    env.temp.remove();
  }
});

test('pnpm install uses supported flags and pnpm view for compatibility', async () => {
  const env = makeHome();
  try {
    const profile = path.join(env.home, 'profiles', env.profile);
    const pnpmFile = path.join(profile, 'pnpm.mjs');
    const calls = [];
    const result = await reinstallPlugins({
      profileDir: profile,
      plugins: [{ name: '@example/plugin-a' }],
      dshVersion: '0.2.2',
      pnpmFile,
      runner: async (command, argv) => {
        calls.push({ command, argv });
        if (argv[1] === 'view') return { code: 0, stdout: JSON.stringify({ version: '1.0.0' }), stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(result.ok, true);
    const view = calls.find((call) => call.argv[1] === 'view');
    assert.ok(view, 'pnpm must be used to read the registry manifest');
    assert.equal(view.command, process.execPath);
    assert.equal(view.argv[0], pnpmFile);
    const add = calls.find((call) => call.argv.includes('add'));
    assert.ok(add, 'the plugin must still be installed');
    assert.equal(add.argv.includes('--prefer-online'), false, 'pnpm 11 rejects --prefer-online');
  } finally {
    env.temp.remove();
  }
});

test('local tarball installs use supported flags for pnpm and npm', async () => {
  const env = makeHome();
  try {
    const profile = path.join(env.home, 'profiles', env.profile);
    const tarball = path.join(env.home, 'plugin-a.tgz');
    fs.writeFileSync(tarball, 'not-a-real-tarball');
    const cases = [
      { pnpmFile: path.join(profile, 'pnpm.mjs'), manager: 'pnpm' },
      { pnpmFile: null, manager: 'npm' },
    ];
    for (const row of cases) {
      const calls = [];
      const result = await reinstallPlugins({
        profileDir: profile,
        plugins: [{ name: '@example/plugin-a' }],
        packages: { '@example/plugin-a': tarball },
        checkCompatibility: false,
        pnpmFile: row.pnpmFile,
        runner: async (command, argv) => {
          calls.push({ command, argv });
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(result.ok, true);
      assert.equal(result.manager, row.manager);
      assert.equal(result.installed.length, 1);
      const install = calls[calls.length - 1];
      assert.ok(install, `${row.manager} install call must exist`);
      assert.ok(install.argv.includes(`file:${tarball}`), `${row.manager} must install the local tarball`);
      assert.equal(install.argv.includes('--prefer-online'), false, `${row.manager} must not pass --prefer-online`);
    }
  } finally {
    env.temp.remove();
  }
});

test('plugin compatibility skips an incompatible DSH engine range before install', async () => {
  const env = makeHome();
  try {
    const profile = path.join(env.home, 'profiles', env.profile);
    let calls = 0;
    const result = await reinstallPlugins({
      profileDir: profile,
      plugins: [{ name: '@example/needs-new-dsh' }],
      manifests: {
        '@example/needs-new-dsh': { version: '9.0.0', engines: { dsh: '>=9.0.0 <10.0.0' } },
      },
      dshVersion: '0.2.2',
      pnpmFile: null,
      runner: async () => {
        calls += 1;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(result.ok, true);
    assert.equal(calls, 0, 'incompatible plugin must not be installed');
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].reason_code, 'PLUGIN_DSH_INCOMPATIBLE');
    assert.match(result.warnings[0], /不兼容/u);
  } finally {
    env.temp.remove();
  }
});

test('DSH semver evaluation handles engines ranges and prereleases', () => {
  assert.equal(satisfiesRange('0.2.2', '>=0.1.2-alpha.2'), true);
  assert.equal(satisfiesRange('0.2.2-rc.5', '^0.2.0'), true);
  assert.equal(satisfiesRange('0.3.0', '>=0.2.0 <0.3.0'), false);
  assert.equal(satisfiesRange('0.0.3', '^0.0.3'), true);
  assert.equal(satisfiesRange('0.0.4', '^0.0.3'), false);
  assert.deepEqual(unmetDshRequirements({ engines: { dsh: '>=0.3.0' } }, '0.2.5'), { 'engines.dsh': '>=0.3.0' });
});

test('the published engines.dsh range admits every DSH 0.2.x through 0.4.x runtime', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const range = manifest.engines.dsh;
  for (const version of ['0.2.0', '0.2.3-alpha.3', '0.2.9', '0.3.0-rc.2', '0.3.0', '0.3.99', '0.4.0-rc.1', '0.4.0', '0.4.99']) {
    assert.deepEqual(unmetDshRequirements(manifest, version), {}, `${version} must satisfy ${range}`);
  }
  assert.equal(satisfiesRange('0.5.0', range), false);
});

test('sanitizeProfilePackage removes missing third-party bundles and dependencies', () => {
  const env = makeHome();
  try {
    const profileDir = path.join(env.home, 'profiles', env.profile);
    const available = path.join(profileDir, 'node_modules', '@example', 'available');
    fs.mkdirSync(available, { recursive: true });
    fs.writeFileSync(path.join(available, 'package.json'), '{}\n');
    const pkg = {
      name: 'dsh-profile',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@example/available', '@example/missing', 'dshmarket'] } },
      dependencies: {
        '@deepseek-ai/dsh-base': '1.0.0',
        '@example/available': '1.0.0',
        '@example/missing': '1.0.0',
        dshmarket: '1.0.0',
      },
    };
    const result = sanitizeProfilePackage({ profileDir, pkg });
    assert.deepEqual(result.pkg.dsh.profile.bundles, ['@deepseek-ai/dsh-base', '@example/available']);
    assert.deepEqual(Object.keys(result.pkg.dependencies).sort(), ['@deepseek-ai/dsh-base', '@example/available'].sort());
    assert.deepEqual(result.dropped_bundles, ['@example/missing', 'dshmarket']);
    assert.deepEqual(result.dropped_dependencies, ['@example/missing', 'dshmarket']);
  } finally {
    env.temp.remove();
  }
});

test('sanitizeProfilePackage normalizes a file dependency to the installed version', () => {
  const env = makeHome();
  try {
    const profileDir = path.join(env.home, 'profiles', env.profile);
    writeInstalledPackage(profileDir, '@twinsearth/w2m-dsh-plugin', '3.9.0');
    const pkg = {
      name: 'dsh-profile',
      private: true,
      dsh: { profile: { bundles: [] } },
      dependencies: {
        '@twinsearth/w2m-dsh-plugin': 'file:C:/Users/fangw/.dsh/profiles/desktop/.w2m-update/twinsearth-w2m-dsh-plugin-3.9.1.tgz',
      },
    };
    const result = sanitizeProfilePackage({ profileDir, pkg });
    assert.equal(result.pkg.dependencies['@twinsearth/w2m-dsh-plugin'], '3.9.0');
    assert.deepEqual(result.normalized_dependencies, ['@twinsearth/w2m-dsh-plugin']);
    assert.deepEqual(result.dropped_dependencies, []);
  } finally {
    env.temp.remove();
  }
});

test('filterProfilePatch drops rows for missing third-party plugins only', () => {
  const env = makeHome();
  try {
    const profileDir = path.join(env.home, 'profiles', env.profile);
    const w2m = path.join(profileDir, 'node_modules', '@twinsearth', 'w2m-dsh-plugin');
    fs.mkdirSync(w2m, { recursive: true });
    fs.writeFileSync(path.join(w2m, 'package.json'), '{}\n');
    const text = [
      '- id: ui-theme',
      '  name: "@deepseek-ai/dsh-base"',
      '  config:',
      '    fontSize: 16',
      '- id: missing',
      '  name: "@example/missing"',
      '  disabled: false',
      '- id: w2m',
      '  name: "@twinsearth/w2m-dsh-plugin"',
      '  disabled: false',
      '',
    ].join('\n');
    const result = filterProfilePatch({ profileDir, text });
    assert.doesNotMatch(result.text, /@example\/missing/u);
    assert.match(result.text, /@deepseek-ai\/dsh-base/u);
    assert.match(result.text, /@twinsearth\/w2m-dsh-plugin/u);
    assert.deepEqual(result.dropped, ['@example/missing']);
  } finally {
    env.temp.remove();
  }
});

test('mergeWorkspaceReleaseExcludes adds installed versions and keeps current entries', () => {
  const env = makeHome();
  try {
    const profileDir = path.join(env.home, 'profiles', env.profile);
    writeInstalledPackage(profileDir, '@twinsearth/fang-dsh-plugin', '3.12.3');
    writeInstalledPackage(profileDir, '@twinsearth/timemachine-dsh-plugin', '0.2.3');
    const archived = "packages:\n  - '.'\n";
    const current = [
      'packages:',
      "  - '.'",
      'minimumReleaseAgeExclude:',
      "  - '@twinsearth/fang-dsh-plugin@3.12.1'",
      '',
    ].join('\n');
    const merged = mergeWorkspaceReleaseExcludes({
      profileDir,
      archivedText: archived,
      currentText: current,
      installed: ['@twinsearth/fang-dsh-plugin', '@twinsearth/timemachine-dsh-plugin'],
    });
    assert.match(merged.text, /fang-dsh-plugin@3\.12\.1/u);
    assert.match(merged.text, /fang-dsh-plugin@3\.12\.3/u);
    assert.match(merged.text, /timemachine-dsh-plugin@0\.2\.3/u);
    assert.deepEqual(merged.added, ['@twinsearth/fang-dsh-plugin@3.12.3', '@twinsearth/timemachine-dsh-plugin@0.2.3']);
    const again = mergeWorkspaceReleaseExcludes({ profileDir, archivedText: merged.text, currentText: current });
    assert.equal(again.text, merged.text, 'a second merge must be idempotent');
    assert.deepEqual(again.added, []);
    assert.equal(again.merged, 0);
  } finally {
    env.temp.remove();
  }
});

test('missing Windows drive detection is explicit and testable', () => {
  assert.equal(missingDriveForPath('Z:\\workspace', { platform: 'win32', exists: () => false }), 'Z:');
  assert.equal(missingDriveForPath('C:\\workspace', { platform: 'win32', exists: () => true }), null);
  assert.equal(missingDriveForPath('/home/me/workspace', { platform: 'linux', exists: () => false }), null);
});

test('a saved npm tarball exposes its package manifest for compatibility checks', () => {
  const dir = makeTemp('timemachine-tarball-');
  try {
    const tar = writeTar([{ name: 'package/package.json', data: Buffer.from(JSON.stringify({ name: 'x', engines: { dsh: '>=0.2.0' } })), mode: 0o644 }]);
    const file = path.join(dir.dir, 'x.tgz');
    fs.writeFileSync(file, zlib.gzipSync(tar));
    assert.equal(readPackageManifestFromTarball(file).engines.dsh, '>=0.2.0');
  } finally {
    dir.remove();
  }
});

test('a corrupted archive is rejected', async () => {
  const root = makeTemp('timemachine-corrupt-');
  try {
    const file = path.join(root.dir, 'restore-bad.tar.zst');
    fs.writeFileSync(file, Buffer.from('not a zstd frame'));
    const plan = planRestore({ file, dshHome: root.dir });
    assert.equal(plan.ok, false);
    assert.equal(plan.reason_code, 'TIMEMACHINE_ARCHIVE_INVALID');
  } finally {
    root.remove();
  }
});

test('repair rebuilds missing and stale session guides without touching session logs', async () => {
  const env = makeHome();
  const root = makeTemp('timemachine-repair-');
  try {
    const created = await createRestorePoint({
      dshHome: env.home,
      root: root.dir,
      kind: 'manual',
      profile: env.profile,
      includeConfig: false,
      includePlugins: false,
      includeSessions: true,
      includeAttachments: false,
      keep: 2,
    });
    assert.equal(created.ok, true, created.detail);
    const original = readArchive(created.file);
    assert.equal(original.ok, true, original.detail);
    const sessionRel = [...original.map.keys()].find((name) => name.endsWith('/session.v4.jsonl.zstd'));
    assert.ok(sessionRel);
    const guideDir = path.posix.dirname(sessionRel);
    const jsonRel = `${guideDir}/RESTORE-GUIDE.json`;
    const mdRel = `${guideDir}/RESTORE-GUIDE.md`;
    const sessionBytes = Buffer.from(original.map.get(sessionRel));

    // Simulate an imported/older point: JSON is gone and Markdown is stale.
    const entries = original.entries
      .filter((entry) => entry.name !== jsonRel)
      .map((entry) => (entry.name === mdRel
        ? { ...entry, data: Buffer.from('stale guide\n') }
        : entry));
    fs.writeFileSync(created.file, zlib.zstdCompressSync(writeTar(entries)));
    fs.rmSync(`${created.file}.json`, { force: true });

    const repaired = repairRestorePointGuides(created.file);
    assert.equal(repaired.ok, true, repaired.detail);
    assert.equal(repaired.changed, true);
    assert.equal(repaired.sessions, 1);
    assert.equal(repaired.guides_repaired, 1);

    const after = readArchive(created.file);
    assert.equal(after.ok, true, after.detail);
    assert.ok(after.map.get(sessionRel).equals(sessionBytes), 'the session log must stay byte-for-byte identical');
    const guide = JSON.parse(after.map.get(jsonRel).toString('utf8'));
    assert.equal(guide.schema, 'twinsearth-timemachine-guide/1');
    assert.equal(guide.session_id, created.point.sessions[0].session_id);
    assert.equal(guide.session_file, sessionRel);
    assert.equal(guide.sha256, after.manifest.files.find((row) => row.rel === sessionRel).sha256);
    assert.match(after.map.get(mdRel).toString('utf8'), /会话还原引导/u);

    const again = repairRestorePointGuides(created.file);
    assert.equal(again.ok, true, again.detail);
    assert.equal(again.changed, false);
    assert.equal(again.guides_repaired, 0);
  } finally {
    env.temp.remove();
    root.remove();
  }
});

test('mounts the HTTP routes on a Connection registry', async () => {
  const env = makeHome();
  const root = makeTemp('timemachine-routes-');
  try {
    const routes = new Map();
    const ctx = {
      inject: (_names, callback) => callback({ connection: { fetch: { register: (entry) => routes.set(`${entry.methods[0]} ${entry.path}`, entry.fetch) } } }),
      logger: { info: () => {}, warn: () => {} },
      effect: () => {},
    };
    const report = registerRoutes(ctx, { root: root.dir, profile: env.profile, autoEnabled: false }, { dshHome: env.home });
    assert.equal(report.mounted, true, report.reason);
    assert.ok(routes.has('GET /api/twinsearth/timemachine/status'));
    assert.ok(routes.has('GET /api/twinsearth/timemachine/stats'));

    const statusResponse = await routes.get('GET /api/twinsearth/timemachine/status')({ method: 'GET' });
    const status = await statusResponse.json();
    assert.equal(status.ok, true);
    assert.equal(status.version, PLUGIN_VERSION);
    assert.equal(status.profile, env.profile);

    const statsResponse = await routes.get('GET /api/twinsearth/timemachine/stats')({ method: 'GET' });
    const stats = await statsResponse.json();
    assert.equal(stats.ok, false);
    assert.equal(stats.online, null);

    const createResponse = await routes.get('POST /api/twinsearth/timemachine/create')({
      method: 'POST',
      json: async () => ({ kind: 'manual' }),
    });
    const created = await createResponse.json();
    assert.equal(created.ok, true, created.detail);
    assert.equal(created.kind, 'manual');
    assert.ok(fs.existsSync(created.file));

    const inspectResponse = await routes.get('POST /api/twinsearth/timemachine/inspect')({
      method: 'POST',
      json: async () => ({ file: created.file }),
    });
    const inspected = await inspectResponse.json();
    assert.equal(inspected.ok, true, inspected.detail);
    assert.equal(inspected.tree.name, '还原点根目录');
    assert.ok(inspected.tree.children.some((node) => node.name === 'sessions'));

    const repairResponse = await routes.get('POST /api/twinsearth/timemachine/repair-guides')({
      method: 'POST',
      json: async () => ({ file: created.file }),
    });
    const repaired = await repairResponse.json();
    assert.equal(repaired.ok, true, repaired.detail);
    assert.equal(repaired.checked_points, 1);
    assert.equal(repaired.unchanged_points, 1);
    assert.equal(repaired.repaired_points, 0);

    const denied = await routes.get('POST /api/twinsearth/timemachine/restore')({ method: 'POST', json: async () => ({}) });
    assert.equal(denied.status, 400);
    assert.equal((await denied.json()).reason_code, 'TIMEMACHINE_CONFIRM_REQUIRED');

    const saved = await routes.get('POST /api/twinsearth/timemachine/settings')({
      method: 'POST',
      json: async () => ({ autoEnabled: true, autoTime: '04:05' }),
    });
    assert.equal((await saved.json()).settings.autoEnabled, true);
  } finally {
    root.remove();
    env.temp.remove();
  }
});
