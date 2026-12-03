# 架构

## 1. 分层

```
lib/index.js          Node 入口，re-export src/plugin.mjs
lib/client.js         浏览器 bundle，注册三个 UI 槽位 + Windows 标题栏备用按钮
src/plugin.mjs        Cordis apply / HTTP 路由 / 单操作互斥
src/telemetry.mjs     安装 token、租约回执状态机、远程统计缓存
src/version.mjs       面板与 health 共用的版本单一来源
src/service.mjs       设置、状态、创建、计划、还原、导入、定时器
src/point.mjs         还原点归档格式、创建、读取、列表、清理、导入
src/guide-repair.mjs  已有还原点内的会话引导校验与重建
src/restore.mjs       只读计划、事务式写入、预还原副本、回滚
src/scan.mjs          会话/附件/配置扫描，凭据排除
src/plugins.mjs       插件清单、pnpm/npm 重装、可选 tarball
src/registry.mjs      工作区注册表合并
src/session-log.mjs   多 frame zstd 会话日志读取与 header 重写
src/archive/tar.mjs   ustar + GNU LongLink
src/archive/zstd.mjs  zstd frame 扫描、压缩、解压
src/util/*            路径、哈希、原子写、安全文件名
```

服务端只依赖 Node 标准库；客户端只依赖宿主提供的 `react`。

## 1.1 安装身份与租约统计

```
插件安装目录/.timemachine-install-token   随机 token，首次运行生成
        │
        ├─ 同目录重启：复用 token，不重复计安装
        ├─ 换目录/重装：新 token，再计一次
        └─ 目录只读：sha256(路径 + 主机名) 回退（同路径重装不再计数）

客户端启动 1–11 s
  -> POST /v1/lease（token/version/platform/arch）
  -> 服务端返回 399 分钟租约 + 3 小时周期 55%–95% 的随机 next_receipt_at
  -> 到点 POST /v1/receipt，续租并排下一周期
  -> 失败 2–6 分钟补投，连续 3 次失败下一周期再 claim
  -> 本地 400 分钟未续上：1–60 s、100 s、300 s、1000 s 重连；仍失败等 400 分钟
```

统计服务是独立 Debian 12 + Python 标准库 + SQLite 服务（`server/timemachine_lease.py`，默认 `:38081`），不读写既有 `fang-lease` 的库或进程。`GET /v1/stats` 返回 `online`（399 分钟租约内去重安装）、`sevenDay`、`installs`（累计安装）。

## 2. 数据布局

```
<root>/
  manual/restore-YYYYMMDD-HHMMSS.tar.zst
  auto/restore-YYYYMMDD-HHMMSS.tar.zst
  imported/restore-...tar.zst
```

归档内部：

```
RESTORE-POINT.json          还原点元数据（manifest）
RESTORE-POINT.md            人读摘要
sessions/<project-key>/<encoded-id>/session.v4.jsonl.zstd
sessions/<project-key>/<encoded-id>/RESTORE-GUIDE.json
sessions/<project-key>/<encoded-id>/RESTORE-GUIDE.md
attachments/<version>/objects/<prefix>/<sha256>
profiles/<profile>/package.json
profiles/<profile>/cordis.patch.yml
profiles/<profile>/cordis.yml
profiles/<profile>/pnpm-workspace.yaml
storages/<state>.json
registry/workspace.json
plugin-packages/<name>-<version>.tgz   （可选）
```

`project-key` 与 `encodeSegment` 与 DSH 的 `dsh-session-persistence-jsonl` 保持一致，保证还原后 DSH 能按原路径直接读取。

## 3. 创建流程

```
service.createManual/createAuto
  -> mergeSettings（profile 存储覆盖插件配置）
  -> estimateRestorePoint（只读估算）
  -> point.createRestorePoint
       scanHome
       selectSessions(scope)
       逐个会话：读原字节 -> 校验 v4 header -> inspect zstd frames
       写 sessions/... + RESTORE-GUIDE
       附件全量
       配置与状态（可选）
       registry/workspace.json（可选）
       插件清单（可选）
       可选 npm pack 第三方插件
       tar + zstd -> 临时文件 -> fsync -> rename
       pruneCategory(keep)
```

## 4. 还原流程

