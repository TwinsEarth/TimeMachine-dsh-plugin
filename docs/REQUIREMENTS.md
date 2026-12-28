# 需求对照表

状态说明：**已实现** = 代码路径与自动化测试均存在；**宿主补丁** = 纯插件 API 没有该扩展点，由包内脚本修改 DSH 宿主后实现；**受限实现** = 宿主没有对应扩展点，仅提供等价入口并记录限制。

| 编号 | 需求 | 状态 | 实现位置 | 验证 |
| --- | --- | --- | --- | --- |
| 1 | 主模块一键设置 DSH 还原点 | 已实现 | `lib/client.js` 的「一键设置还原点」；`src/service.mjs#createManual` | `test/timemachine.test.mjs` 创建用例；路由用例 |
| 1 | 支持定时更新还原点 | 已实现 | `src/service.mjs#startAutoScheduler`；`src/plugin.mjs#apply` | `service persists settings...` |
| 1.2 | 默认保存两份，手动/自动分开存储、分开显示 | 已实现 | `DEFAULT_SETTINGS.keepManual/keepAuto = 2`；`point.mjs#pruneCategory`；`manual/`、`auto/` | `prune keeps only the newest N points` |
| 1.3 | 手动导入其他机器还原点 | 已实现 | `src/point.mjs#importRestorePoint`；`src/service.mjs#importPoint`；面板「导入」 | `imports a point into the imported store` |
| 1.4 | 文件夹详情区（倒数第二位置） | 已实现 | `lib/client.js#FolderDetails` 位于还原点列表之后、说明与边界之前；创建/导入后自动展开；下拉框与行内「文件夹」按钮切换 | 客户端 bundle 用例断言 `FolderDetails`、`isTreePathOpen`；创建/检查路由断言 `tree` |
| 1.5 | 备份文件夹结构树 + 中文说明 | 已实现 | `src/tree.mjs#buildPointTree`；创建返回 `tree`；`src/service.mjs#inspectPoint` 返回同一棵树 | `creates one manual point...` 断言根目录、顶层文件、`sessions/` 与大小；`inspect` 路由断言 |
| 1.6 | 单分支展开，其余折叠 | 已实现 | `FolderDetails` 单一 `expandedPath`；`isTreePathOpen` 只保留祖先链；切换还原点重置 | `folder details lists every healthy point and opens only one tree branch` |
| 1.7 | 插件标题随系统自适应 | 已实现 | `lib/client.js#panelTitle`：Windows「DeepSeekHarness：一键还原点」、macOS「DeepSeekHarness：时间机器」；完整面板 `h2` 与 `main` 槽位 label 共用 | `the panel title follows macOS and Windows`；静态检查 `client bundle keeps the adaptive panel title` |
| 1.8 | 插件详情五项能力 | 已实现 | `locale/zh.json` `meta.description` 与 `docs/DETAIL.zh.md`；`locale/en.json` / `docs/DETAIL.en.md` 为英文对照 | `plugin display metadata is localized and carries the five capabilities`；`pack-check` 包含 `locale` 与详情文档 |
| 1.9 | 完整面板可拖动滚动条 + 鼠标滚轮 | 已实现 | `lib/client.js#MainPage` 的 `.tm-page > .tm-pageScroll > .tm-pageBody`；`overflow-y:auto`、`data-tm-scroll`、WebKit thumb 样式 | `full panel wraps its body in a mouse-scrollable region`；静态检查 `full panel has a draggable scrollbar and mouse wheel scrolling` |
| 1.10 | 文件夹详情默认选中最新备份并展示树 | 已实现 | `defaultFolderFile(status)` 取健康还原点按 `created_at` 倒序第一条；`folderInitial` 首次加载后调用 `loadFolder` | `folder details lists every healthy point...` 断言 `defaultFolderFile`；静态检查 `folder details selects the newest point by default` |
| 1.11 | 一键修复会话引导 | 已实现 | 创建卡片蓝色按钮下方绿色「一键修复会话引导」；`POST /repair-guides`；`src/guide-repair.mjs` 重建缺失/损坏/过期的 `RESTORE-GUIDE.json/.md`，替换前校验非引导文件并原子替换 | `repair rebuilds missing and stale session guides...`；路由用例断言 `checked_points/unchanged_points`；静态检查 `server exposes guide repair` |
| 2.1 | 用户插件（内置/实验性）开启、关闭、参数配置 | 已实现 | `src/plugins.mjs#readProfilePlugins` 读取 bundles/rows/disabled；配置原文随 `cordis.patch.yml` 备份；`pluginInventory` 展示 | 创建用例断言 `status.plugins.user` 与实验性插件 |
| 2.2 | 第三方插件列表，DSH 内由用户手动触发一键自动安装并还原 NPM latest，恢复原配置 | 已实现（真实网络安装待验收） | `lib/client.js` 还原计划弹窗「安装并还原第三方插件」勾选框，默认勾选，可取消；`src/plugins.mjs#reinstallPlugins`；`src/restore.mjs#restorePoint` 安装后重放 package.json 并保留新版本 | 临时 DSH 页面确认 2 个插件时显示勾选框且可切换；`restorePoint skips plugin installation...`；真机 11 个第三方插件清单；联网 latest 仅用假 runner 验证 |
| 2.2 | 不保存安装包，可手动勾选同时备份安装包 | 已实现 | `includePluginPackages`；`packPluginTarballs`；还原优先 `file:` tarball | 默认 `false` 静态检查 |
| 2.3 | 会话列表全部内容/文件/对话记录 | 已实现 | `src/point.mjs` 会话原字节 + 附件全量 | 真机 198 会话 / 16 附件 / 189 MB 实测 |
| 2.3 | Windows 默认 `D:\ToFuture`，macOS/Linux 弹窗选择 | 已实现 | `src/point.mjs#defaultRoot`、`rootIsDefaultable`；UI 调 `__DSH_DIRECTORY_PICKER__` | `service persists settings` |
| 2.3 | 每个会话按 Session ID 建子目录 | 已实现 | `sessions/<project-key>/<encodeSegment(id)>/` | 创建用例断言 `RESTORE-GUIDE` 数量与路径 |
| 2.3 | 每个会话生成还原引导文件 | 已实现 | `RESTORE-GUIDE.json` + `.md` | 创建用例断言 guides = sessions |
| 2.4 | 备份默认不选中已归档会话 | 已实现 | `sessionScope: active`；`selectSessions` | `selectSessions honours active, all and archived scopes` |
| 2.5 | 一键还原时自动导入新 DSH 客户端工作区并显示 | 已实现 | `src/restore.mjs#registerRestoredWorkspaces` 通过运行中 `workspaceRegistry` 创建/复用工作区并 `attachSession`；`lib/client.js#openRestored` 刷新 sessions 后 `uiWorkspace.openSession` | 真实 API 198 会话 / 6 工作区 `live_registration.ok=true`、`restart_required=false`；UI 单会话还原后自动跳到真实会话 `OpenClaw 插件接线与端点实现`（工作区 `DS`） |
| 3 | 保存/还原 DSH 全量配置（账户除外） | 已实现 | `src/scan.mjs#scanConfig`；`src/restore.mjs` 写回；凭据排除清单 | 计划+还原用例断言 `fontSize: 16` 与 `ui.json` |
| 4.1 | 通用设置入口 | 已实现 | `settings.general.item` 槽位，id `timemachine-general`；立即备份 / 一键还原（计划确认）/ 打开完整面板 | 客户端 bundle 用例；临时真实宿主 UI 验收通过 |
| 4.2 | 左上角侧栏入口 | 已实现 | `sidebar.panellist`，id `timemachine`，`order: -100`；macOS「时间机器」、Windows「一键还原点」 | 客户端 bundle 用例断言顺序与自适应 label；临时真实宿主 UI 验收通过 |
| 4.3 | 标题栏 / 原生菜单备用入口 | **双入口**：纯插件标题栏备用按钮 + 宿主补丁原生菜单 | `lib/client.js#installCaptionEntry` 在 DSH 桌面端 `[data-windows-menu]` 的「应用 / 编辑」右侧追加按钮，点击打开面板；`scripts/host-menu-patch.mjs` 修改 `app.asar` 的 `applicationItems()`，在 `toggleDevTools` 后插入 `id: "twinsearth-timemachine-menu-v1"` | 标题栏按钮静态检查 + 临时 DSH 页面无宿主时不报错；`app.asar` 副本与本机真实 `D:\DSH\resources\app.asar` 均已 `patched:true`，备份 `app.asar.timemachine-backup` 已保留；其他机器仍需退出 DSH 后执行补丁命令；重启后菜单点击待验收 |

