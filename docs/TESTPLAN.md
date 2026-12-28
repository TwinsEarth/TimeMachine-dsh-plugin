# 测试计划与结果

## 1. 自动化测试

命令：

```powershell
npm test
npm run check
npm run pack-check
```

测试文件：

- `test/timemachine.test.mjs`：11 项服务端/路由用例
- `test/client-bundle.test.mjs`：9 项浏览器 bundle 用例（合计 20）

覆盖矩阵：

| # | 用例 | 断言重点 |
| --- | --- | --- |
| 1 | 创建手动还原点 | 归档存在、活跃范围排除归档、每个会话有 guide、凭据不进归档、第三方清单非空 |
| 2 | 会话范围 | active / all / archived 三种选择 |
| 3 | 保留份数 | 同一 store 只留最新 N 份 |
| 4 | 计划 + 还原 | 计划无 buffer、还原写会话/注册表/配置、header 可读 |
| 5 | 跳过插件安装 | `installPlugins:false` 时仍写工作区，生成预还原副本 |
| 6 | 实时注册 | fake `workspaceRegistry` 创建/复用工作区、attachSession、返回 display、`restart_required=false` |
| 7 | 导入 | 复制到 imported，源文件保留 |
| 8 | 设置持久化 | settings.json 落库、manual/auto 两类 store 状态、插件清单 |
| 9 | 设置校验 | 越界值拒绝、未知键丢弃 |
| 10 | 损坏归档 | 拒绝并给出 reason_code |
| 11 | HTTP 路由 | 假 Connection registry 挂载、status/create/confirm 校验/settings |
| 12 | 客户端 bundle | 三个槽位注册、卸载、包名裸 specifier、`slots,layout` 注入 |
| 13 | 客户端包名 | bundle id 不含子路径 |
| 14 | 标题栏备用入口 | bundle 含 `data-windows-menu`、`还原点`、`data-timemachine-caption` |
| 15 | 第三方插件手动开关 | bundle 含「安装并还原第三方插件」、`installPlugins`、`useSavedPackages` |
| 16 | 通用设置快捷入口 / 侧栏自适应 | bundle 含「立即备份」「一键还原」「打开完整面板」「时间机器」、`order: -100` |
| 17 | 文件夹结构树 | 创建返回 `tree`；根目录、顶层文件、`sessions/`、中文说明与精确大小；`/inspect` 返回同一棵树 |
| 18 | 单分支展开 / 默认最新 | 所有健康还原点进入下拉框；`isTreePathOpen` 只展开目标路径与祖先链，其他分支折叠；`defaultFolderFile` 选创建时间最新的健康项，空 store 返回 `null` |
| 19 | 树渲染 | 自定义 `createElement` 断言中文说明、文件大小、切换分支后旧分支折叠 |
| 20 | 标题自适应 | `panelTitle('Win32')` 返回「DeepSeekHarness：一键还原点」，`panelTitle('MacIntel')` 返回「DeepSeekHarness：时间机器」；`main` 槽位 label 同步 |
| 21 | 面板滚动容器 | `MainPage` 输出 `.tm-page > .tm-pageScroll[data-tm-scroll=true] > .tm-pageBody`；静态检查 `overflow-y:auto`、`overscroll-behavior:contain`、WebKit thumb 与 `scrollbar-width:thin` |

> 矩阵按断言主题列出，部分用例同时覆盖多个主题；自动化用例总数为 20。

## 2. 零残留

- 所有用例使用 `fs.mkdtemp` 临时 DSH home / root，结束后 `rmSync`。
- 测试不读取也不写入真实 `C:\Users\<user>\.dsh`。
- 路由用例的 `ctx.effect` 是空实现，不启动真实调度器。
- 真机验证使用 `E:\DBH\_tm-real-test` 独立根目录，验证后手工清理。

## 3. 真机验证记录（2026-12-03）

环境：Windows，DSH `0.2.2-rc.5`，profile `desktop`。

### 3.1 真实配置备份

- 范围：配置 + 插件清单，不含会话
- 结果：成功，12,358 bytes
- 配置 4 个、注册表 1 个、第三方插件 11 个

### 3.2 真实全量会话备份

- 范围：活跃会话 + 附件 + 配置
- 结果：成功
- 198 个会话、16 个附件、4 个配置、1 个注册表、198 个 guide
- 归档 188,980,141 bytes（约 180 MiB）
- 耗时 23.6 秒
- 输出：`E:\DBH\_tm-real-test\manual\restore-20261203-070436.tar.zst`

