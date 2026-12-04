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

---

# 返工记录（Codex 验收反馈，2026-12-05）

原提交：`2259b39`。本轮修 4 项：异步响应代际、SSE/轮询顺序、子会话解析、重放控制。

## 1. `fetchCalls` / `replayCall` 的代际校验与切换清理

- `fetchCalls` 在发起时记录 `DATA_GEN`；响应回来时若代际已变、或详情卡已关闭，直接丢弃，不往 `#dcalls` 里写旧会话的数据。
- `replayCall` 同样记录代际：迟到的重放响应不会改提示文案或触发 `pull`；除成功外的错误统一走「重放提示」通道。
- `resetForSwitch()` 额外清理：关闭并清空 `#tdetail`、收起 `#tip`、清空 `CHAIN_PREV`、`HIT.items`、`M.turnEndAt/turnEndShown`，避免旧会话的详情、悬浮提示和完成动画残留到新会话。

## 2. SSE 与轮询的响应顺序

- 页面新增 `POLL_SEQ` / `LAST_APPLIED_SEQ`：
  - 每次 `/state` 请求分配单调序号，只有 `seq > LAST_APPLIED_SEQ` 才应用（迟到响应丢弃）；
  - 每条 SSE 消息应用时 `LAST_APPLIED_SEQ = ++POLL_SEQ`，使任何更早发出的在途轮询失效。
- 这套顺序与 `DATA_GEN` 独立：自动跟随切换（没有手动切换、`DATA_GEN` 不变）时，旧 `/state` 也不会覆盖新推送。
- 轮询失败同样做序号/代际校验，迟到的失败不会把新状态改成 OFFLINE。

## 3. 子智能体跳转与显式会话解析

- 新增宿主 `resolveSession(id)`：同时识别主会话目录（`session-*`）与子会话目录（裸 uuid），返回与 `SESSIONS` 一致的 id；`refresh`、`ensureSessionEvents`、`/calls`、`/replay` 的显式会话都改用它。
- 页面子智能体点击仍走窗口本地 `switchSession(sid)`，不调用 `/select`、不写全局 CURRENT/VIEWED；因此查看子会话不影响自动跟随。
- 子会话的 `sessionKey` 为裸 id，`/calls` `/replay` 与主会话走同一套显式解析。

## 4. 重放控制

- **切换查看窗口不再自动 stop**：删除了 `switchSession` 里的 `replayCall('action=stop', old)`；共享重放继续在宿主跑，切回该会话仍能看到重放进度。
- **身份未知不发无目标请求**：`replayCall` 在 `reqSession()` 为空时直接提示「未确定当前会话，暂不能操作重放」，不发送 `/replay`。
- **冲突提示持久**：新增 `RP_NOTICE`（8 秒有效、6 秒后自动清），`syncReplayUI()` 每次渲染都优先显示它；只有下一次重放操作成功才清除，普通 render / SSE 推送不会立刻抹掉。
- 宿主单实例 busy 语义保持不变（别的会话 start/stop 返回 `busy`，不打断当前重放）。

## 新增回归

**宿主**（`test/window-isolation.test.cjs` 新增 1 项，共 4 项）：
子会话目录（裸 uuid）显式 `/state` `/calls` `/replay` 都能解析，且不影响全局 `/state` 的自动跟随。

**浏览器**（`test/frontend-window.test.cjs` 新增 6 项，共 11 项）：

1. 切换查看窗口不发送 `/replay stop`，切回原会话仍显示重放。
2. busy 冲突提示出现后，`pushAll()` 触发渲染仍保留。
3. 身份未知（NO DATA）时点击重播：0 个 `/replay` 请求 + 明确提示。
4. 工具详情请求延迟时切换会话：旧详情关闭并清空，迟到 `/calls` 不回写。
5. 自动跟随 + 轮询：旧 `/state` 延迟 1200ms、默认会话切到 B，迟到 A 不覆盖 B。
6. 子智能体会话窗口与自动窗口并存：默认会话变化不影响子会话窗口，页面从不调用 `/select`。

**mock 服务**（`test/frontend-server.cjs`）新增：请求开始时快照（延迟响应模拟旧数据）、`delayNextRequest()`、`setCallDelay()`、`setReplayReply()`。

## 返工自测

| 项 | 结果 |
| --- | --- |
| `node --test test/window-isolation.test.cjs test/session-isolation.test.cjs` | 18 pass / 0 fail |
| `node --test test/frontend-window.test.cjs` | **11 pass / 0 fail** |
| `npm.cmd test` | **54 pass / 0 fail**（31 host + 4 shot + 19 frontend，约 23.5s） |
| `npm.cmd run test:host` | **31 pass / 0 fail**（约 4.9s，无真实网络） |
| `npm.cmd run test:http` | **3 pass / 0 fail** |
| `node build.cjs` | 168664 字符、内联 5 个语言包 |
| `node check-docs.cjs` | 全部通过 |

## 返工状态