## 4.2 / 4.3 的实现方式与宿主限制

DSH 桌面端原生菜单由主进程 `D:\DSH\resources\app.asar` 内的 `applicationItems()` 硬编码，插件没有追加菜单项的 API；`DESKTOP_IPC.windowsMenu` 只接受 `application` / `edit` 两个菜单名。纯插件无法在「应用-开发者工具」下插入条目。

因此提供两条路径：

1. **纯插件备用按钮（无需改宿主）**：`lib/client.js#installCaptionEntry` 在 Windows 桌面客户端的 `[data-windows-menu]` open shadowRoot 里追加「还原点」按钮。它位于「应用 / 编辑」右侧，不在「应用」下拉菜单内；浏览器 Web UI 没有该宿主节点，不会显示。
2. **原生菜单补丁（精确入口）**：`scripts/host-menu-patch.mjs` 修改 `app.asar`，在「应用 -> 开发者工具」后插入「DSH一键还原点」。

本包的 `scripts/host-menu-patch.mjs` 用宿主补丁实现精确入口：

```powershell
node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar" --check
node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar"
node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar" --restore
```

补丁器会在 `toggleDevTools` 块后插入「DSH一键还原点」，重建 asar data section 的 offset、size、integrity 和 blocks，写入前保留 `app.asar.timemachine-backup`，写入后重新解析校验 marker。它默认检测 `DeepSeek Harness.exe` 进程，运行中拒绝写入，必须完全退出 DSH 后执行。

