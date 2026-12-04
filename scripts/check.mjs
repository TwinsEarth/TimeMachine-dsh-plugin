/**
 * Static delivery checks. They do not launch DSH and do not touch a profile.
 *
 *   node scripts/check.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { apply, registerRoutes, ROUTE_PATHS } from '../src/plugin.mjs';
import { createRestorePoint } from '../src/point.mjs';
import { reinstallPlugins, resolvePnpm } from '../src/plugins.mjs';
import { normalizeSettings, DEFAULT_SETTINGS } from '../src/service.mjs';

const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const plugin = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
const client = fs.readFileSync(path.join(root, 'lib', 'client.js'), 'utf8');
const localeEn = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'en.json'), 'utf8'));
const localeZh = JSON.parse(fs.readFileSync(path.join(root, 'locale', 'zh.json'), 'utf8'));
const detailZh = fs.readFileSync(path.join(root, 'docs', 'DETAIL.zh.md'), 'utf8');
const failures = [];

const check = (label, work) => {
  try {
    work();
    process.stdout.write(`ok   ${label}\n`);
  } catch (error) {
    failures.push({ label, detail: error instanceof Error ? error.message : String(error) });
    process.stdout.write(`FAIL ${label}: ${failures.at(-1).detail}\n`);
  }
};

check('package name and version', () => {
  assert.equal(pkg.name, '@twinsearth/timemachine-dsh-plugin');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/u);
  const versionSource = fs.readFileSync(path.join(root, 'src', 'version.mjs'), 'utf8');
  const match = versionSource.match(/PLUGIN_VERSION = '([^']+)'/u);
  assert.ok(match, 'src/version.mjs must export PLUGIN_VERSION');
  assert.equal(match[1], pkg.version);
});

check('package exposes a server and a browser half', () => {
  assert.equal(pkg.main, 'lib/index.js');
  assert.equal(pkg.exports['.'], './lib/index.js');
  assert.equal(pkg.exports['./client'], './lib/client.js');
  assert.equal(pkg.dsh?.plugin, true);
  assert.equal(pkg.dsh?.client?.platform, 'web');
  assert.equal(pkg.dsh?.bundle?.patch, 'cordis.patch.yml');
});

check('marketplace discovery metadata is complete', () => {
  assert.match(pkg.repository?.url ?? '', /github\.com\/TwinsEarth\/TimeMachine-dsh-plugin/u);
  assert.equal(pkg.homepage, 'https://github.com/TwinsEarth/TimeMachine-dsh-plugin#readme');
  assert.match(pkg.bugs?.url ?? '', /github\.com\/TwinsEarth\/TimeMachine-dsh-plugin\/issues/u);
  assert.equal(pkg.publishConfig?.access, 'public');
});

check('plugin display metadata is localized and carries the five capabilities', () => {
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.ok(pkg.files.includes('locale'), 'locale files must be shipped');
  assert.equal(localeZh.meta.title, 'DeepSeekHarness：一键还原点');
  assert.equal(localeZh.meta.description, 'DSH 一键还原点：\n1.手动/自动双还原点\n2.会话与工作区完整备份\n3.第三方插件 latest 重装\n4.配置迁移与一键还原\n5.一键修复会话引导');
  assert.equal(localeZh.meta.detail, 'docs/DETAIL.zh.md');
  assert.equal(localeEn.meta.title, 'DeepSeekHarness: Restore Point');
  assert.match(detailZh, /1\. 手动\/自动双还原点/u);
  assert.match(detailZh, /5\. 一键修复会话引导/u);
  assert.match(plugin.description, /一键修复会话引导/u);
});

check('client bundle keeps the adaptive panel title', () => {
  assert.match(client, /function panelTitle\(/u);
  assert.match(client, /DeepSeekHarness：时间机器/u);
  assert.match(client, /DeepSeekHarness：一键还原点/u);
  assert.match(client, /h\('h2', \{ className: 'tm-title' \}, panelTitle\(\)\)/u);
  assert.match(client, /label: \(\) => panelTitle\(\)/u);
});

check('full panel has a draggable scrollbar and mouse wheel scrolling', () => {
  assert.match(client, /\.tm-pageScroll\{[^}]*overflow-y:auto/u);
  assert.match(client, /\.tm-pageScroll\{[^}]*overscroll-behavior:contain/u);
  assert.match(client, /\.tm-pageScroll::-webkit-scrollbar-thumb/u);
  assert.match(client, /data-tm-scroll/u);
  assert.match(client, /scrollbar-width:thin/u);
});

check('folder details selects the newest point by default', () => {
  assert.match(client, /function defaultFolderFile\(/u);
  assert.match(client, /defaultFolderFile\(status\)/u);
  assert.match(client, /void loadFolder\(latest\)/u);
});

check('plugin icon is a packaged 512x512 PNG under the market size limit', () => {
  assert.equal(pkg.icon, './icon.png');
  assert.ok(pkg.files.includes('icon.png'), 'icon.png must be shipped');
  const bytes = fs.readFileSync(path.join(root, 'icon.png'));
  assert.equal(bytes.subarray(1, 4).toString('ascii'), 'PNG');
  assert.equal(bytes.readUInt32BE(16), 512);
  assert.equal(bytes.readUInt32BE(20), 512);
  assert.ok(bytes.length <= 256 * 1024, 'icon must stay below 256 KiB');
});

check('sidebar auto-hides but the title-bar tag remains visible', () => {
  assert.match(client, /SIDEBAR_AUTO_HIDE_MS = 10_000/u);
  assert.match(client, /CAPTION_DISCOVERY_MS = 30_000/u);
  assert.doesNotMatch(client, /CAPTION_AUTO_HIDE_MS/u);
  assert.match(client, /scheduleAutoHide\(sidebarDisposer, SIDEBAR_AUTO_HIDE_MS\)/u);
});

check('restore UI exposes yellow plugin warnings and red missing-drive guidance', () => {
  assert.match(client, /安装失败，请自行手动安装！/u);
  assert.match(client, /tm-banner\.warn/u);
  assert.match(client, /本机没有该存储盘/u);
  assert.match(client, /请修改工作区文件夹/u);
  assert.match(client, /tm-input-error/u);
});

check('plugin compatibility is checked before installation', () => {
  const compat = fs.readFileSync(path.join(root, 'src', 'plugin-compat.mjs'), 'utf8');
  const installer = fs.readFileSync(path.join(root, 'src', 'plugins.mjs'), 'utf8');
  assert.match(compat, /export function satisfiesRange/u);
  assert.match(compat, /export function unmetDshRequirements/u);
  assert.match(installer, /PLUGIN_DSH_INCOMPATIBLE/u);
  assert.match(installer, /安装失败，请自行手动安装！/u);
  assert.doesNotMatch(installer, /--prefer-online/u);
});

check('restore merges the pnpm minimumReleaseAge allowlist', () => {
  const plugins = fs.readFileSync(path.join(root, 'src', 'plugins.mjs'), 'utf8');
  const restore = fs.readFileSync(path.join(root, 'src', 'restore.mjs'), 'utf8');
  assert.match(plugins, /export function mergeWorkspaceReleaseExcludes/u);
  assert.match(plugins, /minimumReleaseAgeExclude/u);
  assert.match(restore, /mergeWorkspaceReleaseExcludes/u);
  assert.match(restore, /pnpm-workspace\.yaml/u);
});

check('Windows application menu patch keeps the restore-point item visible', () => {
  const menuPatch = fs.readFileSync(path.join(root, 'scripts', 'host-menu-patch.mjs'), 'utf8');
  assert.match(menuPatch, /DSH一键还原点/u);
  assert.match(menuPatch, /visible: true/u);
});

check('plugin.json matches package version', () => {
  assert.equal(plugin.name, 'DeepSeekHarness：一键还原点');
  assert.equal(plugin.version, pkg.version);
  assert.equal(plugin.entry, 'lib/index.js');
  assert.equal(plugin.client, 'lib/client.js');
});

check('cordis patch uses insert and the bare package name', () => {
  assert.match(patch, /^- insert:$/mu);
  assert.match(patch, /name: '@twinsearth\/timemachine-dsh-plugin'/u);
  assert.doesNotMatch(patch, /name: '@twinsearth\/timemachine-dsh-plugin\//u);
  assert.match(patch, /id: timemachine/u);
});

check('client bundle names the bare package once', () => {
  const matches = client.match(/id: '@twinsearth\/timemachine-dsh-plugin'/gu) ?? [];
  assert.equal(matches.length, 1);
  assert.doesNotMatch(client, /id: '@twinsearth\/timemachine-dsh-plugin\//u);
});

check('client bundle requires react only', () => {
  const required = [...client.matchAll(/require\('([^']+)'\)/gu)].map((match) => match[1]);
  assert.deepEqual([...new Set(required)], ['react']);
});

check('client bundle mounts the Windows caption entry', () => {
  assert.match(client, /data-windows-menu/u);
  assert.match(client, /element\.textContent = '还原点'/u);
  assert.match(client, /data-timemachine-caption/u);
});

check('client bundle exposes the three general actions and adaptive sidebar entry', () => {
  assert.match(client, /立即备份/u);
  assert.match(client, /一键还原/u);
  assert.match(client, /打开完整面板/u);
  assert.match(client, /时间机器/u);
  assert.match(client, /order: -100/u);
});

check('full panel places the folder tree second to last', () => {
  const list = client.indexOf("'data-tm-list'");
  const folder = client.indexOf('h(FolderDetails, {');
  const advanced = client.indexOf('说明与边界');
  assert.ok(list >= 0 && folder > list, 'folder details must follow the point list');
  assert.ok(advanced > folder, 'folder details must sit before the advanced notes');
  assert.match(client, /文件夹详情/u);
  assert.match(client, /data-tm-tree/u);
  assert.match(client, /isTreePathOpen/u);
  assert.match(client, /同一时间只展开一个目录/u);
  assert.match(client, /onFolder: showFolder/u);
});

check('client bundle offers the green session-guide repair action', () => {
  assert.match(client, /\.tm-btn\.success\{/u);
  assert.match(client, /一键修复会话引导/u);
  assert.match(client, /\/repair-guides/u);
  assert.match(client, /className: 'tm-btn success'/u);
});

check('server exposes guide repair and rewrites the archive', () => {
  const repair = fs.readFileSync(path.join(root, 'src', 'guide-repair.mjs'), 'utf8');
  const service = fs.readFileSync(path.join(root, 'src', 'service.mjs'), 'utf8');
  assert.match(repair, /RESTORE-GUIDE\.json/u);
  assert.match(repair, /readArchive\(target, \{ verify: false \}\)/u);
  assert.match(repair, /writeTar\(entries\)/u);
  assert.match(service, /repairRestorePointGuides/u);
  assert.equal(ROUTE_PATHS.repairGuides, '/api/twinsearth/timemachine/repair-guides');
});

check('server returns the tree on create and inspect', () => {
  const point = fs.readFileSync(path.join(root, 'src', 'point.mjs'), 'utf8');
  const service = fs.readFileSync(path.join(root, 'src', 'service.mjs'), 'utf8');
  assert.match(point, /tree: buildPointTree\(manifest, point, entries\)/u);
  assert.match(point, /export function inspectRestorePoint/u);
  assert.match(service, /inspectRestorePoint/u);
  assert.match(service, /tree: row\.tree/u);
});

check('client bundle makes third-party plugin restore an explicit opt-in', () => {
  assert.match(client, /安装并还原第三方插件/u);
  assert.match(client, /installPlugins/u);
  assert.match(client, /useSavedPackages/u);
});

const serverEntry = await import(new URL('../lib/index.js', import.meta.url));

check('server entry exports apply and inject', () => {
  assert.equal(typeof serverEntry.apply, 'function');
  assert.equal(typeof serverEntry.registerRoutes, 'function');
  assert.ok(Array.isArray(serverEntry.inject));
});

check('routes are unique and under one prefix', () => {
  const paths = Object.values(ROUTE_PATHS);
  assert.equal(new Set(paths).size, paths.length);
  for (const row of paths) assert.match(row, /^\/api\/twinsearth\/timemachine\//u);
});

check('default settings keep two manual and two automatic points', () => {
  const settings = normalizeSettings({});
  assert.equal(settings.keepManual, 2);
  assert.equal(settings.keepAuto, 2);
  assert.equal(settings.sessionScope, 'active');
  assert.equal(settings.includePluginPackages, false);
  assert.deepEqual(Object.keys(settings).sort(), Object.keys(DEFAULT_SETTINGS).sort());
});

check('server applies with a fake context', () => {
  const routes = [];
  const ctx = {
    inject: (_names, callback) => callback({ connection: { fetch: { register: (entry) => routes.push(entry) } } }),
    effect: () => {},
    logger: { info: () => {}, warn: () => {} },
  };
  const dshHome = fs.mkdtempSync(path.join(process.env.TEMP ?? root, 'timemachine-check-'));
  try {
    const dispose = apply(ctx, {}, { dshHome, telemetry: null });
    assert.equal(typeof dispose, 'function');
    assert.equal(routes.length, Object.keys(ROUTE_PATHS).length + 2);
    dispose();
  } finally {
    fs.rmSync(dshHome, { recursive: true, force: true });
  }
});

check('no credential filenames are opened by the backup scanner', () => {
  assert.equal(typeof createRestorePoint, 'function');
  const scan = fs.readFileSync(path.join(root, 'src', 'scan.mjs'), 'utf8');
  assert.match(scan, /CREDENTIAL_NAMES/u);
  assert.match(scan, /\.credentials\.yaml/u);
  assert.match(scan, /xclient/u);
});

check('the installer prefers pnpm and falls back to npm', () => {
  assert.equal(typeof reinstallPlugins, 'function');
  const pnpm = resolvePnpm();
  assert.ok(pnpm === null || fs.existsSync(pnpm), `pnpm path should exist or be null: ${pnpm}`);
});

check('no test fixtures or temporary restore points are inside the package', () => {
  for (const name of ['test', 'scripts']) {
    assert.equal(pkg.files.includes(name), false, `${name} must not ship`);
  }
});

if (failures.length > 0) {
  process.stdout.write(`\n${failures.length} check(s) failed\n`);
  process.exitCode = 1;
} else {
  process.stdout.write('\nall static checks passed\n');
}
