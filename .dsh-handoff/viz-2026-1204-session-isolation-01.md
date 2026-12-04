# viz-2026-1204-session-isolation-01 · 宿主侧按会话隔离缓存

## 任务 ID 与来源

- 任务 ID：`viz-2026-1204-session-isolation-01`
- 来源：用户粘贴的开发工单（2026-12-04）
- 基线：`e3b90e6`（分支 `main`）+ 工作区已有的 AGENTS 文档改动（未纳入本次提交）

## 用户目标

把 `fold.cjs` 里全局共享的 `cache` / `EVENTS` / `FOLDER` / `FOLDED` 改成按会话独立管理，避免多个会话交替读取时互相串台、互相覆盖；同时给缓存加容量上限与淘汰，防止内存无限增长，并为后续多会话/壁纸场景留出正确的缓存语义。

## 允许修改（工单授权）

- `fold.cjs`
- `test/` 下相关测试
- `package.json`（仅测试命令）

实际改动全部落在上述范围；`standalone/instrument.html`、`web/index.html`、`index.js`、`client.js` 未改，版本未动。

## 必须保留

- 自动跟随优先级（`pickSession` 的 CURRENT / VIEWED / AUTO / list[0]）与 `noteViewed` 行为。
- 共享偏好（`~/.dsh/dsh-visualization-prefs.json`）与 `/prefs`。
- 公开 HTTP 接口：`/state` `/events` `/prefs` `/notify` `/notify-test` `/focus` `/select` `/calls` `/replay` `/sessions`，以及 SSE gzip 流式推送。
- zstd 多帧增量解帧与增量折叠：日志追加时只解新帧、只 push 新事件。
- 重放语义：单实例 REPLAY、按虚拟时间切片、只整体折叠切片。

## 实现

### 1. 会话级缓存

`SESSIONS: Map<sessionId, entry>`，每个 entry 自带：

| 字段 | 作用 |
| --- | --- |
| `cache` | 实时状态 `{ key, at, state, error }` |
| `events` | 解帧结果 `{ key, list, file, frames }` |
| `folder` / `folded` | 该会话自己的增量折叠器与已折叠条数 |
| `replay` | 重放结果，和实时缓存完全分开 |
| `lastUsed` | LRU 依据 |

原来的 `cache` / `EVENTS` / `FOLDER` / `FOLDED` 全局变量已移除。

### 2. 容量与淘汰

- `DSHVIZ_SESSION_CACHE_MAX`（默认 **8**，至少 1）限制同时缓存的会话数。
- 每次访问更新 `lastUsed`，超过上限时淘汰最久未用的会话；只丢内存缓存，磁盘日志不动。
- 淘汰后再次访问会重新解帧并从日志全量折叠，结果与淘汰前一致。
- 正在访问的会话不会被自己触发淘汰（`evictSessions(keepId)`）。
- 新增导出 `sessionCacheStats()`（诊断/测试用，只返回规模信息：事件数、帧数、folded、是否有实时/重放状态）。

### 3. 失败隔离

- 单人会话的 `statSync` / 解帧 / 折叠错误只写入该会话的 `cache.error`（保留它上一次的 `state`），不影响其他 entry。
- 日志正在写入（大文件只解出个位数事件）与空日志仍按原有规则报错，不会被缓存成成功状态。
- 坏日志修好后，文件 key 变化会自动重读并恢复。

### 4. 重放隔离

- 重放结果写 `entry.replay`，永不覆盖 `entry.cache` / `entry.folder`。
- `/replay?action=stop` 与 `/select` 只清当前重放会话的 `replay`，实时缓存原样保留；停止后立即命中重放前的实时缓存对象。
- `REPLAY` 仍是单实例（原有 UI 语义不变），新增 `REPLAY.sid` 用于定位要清哪个会话的重放缓存。

### 5. 调用点适配

- `/calls`：从当前会话的 `entry.events.list` 取数，不再读全局 `EVENTS`。
- `/replay`：启动时用 `ensureSessionEvents()` 读当前会话事件；不再重置全局 cache。
- `/select`：切换会话只退出重放并清重放缓存，不再清空全局缓存。
- `/state`、`/events`、`/sessions` 的调用签名与返回字段不变。