### 3.3 隔离还原

- 目标：临时 DSH home（`test/helpers.mjs#makeHome`）
- 计划：198 个会话，6 个工作区，插件 0（`includePlugins:false`）
- 执行：`applyRestore` 成功
- 工作区：DS / 2Xray / default-workspace / IM2A / IM / Master
- 说明：目标会话文件、注册表、配置均已写入临时 home；未触碰真实 profile

### 3.4 临时真实宿主 UI 验收（0.1.0，profile `tmtest`，未触碰 `desktop`）

- 通过 DSH CLI plugin manager 将 tarball 安装到临时 DSH home 的 `tmtest` profile
- 启动 `dsh --profile tmtest --no-open --port 43124`，`/api/twinsearth/timemachine/health` 返回 200
- 通用设置出现「DSH 一键还原点」行，含「立即备份」「打开」
- 左上角侧栏出现「DSH 一键还原点」入口，点击后打开主面板
- 主面板 UI 成功创建手动还原点（手动 2 份）
- 开启定时还原点并点击「立即生成一份」，自动还原点创建成功（自动 1 份，与手动分开显示）
- 点击「还原」成功打开确认弹窗，显示会话/附件/配置/插件统计与「确认还原」
- **发现并修复**：客户端未声明 `layout` 注入，真实宿主报 `cannot get property "layout" without inject`，导致 UI 不挂载；已在 `lib/client.js` 的 `exports.inject` 中补充 `layout`，重新打包安装后复测通过
- 说明：该验收使用临时 profile，真实 `desktop` profile 仍未安装插件，遵守“禁止碰 DSH 客户端 profile”红线

### 3.5 真实会话实时注册与自动打开（临时 home `E:\DBH\_tm-dshhome`）

- 真实还原点含 198 个会话、6 个工作区、4 个配置、1 个注册表
- API 还原结果：`live_registration.ok=true`、`restart_required=false`、198 sessions、6 workspaces、耗时 26.1s
- 工作区映射：
  - `E:\DSH\DS` -> `E:\DBH\_tm-livehome\ws\DS`
  - `E:\DB\2Xray` -> `...\2Xray`
  - `C:\Users\<用户名>\Documents\deepseek-harness\default-workspace` -> `...\default-workspace`
  - `E:\DSH\DS\IM2A` -> `...\IM2A`
  - `E:\WB\IM` -> `...\IM`
  - `E:\DSH\DS\Master` -> `...\Master`
- UI 单会话测试点 `restore-20261203-075216.tar.zst`（真实会话 `19c62d28-6590-4b06-a2ce-030a5fa955b5`）还原后：
  - 页面标题变为「OpenClaw 插件接线与端点实现 — DeepSeek Harness」
  - header 显示工作区 `DS` / 会话标题
  - 会话正文完整渲染
- **发现并修复**：
  - 客户端直接属性访问 `ctx.uiWorkspace` / `ctx.sessions` 报 `cannot get property "uiWorkspace" without inject`，整个客户端模块不激活；改为 `ctx.get('uiWorkspace')` / `ctx.get('sessions')`。
  - `openRestored` 在 mount 时捕获服务导致服务未就绪时自动打开失败；改为调用时动态 `ctx.get`。
  - `ctx.effect` 清理块会删除 `window.__DSH_TIMEMACHINE_OPEN__`；移除 cleanup，改由 `mount` 返回的 `dispose` 清理。
  - `tab.evaluate` 在隔离世界读取 hook 会假阴性；用 CDP `Runtime.evaluate` 在主世界确认 `hasHook:true`。
- 持久化复核：临时 home 的 `E:\DBH\_tm-dshhome\storages\workspace.json` 已包含 live 创建的 `UI`、`UI5`、`UI6`、`DS` 等工作区，mtime `2026-12-03 07:49:25`，说明 `workspaceRegistry` 经 storage domain 自动落盘，不是只存在内存。

### 3.6 原生菜单补丁（asar 副本）

- 工具：`scripts/host-menu-patch.mjs`
- 副本：`E:\DBH\_tm-asar-test\app.asar`
- 执行 `--restore --force` 还原后重新 `--force` patch
- `--check` 返回 `patched:true`
- 用 `@electron/asar@4.3.4` 提取 `lib/main.js`，第 21357-21358 行为：
  - `id: "twinsearth-timemachine-menu-v1"`
  - `label: "DSH一键还原点"`
