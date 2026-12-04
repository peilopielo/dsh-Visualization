# viz-2026-1204-frontend-test-01 · 前端自动化回归测试

## 任务 ID 与来源

- 任务 ID：`viz-2026-1204-frontend-test-01`
- 来源：用户粘贴的开发工单（2026-12-04）
- 基线：`150dc85`（分支 `main`）+ 工作区已有的 AGENTS 文档改动（未纳入本次提交）

## 用户目标

建立前端自动化回归测试，为后续架构重构和 UI 优化提供保护：固定模拟数据、覆盖加载/执行/完成/七环/设置/主题/尺寸场景，能发现 JS 异常、Canvas 绘制异常与空白页，并且失败必须明确报因。

## 允许修改（工单授权）

- `test/` 下的测试与模拟数据
- `standalone/shot.cjs`
- `package.json`（仅测试命令）

实际改动全部落在上述范围；`standalone/instrument.html`、`web/index.html`、`fold.cjs`、`index.js`、`client.js` 未改。

## 必须保留

- 既有功能、视觉与交互：页面、宿主、客户端代码零改动。
- HTTP 接口与偏好字段：未改任何端点或 prefs 键。
- `shot.cjs` 命令行行为：参数、`SHOT_PRE` / `SHOT_EVAL` / `SHOT_SETTLE_MS` / `SHOT_POST_WAIT`、输出格式与退出码保持不变。
- 零运行时依赖：只使用 Node 内置模块（`node:test`、`node:http`、`child_process` 等），未新增 npm 依赖。
- 版本策略：未改 `package.json` 的 version。

## 实现说明

1. **复用 CDP 能力**：把 `standalone/shot.cjs` 里的浏览器启动/消息泵抽成 `launch()` 导出，命令行入口改为 `require.main === module` 时执行，原有 CLI 行为不变。新增 `evaluate / waitFor / raf / setViewport / navigate / screenshot / close`，供测试复用。
2. **固定模拟会话**：`test/frontend-fixtures.cjs` 造 DSH 事件流（session / turn / step / tool / job / approval / workspace/changes / deliverables / compaction / model / sandbox 等），再用 `fold.cjs` 的 `fold()` 折成与 `/state` 同构的响应体——数据固定、不读 `~/.dsh`，且随折叠逻辑演进而自动保持契约一致。
3. **本地 mock 服务**：`test/frontend-server.cjs` 托管 `standalone/instrument.html` 与 `standalone/i18n/*.js`，按夹具应答 `state` / `events`(SSE) / `prefs` / `sessions` / `calls` / `select` / `replay` / `notify-test`，并记录 prefs POST 供断言。
4. **八个用例**（`test/frontend.test.cjs`）：
   - 首次加载与空数据状态（空态文案、计数归零、非空白）
   - 会话执行中（TOOL、当前轮高亮、未返回工具、运行中任务）
   - 会话已完成（✓ 本轮完成、3 轮时间线、压缩摘要、运行时块）
   - 七环绘制与开关（默认 4 环/开启 ⑤⑥⑦、命中表 kinds、关闭/恢复 ①）
   - 设置面板打开/关闭 + 紧凑布局切换
   - 深色/浅色/跟随主题（`data-theme`、反色滤镜、prefs POST）
   - 1920×1080 / 1280×720 / 1024×640 / 900×600 布局（canvas 跟随、环区/右栏几何、无溢出）
   - 数据源异常（NO DATA / OFFLINE、错误原文、非白屏）
5. **异常与空白检测**：页面加载前注入 `window.onerror` / `unhandledrejection` 收集器，同时监听 CDP `Runtime.exceptionThrown` 与 `console.error`；Canvas 用像素采样判断亮像素占比，页面文字与 `.rings` 包围盒兜底。任一不满足直接断言失败。
6. **失败可诊断**：失败时在 `shots/frontend/failure-<用例>.png` 留失败截图（`shots/` 已 gitignore），断言消息带实际值/期望值。
7. **测试命令**：
   - `npm test` —— 13 项宿主 + 8 项前端，共 21 项
   - `npm run test:frontend` —— 只跑前端 8 项
   - `npm run test:host` —— 只跑宿主 13 项
   - 注：`node --test` 的默认发现会把 `test/` 下的夹具文件也当成测试文件执行，因此 `npm test` 改为显式列出三个 `*.test.cjs`（package.json 仅测试命令变更）。

## 验收条件与结果