## 验收结果

| 验收项 | 命令/用例 | 结果 |
| --- | --- | --- |
| A/B 交替读取 | `node --test test/session-isolation.test.cjs` | 7/7 通过 |
| A 新增不影响 B | 同上：B 的缓存键、状态对象引用、统计 JSON 三重断言 | 通过 |
| 异常日志隔离 | 坏 zstd 只让 D 返回 error，B 仍正常；修好后 D 恢复 | 通过 |
| 缓存淘汰 + 重新折叠 | 上限 2，读 A/B/C 后只剩 B/C；重读 A 重新解出 10 条事件并按新日志重折 | 通过 |
| 历史日志重写 | 帧数变少 → 整份重折，旧的 read/grep 不残留，只剩 present | 通过 |
| 重放不污染实时缓存 | 重放中 `entry.replay` 与 `entry.cache` 并存；停止后命中重放前的实时缓存对象 | 通过 |
| HTTP 接口 | `/state?session=A` 返回 A、`/state` 跟随 CURRENT | 通过 |
| 原有全部测试 | `npm.cmd test` | **32 pass / 0 fail**（13 fold/notify + 7 isolation + 4 shot + 8 frontend，约 12.1s） |
| 构建 | `node build.cjs` | `web/index.html` 164055 字符、内联 5 个语言包；`git status` 无生成物 diff |
| 文档检查 | `node check-docs.cjs` | 全部通过 |

## 交付物