- 本机真实 `D:\DSH\resources\app.asar` 已应用补丁（2026-12-03 08:13）：
  - 补丁前已完全退出全部 DSH 进程，`running: []`
  - `--check` 返回 `patched:true`、`backup_exists:true`
  - 原文件备份：`D:\DSH\resources\app.asar.timemachine-backup`（209,083,008 bytes）
  - 补丁后文件：209,083,474 bytes，`lib/main.js` marker 校验通过
  - 补丁后启动 DSH 桌面进程成功，证明 asar header/offset 可读；随后已关闭，未在真实窗口内点击菜单

### 3.7 第三方插件手动开关（临时 DSH 页面）

- 测试点：`E:\DBH\_tm-dshhome\points\manual\restore-20261203-080409.tar.zst`，1 会话、1 附件、4 配置、1 状态、2 第三方插件。
- 打开还原计划弹窗，显示「2 第三方插件」和「安装并还原第三方插件」勾选框，默认勾选；点击可切换为未勾选。
- 取消勾选后确认还原，服务返回成功；临时 profile 的 `package.json` 恢复了 `@twinsearth/dsh-2xray`、`dshmarket` 条目，但 `node_modules/@twinsearth` 下只有 `timemachine-dsh-plugin`，证明未联网安装插件包、只还原配置。
- 本次还原提示需要重启，原因是测试环境同一 `session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa` 已存在于 `UI` 和 `PluginPreview` 两个项目目录，`sessionPersistence.list()` 报 duplicate；这不是第三方插件开关导致，属于已知同名 Session ID 限制。
- 标题栏按钮只做静态检查与无宿主时静默检查；真实 DSH 桌面客户端点击验收仍在待人工验收列表。

### 3.8 0.1.1 UI 入口变更（静态通过，待真机点击）

- `npm test` 15/15、`npm run check` 16/16、`npm run pack-check` 24 个文件。
- 通用设置行含「立即备份」「一键还原」「打开完整面板」；「一键还原」复用 `/plan` 与 `/restore`，先显示还原计划确认弹窗。
- 侧栏 `sidebar.panellist` 注册 `order: -100`；`sidebarLabel('MacIntel')` 返回「时间机器」，`sidebarLabel('Win32')` 返回「一键还原点」。
- 真实宿主内点击「一键还原」并完成还原、macOS 真机侧栏文案仍待人工验收。

### 3.9 0.2.0 文件夹详情（静态通过，待真机点击）

- `npm test` 18/18、`npm run check` 21/21、`npm run pack-check` 26 个文件。
- 创建手动还原点后，`POST /create` 返回 `tree`；`buildPointTree` 生成「还原点根目录 → 顶层文件 / sessions / attachments / profiles / registry」，节点带中文说明与大小。
- `POST /inspect` 对已有还原点返回同一棵树；`inspectPoint` 路由用例断言根目录与 `sessions/`。
- 完整面板中「文件夹详情」位于还原点列表之后、「说明与边界」之前；创建/导入后自动选中并展开根目录，切换还原点重置展开状态。
- `isTreePathOpen` 只保留目标路径及祖先链，保证同一时间只展开一个分支。
- 真实宿主内点击树节点、切换下拉框、创建后自动滚动到文件夹详情仍待人工点击验收。

### 3.10 0.2.1 标题与插件详情（静态通过，待真机渲染）

- `npm test` 19/19、`npm run check` 23/23、`npm run pack-check` 30 个文件。
- 完整面板标题与 `main` 槽位 label 使用 `panelTitle()`：Windows「DeepSeekHarness：一键还原点」，macOS「DeepSeekHarness：时间机器」。
- `locale/zh.json` 的 `meta.description` 与 `docs/DETAIL.zh.md` 保持五项能力原文；`locale/en.json` / `docs/DETAIL.en.md` 提供英文对照。
- `package.json` 暴露 `./locale/*.json`，`files` 包含 `locale`；`pack-check` 确认 30 个文件。
- 插件管理器中的标题和详情渲染仍待在真实 DSH 中验收。

### 3.11 0.2.2 滚动与默认最新树（静态通过，待真机点击）

- `npm test` 21/21、`npm run check` 27/27、`npm run pack-check` 31 个文件。
- `MainPage` 输出 `.tm-page > .tm-pageScroll[data-tm-scroll=true] > .tm-pageBody`；静态检查确认 `overflow-y:auto`、`overscroll-behavior:contain`、`scrollbar-width:thin` 与 WebKit thumb 规则存在。
- `defaultFolderFile(status)` 从手动/自动/导入中选 `created_at` 最新的健康还原点；首次 status 到达且没有选中项时自动 `loadFolder`，`folderInitial` 保证只执行一次。
- 真实 DSH 面板中的滚轮、拖动滚动条、默认树展开与切换仍待人工点击验收。

