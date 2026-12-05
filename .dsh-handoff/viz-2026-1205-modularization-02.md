# viz-2026-1205-modularization-02 · 抽离会话完成通知模块

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-modularization-02`
- 来源：用户粘贴的开发工单（2026-12-05）
- 基线：`d0e819d`（当前 HEAD 一致）

## 用户目标

宿主模块化第二阶段：把会话完成通知从 `fold.cjs` 抽到 `lib/notifier.cjs`，工厂化、可注入会话发现函数，不反向依赖 `fold.cjs`，复用 `lib/zstd.cjs`；通知算法、UI、公开接口保持不变。

## 实现

### 1. `lib/notifier.cjs`（新增，工厂模块）

- `createNotifier(options)` 注入：
  - `sessionsRoot`、`prefsFile`
  - `listSessions(limit)`、`pickSession()`、`logFileOf(dir)`
  - 可选 `env` / `platform`（默认 `process.env` / `process.platform`）
- 实例内部状态全部封装：`timer`、`seen`（每会话已读偏移/轮次/步骤/工具）、`titles`、`started`、`sent`、`lastAt`。
- 迁入的完整逻辑：
  - `readPrefs()`（`all` / `other` / `off`，非法回落 `all`）
  - `readNew()` 增量日志读取（从上次偏移继续、尾帧未写完停止）
  - `toast()` PowerShell WinRT Toast / NotifyIcon 降级（dry-run 只计数）
  - `tick()` 通知筛选、去重、1.5 秒限流、单/多会话文案
  - `start()` 首次建基线并启动轮询；重复调用直接返回同一状态
  - `stats()` 与 `fold.cjs` 原 `notifyStats()` 结构一致
- 只 `require('./zstd.cjs')` 与 Node 内置模块；不反向依赖 `fold.cjs`。

### 2. `fold.cjs`

- 删除原通知实现（`NOTIFY` 状态、`readNotifyPrefs`、`notifyReadNew`、`PS_TOAST`、`toast`、`notifierTick`、`startNotifier`、`notifyStats`，约 200 行）。
- 改为注入式创建默认实例：
  ```js
  const notifier = createNotifier({
    sessionsRoot: SESSIONS_ROOT, prefsFile: PREFS_FILE,
    listSessions, pickSession, logFileOf,
  })
  function startNotifier() { return notifier.start() }
  function notifyStats() { return notifier.stats() }
  function notifierTick() { return notifier.tick() }
  function readNotifyPrefs() { return notifier.readPrefs() }
  ```
- `/notify-test` 改调 `notifier.toast(...)`；`/notify` 与 `/notify-test` 的返回结构、字段、语义不变。
- `module.exports` 的 `startNotifier` / `notifyStats` / `notifierTick` / `readNotifyPrefs` 名称与调用方式保持不变。

### 3. `package.json`

- `test` / `test:host` 加入 `test/notifier.test.cjs`。
- `lib` 目录已在发行包清单中，新增的 `lib/notifier.cjs` 自动被打包。

## 新增回归（`test/notifier.test.cjs`，6 项）

1. `createNotifier` 缺少注入参数时明确报错。
2. 模块复用 `./zstd.cjs`，静态检查不 `require('fold.cjs')`。
3. 历史不补发；新 `turn/end` 正常通知；日志截断后重建基线、不补发。
4. 重复 `start()` 返回同一状态，`setInterval` 只调用一次（无重复轮询）。
5. 两个实例：A 的新回合只让 A 计数，B 不受影响；B 反之亦然；`watched` 各自独立。
6. 偏好 `off` / 非法回落 `all`；`DSHVIZ_NOTIFY_DRYRUN=1` 时 `toast()` 只计数、不 spawn PowerShell。

已有 `test/notify.test.cjs`（默认 `fold.cjs` 接线）继续覆盖历史、新回合、截断、偏好。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `node --test test/notifier.test.cjs` | 6 pass / 0 fail |
| `node --test test/notify.test.cjs` | 3 pass / 0 fail |
| `npm.cmd test` | **68 pass / 0 fail**（40 host + 4 shot + 24 frontend，约 50s） |
| `npm.cmd run test:host` | 40 pass / 0 fail（约 6s，无真实网络） |
| `node build.cjs` | `web/index.html` 170012 字符（未改页面） |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 包含 `lib/notifier.cjs`（9.2kB）及既有 `lib/event-fold.cjs`、`lib/zstd.cjs` |
| 公开接口 | `startNotifier` / `notifyStats` / `notifierTick` / `readNotifyPrefs` 仍导出；`/notify` `/notify-test` 返回结构不变 |

## 交付物

- 新增：`lib/notifier.cjs`
- 修改：`fold.cjs`、`package.json`
- 新增测试：`test/notifier.test.cjs`
- 本记录：`.dsh-handoff/viz-2026-1205-modularization-02.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- 本轮是纯迁移：通知算法、限流、文案、字段均逐字保留；未改 UI、未升级版本、未引入第三方依赖。
- 工厂实例的 `start()` 返回内部状态对象（与旧 `NOTIFY` 形状一致）；`fold.cjs` 仍只暴露原有四个函数，不新增公开接口。
- 新测试的定时器均 `unref` 并在 `finally` 清除；`DSHVIZ_NOTIFY_DRYRUN=1` 保证不弹真实通知。
- 发行包体积增加约 9.2kB（`lib/notifier.cjs`）。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
