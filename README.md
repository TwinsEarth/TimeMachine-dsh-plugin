# @twinsearth/timemachine-dsh-plugin

[![CI](https://github.com/TwinsEarth/TimeMachine-dsh-plugin/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/TwinsEarth/TimeMachine-dsh-plugin/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@twinsearth/timemachine-dsh-plugin.svg)](https://www.npmjs.com/package/@twinsearth/timemachine-dsh-plugin)
[![DSH](https://img.shields.io/badge/DSH-0.2.x%20%7C%200.3.x%20%7C%200.4.x-111827)](https://github.com/deepseek-ai/deepseek-harness)

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

DSH 一键还原点（Time Machine）。它把 DSH 客户端的会话、工作区、配置与插件清单打包成一个可迁移的还原点，并在需要时把整台机器上的 DSH 恢复成还原点里的样子。

- 版本：`0.4.0`
- 宿主：DeepSeek Harness（DSH）桌面客户端 `0.2.x` / `0.3.x` / `0.4.x`（含 `0.4.0-rc.1`）
- 工作区存储：同时兼容 DSH 0.2.x–0.3.x 的 `workspace.json` 版本 2（行内 `path`）与 0.4.x 的版本 3（目录在 `tables.environments` 里）；还原时按目标文件的版本原样写入
- 平台：Windows / macOS / Linux（Windows 默认目录，macOS/Linux 由用户选择目录）
- 许可：MIT

> 还原点默认是**明文** tar + zstd，包含会话正文、工作区路径和 DSH 配置。请把它放在受控目录，不要上传到公开网盘。账户凭据不在备份范围内。

## 1. 功能

### 1.1 一键还原点与定时还原点

- 通用设置里的「DSH 一键还原点」行可以直接创建手动还原点。
- 左侧「时间机器 / 一键还原点」面板同样可以创建，还能设置每日自动还原点时间。
- 自动还原点只会在 DSH 客户端运行时触发；DSH 未启动的时间段不会补跑。触发后会在 profile 的 `.timemachine/auto-slot.txt` 记录当天时间槽，避免同一分钟重复创建。

### 1.2 手动与自动分开存储、分开显示

```
<root>/
  manual/    手动还原点
  auto/      自动还原点
  imported/  从其他机器导入的还原点
```

三个目录互不混放，面板用三个页签分别显示。默认 `keepManual=2`、`keepAuto=2`：每类只保留最新两份，创建新点时自动清理更旧的点。

### 1.3 导入其他机器的还原点

面板「导入」选择一个 `.tar.zst`，文件会被复制进 `imported/`，源文件保留不动。导入时会校验归档结构、manifest 与文件摘要；损坏或不完整的归档会被拒绝。

### 1.4 文件夹详情

完整面板倒数第二个区块是「文件夹详情」：创建或导入完成后，自动选中新还原点并读取归档结构；首次打开面板时，默认选中当前最新的健康还原点（手动/自动/导入统一按创建时间倒序）。也可以从下拉框或还原点行的「文件夹」按钮切换。树按真实路径展示 `manifest.json`、`README.txt`、`RESTORE-POINT.json`、`sessions/`、`attachments/`、`profiles/` 等目录，右侧逐项给出中文说明和文件大小。同一时间只展开一个目录，切换还原点时会重置展开状态。

### 1.5 标题与插件详情

完整面板标题按操作系统自适应：Windows 为「DeepSeekHarness：一键还原点」，macOS 为「DeepSeekHarness：时间机器」；左侧栏入口仍保持短标签「一键还原点 / 时间机器」。

插件管理器的标题和详情由 `locale/en.json`、`locale/zh.json` 与 `docs/DETAIL.en.md`、`docs/DETAIL.zh.md` 提供。中文详情固定为：

```
DSH 一键还原点：
1.手动/自动双还原点
2.会话与工作区完整备份
3.第三方插件 latest 重装
4.配置迁移与一键还原
5.一键修复会话引导
```

### 1.6 滚动与浏览

完整面板内容放在独立滚动容器中，内容超出窗口时出现可拖动的纵向滚动条，并直接响应鼠标滚轮；滚动只在面板内部生效，不会带动宿主页面。键盘聚焦面板后也可用 PageUp/PageDown、Home/End 滚动。

### 1.7 一键修复会话引导

创建卡片里蓝色「一键设置还原点」下方新增绿色「一键修复会话引导」。点击后会扫描当前保存文件夹下手动、自动、导入三个存储中的全部还原点，逐个校验每个会话目录里的 `RESTORE-GUIDE.json` 与 `RESTORE-GUIDE.md`：

- 会话日志必须先通过完整性与摘要校验；会话日志或清单损坏的归档不会被改写，只在结果里报告失败。
- 引导缺失、JSON 损坏、session ID/工作区/文件摘要与归档不一致、Markdown 过期时，从归档清单和 `RESTORE-POINT.json` 重新生成。
- 只替换需要修复的归档；替换前先在临时文件写入并完整读回校验，成功后原子替换，原会话日志保持字节级不变。
- 结果会显示检查、修复、无需修改和失败的数量；如果当前「文件夹详情」选中的还原点被修复，树会自动重新读取。

接口为 `POST /api/twinsearth/timemachine/repair-guides`，省略 `file` 时修复全部还原点；传 `file` 时只修复该归档，且必须位于当前保存文件夹内。

### 1.8 版本号、在线/7日/安装统计与租约

完整面板右上角固定显示两枚胶囊：

- `Time Machine v0.2.9`：版本号来自服务端 `status.version`，不是客户端硬编码；插件更新后随包变化。
- `在线 X · 7日 Y · 安装 Z`：通过本地 `GET /api/twinsearth/timemachine/stats` 代理独立统计服务。

统计口径：

- **当前在线**：399 分钟租约未过期的去重安装数，即最近 399 分钟有过回执。
- **7 天内活跃**：`lastSeen` 落在最近 7 天内的安装数。
- **历史安装数**：安装事件累计，单调只增。每份安装首次运行生成随机 token，写入插件安装目录的 `.timemachine-install-token`；同一目录重启复用 token，只算一次；换目录/重装会生成新 token，再计一次。
- 安装目录只读时退回 `sha256(安装路径 + 主机名)` 摘要：重启稳定，但同一路径重装不再增加计数，这是唯一降级情况。

租约与回执：

- 服务端把 3 小时划为一个周期，在周期的 55%–95% 之间为每台在线机器随机排一个回执时刻，避免整点齐发。
- 客户端启动后随机等待 1–11 秒再领租约；到点回执成功后续 399 分钟。
- 回执失败每隔 2–6 分钟补投一次；连续 3 次失败放回队列，下一个周期再领。
- 本地 400 分钟没有续上：先随机 1–60 秒重连，再按 100 秒、300 秒、1000 秒各试一次；连续三次失败后等 400 分钟再进入下一轮。
- 统计服务地址可用 `TIMEMACHINE_STATS_URL` 覆盖；默认地址随插件发布。

### 2.1 用户插件：内置与实验性

还原点记录 `dsh.profile.bundles`、`dependencies` 与 `cordis.patch.yml` 的插件行，包含：

- 内置插件（`@deepseek-ai/*`）
- 实验性插件（`dsh-experimental-*`、`dsh-personalized-recommendations`）
- 每个插件的启用/关闭状态（来自 patch 的 `disabled`）
- 插件参数（`cordis.patch.yml` 中的配置原样随配置备份）

插件清单会写进还原点详情，面板可以展开查看每个插件的类型、版本和启用状态。

### 2.2 第三方插件：DSH 内手动触发，还原时联网安装 latest

还原点只记录第三方插件的**名字和版本**，不默认保存安装包。在 DSH 面板里点「还原」后，确认弹窗会显示第三方插件数量，并提供一个默认勾选的「安装并还原第三方插件」：

1. 用户手动确认还原时，优先使用 DSH 自带的 pnpm，对每个第三方插件执行 `add <name>@latest`。
2. 找不到 DSH pnpm 时回退到系统 npm：`npm install --no-save <name>@latest`。
3. 安装完成后写回还原点里的 `package.json` / `cordis.patch.yml`，恢复用户原来的插件配置；刚安装的版本号会保留在 `dependencies` 中，避免配置与磁盘版本互相矛盾。
4. 正在执行还原的 `@twinsearth/timemachine-dsh-plugin` 自己不会被重装。
5. 取消勾选「安装并还原第三方插件」时，只还原配置文件，不联网安装；适合先恢复会话、稍后手动装插件。

如果希望离线还原，创建还原点时勾选「同时备份插件安装包」。勾选后会用 `npm pack` 把第三方插件打成 tarball 放进还原点；还原时优先安装这些 tarball，而不是联网取 latest。

### 2.3 会话、文件与对话记录

- Windows 默认根目录：`D:\ToFuture`
- macOS / Linux：根目录为空，必须在面板里选择文件夹后才能创建还原点
- 每个会话按 Session ID 建独立目录：

```
sessions/<project-key>/<encoded-session-id>/
  session.v4.jsonl.zstd
  RESTORE-GUIDE.json
  RESTORE-GUIDE.md
```

`project-key` 与 Session ID 的编码规则和 DSH 自己一致，因此还原后 DSH 能直接按原路径找到会话。每个会话都会生成一份还原引导文件，记录来源机器、来源 DSH home、工作区、Session ID、文件摘要和还原步骤。

会话日志是多 zstd frame 的追加文件。备份按原始字节保存，不解码、不重写；还原时只在跨平台路径变化时重写第一帧 header 的 `cwd`。

附件库（`attachments/<version>/objects/`）默认全量备份；本机实测体积很小。附件与会话一起还原。

### 2.4 默认不备份已归档会话

面板的范围选项：

| 选项 | 含义 |
| --- | --- |
| 活跃会话（默认） | 排除已归档会话 |
| 所有会话 | 包含活跃与已归档 |
| 已归档会话 | 只备份已归档会话 |

默认值写入插件配置 `sessionScope: active`。

### 2.5 一键还原后自动导入工作区并显示

还原会写回：

- `sessions/<project-key>/<encoded-session-id>/session.v4.jsonl.zstd`
- 通过运行中的 `workspaceRegistry` 服务即时创建/复用工作区并 `attachSession`
- 还原点里的 DSH 配置

还原成功后，当前 DSH 不需要退出：工作区会立即出现在左侧列表，客户端会自动打开第一个还原会话。实测验证了两条路径：

- 真实 198 个会话 / 6 个工作区导入：`live_registration.ok=true`、`restart_required=false`；
- UI 单会话还原：页面直接跳到还原会话，标题显示工作区 `DS` 和真实会话标题。

配置文件、插件开关与第三方插件列表在**下次启动** DSH 时生效；会话、附件和工作区是即时的，并通过宿主的 storage domain 自动落盘，重启后仍在。只有宿主没有提供 `workspaceRegistry` 服务，或实时注册因同名 Session ID 冲突失败时，才会提示“需要重启 DSH”，此时完全退出客户端（含后台进程）再启动即可。

### 3. 保存并还原 DSH 配置（账户除外）

备份范围：

- `profiles/<profile>/package.json`
- `profiles/<profile>/cordis.patch.yml`（通用配置、字体大小、自定义模型、插件参数）
- `profiles/<profile>/cordis.yml`
- `profiles/<profile>/pnpm-workspace.yaml`
- `storages/*.json`（`workspace.json` 之外的 UI/状态文件）
- `storages/workspace.json`（单独放进 `registry/`）

明确排除：

- `.credentials.yaml`、`.credentials.yaml.bak-*`
- `.anonymous-user-id`
- `xclient/`、`llm-deepseek/` 等账户/模型凭据目录
- `node_modules/`
- `*.bak-*`
- `pnpm-lock.yaml`
- 插件私有数据目录

还原前会先把将被覆盖的文件复制到 `profiles/<profile>/.timemachine-backups/<timestamp>/`，写入后再校验 Session header 的 `id`/`cwd` 与工作区注册表；校验失败会回滚已写入的文件。

### 4. UI 入口

1. **DSH 通用设置**：`设置 -> 通用` 里新增「DSH 一键还原点」一行，可直接「立即备份」「一键还原」或「打开完整面板」。「一键还原」先打开还原计划确认弹窗，确认后还原最近一份手动/自动还原点，并自动打开还原后的会话。
2. **左上角侧栏**：`sidebar.panellist` 顶部新增入口，位置在品牌行下方、会话列表上方。macOS 显示「时间机器」，Windows 显示「一键还原点」，点击打开完整面板。该入口在插件启动 **10 秒后自动隐藏**，让出导航位；之后仍可从通用设置行点「打开完整面板」。
3. **Windows 标题栏（纯插件备用入口）**：插件运行时在左上角「应用 / 编辑」右侧追加「还原点」按钮，点击直接打开完整面板。该按钮**常驻，不再自动隐藏**；标题栏重绘后会补挂。它不需要改 `app.asar`；只在 DSH 桌面客户端存在 `[data-windows-menu]` 时生效，用浏览器打开 Web UI 不会显示。
4. **原生应用菜单（需求 4.2 的精确入口）**：包内提供 `scripts/host-menu-patch.mjs`，在 DSH 的 `app.asar` 的「应用 -> 开发者工具」后插入显式 `visible: true` 的「DSH一键还原点」，点击后调用插件暴露的 `window.__DSH_TIMEMACHINE_OPEN__()` 打开面板。

原生菜单必须由宿主补丁实现，因为 DSH 桌面端的「应用」菜单由主进程硬编码（关于/检查更新/管理 dsh 命令/开发者工具/重启应用/退出），插件 API 没有“向应用菜单追加菜单项”的能力，`windowsMenu` IPC 也只接受 `application`/`edit` 两个菜单名。标题栏第三个按钮是纯插件的降级入口；如果要求严格出现在「应用 -> 开发者工具」下面，执行下面的补丁。本机真实客户端已执行；换一台机器部署时仍需执行一次。

补丁命令（**必须先完全退出 DSH**，不能在客户端运行时改 `app.asar`）：

```powershell
# 检查状态
node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar" --check

# 写入原生菜单（自动保留 app.asar.timemachine-backup）
node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar"

# 需要撤销时
node scripts/host-menu-patch.mjs --app-asar "D:\DSH\resources\app.asar" --restore
```

补丁器只修改 `lib/main.js` 的 `applicationItems()`，重建 asar 的 header/offset/integrity，支持 `--dry-run`、`--force`、`--check`、`--restore`。副本和本机真实 `D:\DSH\resources\app.asar` 均已验证：`--check` 返回 `patched:true`，备份 `app.asar.timemachine-backup` 已保留，`lib/main.js` 含 `id: "twinsearth-timemachine-menu-v1"` / `label: "DSH一键还原点"`。本机补丁前已完全退出 DSH；其他机器首次部署时仍需在退出 DSH 后执行上面的命令，菜单项才会出现。

## 安装

推荐使用 DSH 自带的插件管理器安装（会自动把包追加进 `dsh.profile.bundles`）：

```powershell
# 先在 DSH 客户端菜单「应用 -> 管理 dsh 命令」安装 CLI（如果尚未安装）
# 从 npm 安装最新版（推荐；插件市场会识别这一行）
dsh plugin --profile web add @twinsearth/timemachine-dsh-plugin

# 需要固定版本时
dsh plugin --profile web add @twinsearth/timemachine-dsh-plugin@0.4.0

# 桌面客户端 profile 名为 desktop 时，把 web 换成 desktop
dsh plugin --profile desktop add @twinsearth/timemachine-dsh-plugin
```

离线安装可使用 GitHub Release 或本地 tarball：

```powershell
dsh plugin --profile desktop add "file:E:\path\to\twinsearth-timemachine-dsh-plugin-0.4.0.tgz"
```

如果 `dsh` 不在 PATH，也可以直接用 profile 目录里的 pnpm 安装，但安装后必须手动把包名加入 `profiles/desktop/package.json` 的 `dsh.profile.bundles`，否则 Loader 不会加载：

```json
{
  "dsh": {
    "profile": {
      "bundles": [
        "@deepseek-ai/dsh-base",
        "@deepseek-ai/dsh-web-app",
        "@twinsearth/timemachine-dsh-plugin"
      ]
    }
  }
}
```

安装后重启 DSH 客户端。插件通过自己的 `cordis.patch.yml` 以 `- insert:` 方式挂到 Loader；不要手工把裸 `- id:` 加到 `cordis.patch.yml`，那样会因为 entry 不存在而被跳过。

卸载：

```powershell
dsh plugin --profile desktop remove @twinsearth/timemachine-dsh-plugin
```

## 使用

1. 打开 `设置 -> 通用 -> DSH 一键还原点`，或点击左上角「时间机器 / 一键还原点」。
2. Windows 首次默认使用 `D:\ToFuture`；macOS/Linux 点击「选择文件夹」。
3. 勾选要备份的内容，点击「一键设置还原点」。
4. 需要修复旧还原点里的会话引导时，点击同一卡片下方的绿色「一键修复会话引导」。
5. 需要还原时，在手动/自动/导入页签选择还原点，点击「还原」。
6. 在还原计划里确认工作区路径映射，点击「确认还原」。
7. 还原完成后当前客户端会自动打开第一个还原会话；配置与插件列表在下次启动 DSH 时生效。若提示需要重启，再完全退出 DSH 后启动。

## 开发

```powershell
npm test          # 单元与路由测试，使用临时 DSH home，不碰真实 profile
npm run check     # 静态交付检查
npm run pack-check
```

测试覆盖：手动/自动创建、范围选择、保留份数、计划与还原、插件安装失败不中断、未安装插件条目清理、DSH 版本兼容性跳过、导入、设置持久化、损坏归档拒绝、缺失盘符检测、HTTP 路由挂载、客户端 bundle 槽位注册、侧栏入口 10 秒自动隐藏与标题栏入口常驻、标题随系统自适应、locale 五项详情、文件夹结构树与单分支展开、会话引导修复、运行中 `workspaceRegistry` 实时注册。真实客户端验收记录见 `docs/TESTPLAN.md`。

## 数据与安全

- 还原点是明文归档。会话正文、文件路径、插件配置都在里面。
- 不备份账户凭据；不要把还原点提交到公开仓库。
- 还原会覆盖当前 profile 的配置文件与会话目录。执行前会自动生成预还原副本。
- 第三方插件从 npm 安装 latest，版本可能高于还原点记录；这是需求 2.2 的预期行为。需要严格复现版本时，请勾选「同时备份插件安装包」。

## 故障排查

| 现象 | 处理 |
| --- | --- |
| 面板打不开 | 确认 `lib/client.js` 存在，Loader 行 name 是裸包名；重启客户端 |
| 设置里没有入口 | 确认 `@deepseek-ai/dsh-client-ui-settings-general` 已启用 |
| 创建失败 `ROOT_REQUIRED` | macOS/Linux 先选择保存文件夹 |
| 还原后看不到工作区 | 看提示：实时注册成功会自动打开会话；提示重启时完全退出 DSH 再启动 |
| 提示同名 Session ID 冲突 | 目标 DSH 已有同一个 Session ID 的会话；还原点用于新机器/新工作区时不会出现。可先归档或移走旧会话再还原 |
| 标题栏没有「还原点」 | 该按钮只存在于 DSH 桌面客户端；用浏览器访问 Web UI 时没有 `[data-windows-menu]`。桌面端仍不出现时，改用侧栏入口或执行下面的原生菜单补丁 |
| 原生菜单项不出现 | 目标机必须完全退出 DSH 后，对 `D:\DSH\resources\app.asar` 执行 `host-menu-patch.mjs` 并重启；只装插件不会自动改宿主菜单。本机真实 asar 已补丁，可用 `--check` 复核 |
| 还原/导入提示「本机没有该存储盘」 | 还原点来自另一台机器，工作区路径在 `D:` / `E:` 等本机不存在的盘。按红字提示修改工作区文件夹后再确认；不要强行使用不存在的盘符 |
| 第三方插件安装失败 | 现在只显示黄色提示「安装失败，请自行手动安装！」，不会中断会话/配置还原；失败插件不会再写入还原后的 `package.json` / `dsh.profile.bundles`，按提示手动安装后再启用 |
| 还原后 DSH 报 `cannot resolve profile bundle` | 0.2.6 起会从 `package.json` 与 `cordis.patch.yml` 移除本机未安装的第三方插件条目，并在黄色提示中列出；若现有 profile 已被旧版本写坏，用还原前的 `.timemachine-backups` 回滚，或按缺失包逐个安装 |
| 安装/卸载插件报 `ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION` | 0.2.7 起还原会合并 `pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude`，并按本机 `node_modules` 为已安装第三方插件补精确 `name@version`；旧版本已写出的 profile 可手动补 `name@version` 后重试 |
| 安装/卸载插件报 `ENOENT`，路径里带 `C:\Users\<别人>\.dsh\...\*.tgz` | 0.2.8 起会把归档的 `file:` 依赖归一化为目标机 `node_modules` 实际安装版本；已有 profile 把该 `file:` 依赖改回已安装版本（如 `@twinsearth/w2m-dsh-plugin: "3.9.0"`）后重试 |
| 安装/卸载时 pnpm 试图下载本机未安装的十几个包 | 旧版本还原把另一台机器的整份 `package.json` 写进来了。按目标机实际 `dsh plugin --profile <name> list` 的结果裁剪 `dependencies`，只保留本机 `node_modules` 存在的包；0.2.6 起新版还原会自动裁剪 |
| 插件因 DSH 版本不兼容被跳过 | 插件声明了 `engines.dsh`（或 DSH peer 依赖），当前客户端版本不满足。升级 DSH 或换兼容版本插件后重试；该插件不会阻塞其余还原 |
| 还原点过大 | 改用「活跃会话」范围，或关闭附件备份 |

## 版本

见 [CHANGELOG.md](CHANGELOG.md)。
