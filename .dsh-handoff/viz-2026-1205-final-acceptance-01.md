# viz-2026-1205-final-acceptance-01 · 工程质量改进最终验收

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-final-acceptance-01`
- 来源：用户粘贴的最终验收工单（2026-12-05）
- 基线：`0aac1c8`
- 仓库根：`D:/project/dsh-Visualization`（已核对）
- 规则：已阅读 `AGENTS.md` / `AGENTS.dsh.md`
- 结论：**通过（未发现需要修改代码的缺陷）**

## 一、环境

| 项 | 值 |
| --- | --- |
| 当前 HEAD | `0aac1c8 Perf: accumulate frame budget for non-integer refresh rates; add long-session coverage` |
| 包名 / 版本 | `dsh-visualization` / `0.1.75`（未改） |
| DSH Web GUI | `http://127.0.0.1:12430` |
| 固定端口壁纸入口 | `http://127.0.0.1:8799` |
| 平台 | Windows，Node 24.22.1，Headless Edge/Chrome（CDP over pipes） |

## 二、自动化验收

### 命令与结果

| 命令 | 结果 |
| --- | --- |
| `npm.cmd test` | **124 pass / 0 fail**（80 host + 4 shot + 40 frontend，75.7s） |
| `npm.cmd run test:http` | **3 pass / 0 fail**（真实 HTTP `/state`/`/events`） |
| `node build.cjs` | 179818 字符（208977 字节）；语言包 5、模块 3、外链脚本 0 |
| 连续两次构建 SHA-256 | 一致（无时间戳/随机内容） |
| `node check-docs.cjs` | 全部通过 |
| `npm.cmd pack --dry-run` | 37 个文件 |

### 覆盖范围

- 宿主：折叠/golden、zstd、通知、session-registry、session-store、窗口/会话隔离、HTTP 契约、架构依赖与循环。
- 前端：format、data-channel、canvas-renderer、构建内联、实际构建页、限帧/隐藏/即时重绘/动画时长、8.3k 事件长会话、窗口交互。
- HTTP：`/state`、`/events`、`/calls`、`/replay`、`/sessions`、`/select`、`/focus`、`/prefs`、`/notify`、`/notify-test`、`/savehtml`、根页面、404、403、gzip。

## 三、运行中插件验证（8799）

### 页面与接口

| 项 | 实测 |
| --- | --- |
| `GET /` | 200，`text/html`，208977 字节，包含 `DSHVizRenderer` 与标题 |
| `GET /sessions` | 200，40 个会话，`auto=true`；首个 `session-a4b28f27-05a8-4d6f-acb4-492c283e789d` |
| `GET /state?session=a4b28...` | 200，gzip 37220 字节 → 解压 206093 字节；`ok=true`，`state=TOOL`，turn 24，850 tools，4389 events |
| `GET /state`（自动） | 200，`ok=true`，自动跟随 `session-12513473...` |
| `GET /events`（显式会话） | 200，`text/event-stream`，首帧含该会话状态 |
| `GET /calls?tool=read&session=...` | 200，8 条调用 |
| `GET /prefs` | 200，实际偏好正常返回（主题 auto、环显隐等） |
| `GET /notify` | 200，`started=true`、`sent=17`、`watched=5`、`platform=win32` |
| `GET /replay?action=stop&session=...` | 200，`{ok:true,replay:{on:false}}`（原本未在重放，未打断用户） |

### 多会话 / 窗口隔离

- 显式 `?session=a4b28...` 页面：`__M.session=a4b28...`，`state=TOOL`，4415 events。
- 自动页面：`__M.session=12513473...`，说明显式绑定与自动跟随互不串台。
- 自动化 `window-isolation` / `session-isolation` 全部通过（包括旧响应丢弃、SSE 不重连、子会话查看不改全局跟随）。

### 调试 / 性能 / 渲染

- 实际页面 `__M.ok=true`，`state=STREAMING`/`TOOL` 均正常。
- `__PERF.mode=active`，`target=16.6667`，`draws=136`、`frames=136`（60Hz 下无超帧）。
- `window.DSHVizFormat` / `DSHVizData` / `DSHVizRenderer` 均为 object。
- `__HIT.items=19`，`__DRAWERR=null`，canvas 1400×900。
- 七环、连线、粒子、子智能体/团队弧在截图中可见，布局与配色正常。

### 截图

- `shots/final/actual-live.png`：运行中插件自动跟随页面（STREAMING，1 轮）
- `shots/final/actual-session-a4b28f27.png`：显式会话页面（TOOL，24 轮）
- `shots/perf/*.png`：优化前/后性能截图（上一工单）
- `shots/` 已被 `.gitignore` 忽略，未进入提交。

### 未做的实际操作（避免副作用）

- **未触发** `/notify-test`（会弹真实 Windows 通知）；仅读取 `/notify` 统计，通知模块由 dry-run 测试覆盖。
- **未启动** `/replay`（避免打断用户当前会话）；只做了“未在重放时 stop”的安全调用，重放行为由 HTTP/renderer 集成测试覆盖。
- **未修改** 主题/偏好设置；只读取 `/prefs`，设置交互由浏览器测试覆盖。
- 页面隐藏/恢复在自动化中通过 `document.hidden` + `visibilitychange` 模拟验证；未在真实桌面切换窗口（会受系统动画干扰）。

