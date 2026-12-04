# viz-2026-1205-window-isolation-01 · 窗口独立会话

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-window-isolation-01`
- 来源：用户粘贴的开发工单（2026-12-05）
- 基线：`5567994`（分支 `main`）+ 工作区已有的 AGENTS 文档改动（未纳入提交）

## 用户目标

让不同窗口可以各自查看不同会话：自动模式仍跟随 DSH 面板/壁纸的全局行为；手动选择只影响当前窗口；切换会话时旧 SSE、轮询和迟到响应不能把画面改回旧会话。

## 允许修改（工单授权）

- `standalone/instrument.html`
- `fold.cjs`
- `client.js`（仅必要的会话绑定逻辑）
- `test/` 下相关测试
- `package.json`（仅测试命令）
- `web/index.html`（仅通过 `node build.cjs` 生成）

实际改动：页面、宿主、测试、测试命令、生成物。`client.js` 未改——它已经把 DSH 当前会话通过 iframe URL 的 `?session=` 带进面板，并在宿主切会话时重挂 iframe，正好对应「窗口本地绑定」；不需要额外逻辑。

## 实现

### 1. 页面：窗口本地会话绑定

- 新增 `WATCH`：来自 URL 的 `?session=`（DSH 面板/书签带入），空表示自动跟随。
- 下拉框手动选择只改 `WATCH`，用 `history.replaceState` 更新本 iframe 的 URL，**不再调用全局 `/select`**；选「自动」清空绑定，回到全局跟随。
- 所有窗口相关请求统一带当前窗口会话：
  - `/state`、`/events`：`API_URL()` 追加 `session=`（自动模式不追加）。
  - `/calls`、`/replay`：`reqSession()` = `WATCH` 或宿主回传的 `sessionKey`（`/state` 新增字段），不再依赖全局 `pickSession`。
  - 导出 JSON 使用的 `state` 也改为 `STATE_URL()`。
- 工具详情、子智能体点击、重放下拉全部走同一绑定；子智能体点击不再整页跳转，改为切窗口会话。

### 2. 宿主：显式会话优先，重放按会话隔离

- `refresh(force, sessionId)`：显式 `sessionId` 只认它；找不到就返回「会话不存在」，**不回落到别的会话**（避免串台）。
- `stateBody()` 增加 `sessionKey`（宿主解析出的目录 id），页面用它统一 `/calls` `/replay` 的目标；这是新增字段，旧客户端可忽略。
- `/calls` 支持 `?session=`：显式会话取它自己的事件；找不到返回空，不拿全局会话顶替。
- `/replay` 支持 `?session=`：
  - `REPLAY.sid` 记录目标会话；
  - 其他会话正在重放时，B 的 start/pause/resume/stop 返回 `{ok:false,busy:true,...}`，**不打断 A**；
  - 只有目标会话自己的 stop 才会清掉重放；
  - `/select` 不再顺带停止重放（全局跟随与重放解耦）。
- 自动模式（不带 session）保持原有 `pickSession` 的 CURRENT / VIEWED / AUTO 优先级；`/focus`、壁纸跟随、共享 prefs 均未改。

### 3. 切换时的竞态处理

- 页面新增 `DATA_GEN` 代际号：切换会话时 +1。
- 关闭旧 `EventSource`、清掉轮询定时器，再用新会话重连；旧连接的回调、旧轮询、旧 `fetch` 响应都带旧代际，统一丢弃。
- 切换瞬间先用 `resetForSwitch()` 清空画面与 `RP` 状态，避免旧会话数据在新响应到达前继续显示。
- 宿主侧按会话解析，不再存在「全局 CURRENT 被别的窗口改掉」的问题。

## 新增回归测试

**宿主**（`test/window-isolation.test.cjs`，3 项，纯进程内）：

1. 显式 `?session=A/B` 各读各的；不存在的会话报错不回落；`/select` 后自动模式跟随 CURRENT，清空后回到自动并挑选可用会话。
2. `/calls?session=` 按窗口取事件；全局 CURRENT 指 B 时 A 仍拿 A 的调用；不存在的会话返回空。
3. 重放单实例：A 重放时 B 的 `/state` 保持实时；`/select` 不打断；B 的 start/stop 返回 busy；A 自己的 stop 正常。

**浏览器**（`test/frontend-window.test.cjs`，5 项）：

1. 两个窗口分别看 A/B，各自切换到另一会话互不影响。
2. 强制轮询模式下，A→C（600ms 延迟）→B，迟到的 C 响应不覆盖 B。
3. 连续切换后最终只剩 1 条 SSE，旧连接关闭，过程中最多短暂并存 2 条。
4. 重放请求与工具详情 `/calls` 都带当前窗口会话。
5. 自动模式跟随服务端默认会话 A→B→A；旁边的手动窗口固定在 C 不受影响。

**mock 服务**（`test/frontend-server.cjs`）：支持多会话夹具、默认会话切换与 `pushAll()`、按会话延迟 `/state`、记录 `/state` / `/calls` / `/replay` / `/select` 的会话参数，以及 SSE 打开/关闭/峰值统计。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `npm.cmd test` | **47 pass / 0 fail**（30 host + 4 shot + 13 frontend，约 14.4s） |
| `npm.cmd run test:host` | **30 pass / 0 fail**（约 4.9s，无真实网络） |
| `npm.cmd run test:http` | **3 pass / 0 fail**（约 0.2s） |
| `node build.cjs`（连续两次） | 均 167201 字符、内联 5 个语言包，产物稳定 |
| `node check-docs.cjs` | 全部通过 |
| 旧前端 8 项 / 宿主 27 项 | 保持通过 |

## 交付物

- 修改：`standalone/instrument.html`、`fold.cjs`、`test/frontend-server.cjs`、`package.json`、`web/index.html`（构建生成）
- 新增：`test/window-isolation.test.cjs`、`test/frontend-window.test.cjs`
- 本记录：`.dsh-handoff/viz-2026-1205-window-isolation-01.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- **需重启 DSH 后宿主改动才生效**；本次没有在会话内重启（会中断对话）。页面部分刷新面板即可。
- DSH 面板里手动选了别的会话后，如果宿主切换会话或重挂 iframe，面板会回到 URL 里的 DSH 当前会话——这是窗口本地绑定随 iframe 重载重置的预期行为。
- 自动模式仍是全局语义：两个自动窗口会跟随同一个全局会话；手动窗口各自独立。
- 重放保持单实例：别的会话正在重放时，新请求返回 busy（不做排队/抢占）。
- `/state` 响应新增 `sessionKey` 字段（向后兼容的加法）；未改既有字段与端点。
- 未改视觉样式、未升级版本；`client.js` 未改。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
