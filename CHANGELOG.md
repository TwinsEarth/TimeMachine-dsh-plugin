# Changelog

## 0.4.0 — 2026-12-28

### 适配 DSH 0.4.0（以 `dsh-v0.4.0-rc.1` 为基线）

- `engines.dsh` 从 `>=0.2.0 <0.4.0` 放宽到 `>=0.2.0 <0.5.0`：覆盖 `0.4.0-rc.*` 预发布、`0.4.0` 正式版与后续 `0.4.x`，同时继续接受 `0.2.x`、`0.3.x`。
- 适配 0.4.0 的 workspace 存储域 version 3（升级指南 `workspace-environment` / `workspace-identity-by-id` / `workspace-client-environments`）：
  - `normalizeRegistry` 识别 `unit.version: 3`，工作区目录从 `tables.environments[defaultEnvironmentId].resources[0]`（`kind: 'dir'`）读取主目录；version 2 的行内 `path` 继续兼容，并新增 `environments` / `version` 字段。
  - `registryDocument` / `mergeRegistry` 按目标 `workspace.json` 的版本原样写入：目标是 version 3 时新工作区生成 `defaultEnvironmentId`（UUID）并在 `tables.environments` 写入 `resources: [{kind:'dir', path}]`，工作区行不再带 `path`；目标是 version 2（或文件不存在）时保持旧结构，0.4.0 启动时由宿主自行迁移，0.3.x 也不会读到无法识别的 version 3 文件。
  - `planRestore` 改为通过规范化后的工作区路径匹配已有工作区，version 3 下指向同一目录的工作区会被复用（不重复新建、不新增 environment）。
  - `applyRestore` 写入后校验 version 3：工作区行的 `defaultEnvironmentId` 必须指向存在的 environment，且主目录等于还原目标路径。
  - `registrySummary` 新增 `version` 字段。
- 备份与还原点：version 3 的 home 创建还原点时，`point.workspaces[].path` 与会话的 `workspace_path` / `workspace_id` 来自 environments（此前 version 3 没有行内 `path`，会导致工作区路径为空）。
- 会话日志仍为 `session.v4.jsonl.zstd`（格式版本 4），新增的 `environment/change` 事件不影响解析与字节级还原。
- 0.4.0 其余升级指南（cordis 事件选项 `ctx.on/once` 第三参、`ctx.associate` 键名分隔符 `:`、`session-directory-readers`、rewind / CUA / 模型目录等）不在本插件依赖范围内，无需迁移。

### 验证

- `npm test` 46/46；`npm run check` 31/31；`npm run pack-check` 通过。新增 version 3 夹具与测试：规范化、合并（含 v3 幂等与 v2 不写入 environments）、创建还原点、`/status`、计划/应用还原（复用已有工作区与新建 environment 两条路径）。
- 隔离 `DSH_HOME` 下用 0.4.0-rc.1 CLI 装载 0.4.0 tarball：`--dump-config` 合成 `timemachine` 层；Web UI 启动后 `GET /api/twinsearth/timemachine/health` 返回 `{"ok":true,"plugin":"timemachine","version":"0.4.0","mounted":true}`，`/status` 200。
- 0.4.0-rc.1 运行时实测一键还原（空 version 3 注册表 → 新工作区）：`live_registration.ok=true`、`restart_required=false`，宿主 `workspaceRegistry` 自己落盘的 `workspace.json` 为 version 3（`defaultEnvironmentId` + `environments`），`/status` 显示 1 个工作区、2 个会话；对同一还原点再次还原复用该工作区（仍是 1 个工作区、1 个 environment）。
- 离线写入 version 3 `workspace.json` 后重启 0.4.0-rc.1：启动无报错，宿主正常读取该 v3 文档；在 0.4.0-rc.1 隔离 home 创建还原点，工作区路径与会话 `workspace_path` 均从 environments 正确取得。
- 真实 DSH `0.4.0` 桌面端的设置页与侧栏入口仍需人工验收。

