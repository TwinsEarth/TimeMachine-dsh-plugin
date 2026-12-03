import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const BUNDLE = path.join(import.meta.dirname, '..', 'lib', 'client.js');

function loadClient() {
  const source = fs.readFileSync(BUNDLE, 'utf8');
  let exports = null;
  const loaded = [];
  const context = {
    console,
    window: {
      location: { reload: () => {} },
      __ModuleLoader__: {
        load: (entry) => {
          loaded.push(entry.id);
          exports = entry.factory((id) => {
            assert.equal(id, 'react');
            return {
              createElement: () => null,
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

test('the browser bundle mounts all three UI surfaces and disposes them', () => {
  const client = loadClient();
  assert.equal(typeof client.apply, 'function');
  assert.equal(Array.from(client.inject).join(','), 'slots,layout');
  assert.equal(typeof client.MainPage, 'function');
  assert.equal(typeof client.SettingsGeneralRow, 'function');
  assert.equal(typeof client.SidebarEntry, 'function');

  const registered = [];
  const disposed = [];
  const slots = {
    inject: (_seat, factory) => {
      factory();
      return () => disposed.push(_seat);
    },
    register: (options) => {
      registered.push(options);
    },
  };
  const selected = [];
  const ctx = {
    slots,
    layout: { selectPanel: (id) => selected.push(id) },
    get: (name) => (name === 'layout' ? ctx.layout : undefined),
    effect: () => {},
  };
  const dispose = client.apply(ctx);
  assert.deepEqual(registered.map((row) => row.name), ['settings.general.item', 'sidebar.panellist', 'main']);
  assert.deepEqual(registered.map((row) => row.id ?? row.key), ['timemachine-general', 'timemachine', 'timemachine']);
  const general = registered.find((row) => row.name === 'settings.general.item');
  const sidebar = registered.find((row) => row.name === 'sidebar.panellist');
  assert.equal(typeof general.inject().open, 'function');
  assert.equal(typeof general.inject().onRestoreDone, 'function');
  assert.equal(sidebar.order, -100);
  assert.equal(sidebar.label(), '一键还原点');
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

test('the bundle names the bare package so the loader can find package.json', () => {
  const source = fs.readFileSync(BUNDLE, 'utf8');
  assert.match(source, /id: '@twinsearth\/timemachine-dsh-plugin'/u);
  assert.doesNotMatch(source, /id: '@twinsearth\/timemachine-dsh-plugin\//u);
});