```
service.plan -> restore.planRestore
  读归档、校验每个文件 sha256
  生成 workspaces 映射（source -> target）
  计算 target_rel、header cwd 是否要重写
  返回可 JSON 化的计划（buffer 用 non-enumerable 字段挂载）

service.restore -> restore.restorePoint
  可选：备份当前 package.json / cordis.patch.yml
  可选：reinstallPlugins（仅当用户在还原计划弹窗勾选「安装并还原第三方插件」；pnpm add name@latest / npm fallback）
  可选：清洗归档 package.json / cordis.patch.yml
    只保留本机 node_modules 可解析的第三方依赖与 bundles
    移除未安装插件的 patch 行；失败/跳过条目写入 plugin_warnings
  applyRestore
    写 session / attachment / config
    写前把已存在文件复制到 .timemachine-backups/<timestamp>/
    live registry 可用时 skipRegistry=true，不直接写 workspace.json
    校验 header id/cwd
    失败 -> rollbackRestore
  registerRestoredWorkspaces（workspaceRegistry）
    resolveByPath / create 工作区
    attachSession 每个还原会话
    archiveSession / pinSession 还原归档与置顶
    list() 复核工作区与 sessionIds
  返回 display { action: 'open_session', session_id, workspace_id }
```

`lib/client.js` 的 `openRestored` 在 UI 还原成功后：

1. `ctx.get('sessions')?.refresh()` 重新拉取 Host session list；
2. 取 `result.display.session_id`；
3. 以 350ms 退避重试 `ctx.get('uiWorkspace').openSession(sessionId)` 最多 4 次；
4. 成功后 DSH 主视图直接切到还原会话；失败只 console.error，不把成功的文件还原标成失败。

`uiWorkspace` 与 `sessions` 不加入硬 `inject`，避免某些宿主版本没有该服务时整个客户端模块不激活；用 `ctx.get(name)` 可选读取。`layout` 是 `main` 槽位注册与 `selectPanel` 必需，仍保留在 `inject`。

## 5. 设置

设置存储在 `profiles/<profile>/.timemachine/settings.json`，不写进还原点根目录。优先级：

1. `settings.json` 中显式值
2. 插件 `cordis.patch.yml` 的 `config`
3. 代码默认值

`root` 为空时：Windows 回退 `D:\ToFuture`；macOS/Linux 保持为空并要求用户选择。

## 6. UI 槽位

| 槽位 | id/key | 作用 |
| --- | --- | --- |
| `settings.general.item` | `timemachine-general` | 通用设置一行：立即备份 / 一键还原（计划确认）/ 打开完整面板 |
| `sidebar.panellist` | `timemachine` | 左上角侧栏顶部入口（`order: -100`）；macOS「时间机器」、Windows「一键还原点」 |
| `main` | key `timemachine` | 完整面板：创建 / 自动 / 还原点列表 / 文件夹详情 / 说明与边界 |

`layout.selectPanel('timemachine')` 依赖 `main` 注册项的 `options.key === 'timemachine'`。客户端必须声明 `inject: ['slots', 'layout']`；缺少 `layout` 时 Cordis 会在访问 `ctx.layout` 时抛 `cannot get property "layout" without inject`，整个客户端模块不会激活。`uiWorkspace` / `sessions` 用 `ctx.get` 可选读取，不加入硬注入；直接属性访问 `ctx.uiWorkspace` 会抛 `cannot get property "uiWorkspace" without inject`，这也是 0.1.0 修复过的坑。

除槽位外，`installCaptionEntry` 在 Windows 桌面客户端的 `[data-windows-menu]` open shadowRoot 里追加 `data-timemachine-caption` 按钮。该按钮常驻，不设自动隐藏定时器；`MutationObserver` 在标题栏重绘后补挂。宿主节点从未出现（浏览器 Web UI）时，观察器在 30 秒后发现仍无按钮才静默停止；组件卸载只移除自己追加的按钮，不碰宿主已有「应用 / 编辑」按钮。

### 6.1 完整面板的文件夹详情

完整面板的区块顺序固定为：

```
页头
创建卡片
自动卡片
还原点列表
文件夹详情      <- 倒数第二
说明与边界      <- 最后
```