**待评审（返工后）**。需重启 DSH 后宿主改动才生效；本地提交见交付回复（未推送、未发布）。

## 本轮新增风险

- 重放冲突提示固定保留约 6–8 秒；期间若用户继续操作，新的提示会替换旧的。
- 切换查看窗口不再停止重放，重放会继续在宿主运行；这是「共享重放」的预期行为，但意味着切走后仍占用单实例重放名额，直到有人显式 stop。
- 子会话不在 `/sessions` 下拉列表里，只能通过子智能体节点或带 `?session=<child-id>` 的 URL 打开。
- 轮询顺序保护依赖页面进程内的单调序号；多标签页各自独立，不共享序号（也不需要）。

---

# 返工记录（Codex 验收反馈 · 前端异步隔离，2026-12-05）

原提交：`e19cce0`。本轮只改前端异步响应隔离与测试，不动宿主架构。

## 1. 实际显示会话变化（含自动跟随）也作废旧视图

- 新增 `VIEW_GEN`（显示代际），与 `DATA_GEN`（传输代际）分开：
  - 手动切换：`DATA_GEN++`（重连 SSE）且 `VIEW_GEN++`；
  - 自动跟随导致 `sessionKey` 变化：只 `VIEW_GEN++`，**不重连 SSE**。
- `applyState()` 比较 incoming/prev 会话身份；变化时调用 `invalidateView()`：
  - 关闭并清空工具详情卡、收起悬浮提示；
  - 清空 `CHAIN_PREV` / `HIT.items` / `M.turnEndAt`；
  - 重置本窗口的 `RP` 状态并清除旧重放提示；
  - 清空 `M.sessionKey`（随后由新状态重新赋值）。
- 数据源失效（`ok:false`）时同样 `invalidateView()`，并清空 `M.sessionKey` / `M.session`；`reqSession()` 在 `M.ok === false` 且非手动绑定时返回空，避免用过期身份去 `/calls` `/replay`。

## 2. 工具详情独立请求序号

- 新增 `CALL_SEQ`：每次 `fetchCalls()` 取号；响应落地前必须同时满足
  `seq === CALL_SEQ`、`VIEW_GEN` 未变、实际会话仍是发起时的会话、详情卡仍打开。
- 同一会话内连续看两个工具时，晚到的第一个响应会被丢弃，不会覆盖第二个详情。

## 3. 重放响应校验实际会话身份

- `replayCall()` 记录发起时的 `VIEW_GEN` 与会话 id；响应回来要求两者都仍匹配，否则直接丢弃（不提示、不 `pull`）。
- `invalidateView()` 清除 `RP_NOTICE`，因此手动或自动切会话后旧冲突提示立即消失。
- 身份未知（`reqSession()` 为空）仍然禁止发 `/replay`，提示「未确定当前会话」。
- 重放冲突提示继续在普通 render/SSE 推送中保留，只有下一次重放操作成功才清除。

## 新增确定性回归（`test/frontend-window.test.cjs`，新增 5 项，共 16 项）

1. 自动跟随切换会话：旧详情与悬浮提示立即失效、内容清空，且 SSE 的 `opened` 计数不变（未重连）。
2. 同一会话连续点两个工具：第一个 `/calls` 延迟 500ms，第二个立即返回；800ms 后详情仍显示第二个工具，第一个不覆盖。
3. 自动跟随切换后，延迟 500ms 的 busy 重放响应不再出现提示。
4. 手动切换会话后，旧重放冲突提示立即清除。
5. 数据源失效进入 NO DATA 后 `sessionKey` 清空，点击重播不发 `/replay`，给出「未确定当前会话」提示。

`test/frontend-server.cjs` 新增 `setState()`、`setCallDelayFor(tool, ms)`、`setReplayDelay(ms)`，并把 `/calls` 响应改为带 `tool=<name>` 的可断言内容。

## 返工自测

| 项 | 结果 |
| --- | --- |
| `node --test test/frontend-window.test.cjs` | **16 pass / 0 fail** |
| `npm.cmd test` | **59 pass / 0 fail**（31 host + 4 shot + 24 frontend，约 31.3s） |
| `npm.cmd run test:host` | **31 pass / 0 fail**（约 4.9s，无真实网络） |
| `npm.cmd run test:http` | **3 pass / 0 fail** |
| `node build.cjs` | 170012 字符、内联 5 个语言包 |
| `node check-docs.cjs` | 全部通过 |

## 返工状态

**待评审（前端异步隔离返工后）**。页面刷新即可生效，无需重启 DSH（本轮未改宿主）。

## 本轮新增风险

- 自动跟随切换会清掉本窗口的重放 UI 与提示（共享重放本身仍在宿主继续）；切回该会话会按 `/state` 重新显示重放状态。
- 手动绑定（`?session=`）的窗口在数据源失效时仍保留显式目标（用户主动选择的身份），只是不再用旧 `sessionKey`；这是有意的区分。
- 工具详情只保留「最新一次请求」的结果，早到的前一次也会被丢弃（以最新点击为准）。
