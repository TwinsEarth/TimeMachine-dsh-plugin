import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const BUNDLE = path.join(import.meta.dirname, '..', 'lib', 'client.js');

function loadClient(timers = null, createElement = null) {
  const source = fs.readFileSync(BUNDLE, 'utf8');
  let exports = null;
  const loaded = [];
  const context = {
    console,
    window: {
      location: { reload: () => {} },
      ...(timers === null ? {} : { setTimeout: timers.setTimeout, clearTimeout: timers.clearTimeout }),
      __ModuleLoader__: {
        load: (entry) => {
          loaded.push(entry.id);
          exports = entry.factory((id) => {
            assert.equal(id, 'react');
            return {
              createElement: createElement ?? (() => null),
              useCallback: (fn) => fn,
              useEffect: () => {},
              useMemo: (fn) => fn(),
              useRef: () => ({ current: null }),
              useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
            };
          });
        },
      },
    },
  };
  vm.runInNewContext(source, context, { filename: BUNDLE });
  assert.deepEqual(loaded, ['@twinsearth/timemachine-dsh-plugin']);
  return exports;
}

function fakeContext() {
  const registered = [];
  const disposed = [];
  const selected = [];
  const slots = {
    inject: (_seat, factory) => {
      factory();
      return () => disposed.push(_seat);
    },
    register: (options) => {
      registered.push(options);
    },
  };
  const ctx = {
    slots,
    layout: { selectPanel: (id) => selected.push(id) },
    get: (name) => (name === 'layout' ? ctx.layout : undefined),
    effect: () => {},
  };
  return { registered, disposed, selected, ctx };
}

test('the browser bundle mounts all three UI surfaces and disposes them', () => {
  const client = loadClient();
  assert.equal(typeof client.apply, 'function');
  assert.equal(Array.from(client.inject).join(','), 'slots,layout');
  assert.equal(typeof client.MainPage, 'function');
  assert.equal(typeof client.SettingsGeneralRow, 'function');
  assert.equal(typeof client.SidebarEntry, 'function');

  const { registered, disposed, ctx } = fakeContext();
  const dispose = client.apply(ctx);
  assert.deepEqual(registered.map((row) => row.name), ['settings.general.item', 'sidebar.panellist', 'main']);
  assert.deepEqual(registered.map((row) => row.id ?? row.key), ['timemachine-general', 'timemachine', 'timemachine']);
  const general = registered.find((row) => row.name === 'settings.general.item');
  const sidebar = registered.find((row) => row.name === 'sidebar.panellist');
  const main = registered.find((row) => row.name === 'main');
  assert.equal(typeof general.inject().open, 'function');
  assert.equal(typeof general.inject().onRestoreDone, 'function');
  assert.equal(sidebar.order, -100);
  assert.equal(sidebar.label(), '一键还原点');
  assert.equal(main.label(), 'DeepSeekHarness：一键还原点');
  dispose();
  assert.equal(disposed.length, 3);
});

test('the side entry label follows macOS and Windows', () => {
  const client = loadClient();
  assert.equal(client.sidebarLabel('MacIntel'), '时间机器');
  assert.equal(client.sidebarLabel('macOS'), '时间机器');
  assert.equal(client.sidebarLabel('Win32'), '一键还原点');
  assert.equal(client.sidebarLabel('Linux x86_64'), '一键还原点');
});

test('the panel title follows macOS and Windows', () => {
  const client = loadClient();
  assert.equal(client.panelTitle('MacIntel'), 'DeepSeekHarness：时间机器');
  assert.equal(client.panelTitle('macOS'), 'DeepSeekHarness：时间机器');
  assert.equal(client.panelTitle('Win32'), 'DeepSeekHarness：一键还原点');
  assert.equal(client.panelTitle('Linux x86_64'), 'DeepSeekHarness：一键还原点');
});

test('full panel wraps its body in a mouse-scrollable region', () => {
  const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
  const client = loadClient(null, createElement);
  const page = client.MainPage({});
  assert.equal(page.props.className, 'tm-page');
  const scroll = page.children[0];
  assert.equal(scroll.props.className, 'tm-pageScroll');
  assert.equal(scroll.props['data-tm-scroll'], 'true');
});

