# viz-2026-1205-modularization-01 · 宿主模块化第一阶段

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-modularization-01`
- 来源：用户粘贴的开发工单（2026-12-05）
- 工单基线：`4843181`
- **实际起点：`51edd77`**（工单基线之后还有一次 AGENTS 私有化提交；本轮从当前 HEAD 出发，未回退、未改写历史）

## 用户目标

只迁移独立模块：zstd 多帧解析/解压与事件折叠纯计算逻辑拆到 `lib/`，`fold.cjs` 改为导入复用；不改功能、行为、缓存策略与公开接口。

## 允许修改

- `fold.cjs`
- `lib/` 下新增模块
- `package.json`（打包文件清单及必要测试命令）
- `test/` 下相关测试

实际改动全部落在此范围；页面、缓存策略、HTTP 接口、版本均未改。

## 实现

### 1. `lib/zstd.cjs`（新增，80 行）

从 `fold.cjs` 原样迁出：

- `ZSTD_MAGIC`、`zstdFrameEnd()`、`zstdFrames()`、`zstdFrameHeads()`、`unzstdAll()`
- `HAS_ZSTD` 检测
- 新增 `zstdDecompress(buf)` 统一封装 `zlib.zstdDecompressSync()`，`fold.cjs` 里原来分散的 4 处直接解压调用都改为调用它

模块只依赖 `node:zlib`，不反向依赖 `fold.cjs`。

### 2. `lib/event-fold.cjs`（新增，413 行）

从 `fold.cjs` 原样迁出折叠计算：

- `clip()`、`tokStr()`、`textOf()`、`shortArgs()`
- `concurrency()`（纯计算辅助，`fold.cjs` 的 `refresh()` 继续使用）
- `makeFolder()` 与 `fold()`

模块无任何 `require`，纯计算、不碰文件/网络/缓存。

### 3. `fold.cjs`

- 删除上述两段定义（净减约 480 行），改为：
  ```js
  const { HAS_ZSTD, zstdFrames, unzstdAll, zstdDecompress } = require('./lib/zstd.cjs')
  const { makeFolder, fold, concurrency, shortArgs } = require('./lib/event-fold.cjs')
  ```
- 原有导出全部保留且指向同一实现：`fold`、`makeFolder`、`zstdFrames`、`unzstdAll`、`hasZstd` 等接口不变。
- `zlib` 仍保留，仅用于 HTTP 的 gzip（`gzipSync` / `createGzip`），与 zstd 模块无关。

### 4. `package.json`

- `files` 增加 `"lib"`，发行包包含 `lib/event-fold.cjs`、`lib/zstd.cjs`。
- 测试命令：
  - `test` / `test:frontend` 加 `--test-force-exit`：Edge 的 crashpad/utility 子进程在主进程退出后偶发继续持有 CDP 管道，Node 会在“所有用例已通过”后卡住不退出；force-exit 只控制测试进程的退出，不改变断言与失败码。
  - `test` / `test:frontend` 加 `--test-concurrency=1`：两个浏览器测试文件并行时偶发资源竞争，串行后稳定；`test:host` 也统一串行。
  - `test` / `test:host` 纳入 `test/modules.test.cjs`。

## 一致性验证（重构前后）

重构前先用当前实现跑一份固定模拟日志（38 条事件，覆盖会话/轮次/步骤/工具/模型/压缩/失败/沙箱/任务/审批/变更/交付/团队），保存为 `test/fixtures/fold-golden.json`；重构后用同一份事件分别经 `fold.cjs` 与 `lib/event-fold.cjs` 折叠，与黄金快照做深比较。

新增 `test/modules.test.cjs`（3 项）：

1. `lib/zstd.cjs` 可独立完成多帧切分、单帧解压、`unzstdAll`。
2. `lib/event-fold.cjs` 可独立 require；`fold.cjs` 的 `fold` / `makeFolder` / `zstdFrames` / `unzstdAll` / `hasZstd` 与模块是同一实现；静态检查两个 lib 文件都不 `require('fold.cjs')`。
3. 黄金快照一致性：`fold.cjs` 与 `lib/event-fold.cjs` 的折叠结果均与重构前快照完全一致。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `node --test test/modules.test.cjs` | 3 pass / 0 fail |
| `npm.cmd test` | **62 pass / 0 fail**（34 host + 4 shot + 24 frontend，约 55–60s，force-exit 正常退出） |
| `npm.cmd run test:host` | 34 pass / 0 fail（约 6s，无真实网络） |
| `npm.cmd run test:http` | 3 pass / 0 fail |
| `node build.cjs` | `web/index.html` 170012 字符（与重构前一致，无页面改动） |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 包含 `lib/event-fold.cjs`（16.3kB）、`lib/zstd.cjs`（2.9kB） |
| 原有接口 | `Object.keys(require('fold.cjs'))` 与重构前一致（含 `fold` / `makeFolder` / `zstdFrames` / `unzstdAll` / `hasZstd`） |

## 交付物

- 新增：`lib/zstd.cjs`、`lib/event-fold.cjs`
- 修改：`fold.cjs`、`package.json`
- 新增测试：`test/modules.test.cjs`、`test/fixtures/fold-golden.json`
- 本记录：`.dsh-handoff/viz-2026-1205-modularization-01.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- 本轮是纯搬迁：算法逐字保留，黄金快照与原有 62 项测试均通过；没有新增第三方依赖。
- `lib/` 进入发行包，插件加载 `fold.cjs` 时会一并加载两个模块；Node 版本要求不变（zstd 仍需 Node ≥ 22.15）。
- 测试命令串行化会让 `npm test` 变慢（约 55–60s），`--test-force-exit` 用于规避 Windows 下 Edge 辅助进程持有 CDP 管道的既有问题；两者都不是产品运行时开销，也不会掩盖断言失败（失败仍返回非零）。
- force-exit 之后偶见 Edge crashpad/utility 辅助进程短暂残留（`dsh-shot-*` 配置目录会删除）；不影响下一次运行。
- 工单基线 `4843181` 与实际起点 `51edd77` 之间只差 AGENTS 私有化提交；本轮未触碰 AGENTS 文件（已本地忽略）。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