`FolderDetails` 通过下拉框或还原点行的「文件夹」按钮切换目标文件。创建成功后，`POST /create` 的响应直接带 `tree`，UI 无需再次解包；已有还原点通过 `POST /inspect` 读取 `tree`。首次打开面板时，`defaultFolderFile(status)` 从手动/自动/导入三个 store 取 `ok !== false` 且 `created_at` 最新的一条，自动调用 `loadFolder` 并展示结构树；`folderInitial` 只允许这次自动选择，用户后续清空或切换不会被覆盖。服务端由 `src/tree.mjs#buildPointTree` 将 `manifest.files` 与三个顶层文件合并成树，每个节点带 `path`、`type`、`description`、`bytes`、`files` 和 `children`。

树的前端只保留一个 `expandedPath`。`isTreePathOpen(path, openPath)` 只展开该路径本身及其祖先链，因此同一时间只有一个分支；切换还原点会重置为根节点展开。

### 6.2 标题与插件管理元信息

`lib/client.js#panelTitle()` 与 `sidebarLabel()` 共用 `isMacPlatform()`：完整面板 `h2`、`main` 槽位 label 使用 `DeepSeekHarness：一键还原点`（Windows）或 `DeepSeekHarness：时间机器`（macOS），侧栏入口仍用短标签。

插件管理器读取包根的 `locale/en.json`、`locale/zh.json`：`meta.title` 提供显示标题，`meta.description` 提供五项能力说明，`meta.detail` 指向 `docs/DETAIL.en.md` / `docs/DETAIL.zh.md`。这些资源不参与运行时激活，`package.json#exports` 暴露 `./locale/*.json`，`files` 包含 `locale` 与 `docs`。

### 6.3 面板滚动容器

`MainPage` 输出 `div.tm-page > div.tm-pageScroll[data-tm-scroll=true][tabIndex=0] > div.tm-pageBody > RestorePointBody`。滚动由 `.tm-pageScroll` 的 `overflow-y:auto` 提供，因此鼠标滚轮、拖动原生滚动条、触控板与键盘 PageUp/PageDown 都使用浏览器原生行为；`overscroll-behavior:contain` 阻止滚动链传到宿主页面；`scrollbar-gutter:stable` 避免出现/消失滚动条时内容横向跳动。样式通过 `injectStyle` 注入，WebKit 下 thumb 最小高度 36px，Firefox 使用 `scrollbar-width:thin` 与 `scrollbar-color`。

### 6.4 一键修复会话引导

`POST /api/twinsearth/timemachine/repair-guides` 由 `src/service.mjs#repairGuides` 处理，实际修复在 `src/guide-repair.mjs`：

1. `resolveRepairTargets(root)` 枚举 `manual/`、`auto/`、`imported/` 下的 `.tar.zst`；传 `file` 时只允许当前 root 内的归档。
2. `readArchive(file, { verify:false })` 只做容器读取，随后 `verifyBackbone` 校验所有非引导文件的大小与 SHA-256。引导文件损坏或缺失是待修复状态，不阻止修复。
3. 从 `manifest.files` 的 session 行和归档内实际 session 日志定位每个会话；以会话日志的字节长度和摘要为准，结合 `RESTORE-POINT.json` 的 `sessions` / `workspaces` 生成标准 `RESTORE-GUIDE.json` 与 `.md`。
4. 只有引导内容或 manifest 引导行不一致时才重写；写入临时归档后调用正常 `readArchive` 完整校验，成功才原子替换原文件。会话日志、附件、配置与插件包原样保留。
5. 新归档落盘后重写 sidecar；返回每个还原点的检查/修复/无需修改/失败状态。

## 7. 并发与失败