已在 `E:\DBH\_tm-asar-test\app.asar` 副本和本机真实 `D:\DSH\resources\app.asar` 上完成 `patched:true` 与 `lib/main.js` marker 校验；真实 asar 补丁前已完全退出 DSH，备份为 `D:\DSH\resources\app.asar.timemachine-backup`。真实桌面菜单点击需重启 DSH 后验收；其他机器需执行同一命令。

## P0 / P1 交付清单

### P0（必须）

- [x] 手动还原点创建
- [x] 自动还原点与每日定时
- [x] 手动/自动分离存储与显示
- [x] 默认保留 2 份
- [x] 导入其他机器还原点
- [x] 会话按 Session ID 分目录 + 还原引导
- [x] 默认排除归档会话
- [x] 配置备份与还原（账户除外）
- [x] 第三方插件 latest 重装（DSH 还原计划弹窗显式勾选「安装并还原第三方插件」后触发）
- [x] 还原写入工作区注册表
- [x] 还原后通过运行中 `workspaceRegistry` 即时导入并自动打开会话
- [x] 通用设置入口 + 左上角侧栏入口
- [x] 纯插件 Windows 标题栏备用按钮（`installCaptionEntry`；静态检查 + 浏览器无宿主不报错）
- [x] 原生「应用-开发者工具」菜单补丁器（asar 副本验证）
- [x] 完整面板「文件夹详情」区与备份结构树（创建后自动展开，单分支）
- [x] 插件标题随系统自适应（Windows / macOS）
- [x] 插件管理器五项能力详情（locale + detail 文档）
- [x] 一键修复会话引导（扫描全部还原点，重建缺失/损坏/过期引导）
- [x] 预还原副本与失败回滚

### P1（增强）