test('the sidebar entry auto-hides after 10 seconds and the caption after 30', () => {
  const jobs = [];
  let nextId = 1;
  const timers = {
    setTimeout: (fn, ms) => {
      const id = nextId++;
      jobs.push({ id, fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      const index = jobs.findIndex((job) => job.id === id);
      if (index >= 0) jobs.splice(index, 1);
    },
  };
  const client = loadClient(timers);
  assert.equal(client.SIDEBAR_AUTO_HIDE_MS, 10_000);
  assert.equal(client.CAPTION_AUTO_HIDE_MS, 30_000);
  const { ctx, disposed } = fakeContext();
  const dispose = client.apply(ctx);
  const sidebarJob = jobs.find((job) => job.ms === client.SIDEBAR_AUTO_HIDE_MS);
  assert.ok(sidebarJob, 'the sidebar entry must be scheduled to hide');
  sidebarJob.fn();
  assert.deepEqual(disposed, ['sidebar.panellist']);
  dispose();
});

test('quick restore picks the newest local manual or automatic point', () => {
  const client = loadClient();
  const latest = client.latestLocalPoint({
    stores: {
      manual: { points: [{ file: 'manual-newer.tar.zst', ok: true, point: { created_at: '2026-12-03T09:00:00Z' } }] },
      auto: { points: [{ file: 'auto-older.tar.zst', ok: true, point: { created_at: '2026-12-03T08:00:00Z' } }] },
      imported: { points: [{ file: 'imported.tar.zst', ok: true, point: { created_at: '2026-12-03T10:00:00Z' } }] },
    },
  });
  assert.equal(latest.file, 'manual-newer.tar.zst');
});

test('folder details lists every healthy point and opens only one tree branch', () => {
  const client = loadClient();
  const status = {
    stores: {
      manual: { points: [{ file: 'manual.tar.zst', ok: true, point: { created_at: '2026-12-03T09:00:00Z', kind: 'manual' } }] },
      auto: { points: [{ file: 'auto.tar.zst', ok: true, point: { created_at: '2026-12-03T08:00:00Z', kind: 'auto' } }] },
      imported: { points: [
        { file: 'imported.tar.zst', ok: true, point: { created_at: '2026-12-03T10:00:00Z', kind: 'imported' } },
        { file: 'broken.tar.zst', ok: false },
      ] },
    },
  };
  const rows = client.allPointRows(status);
  assert.deepEqual(Array.from(rows, (row) => row.file), ['imported.tar.zst', 'manual.tar.zst', 'auto.tar.zst']);
  assert.equal(client.defaultFolderFile(status), 'imported.tar.zst');
  assert.equal(client.defaultFolderFile({ stores: {} }), null);
  assert.equal(client.isTreePathOpen('', null), true);
  assert.equal(client.isTreePathOpen('sessions', 'sessions/project/session'), true);
  assert.equal(client.isTreePathOpen('profiles', 'sessions/project/session'), false);
  assert.equal(typeof client.FolderDetails, 'function');
  assert.equal(typeof client.FolderTree, 'function');
});

test('folder tree renders descriptions and one open branch', () => {
  const createElement = (type, props, children) => ({ type, props: props ?? {}, children });
  const client = loadClient(null, createElement);
  const root = {
    name: '还原点根目录',
    path: '',
    type: 'dir',
    description: '整个还原点压缩包',
    files: 5,
    children: [
      {
        name: 'sessions',
        path: 'sessions',
        type: 'dir',
        description: '会话目录',
        files: 3,
        children: [{
          name: 'project',
          path: 'sessions/project',
          type: 'dir',
          description: '项目分组',
          files: 2,
          children: [{
            name: 'session',
            path: 'sessions/project/session',
            type: 'dir',
            description: '单个会话目录',
            files: 2,
            children: [],
          }],
        }],
      },
      {
        name: 'profiles',
        path: 'profiles',
        type: 'dir',
        description: 'DSH profile 目录',
        files: 1,
        children: [{
          name: 'desktop',
          path: 'profiles/desktop',
          type: 'dir',
          description: 'profile 子节点',
          files: 1,
          children: [],
        }],
      },
      { name: 'manifest.json', path: 'manifest.json', type: 'file', description: '清单文件', bytes: 1234 },
    ],
  };

  const sessionsView = JSON.stringify(client.FolderTree({ root, openPath: 'sessions/project', onToggle: () => {} }));
  assert.match(sessionsView, /会话目录/);
  assert.match(sessionsView, /单个会话目录/);
  assert.match(sessionsView, /清单文件/);
  assert.doesNotMatch(sessionsView, /profile 子节点/, 'the other branch stays collapsed');

  const profilesView = JSON.stringify(client.FolderTree({ root, openPath: 'profiles', onToggle: () => {} }));
  assert.match(profilesView, /profile 子节点/);
  assert.doesNotMatch(profilesView, /单个会话目录/, 'switching branches collapses the first one');
});

test('the panel header carries version and live install badges', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8');
  assert.match(source, /Time Machine v\$\{version\}/u);
  assert.match(source, /data-tm-version/u);
  assert.match(source, /data-tm-metrics/u);
  assert.match(source, /在线 /u);
  assert.match(source, /7日 /u);
  assert.match(source, /安装 /u);
  assert.match(source, /useStats/u);
});

test('the bundle names the bare package so the loader can find package.json', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8');
  assert.match(source, /id: '@twinsearth\/timemachine-dsh-plugin'/u);
  assert.doesNotMatch(source, /id: '@twinsearth\/timemachine-dsh-plugin\//u);
});