### 3.12 0.2.2 一键修复会话引导（静态通过，待真机点击）

- 创建卡片蓝色「一键设置还原点」下方新增绿色「一键修复会话引导」，调用 `POST /repair-guides`。
- 测试删除一个会话的 `RESTORE-GUIDE.json`、把 `.md` 改成过期内容，再构造包含旧 manifest 的归档；修复后 `readArchive` 完整通过，JSON 的 `schema/session_id/session_file/sha256` 与归档一致，Markdown 重新生成。
- 测试断言修复前后 `session.v4.jsonl.zstd` 字节完全一致；第二次修复 `changed=false`、`guides_repaired=0`，证明幂等且不重写健康归档。
- 路由用例传 `file` 只修复指定归档，返回 `checked_points=1`、`unchanged_points=1`；全量扫描与失败归档报告待真实 UI 点击验收。
- 真实 DSH 中点击绿色按钮、查看结果提示、选中归档被修复后结构树自动刷新仍待人工点击验收。

### 3.13 0.2.3 版本、统计与租约（协议通过）

- `npm test` 26/26、`npm run check` 27/27、`npm run pack-check` 33 个文件。
- 客户端 `HeaderBadges` 显示 `Time Machine v0.2.3` 与 `在线 X · 7日 Y · 安装 Z`；`/stats` 失败时显示 `—`，不阻塞主面板。
- `ensureInstallToken` 覆盖同目录稳定、不同目录换 token、只读路径回退 `sha256(path+hostname)`；`createTelemetry` 覆盖 stats 归一化、30 秒缓存和离线降级。
- Debian 12 服务端 5 个单测通过：首次计数、同 token 不重复、回执排到下一周期、连续 3 次 miss 重排、迟到 claim 排到下一周期。
- 公网 `43.142.74.71:38081` 已验证 `/health`、`/v1/lease`、`/v1/receipt`、`/v1/miss`、`/v1/stats`；测试 token 已清理，生产统计归零。
- 真实 DSH 面板右上角显示、真实安装 token 落盘与 399 分钟续租仍待真机点击/长跑验收。

### 3.14 0.2.5 还原韧性与兼容性（自动化通过）

- `npm test` 32/32、`npm run check` 30/30。
- 插件失败用例：两个插件均让假 runner 返回 exit 1，断言两个都被尝试、`failed.length=2`、`ok=true`、警告含「安装失败，请自行手动安装！」。
- 还原失败不中断用例：真实创建还原点后，`restorePoint` 使用失败 runner 安装第三方插件，断言 `stage=restored`、工作区已落盘、`plugin_warnings` 含黄色提示。
- 兼容性用例：manifest `engines.dsh >=9.0.0`、当前 DSH `0.2.2`，断言 runner 调用次数为 0、`PLUGIN_DSH_INCOMPATIBLE`、提示已跳过；覆盖 `>=`、`^`、`~`、`||`、预发布版本与 tgz manifest 读取。
- 缺失盘用例：`missingDriveForPath('Z:\\workspace', {platform:'win32', exists:()=>false})` 返回 `Z:`；`/plan`/`/restore` 的 `path_issues` 与 UI 红字静态断言通过。
- 标题栏用例：客户端 bundle 断言 `CAPTION_AUTO_HIDE_MS` 已移除、`CAPTION_DISCOVERY_MS=30_000`，标题栏按钮不再定时移除；原生菜单补丁静态断言 `visible: true`。
- 真实 DSH 客户端「应用」菜单点击、常驻标题栏按钮出现/点击和缺失盘现场仍未做人工点击验收。

### 3.15 0.2.6 还原配置清理（自动化通过）

- `npm test` 34/34、`npm run check` 30/30。
- `sanitizeProfilePackage`：归档 `package.json` 中同时存在官方包、已安装第三方包、未安装第三方包；断言 `bundles` 与 `dependencies` 只保留官方和本机 `node_modules` 可解析项，未安装项进入 `dropped_*`。
- `filterProfilePatch`：`cordis.patch.yml` 中官方行、已安装第三方行保留，未安装第三方行整块移除。
- 配置-only 还原：`installPlugins:false` 时，归档中的 `dshmarket` 不再出现在目标 `package.json` 的 `bundles` / `dependencies`。
- 失败安装还原：runner 返回失败时，还原仍完成，`plugin_warnings` 含「安装失败，请自行手动安装！」，目标 `package.json` 不含失败的 `dshmarket`。
- 真实 DSH 的旧坏 profile 回滚/修复仍需人工执行并重启验收。