- [x] 可选插件安装包离线还原
- [x] 跨平台工作区路径映射
- [x] 会话 header `cwd` 重写
- [x] 插件参数只读预览
- [x] 还原计划只读预览
- [x] 真机 189 MB / 198 会话备份与隔离还原
- [x] 静态交付检查与打包检查
- [x] 临时真实宿主 UI 验收：设置行、侧栏入口、主面板、手动/自动创建、还原计划弹窗
- [x] 临时真实宿主 UI 验收：还原后自动导入工作区并打开真实会话
- [ ] 真实 `desktop` profile 安装验收（受“禁止碰 DSH 客户端 profile”红线限制；本轮在临时 `tmtest` profile 完成等价验收）
- [ ] 真实 DSH 桌面客户端标题栏按钮出现/点击验收（本轮浏览器 Web UI 无 `[data-windows-menu]`，只做静态检查）
- [x] 真实 `D:\DSH\resources\app.asar` 原生菜单补丁（已 `patched:true`，`app.asar.timemachine-backup` 已保留）
- [ ] 重启 DSH 后点击「应用 -> 开发者工具 -> DSH一键还原点」验收
- [ ] 第三方插件真实联网 latest 安装验收
- [x] npm 与 GitHub 发布 `0.2.1`
- [x] npm 与 GitHub 发布 `0.2.2`
- [ ] real DSH 面板滚动/拖动条与默认最新树的点击验收
- [ ] 真实 DSH 面板绿色「一键修复会话引导」点击与结果验收
- [ ] 插件管理器标题/详情在真实 DSH 中的渲染验收
- [x] 版本号、在线/7日/安装统计胶囊（静态与协议测试通过）
- [x] 399 分钟租约、3 小时随机回执、补投与 400 分钟重连（服务端单测 + 公网端到端通过）
- [x] 独立租约服务部署到 Debian 12 `43.142.74.71:38081`（systemd `timemachine-lease`）
- [x] 四方发布 `0.2.3`（Git tag、GitHub Release、GitHub Package、npm）
- [x] GitHub Actions CI（Linux/Windows/macOS matrix；SHA-256 仓库使用 `git init --object-format=sha256` 后检出）

### 0.2.5 还原韧性

- [x] 单个第三方插件安装失败只黄色提示「安装失败，请自行手动安装！」，不中断还原
- [x] 安装前检查插件 `engines.dsh` / DSH peer 依赖，不兼容时提示并跳过
- [x] 导入/还原检测本机缺失的 Windows 存储盘，红字提示修改工作区文件夹
- [x] Windows「应用」菜单补丁项 `visible: true`；纯插件标题栏入口常驻、标题栏重绘后补挂
- [ ] 真实 DSH 客户端中「应用」菜单项与常驻标题栏按钮的点击验收
- [x] GitHub 与 npm 双通道发布 `0.2.5`（2026-12-03）

### 0.2.6 还原配置兼容性修复