- 修改：`fold.cjs`（会话级缓存、LRU、失败隔离、重放隔离、调用点适配、`sessionCacheStats` 导出）
- 修改：`package.json`（`test` / `test:host` 加入 `test/session-isolation.test.cjs`）
- 新增：`test/session-isolation.test.cjs`（7 项回归，含临时假会话 A/B/C/D）
- 本记录：`.dsh-handoff/viz-2026-1204-session-isolation-01.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- **需重启 DSH 后生效**：`fold.cjs` 是宿主侧模块，插件不会重新求值已加载的 ESM；本次没有在会话内重启 DSH（会中断对话）。
- 默认最多缓存 8 个会话；单个会话仍保留完整事件列表（增量折叠需要），大日志 × 8 的内存占用比原来只缓存 1 个会话高，可用 `DSHVIZ_SESSION_CACHE_MAX` 调小。
- 重放仍是单实例，这是原有行为；多窗口同时重放不同会话不在本次范围。
- 淘汰按 `Date.now()` 的 `lastUsed` 排序，同一毫秒内访问的多个会话淘汰顺序不保证稳定（不影响正确性）。
- 测试用 fake `handle()` 验证 `/state` `/select` `/replay`，未启动真实 HTTP 服务；SSE gzip 路径未改动、未在本次重新压测。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。

## 验收过程中的一次抖动（已处理）

提交后复跑时，`test/shot.test.cjs` 的「外部传入 profile 不被删除」用例在清理**测试自己的**外部目录时偶发 Windows EPERM（并行跑测 + 文件锁），与本次 `fold.cjs` 改动无关。已给该测试的临时目录删除加 `maxRetries` / 重试与告警；随后连续两次 `npm.cmd test` 均为 **32/32**，无临时目录残留。

---

# 返工记录（Codex 验收反馈，2026-12-05）

原提交：`1f992d7`。按反馈修 5 项，范围仍为 `fold.cjs` + `test/`（本轮未改 `package.json`）。

## 1. 重放只作用于目标会话

**问题**：`refresh()` 只要 `REPLAY` 非空就走重放分支，`stateBody()` 和 SSE 的 key 也只看全局 `REPLAY`。A 重放时请求 B，B 会被喂 A 的重放进度切片，并带上 `replay.on:true`。

**修改**：

- `refresh()`：新增 `isReplayTarget = REPLAY && REPLAY.sid === s.id`，只有重放目标会话走重放折叠；其他会话照常读写自己的实时缓存。
- `finishState()`：给槽位记录 `slot.sessionId = s.id`，作为「这个状态属于哪个会话」的权威标记（不再依赖 `state.session.id` 的字符串）。
- `stateBody()`：只有 `c.sessionId === REPLAY.sid` 才写 `replay` 信息，否则一律 `{on:false}`。
- SSE tick：变化判据里的重放进度只在目标会话时参与 key；其他会话不会因为 A 的重放进度而产生推送。
- 保留单实例 REPLAY，不做多窗口独立重放。

**回归**：`重放只作用于目标会话：refresh、stateBody、SSE 对 B 保持实时`（真实 HTTP + `/events` 首帧，gzip 关闭取 identity）。

## 2. 增量解帧不能只看帧数

**问题**：`canAppend` 只比较帧数；日志被重写但帧数不变时会被当成追加，`from = E.frames` 直接跳过读取，继续沿用旧事件列表。

**修改**：

- `entry.events` 增加 `off`（已消费字节数）与 `sig`（前缀 SHA1）。
- 追加判定改为：文件相同、帧数足够 **且** `hashPrefix(buf, E.off) === E.sig`；前缀不一致一律整份重读。
- 整份重读时（`readFrom === 0`，包含重写/截断/重放期间重写）立即 `entry.folder = null; entry.folded = 0`，保证实时折叠器失效。
- `wholeRead` 兜底路径保留旧 key、清空 `off/sig`，下次强制整份重读。

**回归**：
- `日志重写但帧数不变：必须重新折叠`（单帧 6 条 → 新的单帧 6 条）。
- `重放期间日志重写：停止后实时折叠器必须失效`（重放中整份重写，停止后按新日志重建）。

## 3. 读取失败不能把无效列表标记为有效缓存

**问题**：`loadSessionEvents()` 先把空列表写进 `entry.events` 再抛「日志还是空的」；下一次带 `force` 的刷新命中 `E.key === key`，直接把空列表当有效事件返回，坏日志被折成「成功」的空状态。

**修改**：把空日志 / 大文件写入中的校验移到 `entry.events` 提交**之前**；失败时不写缓存。重复读取仍会重新尝试并保持错误；日志恢复（key 变化）后正常读取。

**回归**：`空日志重复读取保持错误，恢复后能重新读取`。

## 4. `/calls` 不依赖事件里的 id 格式

**问题**：`/calls` 用 `c.state.session.id` 去 `SESSIONS` 里查 entry；事件里的 id 与宿主目录 id 不一致（或格式不同）时查不到，工具调用恒为空。

**修改**：改为用宿主已经解析出的会话身份 `pickSession().id` 取对应 entry，再读 `entry.events.list`。

**回归**：`/calls 使用宿主解析的会话身份，不依赖事件里的 id 格式`（事件 id 故意写成 `opaque-event-id`，仍能取到调用）。

## 5. 缓存容量校验与 LRU 顺序

**问题**：`Math.max(1, Number(env))` 遇到 `abc` 会得到 `NaN`，比较永远为 false，上限实际失效；同一毫秒内的 `lastUsed` 相同，淘汰顺序不确定。

**修改**：

- `parseSessionCacheMax()`：只接受正整数；非数字、小数、0/负数、`Infinity`、空串一律回落到默认 8。
- LRU 改用单调递增的 `SESSION_TICK` 作为访问序号，同一毫秒也能排出确定顺序。
- 新增导出 `sessionCacheLimit()` 与 `parseSessionCacheMax()`（诊断/测试用）。

**回归**：`缓存容量参数校验与确定性 LRU 淘汰`（非法值全部回落 8；上限 2 时触碰 B 后插入 D，淘汰最久未用的 C）。

## 返工自测

| 项 | 结果 |
| --- | --- |
| `node --test test/session-isolation.test.cjs` | **13 pass / 0 fail**（原 7 + 新增 6） |
| `npm.cmd test` | **38 pass / 0 fail**（13 fold/notify + 13 isolation + 4 shot + 8 frontend，约 12.0s） |
| `node build.cjs` | `web/index.html` 164055 字符、内联 5 个语言包；生成物无 diff |
| `node check-docs.cjs` | 全部通过 |
| 临时目录残留 | 0 |

## 返工状态

**待评审（返工后）**。需重启 DSH 后宿主改动才生效；本地提交见交付回复（未推送、未发布）。

## 本轮新增风险

- 追加检测会对已消费前缀做 SHA1 校验；大日志每次变化会多一次与文件前缀等长的哈希（14MB 约 10ms 量级），换来「帧数不变的重写」也能被识别。若后续觉得开销明显，可改为分块指纹，但不要再退回只比帧数。

---

# 返工记录（第 2 次，2026-12-05）

原提交：`33fa296`。本轮只处理两项：`loadSessionEvents` 提交原子性、测试隔离与离线 SSE。

## 1. `loadSessionEvents` 原子提交

**问题**：追加路径此前直接 `list = E.list` 再 `list.push(...)`，解析出的事件在校验抛错前就进了旧列表；重复失败会把同一批新事件越积越多（偏移/指纹未变），日志恢复后统计重复。

**修改**：

- 新事件一律先解到临时数组 `fresh`；校验（日志为空 / 大文件写入中）通过前不碰 `E.list`、`E.frames`、`E.off`、`E.sig`。
- 校验通过后才提交：追加分支只把 `fresh` 逐条 push 进旧列表（不复制完整历史，保持增量性能）；整份重读分支用新数组替换。
- 失败路径不产生任何缓存写；重复读取仍会重试并保持错误，日志恢复后一次性成功。
- `wholeRead` 兜底路径同样先校验再替换；保留旧 key，下次强制整份重读。
- `sessionCacheStats()` 增加 `off` / `sig`，便于测试断言失败时偏移与指纹未被改动。

**回归**：`读取失败保持旧事件缓存不变，恢复后不重复计数`
（2 条旧事件 + 1 个压缩后 >50KB 的事件 → 触发「正在写入」；连续两次失败后 `events/frames/off/sig` 与失败前完全一致；再追加 3 条恢复成 6 条，`toolCount` 仍为 1，不重复计数。）

## 2. 测试隔离与离线 SSE

- 所有会启动重放的用例（重放不污染、重放目标隔离、重放期间日志重写）都把「启动 → 断言」包进 `try/finally`，`finally` 必发 `/replay?action=stop`；断言失败也不会把重放状态漏给后续用例。
- Host 测试不再起真实 HTTP 服务：新增进程内 SSE 驱动（`Writable` + `handle()` + 可选的 `zlib.createGunzip()`），同一个用例验证 identity 与 gzip 两种编码；首帧同步写出时用 `setImmediate` 延后清理，确保 handle 注册完 close 回调、清掉定时器。
- 真实 HTTP 集成测试拆到独立文件 `test/http.test.cjs`，只监听 `127.0.0.1` 临时端口，覆盖 `/state`、`/events` 的 identity 与 gzip 首帧；独立命令 `npm run test:http`，不进入 `npm test` / `test:host`。
- 没有为绕过环境限制做任何额外通道；`test:host` 完全离线，真实网络只属于 `test:http`。

**命令**：

- `npm test`：39 项（27 host + 4 shot + 8 frontend）
- `npm run test:host`：27 项，纯进程内，约 4.9s
- `npm run test:http`：3 项，本地 loopback，约 0.9s

## 第 2 次返工自测

| 项 | 结果 |
| --- | --- |
| `node --test test/session-isolation.test.cjs` | **14 pass / 0 fail** |
| `npm.cmd test` | **39 pass / 0 fail**（约 11.9s） |
| `npm.cmd run test:host` | **27 pass / 0 fail**（约 4.9s，无真实网络） |
| `npm.cmd run test:http` | **3 pass / 0 fail**（约 0.9s） |
| `node build.cjs` | 生成物无 diff |
| `node check-docs.cjs` | 全部通过 |

## 第 2 次返工状态

**待评审（第 2 次返工后）**。需重启 DSH 后宿主改动才生效；本地提交见交付回复（未推送、未发布）。