## 0.3.0 — 2026-12-15

### 适配 DSH 0.3.0（以 `dsh-v0.3.0-rc.2` 为基线）

- `engines.dsh` 从 `>=0.2.0 <0.3.0` 放宽到 `>=0.2.0 <0.4.0`：既覆盖 `0.3.0-rc.*` 预发布（SemVer 中预发布低于同号正式版，必须先满足下界），也覆盖 `0.3.0` 正式版与后续 `0.3.x`，同时继续接受 `0.2.x`。
- 在 DSH `0.3.0-rc.2` 运行时实测：`connection.fetch.register({path, methods, requestBody, fetch})` 路由契约未变，`/api/twinsearth/timemachine/health` 返回 `{"ok":true,"plugin":"timemachine","version":"0.3.0","mounted":true}`；`__DSH_BOOT__` 清单仍按裸包名编入 `@twinsearth/timemachine-dsh-plugin/client.js`。
- 客户端座位与服务名核对一致：`slots.inject` / `slots.register`、`settings.general.item`、`sidebar.panellist`、`main`，以及 `layout`、`uiWorkspace`、`sessions`。
- 会话与工作区布局核对一致：`sessions/--<project-key>--/<session>/session.v4.jsonl.zstd`（格式版本 4）、`workspaces` 域单元 `version: 2`。
- 0.3.0 的三份升级指南（`client-ui-rewind-removed`、`cua-bundle-retired`、`cua-native-cleanup`）涉及的 rewind 与 CUA bundle 均不在本插件依赖范围内，无需迁移。

### 验证

- `npm test` 40/40；`npm run check` 与 `npm run pack-check` 通过。
- 隔离 `DSH_HOME` 下用 0.3.0-rc.2 CLI 装载：`--dump-config` 层顺序正确，Web UI 正常启动，健康检查路由 200。

## 0.2.9 — 2026-12-04

### 修复第三方插件还原时安装命令被 pnpm 11 拒绝

- 移除插件安装命令中的 `--prefer-online`。DSH 自带 pnpm `11.28.5` 不支持该参数，在线 `name@latest` 与本地 `file:<tarball>` 两条路径都会在启动阶段报 `Unknown option: 'prefer-online'` 并退出 1。
- npm 兜底分支同步移除该参数，避免 pnpm 不可用时再次命中同一问题。
- 新增本地 tarball 回归测试：分别覆盖 pnpm 主路径与 npm 兜底，断言 spec 为 `file:<tarball>` 且不传 `--prefer-online`。

### 验证

- `npm test` 39/39；`npm run check` 31/31；`npm run pack-check` 通过。

## 0.2.8 — 2026-12-04

### 修复 `file:` 跨机依赖被原样写回目标 profile

- `sanitizeProfilePackage` 现在优先读取目标 profile 的 `node_modules/<pkg>/package.json` 版本；对已安装依赖统一写成精确版本，而不是保留归档里的 `file:C:/Users/...tgz` 路径。
- `restore.mjs` 在合并目标 profile 当前依赖时跳过已按本机安装版本归一化的条目，避免再次被旧的 `file:` 路径覆盖。
- 覆盖 IM2A 现场：`@twinsearth/w2m-dsh-plugin` 归档依赖指向 `C:\Users\fangw\...`，目标机实际安装 `3.9.0`；旧逻辑保留 `file:`，pnpm 在卸载时抛 `ENOENT`。新逻辑写回 `3.9.0`。
- 新增 `sanitizeProfilePackage` 单测：`file:` 依赖归一化为本机已安装版本。

### 验证