### 3.16 0.2.7 pnpm allowlist 合并（自动化通过）

- `npm test` 36/36、`npm run check` 31/31。
- `mergeWorkspaceReleaseExcludes`：目标 profile 已有旧 allowlist、`node_modules` 实际为新版本时，保留旧条目并补精确新版本；断言行数、`added` 列表，二次合并幂等。
- 配置-only 还原：归档 `pnpm-workspace.yaml` 不含 allowlist、目标含旧 allowlist 与新版本 `node_modules`，断言还原后同时保留旧条目并补入 `@twinsearth/fang-dsh-plugin@3.12.3`。
- 真实 DSH 客户端“还原后直接卸载插件”仍需人工验收。

### 3.17 0.2.8 `file:` 依赖归一化（自动化通过）

- `npm test` 37/37、`npm run check` 31/31。
- `sanitizeProfilePackage`：归档依赖为 `file:C:/Users/fangw/...twinsearth-w2m-dsh-plugin-3.9.1.tgz`、目标 `node_modules` 已安装 `3.9.0`；断言依赖被改写为 `3.9.0`，且进入 `normalized_dependencies`。
- 真实 DSH 客户端“修复后卸载/升级插件”仍需人工验收。

### 3.18 0.2.9 第三方插件安装参数兼容（自动化通过）

- `npm test` 39/39、`npm run check` 31/31、`npm run pack-check` 通过。
- `local tarball installs use supported flags for pnpm and npm`：本地 tarball 分别走 pnpm 主路径和 npm 兜底，断言 spec 为 `file:<tarball>`，且两条命令都不包含 `--prefer-online`。
- 真实 DSH 客户端安装 `0.2.9` 后的插件设置页仍需人工验收。

### 3.19 0.3.0 适配 DSH 0.3.0-rc.2（自动化通过）

- `npm test` 40/40、`npm run check` 31/31、`npm run pack-check` 通过。
- `the published engines.dsh range admits every DSH 0.2.x and 0.3.x runtime`：断言 `0.2.0`、`0.2.3-alpha.3`、`0.2.9`、`0.3.0-rc.2`、`0.3.0`、`0.3.99` 全部满足 `engines.dsh`，`0.4.0` 被拒绝。
- 运行时验证（隔离 `DSH_HOME`，DSH CLI `0.3.0-rc.2`）：`--dump-config` 正确合成 `timemachine` 层；Web UI 启动后 `GET /api/twinsearth/timemachine/health` 返回 `{"ok":true,"plugin":"timemachine","version":"0.3.0","mounted":true}`；`__DSH_BOOT__` 清单包含 `@twinsearth/timemachine-dsh-plugin/client.js`。
- 真实 DSH `0.3.0` 桌面端的设置页与侧栏入口仍需人工验收。

### 3.20 0.4.0 适配 DSH 0.4.0-rc.1（自动化 + 隔离运行时通过）

