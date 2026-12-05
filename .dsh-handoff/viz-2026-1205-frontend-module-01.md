# viz-2026-1205-frontend-module-01 · 前端模块化第一阶段

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-frontend-module-01`
- 来源：用户粘贴的开发工单（2026-12-05）
- 基线：`2869867`（当前 HEAD 一致）

## 目标

抽出前端公共格式化与数据通道两个模块，保持全部现有行为；`build.cjs` 把模块内联进 `web/index.html`，最终发行页仍是单 HTML。

## 实现

### 1. `standalone/modules/format.js`

纯函数模块，挂到 `window.DSHVizFormat`（Node 测试里挂 `globalThis`）：

- `fmt` / `fmtTok` / `hhmmss` / `ago(ms, nowMs)` / `esc` / `shortModel` / `rgba` / `toolColor`
- `ago` 改为接收调用方时钟；页面保留薄包装 `ago(ms) → FMT.ago(ms, clockNow())`，因此重放虚拟时间行为不变。
- 页面不再定义这些函数，改为顶部别名：
  ```js
  var FMT = window.DSHVizFormat || {};
  var fmt = FMT.fmt, fmtTok = FMT.fmtTok, hhmmss = FMT.hhmmss;
  var esc = FMT.esc, shortModel = FMT.shortModel, rgba = FMT.rgba, toolColor = FMT.toolColor;
  ```

### 2. `standalone/modules/data-channel.js`

`createDataChannel(options)` 工厂，挂到 `window.DSHVizData`：

- 注入：`stateUrl` / `eventsUrl`（函数或字符串）、`onState`、`onError`、`pollInterval`、`fetch`、`EventSource`、`retryDelay`、`maxRetries`。
- 实例内部管理：
  - `gen`（传输代际，`restart()` +1；旧 SSE/旧轮询/旧响应全部丢弃）；
  - `seq` / `lastApplied`（自动跟随 gen 不变时的响应顺序；SSE 消息把序号推到最新，使更早的在途轮询失效）；
  - `es` / `pollTimer` / `retryTimer` / `esMiss` / `fails`。
- 方法：`start()`（先拉一次状态再连 SSE）、`restart()`、`pull()`、`stop()`、`close()`、`stats()`、`currentGen()`。
- SSE 失败重试 `maxRetries` 次后降级轮询；`close()` 关闭连接与全部定时器。

页面集成：

```js
var dataChannel = window.DSHVizData.createDataChannel({
  stateUrl: STATE_URL,
  eventsUrl: function () { return API_URL('events'); },
  onState: function (j) { applyState(j); },
  onError: function (err, info) { M.ok = false; M.state = 'OFFLINE'; if (info.fails > 1) render(); },
  pollInterval: function () { return RP.on ? 160 : 900; },
});
```

- 首次加载：`dataChannel.start()`。
- 手动切会话：`WATCH = id; dataChannel.restart(); ... resetForSwitch()`；`DATA_GEN` 不再由页面持有。
- 重放后刷新：`dataChannel.pull()`。
- `VIEW_GEN` 仍由页面持有（显示代际/详情/重放隔离），数据通道只负责传输代际与响应顺序。
- 页面不再直接创建 EventSource、轮询定时器或维护 `POLL_SEQ` / `LAST_APPLIED_SEQ`。

### 3. `build.cjs`

- 内联范围从 `i18n/*.js` 扩展到 `i18n/*.js` + `modules/*.js`，一次生成单文件。
- 构建结束检查是否还有 `<script src=...>`；有则退出码 1。
- 原有接口相对路径改写（`/sessions`、`/state`、`/savehtml`、`/replay?`、`/calls?`、`/select?`）保持不变。
- 当前产物：`web/index.html` 173440 字符，内联语言包 5 个、模块 2 个，外链脚本 0 个。

## 新增测试

- `test/frontend-format.test.cjs`（3 项）：格式化/缩写、`ago` 注入时钟、转义/模型名/颜色。
- `test/frontend-data-channel.test.cjs`（6 项）：初始 start、旧轮询不覆盖新轮询、SSE 使在途轮询失效、restart 关闭旧 SSE 并切换 URL、SSE 重试后降级轮询与 close 清理、无 EventSource 直接轮询。
- `test/frontend-build.test.cjs`（3 项）：standalone 引用模块、构建单文件且接口相对、连续构建一致。
- `test/frontend-built.test.cjs`（1 项，浏览器）：构建后的 `web/index.html` 在 mock 宿主下正常渲染，`script[src]` 为 0，两个模块内联可用。
- `test/frontend-server.cjs` 支持 `pagePath`，并新增 `/modules/*.js` 静态路由（standalone 开发页用）。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `npm.cmd run test:host` | **77 pass / 0 fail**（约 8.9s） |
| `npm.cmd test` | **106 pass / 0 fail**（77 host + 4 shot + 25 frontend，约 54–55s） |
| 原有 93 项 | 全部通过（现总计 106） |
| `node build.cjs` | 173440 字符、语言包 5、模块 2、外链脚本 0 |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 37 个文件；包含 `web/index.html`，不需要额外前端模块文件 |
| standalone 页面 | 仍按外链加载 `modules/*.js`，mock 服务可正常提供 |
| 构建后页面 | 单 HTML，`DSHVizFormat` / `DSHVizData` 内联，正常渲染 |

## 交付物

- 新增：`standalone/modules/format.js`、`standalone/modules/data-channel.js`
- 修改：`standalone/instrument.html`、`build.cjs`、`package.json`、`test/frontend-server.cjs`、`web/index.html`（构建生成）
- 新增测试：`test/frontend-format.test.cjs`、`test/frontend-data-channel.test.cjs`、`test/frontend-build.test.cjs`、`test/frontend-built.test.cjs`
- 本记录：`.dsh-handoff/viz-2026-1205-frontend-module-01.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- 模块以普通 `<script>` 全局命名空间加载（`window.DSHVizFormat` / `window.DSHVizData`），不是 ES module；与现有单文件/内联方式兼容，但不提供 tree-shaking 或作用域隔离。
- standalone 开发页面仍依赖 `standalone/modules/` 目录；发行包只带 `web/index.html`（模块已内联），因此 npm 包不需要额外前端文件。
- 本轮未拆 Canvas 绘制与 DOM 渲染；`instrument.html` 中仍有其余页面逻辑。
- `data-channel` 的 `stats()` 为测试/诊断接口，页面未暴露到 `window`；调试接口（`__M` / `__HIT` / `__CHAIN`）保持不变。
- 未改业务算法、偏好、视觉或版本，未引入第三方依赖。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
