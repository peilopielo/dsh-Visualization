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