| 验收项 | 命令 | 结果 |
| --- | --- | --- |
| 构建无漂移 | `node build.cjs` | `build → web\index.html 164055 bytes · 内联语言包 5 个`；`git status` 无 `web/index.html` diff |
| 全部测试 | `npm.cmd test` | **21 pass / 0 fail**（约 10.9s） |
| 文档体检 | `node check-docs.cjs` | **全部通过**（README/GUIDE 六语、AGENTS/FAQ、wallpaper README、链接） |
| 前端独立命令 | `npm.cmd run test:frontend` | **8 pass / 0 fail**（约 11.3s） |
| 可重复执行 | 连续两次 `node --test test/frontend.test.cjs` | 均为 8 pass / 0 fail（10.6s / 10.6s） |
| 失败明确报因 | 临时副本改坏一条断言后运行 | 输出 `'0' !== '99'`、用例名与断言文案，并生成 `shots/frontend/failure-empty.png`；临时文件与调试截图已删除 |

> 本机 `npm.ps1` 被执行策略拦截，验收统一用 `npm.cmd`（等价命令，未改仓库配置）。

## 交付物

- 修改：`standalone/shot.cjs`（导出 `launch`，CLI 行为不变）、`package.json`（测试命令）
- 新增：`test/frontend-fixtures.cjs`、`test/frontend-server.cjs`、`test/frontend.test.cjs`
- 本记录：`.dsh-handoff/viz-2026-1204-frontend-test-01.md`
- 本地提交：见文末（未推送）

## 未验证项与风险

- 未在无浏览器环境验证：找不到 Edge/Chrome 时会以 `no Edge/Chrome found（可用 SHOT_BROWSER 指定浏览器路径）` 失败，而不是跳过（符合"不得静默通过"）。
- 未在 CI 上跑过：本仓库无 CI 配置；测试依赖本机已安装的 Chromium（Edge/Chrome）。
- 前端用例目前按顺序串行执行（每个用例独立浏览器 + 独立 mock 服务），并发执行未验证。
- 主题/布局断言依赖页面现有的 `data-theme`、`body.compact`、`#cfgPanel` 等 DOM 契约；后续若改这些标识，测试需同步更新（这正是回归测试的预期行为）。
- `shot.cjs` 的 `launch()` 为新增导出，未改变 CLI；README 中的命令行示例仍有效（已实测截图 + `SHOT_EVAL`）。

## 状态

**待评审**（本地提交后停止，未推送）。

---

# 返工记录（Codex 验收反馈，2026-12-04）

原提交：`7a7a4ac`。处理三项反馈，未改变原工单允许范围（`test/` + `standalone/shot.cjs` + `package.json`），本轮只动前两者。

## 1. CDP 初始化 `timeout: Target.createTarget`

**定位**：原 `launch()` 在初始化失败时直接 `throw`——既不杀子进程、也不删临时 profile；错误里只有一行 `timeout: Target.createTarget`，没有浏览器路径、失败阶段、进程状态或 stderr，无法判断是环境限制还是代码问题。

**修改**（`standalone/shot.cjs`）：

- 初始化五步（`Target.createTarget` → `attachToTarget` → `Page.enable` → `Runtime.enable` → `setDeviceMetricsOverride`）放进 try/catch；任一步失败先 `cleanup()` 再抛。
- `cleanup()` 统一负责：kill 子进程、等退出（最多 3s）、重试删除临时 profile；正常 `close()` 复用同一函数。
- 初始化错误现在包含：浏览器路径、失败阶段、已等待毫秒、进程状态（仍在运行 / 已退出及 code、signal）、stderr 最后 10 行、排查提示；`err.code` 区分 `BROWSER_INIT_TIMEOUT` / `BROWSER_INIT_EXITED`。
- 新增 `SHOT_INIT_TIMEOUT_MS`（默认 15s，仅影响初始化）；`rawSend` 超时信息带方法名与等待时长。
- 监听子进程 `error`（ENOENT 等），立即拒绝并清理，避免挂到超时。
- **不绕过环境权限**：没有增加端口调试、放宽沙箱或其它绕过通道；错误文案明确这是“CDP/浏览器启动问题，不是页面断言失败”，提示在环境中放行浏览器进程或换到可运行环境。

## 2. `window.__DRAWERR` 未被断言

**定位**：页面 RAF 循环是 `try { draw() } catch (e) { if (DEBUG) window.__DRAWERR = ... }`，绘制异常被内部吞掉，不会触发 `window.onerror`，原有 JS 异常断言抓不到。

**修改**（`test/frontend.test.cjs`）：

- `assertPagePainted()` 增加两条断言：
  1. `window.__draw` 必须存在——证明 `?debug=1` 调试面真的挂载，避免 `__DRAWERR` 断言空转；
  2. `window.__DRAWERR` 必须为 `null`，否则失败并输出其内容。
- 8 个用例结尾都会调用该断言，覆盖首屏、七环交互、设置、主题、窗口尺寸与错误状态之后的绘制。

## 3. `launch()` / `openPage()` 初始化失败清理