- `npm test` 46/46、`npm run check` 31/31、`npm run pack-check` 通过。
- `normalizes workspace domain version 3 rows through their environment`：v3 行通过 `environments[defaultEnvironmentId].resources[0]` 得到主目录，`version=3`；v2 行仍取 `path`。
- `mergeRegistry writes version 3 rows with environments into a version 3 document`：v3 目标写入行不带 `path`、带 `defaultEnvironmentId`，新 environment 为 `resources:[{kind:'dir',path}]`，已有 environment 不变；二次合并幂等；v2 目标不加 `environments` 表。
- `creates a restore point from a DSH 0.4 version 3 home with workspace paths from environments`：`point.workspaces[0].path` 与会话 `workspace_path` 均为 v3 主目录。
- `service status reports workspaces from a version 3 registry`：`/status` 的 `workspaces[].path` 与 `sessions` 正确。
- `plans and applies a restore into a DSH 0.4 version 3 workspace registry`：v3 目标中同目录工作区被复用（`is_new=false`、不新增 environment），写入后 version 3、行无 `path`、归档会话进入 `archivedSessionIds`。
- `adds a new environment when a version 3 registry has no workspace for the restored path`：写入新 environment 与 v3 行，`defaultWorkspaceId` 设为该工作区。
- `the published engines.dsh range admits every DSH 0.2.x through 0.4.x runtime`：断言 `0.2.0`、`0.2.3-alpha.3`、`0.2.9`、`0.3.0-rc.2`、`0.3.0`、`0.3.99`、`0.4.0-rc.1`、`0.4.0`、`0.4.99` 全部满足 `engines.dsh`，`0.5.0` 被拒绝。
- 运行时验证（隔离 `DSH_HOME`，DSH CLI `0.4.0-rc.1`，安装 0.4.0 tarball）：`--dump-config` 合成 `timemachine` 层；Web UI 启动后 `GET /api/twinsearth/timemachine/health` 返回 `{"ok":true,"plugin":"timemachine","version":"0.4.0","mounted":true}`，`/status` 200。
- 隔离 home 一键还原（`POST /restore`）：空 version 3 注册表 → `live_registration.ok=true`、`restart_required=false`，宿主 `workspaceRegistry` 落盘 `workspace.json` 为 version 3（`defaultEnvironmentId` + `environments`），`/status` 显示 1 个工作区、2 个会话；同一还原点再次还原复用该工作区（仍 1 个工作区、1 个 environment）。
- 离线写入 v3 `workspace.json` 后重启 0.4.0-rc.1：启动无报错，宿主接受该 v3 文档。
- 真实 DSH `0.4.0` 桌面端的设置页与侧栏入口仍需人工验收。

## 4. 待人工验收

- 安装 tarball 到真实 DSH profile `desktop` 后：
  - 通用设置出现「DSH 一键还原点」行，含「立即备份」「一键还原」「打开完整面板」
  - 左上角侧栏顶部出现入口：Windows「一键还原点」、macOS「时间机器」
  - 点击入口打开 `main` 面板
  - 设置行「一键还原」打开还原计划确认弹窗，确认后完成还原并自动打开会话
  - 创建/还原按钮走真实 HTTP 路由
  - 创建完成后「文件夹详情」自动选中新还原点并显示树；多个还原点切换时只展开一个分支
  - 完整面板标题：Windows「DeepSeekHarness：一键还原点」，macOS「DeepSeekHarness：时间机器」
  - 完整面板内容超出窗口时出现可拖动滚动条，鼠标滚轮只在面板内滚动，不带动宿主页面
  - 首次打开「文件夹详情」时默认选中最新健康还原点并自动显示结构树；手动切换/清空后不被自动覆盖
  - 创建卡片下方显示绿色「一键修复会话引导」；点击后返回检查/修复/无需修改/失败数量
  - 插件管理器详情显示五项能力，不再回退到包名
- 真实 DSH 桌面客户端左上角标题栏：
  - 「应用 / 编辑」右侧出现「还原点」
  - 启动 30 秒后按钮仍存在，标题栏重绘后也不会消失
  - 点击打开插件面板；关闭/卸载插件后按钮消失
  - 浏览器 Web UI 不显示该按钮（无 `[data-windows-menu]`），属预期
- 还原计划弹窗含插件时：
  - 显示「安装并还原第三方插件」勾选框，默认勾选
  - 取消勾选后确认，服务端 `installPlugins:false`，不联网安装
  - 单个插件安装失败只出现黄色「安装失败，请自行手动安装！」，其余文件/会话/配置仍完成还原
  - 插件 `engines.dsh` 与当前 DSH 不兼容时，计划/结果提示并跳过
- 工作区目标盘符在本机不存在时：
  - 计划弹窗出现红字「本机没有该存储盘」，确认按钮禁用
  - 修改到存在的盘后可确认；直接提交无效路径时服务端拒绝
- 真实 `D:\DSH\resources\app.asar` 原生菜单补丁已执行（`patched:true`，备份已保留）；重启 DSH 后验收：
  - 「应用 -> 开发者工具」下出现「DSH一键还原点」
  - 原生菜单项 `visible: true`，不隐藏
  - 点击能打开插件面板（需真实 `desktop` profile 已安装本插件）
- 第三方插件联网安装 latest 的真实网络路径（本次未执行，避免改动真实 profile）
- 跨平台（macOS/Linux）文件夹选择弹窗与路径映射

## 5. 回归门槛

- `npm test` 34/34 通过
- `npm run check` 30/30 通过
- `npm run pack-check` tarball 内容符合 `files`（34 个文件，398.8 KiB）
- 任何失败先定位到具体断言，不通过放宽断言“修复”
