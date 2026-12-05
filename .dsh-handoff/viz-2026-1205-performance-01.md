# viz-2026-1205-performance-01 · 前端持续渲染性能优化

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-performance-01`
- 来源：用户粘贴的性能工单（2026-12-05）
- 基线：`cc073eb`
- 仓库根：`D:/project/dsh-Visualization`（已核对）
- 规则：已阅读 `AGENTS.md` / `AGENTS.dsh.md`

## 目标

降低前端持续渲染 CPU/GPU 开销，同时保留视觉、交互与数据准确性。不修改宿主、公开接口、偏好字段、版本或视觉设计。

## 一、性能基线

### 测量方法

- 环境：Windows，Headless Edge/Chrome（CDP over pipes），1400×900，设备像素比 1，单页面。
- 测试数据来自 `test/frontend-fixtures.cjs`：
  - **活跃会话**：`runningState()`（`state=TOOL`，有工具/步骤）
  - **已完成空闲会话**：`finishedState()`（`state=IDLE`）
  - **大型历史会话**：`test/fixtures/state-golden.json` 的 `expected`（38 条代表性事件折叠后的完整状态）
- 页面：优化前用 `git show cc073eb:web/index.html` 的旧页面；优化后用当前构建页。
- 指标：
  - `draws`：注入 `CanvasRenderingContext2D.prototype.clearRect` 计数（每次完整绘制一次）。
  - `rafs`：注入 `requestAnimationFrame` 包装计数。
  - `TaskDuration` / `ScriptDuration`：CDP `Performance.getMetrics` 增量，按每秒归一化。
  - `JSHeapUsedSize`：同上，取区间末值。
- 每个场景稳定 500ms 后测量 3000ms；隐藏场景测量 2000ms（用 `Object.defineProperty(document,'hidden')` + `visibilitychange` 模拟）。
- **无法可靠测量的指标**：
  - GPU 时间 / 显存：CDP Performance 不提供，未做 GPU 级归因。
  - 高刷新率（120/144Hz）真实收益：测试环境 RAF 固定约 60Hz，只能验证目标间隔与跳帧逻辑，无法实测高刷屏。
  - 每帧纯 Canvas 绘制时间：`TaskDuration` 含 DOM/脚本/合成调度，不是纯 GPU 绘制耗时。

### 优化前 / 后数据

| 场景 | 指标 | 优化前 (`cc073eb`) | 优化后 | 变化 |
|---|---|---:|---:|---:|
| 活跃会话 | draw FPS | 60.3 | 60.3 | 0% |
| 活跃会话 | draws / 3s | 181 | 181 | 0% |
| 活跃会话 | TaskDuration / s | 202.7 ms | 202.5 ms | -0.1% |
| 活跃会话 | ScriptDuration / s | 22.7 ms | 22.7 ms | 0% |
| 活跃会话 | heap | 1.9 MB | 1.9 MB | — |
| 已完成空闲 | draw FPS | 60.3 | **30.3** | **-49.8%** |
| 已完成空闲 | draws / 3s | 181 | 91 | **-49.7%** |
| 已完成空闲 | TaskDuration / s | 213.8 ms | **127.6 ms** | **-40.3%** |
| 已完成空闲 | ScriptDuration / s | 26.0 ms | **12.8 ms** | **-50.8%** |
| 已完成空闲 | heap | 1.6 MB | 1.5 MB | — |
| 大型历史（8.3k 事件） | draw FPS | 60.0 | **30.3** | **-49.5%** |
| 大型历史（8.3k 事件） | draws / 3s | 180 | 91 | **-49.4%** |
| 大型历史（8.3k 事件） | TaskDuration / s | 256.2 ms | **157.6 ms** | **-38.5%** |
| 大型历史（8.3k 事件） | ScriptDuration / s | 38.6 ms | **20.1 ms** | **-47.9%** |
| 大型历史（8.3k 事件） | heap | 2.4 MB | 3.5 MB | 测量波动 |
| 页面隐藏 | draw FPS | 60.5 | **0** | **-100%** |
| 页面隐藏 | draws / 2s | 121 | **0** | **-100%** |
| 页面隐藏 | TaskDuration / s | 211.9 ms | **2.4 ms** | **-98.9%** |
| 页面隐藏 | ScriptDuration / s | 29.2 ms | **0.2 ms** | **-99.3%** |

说明：
- 活跃态在 60Hz 环境本来就被 RAF 限制在 60 FPS，优化后目标仍为 60 FPS，因此绘制数基本不变；主要收益是 75/90/120/144/165/240Hz 屏幕会按 16.67ms 间隔跳帧（见下方模拟）。
- 空闲/大型会话绘制减半，Task/Script 时间下降约 38%–51%。
- 隐藏页面完全停掉绘制与 RAF，Task/Script 接近 0。
- 长会话基准已从 38 条事件替换为 100 轮 × 10 步 × 3 工具的约 8.3k 事件（更接近实测 8.7k）。
- Heap 有测量波动（长会话 2.4→3.5MB），本次没有做内存优化，未观察到持续增长趋势。

### 刷新率模拟（调度修复后）

`window.__PLAN` 用与真实 RAF 相同的“下一绘制时刻 + 余量”逻辑模拟 10 秒：

| 刷新率 | 修复前活跃 FPS（Codex 模拟） | 修复后活跃 FPS | 修复后空闲 FPS |
|---:|---:|---:|---:|
| 60Hz | 60 | 60.0 | 30.0 |
| 75Hz | 37.5 | 60.0 | 30.0 |
| 90Hz | 45 | 60.0 | 30.0 |
| 120Hz | — | 60.0 | 30.0 |
| 144Hz | 48 | 60.0 | 30.0 |
| 165Hz | — | 60.0 | 30.0 |
| 240Hz | — | 60.0 | 30.0 |

原因：原逻辑每帧比较 `ts - lastDrawAt >= interval`，在非整数倍刷新率下错过一个 RAF 就跳 2~3 帧；现改为维护 `nextDrawAt`，按目标间隔累加，迟到的绘制保留时间余量，长期平均回到 60/30。

### 截图

保存于 `shots/perf/`（`shots/` 已被 .gitignore 忽略，不进入提交）：

- `before-active.png` / `after-active.png`
- `before-idle.png` / `after-idle.png`
- `before-large9k.png` / `after-large9k.png`

对比结果：七环、连线、粒子、子智能体/团队图形、配色与布局一致；截图差异仅来自动画相位和时钟文字。原始数据：`shots/perf/results.json`。

## 二、实施优化

### 1. 单 RAF 调度器（`standalone/instrument.html`）

- 只保留一条持续 RAF 循环：`frame()` 每回调先清 `rafId`，绘制后仅当未隐藏才重新 `requestAnimationFrame`。
- 目标间隔：
  - 活跃：`1000/60`（16.67ms）
  - 空闲：`1000/30`（33.33ms）
- 活跃判定：回放播放中、`turnOpen`、`state` 为 `THINKING/STREAMING/TOOL`、有 running 子智能体、有 RUN 后台任务。
- 用 `nextDrawAt` 累积“下一绘制时刻”，而不是每帧比较 `ts - lastDrawAt`；迟到的帧保留时间余量，非整数倍刷新率下长期平均仍为 60/30。
- 卡顿/隐藏恢复时最多补一帧，不爆发式追赶；显式重绘会重置下一绘制时刻。
- 帧回调与显式绘制都使用 RAF/同一时间基准，避免 `performance.now()` 混用导致 30 FPS 掉到 20 FPS。

### 2. 隐藏暂停 / 恢复

- `visibilitychange`：隐藏时 `cancelAnimationFrame` + `rafId=0`；恢复时 `renderer.resize()`、立即 `draw()`、重新 `startLoop()`。
- 隐藏期间显式 `draw()` 直接返回，不产生绘制。
- 恢复时第一帧立即重绘，不等下一个节拍。

### 3. 即时重绘

- `render()` 末尾调用 `draw()`：状态更新（SSE/轮询）立即刷新。
- 设置修改、主题/布局切换、窗口 resize、会话切换仍同步重绘，不受限帧间隔阻塞。
- `draw()` 显式调用绕过节拍；帧循环只负责持续动画。

### 4. 动画衰减改为真实时间（`canvas-renderer.js`）

- 原 `pulse *= 0.92` 是每帧衰减，限帧会改变动画时长。
- 改为 `pulse *= Math.pow(0.92, dt * 60)`，`dt` 为距上次绘制秒数（上限 0.1s，避免隐藏恢复瞬间跳变）。
- 60 FPS 下等价原逻辑；30 FPS 下每帧衰减更多，但 1 秒内总衰减一致。
- 新增 `renderer.stats()`（draws/lastT/pulse/lastToolCount）与 `renderer.pulse()` 供回归测试。

### 5. 调试接口

- 新增 `window.__PERF`：`{ draws, frames, last, mode, target, hidden, raf, next }`。
- 新增 `window.__PLAN`：与真实调度相同的 `planNext`，用于 60/75/90/120/144/165/240Hz 模拟。
- 已有 `__M` / `__HIT` / `__CHAIN` / `__draw` / `__DRAWERR` / `__R` / `__ENV` 保留。

## 三、新增/更新测试

### `test/frontend-performance.test.cjs`（7 项）

1. 活跃态目标间隔约 16.67ms，绘制率不超过 60 FPS 上限。
2. 空闲态目标间隔约 33.33ms，绘制率约 30 FPS，仍持续动画。
3. 页面隐藏绘制数不变（0），`__PERF.raf=0`；恢复后立即重绘并重启单循环。
4. 显式 `draw()` 与 resize 立即增加绘制次数，不受节拍限制。
5. 60/75/90/120/144/165/240Hz 下 10 秒模拟，活跃平均约 60 FPS、空闲约 30 FPS。
6. 约 8.3k 事件（100 轮 × 10 步 × 3 工具）真实规模长会话仍保持 30 FPS 空闲节拍，无绘制异常。
7. 脉冲衰减：60×1/60s 与 30×1/30s 的终值一致，半秒衰减更小（动画时长不因限帧改变）。

### 更新的既有测试

- `test/frontend-renderer.test.cjs`：会话切换后验证不再残留旧工具/技能/子智能体命中，而不是要求命中表一直为 0（切换态会立即重绘空状态）。

## 四、验收结果

| 项 | 结果 |
| --- | --- |
| `npm.cmd run test:host` | **80 pass / 0 fail**（约 9.3s） |
| `npm.cmd test` | **124 pass / 0 fail**（80 host + 4 shot + 40 frontend，约 72s） |
| `node build.cjs` | 179818 字符、语言包 5、模块 3、外链脚本 0；连续两次 SHA-256 一致 |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 37 个文件；`web/index.html` 单文件内联 |
| 七环/粒子/连线/子智能体/团队/重放 | 既有 renderer/window/replay 测试通过 |
| 数据准确性 | 状态、命中几何、SSE/轮询/重放逻辑未改；golden 快照仍一致 |

## 五、剩余瓶颈与结论

- **剩余主要成本**：活跃态 60 FPS 下约 202ms Task/秒（约 20% 单核）；空闲 30 FPS 约 128ms/秒；8.3k 事件长会话空闲约 158ms/秒。仍以 Canvas 2D 全量重绘七环/粒子为主；GPU 侧未单独测量。
- **宿主**：本轮未发现宿主是持续渲染瓶颈；SSE/轮询/重放逻辑未改，不建议在当前工单范围内继续优化宿主。
- **可继续优化（未做，避免视觉改版）**：静态图层缓存、离屏画布复用、按环分层重绘、粒子数量自适应；这些会触及绘制算法/视觉，需单独工单与截图验收。
- **高刷新屏幕**：调度器按 16.67ms 目标累加，模拟 75/90/120/144/165/240Hz 均回到 60/30；真实高刷屏收益仍建议 Codex 复测。
- 未修改宿主、公开接口、偏好字段、版本号、视觉设计；未引入第三方依赖。

## 返工修复（基线 `1b8b3b7`）

1. **非整数倍刷新率**：原 `ts - lastDrawAt >= interval` 在 75/90/144Hz 下错过一个 RAF 会跳 2~3 帧（37.5/45/48 FPS）。改为 `nextDrawAt += interval` 累积余量；模拟 60/75/90/120/144/165/240Hz 十秒平均均为活跃 60、空闲 30。
2. **保留余量**：绘制晚于目标时只补一帧（`next < ts → ts + interval`），不会爆发式追赶；显式重绘重置下一时刻，保持状态/设置/缩放/切会话即时。
3. **真实规模长会话**：新增约 8.3k 事件（100 轮 × 10 步 × 3 工具）测试，并替换性能基准中的 38 事件“大型历史”；长会话空闲仍稳定 30 FPS，无绘制异常。
4. **保持行为**：隐藏暂停/恢复、即时重绘、脉冲真实时间衰减、单 RAF、SSE/重放/SUBACT/窗口隔离均未改。

## 六、交付物

- 修改：`standalone/instrument.html`、`standalone/modules/canvas-renderer.js`、`package.json`、`test/frontend-renderer.test.cjs`、`web/index.html`（构建生成）
- 新增：`test/frontend-performance.test.cjs`
- 截图/原始数据：`shots/perf/*.png`、`shots/perf/results.json`（本地，未提交）
- 本记录：`.dsh-handoff/viz-2026-1205-performance-01.md`
- 本地提交：见交付回复（未推送）

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
