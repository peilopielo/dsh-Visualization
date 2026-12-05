# viz-2026-1205-modularization-04 · 抽离会话缓存与重放

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-modularization-04`
- 来源：用户粘贴的开发工单（2026-12-05）
- 基线：`4954b32`（当前 HEAD 一致）

## 目标

把按会话缓存、增量解帧、前缀校验/原子提交、增量折叠、/state 形状生成与单实例重放整体迁入 `lib/session-store.cjs`；`fold.cjs` 不再直接操作 `SESSIONS` / `REPLAY`，只通过 store 方法。

## 实现

### 1. `lib/session-store.cjs`（新增，工厂模块）

`createSessionStore(options)` 注入：

- `registry`（`lib/session-registry.cjs` 实例；用其 `resolveSession` / `pickSession`）
- `sessionsRoot`（无会话时的错误文案）
- `port`（`bridge.port`，默认 0）
- 可选 `env`（`DSHVIZ_SESSION_CACHE_MAX`）、`now`（默认 `Date.now`，测试注入）、`cacheMax`

实例内部状态：

- `SESSIONS` Map + 单调 LRU tick + `cacheMax`（默认 8，非法值回落）
- `REPLAY`（单实例、`sid` 目标、虚拟时钟 `t0/t1/idx/elapsed/speed/stepMs`）

迁入职责：

- `newSessionEntry` / `sessionEntry` / `evictSessions` / `sessionCacheStats` / `sessionCacheLimit`
- `loadSessionEvents`：多帧 zstd 增量解帧、前缀 SHA1 校验、重写检测、**先校验后提交**（失败不动旧列表/帧数/偏移/指纹）、整份重读失效实时折叠器
- `finishState`：工具压缩、`bridge`、`state`、`tps`、`ctxPct`、`conc`、`pendingIds`
- `refresh`：显式会话只认目标、实时/重放分槽、增量折叠
- `ensureSessionEvents` / `eventsFor`
- `replayAdvance` / `replayVTime` / `replaySnapshot` / `replayInfo` / `replayIndexFor`
- `replayAction`：完整复刻 `/replay` 的 start/pause/resume/restart/stop、单实例 busy、错误文案与响应结构

依赖仅 `node:fs/path/crypto`、`./zstd.cjs`、`./event-fold.cjs`；不反向依赖 `fold.cjs`。

### 2. `fold.cjs`

- 删除原缓存/解帧/折叠/重放实现（约 345 行），不再有 `SESSIONS` / `REPLAY` / `SESSION_CACHE_MAX` / `finishState` / `loadSessionEvents`。
- 顶部创建默认实例：
  ```js
  const store = createSessionStore({ registry, sessionsRoot: SESSIONS_ROOT, port: PORT })
  const { refresh, sessionCacheStats, sessionCacheLimit } = store
  ```
- `/state` `/events` `/sessions` `/select`：继续用 `refresh`。
- `/calls`：`refresh(false, target.id)` 后从 `store.eventsFor(target.id)` 取事件。
- `/replay`：整段路由替换为 `store.replayAction({ action, sessionId, speed, mode, step })` + `json(...)`。
- `stateBody`：`body.replay = store.replayInfo(c && c.sessionId)`。
- SSE 变化判据：`store.replayIndexFor(c.sessionId)`。
- 公开导出保持不变：`refresh`、`sessionCacheStats`、`sessionCacheLimit`、`parseSessionCacheMax`，以及原有的 `fold` / `makeFolder` / `listSessions` 等。

### 3. 一致性验证

重构前用当前实现生成了 `test/fixtures/state-golden.json`：一份 38 条固定事件（会话/轮次/步骤/工具/模型/压缩/失败/沙箱/任务/审批/变更/交付/团队）的完整 `/state` 输出（去掉运行时的 `bridge.polledAt`）。重构后由 `session-store` 的 `refresh()` 对同一日志生成状态，逐字段深比较一致。

## 新增回归（`test/session-store.test.cjs`，3 项）

1. 相同模拟日志的 `/state` 输出与重构前黄金快照一致。
2. `lib/session-store.cjs` 复用 zstd/event-fold，不 `require('fold.cjs')`；`parseSessionCacheMax` 行为不变。
3. 两个 store 实例：A/B 各自缓存与实时状态独立；A 的重放只影响 A 的 `replaySnapshot`，B 始终 `on:false`；停止 A 后实时状态恢复。

既有 `session-isolation`、`window-isolation`、`notifier`、`notify`、`modules`、前端测试全部继续运行。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `node --test test/session-store.test.cjs` | 3 pass / 0 fail |
| `npm.cmd run test:host` | **50 pass / 0 fail**（约 6.7s，无真实网络） |
| `npm.cmd test` | **78 pass / 0 fail**（50 host + 4 shot + 24 frontend，约 49s） |
| `node build.cjs` | 170012 字符（页面未改） |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 包含 `lib/session-store.cjs`（20.2kB） |
| 公开接口 | `refresh` / `sessionCacheStats` / `sessionCacheLimit` / `parseSessionCacheMax` 等保持，导出列表不变 |

## 交付物

- 新增：`lib/session-store.cjs`、`test/session-store.test.cjs`、`test/fixtures/state-golden.json`
- 修改：`fold.cjs`、`package.json`
- 本记录：`.dsh-handoff/viz-2026-1205-modularization-04.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- 纯迁移：缓存/解帧/折叠/重放算法逐字保留；黄金快照与全部既有测试通过。
- `fold.cjs` 只创建一个默认 store，与旧全局 `SESSIONS`/`REPLAY` 行为等价；不同 store 实例可独立用于测试或未来多实例场景。
- 发行包新增约 20.2kB；`fold.cjs` 行数由约 848 降到约 500。
- 未改 UI、版本，未引入第三方依赖，未触碰本地 AGENTS。
- `now` 注入仅用于测试；默认仍是 `Date.now`。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