- 服务端所有写操作经过 `guarded` 单操作互斥；并发的第二个请求返回 409。
- 归档写入先写临时文件再 rename，避免半成品被列为还原点。
- 还原写入前生成预还原副本；校验失败回滚新增文件、删除新建空目录。
- 第三方插件逐个安装；单个安装失败只记入 `plugins.failed` 并产生黄色提示「安装失败，请自行手动安装！」，会话、附件、配置和工作区继续应用。只有 profile 不存在或离线包结构不可读等致命错误才返回 `stage: plugin-install` 并恢复 `package.json` / `cordis.patch.yml`；`node_modules` 可能处于部分更新状态，这是已知权衡。
- 安装前 `src/plugin-compat.mjs` 读取插件 `engines.dsh` 或 DSH peer 依赖，与 `resources/runtime/primary-runtime/runtime.json` 的 `desktopVersion` 比对；不满足时标记 `PLUGIN_DSH_INCOMPATIBLE` 并跳过，避免安装后才被 DSH 启动拒绝。
- 写回 `package.json` / `cordis.patch.yml` 前再次按目标 profile 的 `node_modules` 清洗：第三方包不存在时从 `bundles`、`dependencies` 和 patch 行中移除，并写入 `plugin_warnings`。DSH 会因单个无法解析的 bundle 拒绝启动整个 profile，这一步保证“安装失败不中断”不会演变成“客户端无法加载、插件无法卸载”。
- Windows 下 `planRestore` 对每个目标工作区检查盘符是否存在；缺失时返回 `path_issues` 并让计划弹窗红字提示、禁用确认。`restorePoint` 和 `applyRestore` 均二次拒绝，防止绕过 UI 写不存在的盘。

## 8. 原生菜单补丁

DSH 桌面端的「应用」菜单在 `app.asar` 的 `lib/main.js` 中由 `applicationItems()` 硬编码，插件 API 没有菜单贡献点。`scripts/host-menu-patch.mjs` 的处理：

```
读 app.asar header（pickle）
定位 lib/main.js 的 toggleDevTools 块
在其后插入 { id: "twinsearth-timemachine-menu-v1", label: "DSH一键还原点", visible: true, click }
click: 取 focused/first BrowserWindow -> show/focus -> executeJavaScript("window.__DSH_TIMEMACHINE_OPEN__?.()")
重建 data section：重排所有 packed 文件 offset
更新 lib/main.js 的 size / integrity.hash / blocks
写 app.asar.timemachine-backup
写后重新解析并校验 marker
```

它只修改 `lib/main.js` 的一个对象数组，不碰 `package.json`、preload、asar unpacked 文件。`--check` 可查看 `patched` 与运行中的 DSH 进程；`--restore` 从备份还原。运行中的 DSH 必须完全退出后再写真实 `app.asar`，否则拒绝执行。本机真实 `D:\DSH\resources\app.asar` 已应用补丁（`patched:true`，备份 `app.asar.timemachine-backup`）。

### 8.1 纯插件标题栏入口

`lib/client.js#installCaptionEntry(openPanel)` 是不改宿主的降级入口：

```
document.querySelector('[data-windows-menu]')
  -> host.shadowRoot.querySelector('[role="menubar"]')
  -> append <button role="menuitem" data-timemachine-caption>DSH一键还原点</button>
click -> window.__DSH_TIMEMACHINE_OPEN__()
```

它复用 preload 为 shadowRoot 注入的 `button` 样式，只负责把按钮插在「编辑」之后；不替换「应用」菜单，也不调用 `windowsMenu` IPC。浏览器 Web UI 没有该 host，因此按钮不出现。该入口与 `host-menu-patch.mjs` 可以同时存在，互不冲突。

## 9. 宿主限制

- 原生「应用」菜单不能由插件追加，只能走 `host-menu-patch.mjs`；`sidebar.panellist` 是可用的纯插件左上角入口，Windows 桌面端标题栏按钮是第二个纯插件备用入口。
- `require('electron').dialog` 在 DSH Host 进程不可用（Host 是 Node，不是 Electron 主进程），目录选择必须由客户端 `__DSH_DIRECTORY_PICKER__` 完成。
- `storages/workspace.json` 不要直接写在运行中的 Host 上；会与内存 domain 冲突。实时还原必须走 `workspaceRegistry`，由宿主的 storage domain 自己落盘。临时 home 验证：live 创建的 `UI`、`UI5`、`UI6`、`DS` 等工作区已写入 `E:\DBH\_tm-dshhome\storages\workspace.json`，重启后可恢复。
- `sessionPersistence.list()` 每次重新扫描 artifacts；同一 Session ID 出现在多个 project 目录时会报 duplicate 并拒绝 live attach。还原到已有同名会话的机器时需要覆盖或先移走旧会话。