- [x] 还原后的 `package.json` / `dsh.profile.bundles` 只保留本机可解析的第三方插件，未安装条目移除并黄色提示
- [x] `cordis.patch.yml` 移除指向未安装第三方插件的顶层行
- [x] `installPlugins:false` 的配置-only 还原不再写入归档中的未安装插件依赖
- [ ] 在已被旧版本写坏的 profile 上验证回滚/修复后的真实 DSH 启动与卸载
- [x] GitHub 与 npm 发布 `0.2.6`（2026-12-04）：[GitHub Release](https://github.com/TwinsEarth/TimeMachine-dsh-plugin/releases/tag/v0.2.6) / [npm](https://www.npmjs.com/package/@twinsearth/timemachine-dsh-plugin/v/0.2.6)

### 0.2.7 pnpm 供应链 allowlist 兼容

- [x] 还原 `pnpm-workspace.yaml` 时合并目标 profile 当前 `minimumReleaseAgeExclude`，不再原样覆盖
- [x] 按目标 `node_modules` 实际版本为已安装第三方插件补精确 `name@version`
- [x] 修复 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` 拦截插件安装/卸载
- [x] 配置-only 还原同样执行 allowlist 合并
- [ ] 在真实 DSH 客户端上验证“还原后直接卸载插件”全链路
- [x] GitHub 与 npm 发布 `0.2.7`（2026-12-04）：[GitHub Release](https://github.com/TwinsEarth/TimeMachine-dsh-plugin/releases/tag/v0.2.7) / [npm](https://www.npmjs.com/package/@twinsearth/timemachine-dsh-plugin/v/0.2.7)

### 0.2.8 `file:` 跨机依赖归一化

- [x] `sanitizeProfilePackage` 优先读取目标 `node_modules` 的已安装版本，把依赖写成精确版本
- [x] 已归一化的依赖不再被目标 profile 当前的 `file:` 路径覆盖
- [x] 修复 IM2A 现场 `@twinsearth/w2m-dsh-plugin` 指向 `C:\Users\fangw\...tgz` 导致的 `ENOENT`
- [x] 新增 `file:` 依赖归一化单测
- [x] 在真实 DSH 客户端上验证“修复后卸载/升级插件”全链路（IM2A profile 已手工修复并复核 5 个包与 lock 一致）
- [x] GitHub 与 npm 发布 `0.2.8`（2026-12-04）：[GitHub Release](https://github.com/TwinsEarth/TimeMachine-dsh-plugin/releases/tag/v0.2.8) / [npm](https://www.npmjs.com/package/@twinsearth/timemachine-dsh-plugin/v/0.2.8)

### 0.2.9 第三方插件安装参数兼容

- [x] 移除 pnpm 安装命令中的 `--prefer-online`，兼容 DSH 自带 pnpm `11.28.5`
- [x] npm 兜底分支同步移除该参数
- [x] 在线 `name@latest` 与本地 `file:<tarball>` 两条路径共用修复
- [x] 新增 pnpm/npm 双分支本地 tarball 回归测试
- [ ] 在真实 DSH 客户端上安装 `0.2.9` 并验证插件设置页（需发布或提供本地包）

### 0.3.0 适配 DSH 0.3.0（基线 `dsh-v0.3.0-rc.2`）

- [x] `engines.dsh` 放宽为 `>=0.2.0 <0.4.0`，同时覆盖 `0.2.x`、`0.3.0-rc.*`、`0.3.0` 与 `0.3.x`
- [x] 核对 0.3.0 宿主契约：`connection.fetch.register` 路由字段、`slots.inject/register`、`settings.general.item` / `sidebar.panellist` / `main` 座位、`layout` / `uiWorkspace` / `sessions` 服务
- [x] 核对磁盘布局：会话 `session.v4.jsonl.zstd`（格式版本 4）、工作区域单元 `version: 2` 均未变化
- [x] 在 DSH `0.3.0-rc.2` 运行时隔离 `DSH_HOME` 实测：Web UI 启动、健康检查路由 200、`__DSH_BOOT__` 编入客户端模块
- [x] 新增 `engines.dsh` 覆盖 `0.2.x`/`0.3.x` 的回归测试
- [ ] 在真实 DSH `0.3.0` 桌面客户端安装 `0.3.0` 并验证插件设置页与侧栏入口（需桌面端升级到 0.3.0）

### 0.4.0 适配 DSH 0.4.0（基线 `dsh-v0.4.0-rc.1`）

- [x] `engines.dsh` 放宽为 `>=0.2.0 <0.5.0`，同时覆盖 `0.2.x`、`0.3.x`、`0.4.0-rc.*`、`0.4.0` 与 `0.4.x`
- [x] `normalizeRegistry` 支持 workspace 域 version 3：目录取自 `tables.environments[defaultEnvironmentId].resources[0]`，version 2 行内 `path` 保持兼容
- [x] `mergeRegistry` 按目标 `workspace.json` 版本写入：v3 写 `defaultEnvironmentId` + `environments`（不再写 `path`），v2 保持旧结构
- [x] `planRestore` 用规范化后的路径匹配已有工作区，v3 下复用指向同一目录的工作区
- [x] `applyRestore` 写入后校验 v3 的 environment 存在且主目录等于目标路径
- [x] 还原点记录：v3 home 的 `point.workspaces[].path` 与会话 `workspace_path` / `workspace_id` 来自 environments
- [x] 新增 version 3 夹具与测试：规范化、合并（幂等 / v2 不受影响）、创建还原点、`/status`、计划/应用还原（复用已有工作区、新建 environment）
- [x] 在 DSH `0.4.0-rc.1` 运行时隔离 `DSH_HOME` 实测：Web UI 启动、`/health` 200（`version: 0.4.0`）、`/status` 200；真实 `workspaceRegistry` 一键还原 `live_registration.ok=true`，宿主落盘 version 3 `workspace.json`
- [ ] 在真实 DSH `0.4.0` 桌面客户端安装 `0.4.0` 并验证插件设置页与侧栏入口（需桌面端升级到 0.4.0）