- `launch()` 失败清理见第 1 条（子进程 + profile 都在抛出前回收）。
- `openPage()` 现在整段包 try/catch：视口设置、导航、等待首次渲染任一步失败，都会 `await page.close()` 关闭已启动的浏览器并删 profile，再把错误抛给用例；mock 服务仍由 `withPage` 的 finally 关闭。
- 新增可选 `readyTimeout`，便于确定性复现“等待状态超时”的失败路径。

## 返工自测证据

| 场景 | 操作 | 实际结果 |
| --- | --- | --- |
| 初始化超时 | `SHOT_INIT_TIMEOUT_MS=1 node standalone/shot.cjs …` | 退出码 1；错误含浏览器路径、阶段 `Target.createTarget`、已等待 13ms、进程“仍在运行”、排查提示；运行前后 profile 数 7→7；无残留 msedge |
| 浏览器立即退出 | `SHOT_BROWSER=C:\Windows\System32\whoami.exe node standalone/shot.cjs …` | 退出码 1；错误含 `code=1` 与 stderr 原文（`Invalid argument/option - '--headless=new'`）；无新增 profile / 进程 |
| draw() 内部异常 | 临时副本注入 `window.__DRAWERR='模拟 draw 异常…'` | 用例失败并输出 `draw() 内部绘制异常（window.__DRAWERR）：模拟 draw 异常…`，同时生成 `shots/frontend/failure-empty.png`；临时副本与截图已删除 |
| openPage 失败清理 | 临时副本追加探针：`openPage(server,{ready:'false',readyTimeout:300})` 期望 reject | 9/9 通过；新增临时 profile 0 个；残留浏览器 0 个 |
| 完整验收 | `node build.cjs` / `npm.cmd test` / `node check-docs.cjs` / `npm.cmd run test:frontend` | 构建无 diff；21/21；全部通过；8/8 |

## 返工状态

**待评审（返工后）**。本地提交见交付回复（未推送、未发布）。

---

# 返工记录（第 2 轮 · 临时目录清理安全，2026-12-04）

原提交：`c70da0d`。本轮只改 `standalone/shot.cjs` 的清理逻辑与对应测试，不涉及 CDP 启动限制的环境问题。

## 问题

`cleanup()` 原来无条件 `fs.rmSync(profile)`，而 `profile = opts.profile || mkdtemp(...)`：调用方传入的外部浏览器配置目录也会被删除；删除失败被静默吞掉，看不出是否泄漏。

## 修改（`standalone/shot.cjs`）

- 记录 `ownsProfile = !opts.profile`：**只有本次 `mkdtemp` 创建的 profile 才进入删除分支**；外部传入的只关浏览器、绝不删除。
- 删除前调用 `isSafeTempProfile()` 双重校验：`realpath` 后父目录必须等于系统临时目录、basename 必须匹配 `dsh-shot-*`、拒绝不存在/空路径/`..` 逃逸；不在受控范围就拒绝删除并报告。
- 清理失败不再吞：`cleanup()` 返回 `{ profile, externalProfile, profileRemoved, error, warning }`，失败时 stderr 打印 `[shot] 临时目录清理失败：…`；`close()` 返回该结果，重复调用幂等。
- profile 已经不存在时视为无需删除（`profileRemoved=true`），不误报。
- CLI 的截图/取值流程与退出码不变；清理失败以 stderr 警告呈现。

## 回归测试（`test/shot.test.cjs`，4 项）

1. `isSafeTempProfile` 纯逻辑：合法目录 / 前缀不符 / 不存在 / 空路径 / 临时目录外 / `../` 逃逸。
2. 自己创建的 profile：close 后删除，`error=null`、`profileRemoved=true`，重复 close 返回同一结果。
3. 外部传入且路径看起来合法的 `dsh-shot-*`：close 后 sentinel 文件仍在，`externalProfile=true`、`profileRemoved=false`、无警告。
4. 清理失败（Windows 上让子进程把 profile 作为 CWD，制造 EPERM）：返回 `error`/`warning`，stderr 含 `[shot] 临时目录清理失败`，目录仍在；非 Windows 跳过（本项目本身仅支持 Windows）。

`package.json` 的 `test` 列表已加入 `test/shot.test.cjs`（仍只改测试命令）。

## 第 2 轮自测

| 项 | 结果 |
| --- | --- |
| `node --test test/shot.test.cjs` | 4/4 通过 |
| `npm.cmd test` | **25 pass / 0 fail**（13 宿主 + 4 shot + 8 前端） |
| `node check-docs.cjs` | 全部通过 |
| CLI 冒烟 `node standalone/shot.cjs … 1200 800` | `OK … 556826 bytes`，exit 0 |
| 初始化失败复验 `SHOT_INIT_TIMEOUT_MS=1` | exit 1；运行前后 profile 数 7→7；无残留浏览器 |
| 测试运行后新增临时 profile / 残留占用进程 | 0 / 0 |

## 第 2 轮状态

**待评审（第 2 次返工后）**。本地提交见交付回复（未推送、未发布）。