- `npm test` 37/37；`npm run check` 31/31；`npm run pack-check` 通过。
- GitHub 与 npm 发布 `0.2.8`（2026-12-04）：[GitHub Release](https://github.com/TwinsEarth/TimeMachine-dsh-plugin/releases/tag/v0.2.8) / [npm](https://www.npmjs.com/package/@twinsearth/timemachine-dsh-plugin/v/0.2.8)。

## 0.2.7 — 2026-12-04

### 修复还原后 pnpm 供应链 allowlist 拦截插件安装/卸载

- 还原 `pnpm-workspace.yaml` 时不再原样覆盖目标 profile 的 `minimumReleaseAgeExclude`：保留归档策略，同时合并目标 profile 当前 allowlist。
- 按目标 profile 的 `node_modules` 实际版本，为每个已安装第三方插件补精确 `name@version`；避免 lockfile 中 `fang 3.12.3`、`timemachine 0.2.3` 等新版本被 24 小时 `minimumReleaseAge` 策略拦住。
- 修复 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 导致插件管理器“卸载失败”的根因；allowlist 变更写入黄色 `plugin_warnings`，便于确认补了哪些版本。
- 保持 0.2.6 的 `package.json` / `cordis.patch.yml` 清洗逻辑不变；配置-only 还原同样执行 allowlist 合并。

### 验证

- `npm test` 36/36；`npm run check` 31/31；`npm run pack-check` 通过。
- 新增 `mergeWorkspaceReleaseExcludes` 单测（精确版本补齐、当前 allowlist 保留、幂等）和 `restorePoint` 配置-only 集成测试。
- GitHub 与 npm 双通道发布 `0.2.7`（2026-12-04）。

## 0.2.6 — 2026-12-04

### 修复还原后 DSH profile 无法启动

- 还原后不再原样写回归档 `package.json`：只保留本机 `node_modules` 能解析的第三方依赖与 `dsh.profile.bundles`；安装失败、DSH 不兼容或未安装的条目自动移除，并写入 `plugin_warnings` 黄色提示。
- `cordis.patch.yml` 同步过滤：移除 `name` 指向未安装第三方插件的顶层行，避免 DSH 启动时继续报 `cannot resolve profile bundle`。
- 修复“只还原配置、不安装插件”路径：`installPlugins:false` 时也不会把归档中的第三方插件依赖写进当前 profile，只保留本机已安装插件。
- 覆盖 bug：还原到没有目标插件的机器后，`package.json` 残留 `@twinsearth/ai-prison-dsh-plugin`、`billion-context`、`dshmarket`、`dsh-ops`、`dsh-context` 等条目，导致 DSH 无法解析 profile bundle、插件管理器无法卸载。
- Windows 标题栏纯插件入口标签由「DSH一键还原点」改为「还原点」，按钮仍常驻。

### 验证

- `npm test` 34/34；`npm run check` 30/30。
- 新增 `sanitizeProfilePackage`、`filterProfilePatch` 单测，以及失败安装/配置-only 还原后 `package.json` 不含未安装插件的断言。
- GitHub 与 npm 双通道发布 `0.2.6`（2026-12-04）。

## 0.2.5 — 2026-12-03

### 还原不中断

- 第三方插件逐个尝试安装；单个插件失败只汇总为黄色提示「安装失败，请自行手动安装！」，不再返回 `RESTORE_PLUGIN_INSTALL_FAILED` 终止还原，会话、附件、配置和工作区继续落盘。
- 失败插件保留在结果 `plugins.failed`，成功插件仍合并回归档 `package.json`；UI 在还原完成横幅展示失败插件名。

### DSH 兼容性预检

- 新增 `src/plugin-compat.mjs`：安装前读取 npm latest 或离线 tgz 的 `engines.dsh` / DSH peer 依赖，使用内置 semver 子集与当前 DSH 客户端版本比对。
- 当前 DSH 版本从 `resources/runtime/primary-runtime/runtime.json` 或显式传入值解析；不兼容插件标记 `PLUGIN_DSH_INCOMPATIBLE`、提示并跳过，不再安装后才被下次启动拒绝。

### 缺失存储盘

- Windows 下工作区目标路径所在盘符不存在时，`/plan` 返回 `path_issues`，计划弹窗红字提示「本机没有该存储盘」并禁用确认，要求修改工作区文件夹。
- `/restore` 与 `applyRestore` 二次校验盘符，避免绕过 UI 写入不存在的盘；`/import` 同时返回导入点的缺失盘提示。

### 标题栏入口

- Windows 原生「应用」菜单补丁项显式 `visible: true`，保持「DSH一键还原点」可见。
- 纯插件标题栏备用入口改为常驻：`CAPTION_AUTO_HIDE_MS` 改为 `CAPTION_DISCOVERY_MS`，只在宿主标题栏从未出现时停止观察，不再 30 秒后移除按钮；标题栏重绘后会补挂。

### 验证与发布

- `npm test` 32/32；`npm run check` 30/30；`npm run pack-check` 通过。
- GitHub 与 npm 双通道发布 `0.2.5`。

## 0.2.3 — 2026-12-03

### 版本与统计

- 面板右上角新增 `Time Machine v0.2.3` 版本胶囊，版本来自 `/status` 的 `version` 字段。
- 版本胶囊旁新增 `在线 X · 7日 Y · 安装 Z` 统计胶囊，数据来自本地 `/stats` 代理的独立租约服务。
- 新增 `src/version.mjs` 作为版本单一来源；`plugin.json`、`package.json`、README、CHANGELOG 同步到 `0.2.3`。

### 安装身份与租约

- 新增 `src/telemetry.mjs`：安装目录首次运行生成随机 `.timemachine-install-token`；同目录重启复用，换目录/重装换新 token 再计数。目录只读时退回 `sha256(路径 + 主机名)` 稳定摘要。
- 客户端启动随机等待 1–11 秒再领租约；399 分钟租约；服务端按 3 小时周期在 55%–95% 区间随机排回执时刻。
- 回执失败 2–6 分钟补投，连续 3 次失败后下一个周期再领；本地 400 分钟未续上按 1–60 秒、100 秒、300 秒、1000 秒重连，连续三次失败后等 400 分钟再续。
- 服务端 `POST /v1/lease`、`POST /v1/receipt`、`POST /v1/miss`、`GET /v1/stats`、`GET /health`；独立 SQLite，不修改既有 `fang-lease` 服务。

### 发布

- 四方发布 `0.2.3`：Git tag、GitHub Release、GitHub Package、npm。

## 0.2.2 — 2026-12-03

### 滚动与默认文件夹树

- 完整面板增加独立滚动容器：内容超出窗口时显示可拖动的纵向滚动条，支持鼠标滚轮与键盘滚动，滚动不再受宿主页面限制。
- 滚动条使用细样式与高对比 thumb，WebKit 下 thumb 最小高度 36px，悬停加深，避免长面板中难以抓取。
- 「文件夹详情」首次打开时默认选中最新健康还原点并自动请求 `/inspect` 展示结构树；手动/自动/导入按创建时间统一排序，损坏项排除。用户主动切换或清空后不再被自动覆盖。
- 新增 `defaultFolderFile(status)` 并导出，测试覆盖默认最新选择与滚动容器。

### 一键修复会话引导

- 创建卡片蓝色「一键设置还原点」下方新增绿色「一键修复会话引导」按钮。
- 新增 `POST /api/twinsearth/timemachine/repair-guides` 与 `src/guide-repair.mjs`：扫描手动/自动/导入三个存储的还原点，校验每个会话的 `RESTORE-GUIDE.json` / `.md`，缺失、损坏或过期时从归档清单与会话日志摘要重建。
- 修复前验证所有非引导文件；替换归档前写入临时文件并用正常读取器完整校验，成功后原子替换，会话日志保持字节级不变。
- 修复结果返回检查、修复、无需修改、失败数量；当前文件夹详情选中的归档被修复时自动刷新结构树。

### 发布

- npm 与 GitHub 同步发布 `0.2.2`。

## 0.2.1 — 2026-12-03

### 标题与插件详情

- 完整面板标题改为随系统自适应：Windows「DeepSeekHarness：一键还原点」，macOS「DeepSeekHarness：时间机器」；`main` 槽位标签同步使用同一标题。
- 新增 `locale/en.json`、`locale/zh.json` 与 `docs/DETAIL.en.md`、`docs/DETAIL.zh.md`，插件管理器不再回退到包名 `@twinsearth/timemachine-dsh-plugin`。
- 中文详情改为五项能力：手动/自动双还原点、会话与工作区完整备份、第三方插件 latest 重装、配置迁移与一键还原、一键修复会话引导。
- `package.json` 增加 `./locale/*.json` 导出与 `locale` 打包目录；`plugin.json` 名称/描述同步。

### 发布

- npm 与 GitHub 同步发布 `0.2.1`。

## 0.2.0 — 2026-12-03

### 文件夹详情

- 完整面板新增「文件夹详情」区块，位于还原点列表之后、「说明与边界」之前，即倒数第二个位置。
- 创建或导入还原点后自动选中该文件，展示归档内的真实文件夹结构树，右侧显示中文说明与文件大小。
- 多个还原点可通过下拉框或还原点行的「文件夹」按钮切换；同一时间只展开一个目录，切换还原点时重置展开状态。
- 创建接口直接返回 `tree`；`/inspect` 为已有还原点返回同一棵树，避免 UI 重复解析归档。

### 发布

- npm 与 GitHub 同步发布 `0.2.0`；保留 `dsh.bundle.patch`、`dsh.client`、`repository` 与可复制安装命令。

## 0.1.3 — 2026-12-03

### UI

- 插件图标改为附图中的「Who Is Backing DeepSeek」图表，`package.json` 声明 `icon: "./icon.png"`，`icon.png` 随包发布，尺寸 512×512、体积低于 256 KiB。
- `sidebar.panellist` 顶部入口会在插件启动 10 秒后自动隐藏，避免长期占用左侧导航；仍可从「设置 -> 通用 -> DSH 一键还原点」打开完整面板。
- Windows 标题栏「DSH一键还原点」备用按钮会在启动 30 秒后自动隐藏。

### 发布

- npm 与 GitHub 同步发布 `0.1.3`；包内保留 `dsh.bundle.patch`、`dsh.client`、`repository` 与可复制的安装命令，满足插件市场静态抓取要求。

## 0.1.2 — 2026-12-03

### 市场发现与安装元数据

- `package.json` 增加 `repository`、`homepage`、`bugs`，指向真实 GitHub 仓库 `TwinsEarth/TimeMachine-dsh-plugin`。
- `package.json` 增加 `publishConfig.access: public`，并补充 `dsh-bundle`、`deepseek-harness` 关键词。
- README 增加可直接复制的 npm 安装命令：`dsh plugin --profile web add @twinsearth/timemachine-dsh-plugin`。
- GitHub 仓库补充 `dsh-plugin`、`dsh`、`deepseek-harness` 等 topics。

## 0.1.1 — 2026-12-03

### UI 入口

- 通用设置「DSH 一键还原点」行新增「一键还原」：先打开还原计划确认弹窗，确认后还原最近一份手动/自动还原点，并自动打开还原后的会话。
- 保留「立即备份」，原「打开」改为「打开完整面板」。
- 左侧 `sidebar.panellist` 入口移到面板列表顶部（`order: -100`）；macOS 显示「时间机器」，Windows 显示「一键还原点」，其他系统回退「一键还原点」。
- 设置行与侧栏入口都不修改真实 DSH profile；安装后重启 DSH 客户端生效。

## 0.1.0 — 2026-12-03

首个可交付版本。

### 还原点

- 手动还原点与自动还原点分开存储（`manual/`、`auto/`），面板分页显示。
- 默认每类保留 2 份，创建新点时自动清理更旧的点。
- 每日定时还原点，时间槽去重，DSH 重启不会重复创建。
- 导入其他机器的还原点，复制到 `imported/`，源文件保留。
- 归档校验、manifest 校验与逐文件 SHA-256 校验；损坏归档拒绝。

### 备份范围

- 活跃 / 所有 / 已归档三种会话范围，默认排除已归档会话。
- 每个会话按 Session ID 建目录，保留原始多 frame zstd 日志，生成 `RESTORE-GUIDE.json` 与 `.md`。
- 全量附件库备份。
- DSH 配置：profile 的 `package.json`、`cordis.patch.yml`、`cordis.yml`、`pnpm-workspace.yaml`、`storages/*.json` 与工作区注册表。
- 明确排除账户凭据、`node_modules`、lockfile、插件私有数据与 `.bak-*`。

### 插件

- 记录内置/实验性/第三方插件清单、版本、启用状态与 patch 配置。
- 第三方插件只在用户于 DSH 还原计划弹窗中勾选「安装并还原第三方插件」并确认后处理；取消勾选则只还原配置，不联网安装。
- 第三方插件还原时用 DSH 自带 pnpm 安装 `<name>@latest`，失败时回退 npm。
- 可选保存插件安装包，离线还原优先使用 tarball。
- 安装后保留刚安装的版本号，同时恢复用户原配置。
- 不重装正在运行的 timemachine 插件自身。

### 还原

- 先只读计划，展示会话数、工作区映射、将安装的插件与将写入的文件。
- 跨平台还原支持编辑工作区路径；会话 header 的 `cwd` 自动重写。
- 写入前生成预还原副本；写入后校验 Session header 与工作区注册表，失败回滚。
- 运行中通过 `workspaceRegistry` 即时创建/复用工作区并 `attachSession`，客户端自动打开第一个还原会话，`restart_required=false`；工作区由宿主 storage domain 自动落盘，重启后仍在。
- 配置与第三方插件列表仍在下一次启动 DSH 时生效；只有实时注册不可用或同名 Session ID 冲突时才提示重启。

### UI

- DSH 通用设置新增「DSH 一键还原点」行。
- 左上角侧栏新增「DSH 一键还原点」面板入口。
- 完整面板：创建、自动计划、三个还原点页签、插件清单、详情、还原计划、路径映射。
- 客户端显式声明 `slots` 与 `layout` 注入；`uiWorkspace` / `sessions` 用 `ctx.get` 可选读取，避免服务缺失导致整个客户端模块不激活。已在临时真实 DSH profile 中完成设置行、侧栏入口、手动/自动创建、还原计划弹窗和自动打开会话验收。
- 还原计划弹窗新增「安装并还原第三方插件」勾选框：默认勾选，显示将联网安装的插件数量；取消后只还原配置。已在临时 DSH 页面验证勾选状态可切换。
- 纯插件备用入口：Windows 桌面客户端运行时在左上角「应用 / 编辑」右侧追加「DSH一键还原点」按钮，点击打开面板；Web UI 无 `[data-windows-menu]` 时不显示。
- 提供 `scripts/host-menu-patch.mjs`：在 DSH `app.asar` 的「应用 -> 开发者工具」后插入「DSH一键还原点」，点击调用 `window.__DSH_TIMEMACHINE_OPEN__()`。已在 `app.asar` 副本和本机真实 `D:\DSH\resources\app.asar` 应用（`patched:true`，备份 `app.asar.timemachine-backup` 已保留）；其他机器需退出 DSH 后执行一次补丁命令。

### 已知限制

- 原生「应用」菜单没有插件贡献点，必须用 `host-menu-patch.mjs` 修改宿主 `app.asar`；只安装插件不会自动出现菜单项。纯插件标题栏按钮是降级备用入口，不是「应用」菜单子项。
- 标题栏备用按钮只在 DSH 桌面客户端的 Windows 标题栏存在时挂载；浏览器访问 Web UI 不会出现。
- 自动还原点只在 DSH 客户端运行时触发，不补跑关机期间的时间槽。
- 还原点默认是明文归档，不含账户凭据，但包含会话正文与路径。
