# viz-2026-1205-modularization-03 · 抽离会话发现与自动跟随

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-modularization-03`
- 来源：用户粘贴的开发工单（2026-12-05）
- 基线：`ec8f502`（当前 HEAD 一致）

## 目标

把会话目录扫描、身份解析、元数据/列表缓存、子会话发现与 CURRENT/VIEWED/AUTO 自动跟随状态抽到 `lib/session-registry.cjs`，用 `createSessionRegistry` 工厂管理实例；`fold.cjs` 只保留增量折叠、会话数据缓存、子会话统计、重放与 HTTP。

## 实现

### 1. `lib/session-registry.cjs`（新增，工厂模块）

`createSessionRegistry(options)` 注入/配置：

- `sessionsRoot`（必填）、`projCache`（cwd 元数据）
- 时间参数（默认与原实现一致）：`listTtl` 2000ms、`viewedTtl` 6h、`liveMs` 12000ms、`idleMs` 45000ms
- 可选 `now`（默认 `Date.now`，测试用于模拟超时与粘性，不改变默认行为）

实例内部状态：

- `currentId`（/select 的 CURRENT）
- `viewed {id, at}`（/focus / noteViewed）
- `auto {id, liveAt, since}`（粘性跟随）
- `listCache`（2s TTL）、`metaCache`（首事件元数据缓存）

迁入职责：

- `workspaceDir`、`logFileOf`（选择最高版本 `session.vN.jsonl.zstd`）
- `listSessions` / 内部列表扫描（排序、cwd 投影缓存、短 id）
- `findById`、`locateAnySession`、`resolveSession`（主会话 + 裸 uuid 子会话）
- `firstSessionEvent`、`sessionMeta`、`sessionParent`
- `noteViewed`（过滤子智能体、允许 fork）
- `pickSession`（CURRENT > VIEWED > AUTO > 最新，多会话并发时挑最早开始活动、粘性保持）
- `followInfo`
- `childSessionsOf`
- `setCurrent` / `current`、`setViewed` / `viewed`、`state()`（诊断）

模块只依赖 Node 内置模块与 `./zstd.cjs`，不反向依赖 `fold.cjs`，与 `lib/notifier.cjs` / `lib/event-fold.cjs` 无环。

### 2. `fold.cjs`

- 删除原会话发现/跟随实现（约 260 行）与 `CURRENT` 全局变量。
- 顶部创建默认实例并解构常用函数：
  ```js
  const registry = createSessionRegistry({ sessionsRoot: SESSIONS_ROOT, projCache: PROJ_CACHE })
  const { listSessions, findById, logFileOf, resolveSession,
          pickSession, noteViewed, followInfo, childSessionsOf } = registry
  ```
- `/focus`：改用 `registry.setViewed()` / `registry.viewed()`；校验逻辑（uuid 形状 + `findById` 必须存在）保持不变。
- `/select`：改用 `registry.setCurrent(id)`；`auto` 字段取 `!registry.current()`。
- `/sessions`：`auto` 字段取 `!registry.current()`，列表仍来自 `registry.listSessions(40)`。
- `stateBody.autoFollow` 改为 `!registry.current()`。
- 子会话统计 `childStats` / `childrenOf` / CHILD_CACHE、增量折叠、会话数据缓存、重放、HTTP 全部留在 `fold.cjs`。
- 公开导出保持原样：`listSessions`、`pickSession`、`noteViewed`、`followInfo` 等仍可用。

### 3. `package.json`

- `test` / `test:host` 纳入 `test/session-registry.test.cjs`。
- `lib` 已在发行包清单，新增 `lib/session-registry.cjs` 自动打包。

## 新增回归

**`test/session-registry.test.cjs`（6 项）**

1. 会话发现：日志版本选最高（v4/v5 同目录选 v5）、按 mtime 降序、cwd 从投影缓存读取、短 id 正确。
2. 身份识别：主会话（`session-*`）带前缀；子会话（裸 uuid）标记 `isChild`；分叉会话保留 `parentSession` 但仍是主会话；子会话 `noteViewed` 被拒、分叉会话被接受；`childSessionsOf` 找到子会话。
3. 跟随优先级：CURRENT 不受时间影响；VIEWED 优先；VIEWED 过期且原目标安静超过 IDLE 后回到最新。
4. 粘性跟随：多会话并发时挑最早开始活动者；别的会话更活跃也不跳；目标安静超过 IDLE 后让位给新的活跃会话；`followInfo.locked` 正确。
5. 列表缓存：TTL 内复用，过期后重新扫描到新会话。
6. 实例隔离：两个 registry 的 CURRENT / VIEWED / 状态互不影响。

**`test/window-isolation.test.cjs` 增补 1 项**

`/focus`、`/select`、`/sessions` 语义：VIEWED 优先、CURRENT 固定时 `autoFollow=false`、非法 focus 不覆盖已有 VIEWED。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `node --test test/session-registry.test.cjs` | 6 pass / 0 fail |
| `npm.cmd run test:host` | **47 pass / 0 fail**（约 6.5s，无真实网络） |
| `npm.cmd test` | **75 pass / 0 fail**（47 host + 4 shot + 24 frontend，约 47–48s） |
| `node build.cjs` | 170012 字符（页面未改） |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 包含 `lib/session-registry.cjs`（13.7kB） |
| 公开导出 | `listSessions` / `pickSession` / `noteViewed` / `followInfo` 等保持，导出列表与重构前一致 |
| 既有窗口隔离 / 通知 / 重放测试 | 全部通过（notification、session/window isolation、HTTP、前端） |

## 交付物

- 新增：`lib/session-registry.cjs`
- 修改：`fold.cjs`、`package.json`、`test/window-isolation.test.cjs`
- 新增测试：`test/session-registry.test.cjs`
- 本记录：`.dsh-handoff/viz-2026-1205-modularization-03.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- 纯迁移：发现/跟随算法逐字保留，默认时间参数与原实现一致；`now` 注入仅用于测试。
- 每个 registry 实例有独立的列表/元数据缓存与 CURRENT/VIEWED/AUTO；`fold.cjs` 只创建一个默认实例，与旧全局行为等价。
- `/focus` 仍只接受主会话 UUID（`findById`）；子会话不会改变全局 VIEWED。
- 模块拆出后 `fold.cjs` 行数减少约 260 行；发行包新增 13.7kB。
- 未改 UI、版本，未引入三方依赖，未触碰本地 AGENTS。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