## 四、发行包完整性 / 兼容性

`npm pack --dry-run` 共 **37 个文件**：

- 入口：`index.js`、`client.js`、`fold.cjs`、`build.cjs`、`cordis.patch.yml`
- 宿主模块：`lib/{zstd,event-fold,notifier,session-registry,session-store}.cjs`
- 页面：`web/index.html`（单文件，内联 5 语言包 + 3 前端模块）
- 资源/文档：`locale/*.json`、`icon.svg`、`wallpaper/lively*`、六语 README/GUIDE/FAQ、LICENSE、screenshots.json

**未包含**：`AGENTS*`、`test/`、`.dsh-handoff/`、`shots/`、`archive/`、真实会话数据。

兼容性：

- 版本保持 `0.1.75`，未改 `package.json` 的 `dsh` 清单/依赖/配置字段。
- HTTP 端点与响应结构未变；`/state` gzip、`/events` SSE、`/prefs`、`/notify`、`/replay` 契约测试通过。
- `fold.cjs` 公开导出未变（`handle` / `refresh` / `listSessions` / `pickSession` / `noteViewed` / `followInfo` / `sessionCache*` / `startHelper` / `startNotifier` 等）。
- 页面仍为单 HTML，Lively 兼容；`build.cjs` 原子构建（缺模块不覆盖旧产物）。

## 五、已知问题与发布风险

| 严重度 | 问题 | 影响 / 建议 |
|---|---|---|
| 中 | 插件模块重新求值时，`index.js` 的 helper/notifier effect cleanup 是空函数 | 旧固定端口服务/轮询可能残留；发布说明提示“重载插件模块后重启 DSH”，后续单独修生命周期 |
| 中 | 本地开发只清理 `fold.cjs` 缓存，`lib/*` 仍缓存 | 改 `lib/` 需重启 DSH；非发行风险 |
| 低 | 活跃 60 FPS 下约 202ms Task/秒（约 20% 单核），大会话空闲约 158ms/秒 | Canvas 全量重绘；GPU 未测量。继续优化需静态分层/离屏缓存，另开工单 |
| 低 | 真实 120/144/165/240Hz 未实测 | 只用模拟验证目标间隔；建议 Codex 在高刷屏复测 |
| 低 | notifier `seen/titles`、registry `metaCache`、`CHILD_CACHE` 无上限 | 长期大量会话缓慢增长；当前量级未见异常 |
| 低 | `/savehtml` 无大小上限；`startHelper` 端口全失败静默；`bridge.port=0` | 均为既有行为，不影响本次发布；可另开工单 |

**未发现**：循环依赖、重复状态、公开接口破坏、构建产物缺失、测试回归。

## 六、发布说明草稿（未发版）

> 版本号保持 `0.1.75`，本节为后续发版可直接使用的说明草稿。

### 工程质量改进

- **宿主模块化**：会话通知、会话发现/自动跟随、会话缓存/重放分别拆到 `lib/notifier.cjs`、`lib/session-registry.cjs`、`lib/session-store.cjs`；`fold.cjs` 只保留路由、SSE、子会话统计与装配，依赖方向无环。
- **前端模块化**：格式化、数据通道、Canvas 渲染拆为 `standalone/modules/{format,data-channel,canvas-renderer}.js`；页面保留 DOM/设置/交互，构建时内联为单 HTML。
- **性能**：活跃约 60 FPS / 空闲约 30 FPS 单 RAF 调度；隐藏页面暂停绘制、恢复立即重绘；按 `nextDrawAt` 累积余量，75–240Hz 长期平均接近 60/30；脉冲衰减改为真实时间，限帧不改变动画时长。
- **质量**：新增架构依赖检查、HTTP 契约、渲染器/性能/8.3k 长会话回归；`npm test` 124 项全绿；构建可重复、发行包无本地私密文件。
- **兼容性**：HTTP 端点、prefs 字段、公开导出和 `0.1.75` 版本不变；页面仍为单文件 Lively 兼容。

### 已知问题

- 插件模块重载后的 helper/notifier 生命周期清理仍待后续完善；本地开发修改 `lib/` 后需重启 DSH。
- 活跃 60 FPS 的 Canvas 全量重绘仍是主要 CPU 成本；高刷新率真实设备收益建议复测。
- 长会话/大规模缓存的上限策略尚未单独优化。

### 升级说明

- 仅页面/前端变化时刷新面板即可；本次验收未改宿主，无需重启 DSH。
- 正式安装/升级包含宿主模块时，按项目规则重启 DSH，并刷新面板/壁纸。
- 不涉及配置迁移或 prefs 字段变更。

## 七、交付物

- 本记录：`.dsh-handoff/viz-2026-1205-final-acceptance-01.md`
- 截图：`shots/final/actual-live.png`、`shots/final/actual-session-a4b28f27.png`（本地，未提交）
- 无代码改动；未改版本号；未推送、未发布。

## 状态

**待 Codex 最终评审**（通过，无阻塞项）。
