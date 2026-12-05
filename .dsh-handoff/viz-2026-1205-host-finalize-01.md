# viz-2026-1205-host-finalize-01 · 宿主模块化收尾检查

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-host-finalize-01`
- 来源：用户粘贴的收尾工单（2026-12-05）
- 基线：`a17896a`（当前 HEAD 一致）

## 范围

仅做检查、报告与测试补充；未改业务代码、未改版本、未引入依赖。实际改动只有 `test/` 下新增测试、`package.json` 测试命令、本记录。

## 一、模块职责与依赖

### 依赖方向（静态检查通过）

```
index.js (ESM)
  └── fold.cjs (CJS)
        ├── lib/zstd.cjs
        ├── lib/event-fold.cjs
        ├── lib/notifier.cjs        ── lib/zstd.cjs
        ├── lib/session-registry.cjs ── lib/zstd.cjs
        └── lib/session-store.cjs   ── lib/zstd.cjs + lib/event-fold.cjs
```

- 无循环依赖；`lib/*.cjs` 都不 `require('fold.cjs')`。
- `lib/event-fold.cjs` 无任何 `require`（纯计算）。
- `session-store` 通过注入的 registry 使用会话发现，不直接依赖 `session-registry`；`include` 关系在 `fold.cjs` 装配。

### 职责与状态所有权

| 模块 | 职责 | 唯一状态 |
|---|---|---|
| `fold.cjs` | HTTP 路由、SSE 传输、子会话统计、装配 | `ORIGIN`、`ALLOW_REMOTE`、`HELPER`、`CHILD_CACHE`、`sseClients` |
| `lib/session-registry.cjs` | 会话发现、元数据/列表缓存、CURRENT/VIEWED/AUTO | `currentId`、`viewed`、`auto`、`listCache`、`metaCache` |
| `lib/session-store.cjs` | 按会话缓存、增量解帧/折叠、重放 | `SESSIONS`、`REPLAY`、`SESSION_TICK` |
| `lib/notifier.cjs` | 通知偏好、增量读日志、Toast、轮询 | 每个实例自己的 `STATE` |
| `lib/event-fold.cjs` | 事件折叠纯计算 | 无 |
| `lib/zstd.cjs` | 多帧解析/解压 | 无 |

静态检查确认：`SESSIONS` / `REPLAY` 只在 store，registry 的 CURRENT/VIEWED/AUTO 只在 registry，旧 `CURRENT`/`NOTIFY`/`FOLDER` 全局已无残留，`fold.cjs` 不再直接读写 `SESSIONS` / `REPLAY`。

## 二、插件加载与资源生命周期

| 严重度 | 问题 | 位置 | 影响 |
|---|---|---|---|
| **中** | 固定端口服务与通知轮询的 effect cleanup 是空函数：`ctx.effect(() => (core.startHelper(port), () => { }))`、`ctx.effect(() => (core.startNotifier(), () => { }))`。若宿主重新求值插件模块（而非仅开关），旧的 HTTP server 与 notifier interval 不会被关闭/清除。 | `index.js:53,57` | 重新加载后可能出现旧固定端口仍监听、旧 notifier 继续轮询；新实例会尝试下一个端口。 |
| **中** | 本地开发时 `index.js` 只清理 `fold.cjs` 的 require cache，`lib/*.cjs` 仍从缓存加载。 | `index.js:9-11` | 修改 `lib/` 后仅重载插件不会生效，需要重启 DSH；容易误判“改了没反应”。 |
| 低 | `startHelper()` 最多尝试 5 个端口（base…base-4），全部失败时静默返回 `null`，没有日志。 | `fold.cjs:181-198` | 壁纸入口不可用时只能靠 `helperPort()===0` 猜。 |
| 低 | `/savehtml` 把请求体直接写到包根 `instrument.recovered.html`，无大小限制。 | `fold.cjs:235-245` | 仅 loopback 可用；异常大请求会占用磁盘。 |
| 低 | `notifier` 的 `seen` / `titles`、registry 的 `metaCache`、fold 的 `CHILD_CACHE` 都按会话 id 累积，没有上限。 | 各模块 | 长期运行、会话很多时内存缓慢增长；当前 `seen` 每 2 秒只扫最近 12 个根会话，增长有限。 |
| 低 | `/prefs` POST 在 `DSH_HOME` 目录不存在时写文件失败，返回 400（真实环境 DSH 会创建该目录）。 | `fold.cjs:262-289` | 测试/极端环境下 GET/POST 行为依赖目录存在。 |
| 低 | `bridge.port` 由 `PORT = 0` 传入 store，`/state` 永远报告 0。 | `fold.cjs:22`、`session-store` | 旧行为；页面不依赖该字段，但契约里它是 `0`。 |

**未发现**：循环依赖、重复状态、未使用的导出（23 个导出均为函数/布尔）、`fold.cjs` 内残留 `SESSIONS`/`REPLAY` 操作。

## 三、HTTP 接口契约

新增 `test/host-contract.test.cjs`（10 项），覆盖此前没有直接断言的端点：

| 端点 | 断言 |
|---|---|
| `GET /state` | 完整字段（ok/state/turn/step/turnOpen/session/sessionKey/autoFollow/tok/bridge/replay/各类数组）、显式 `session` |
| `GET /state` + gzip | `content-encoding: gzip`，解压后字段正确（状态体 >2KB 时） |
| `GET /sessions` | `sessions[]`、`current`、`auto` |
| `GET /select` | `{ok,current,auto}`；固定/清空 CURRENT 的行为 |
| `GET /focus` | 成功 `{ok:true,viewed}`；失败 `{ok:false,viewed,at}` 且不覆盖旧 VIEWED |
| `GET/POST /prefs` | GET `{}`、POST 持久化、非法 JSON 返回 400 `{ok:false}` |
| `GET /notify` | `{started,sent,watched,platform}` |
| `GET /notify-test` | dry-run 下 `{ok:true,sent≥1,...}`，不弹真实通知 |
| `GET /calls` | `{tool,calls[]}`，调用项字段 |
| `GET /replay` | start/stop/busy 三种响应结构 |
| `GET /` | 200、HTML、页面标题 |
| `GET /unknown` | 404 |
| `GET /state`（非 loopback） | 403 与错误文案 |
| `POST /savehtml` | `{ok:true,bytes}`、文件内容正确（测试后清理/恢复） |

已有 `test/http.test.cjs` 覆盖真实 HTTP 的 `/events` identity/gzip 首帧。

## 四、npm 发行包审计

`npm pack --dry-run --json` 共 36 个文件，包含全部运行文件：

- 代码：`index.js`、`client.js`、`fold.cjs`、`build.cjs`、`cordis.patch.yml`
- 模块：`lib/zstd.cjs`、`lib/event-fold.cjs`、`lib/notifier.cjs`、`lib/session-registry.cjs`、`lib/session-store.cjs`
- 页面/资源：`web/index.html`、`locale/*.json`、`icon.svg`、`wallpaper/lively/*`、`wallpaper/lively-package.zip`
- 文档：README/GUIDE/FAQ 六语、`AGENTS` 不包含（本地私有）、`screenshots.json`、LICENSE

**不包含**：`AGENTS*`、`test/`、`.dsh-handoff/`、`shots/`、`archive/`、`node_modules/`、真实会话日志。

## 五、新增测试

### `test/architecture.test.cjs`（5 项）

1. 本地 require 图无环，`lib/*` 不反向依赖 `fold.cjs`。
2. `fold.cjs` 依赖方向正确（5 个 lib 模块）；store/notifier/registry/event-fold 的依赖符合预期。
3. 关键状态单一所有者：`SESSIONS`/`REPLAY` 只在 store、registry 的 `viewed`/`auto` 只在 registry；fold 无旧 `CURRENT`/`REPLAY`/`SESSIONS.get` 操作，无 `NOTIFY`/`FOLDER` 全局。
4. `fold.cjs` 公开导出完整且类型正确（22 个函数 + `hasZstd` 布尔）。
5. `index.js` 可加载并导出 `name` / `inject` / `apply`。

### `test/host-contract.test.cjs`（10 项）

见第三节。

## 六、验收结果

| 项 | 结果 |
| --- | --- |
| `npm.cmd run test:host` | **65 pass / 0 fail**（约 7.2s，无真实网络） |
| `npm.cmd run test:http` | **3 pass / 0 fail** |
| `npm.cmd test` | **93 pass / 0 fail**（65 host + 4 shot + 24 frontend，约 49s） |
| `node build.cjs` | 170012 字符，产物无漂移 |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 36 个文件，模块/页面/文档齐全；无 AGENTS/测试/工单 |

## 七、结论与建议

- **阻断问题：无**。模块边界、依赖方向、公开接口、发行包均正常。
- **需要后续处理（本轮仅报告，未修改）**：
  1. 给 `index.js` 的 helper/notifier 增加真正的 disposer（`stopHelper` / `stopNotifier`），并让 `ctx.effect` 返回它；避免插件模块重载后旧端口/旧轮询残留。
  2. `index.js` 重载时同时清理 `lib/*.cjs` 的 require cache，或明确文档化“改 lib 必须重启 DSH”。
  3. 评估 `/savehtml` 大小上限与目标路径；评估 notifier/registry/CHILD_CACHE 的长期上限。
- 以上均涉及行为或生命周期变更，按工单要求先报告，不自行修改。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
