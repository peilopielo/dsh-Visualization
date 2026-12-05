# viz-2026-1205-frontend-module-02 · 前端渲染与交互职责分离

## 任务 ID 与来源

- 任务 ID：`viz-2026-1205-frontend-module-02`
- 来源：用户粘贴的开发工单（2026-12-05）
- 基线：`164e80b`（当前 HEAD 一致）

## 目标

把七环画布绘制、几何、连线/粒子/动画状态、命中登记与检测抽到 `standalone/modules/canvas-renderer.js`；`instrument.html` 只保留 DOM 面板、设置、会话切换、详情与交互，通过明确接口驱动 renderer。

## 实现

### `standalone/modules/canvas-renderer.js`

`createCanvasRenderer(options)`，挂到 `window.DSHVizRenderer`：

- 注入：`canvas`、`rings`、`getEnv()`、`onChain(chain)`。
- 内部持有全部绘制状态：`VW/VH/DPR`、`G` 几何、`webC/webR`、`pulse/lastToolCount`、`HIT`、`CHAIN_PREV`、`SUBACT`、`R2GEO`、`RSPAN`、`JOBARC`、`SKILL_ANG`、`X2`。
- 方法：`draw(t)`、`resize()`、`hitAt(x,y)`、`clearHit()`、`clearChain()`、`reset()`、`activity()`、`geometry()`、`hit`。
- 迁入：`measure`、`buildWeb`、`resize`、完整 `draw`（七环、连线、光束、粒子、子智能体小圆、团队弧、徽标/提示）、`hitAt`、`segLine`/`hitReg`。
- 每帧通过 `getEnv()` 读取页面状态与配置引用：`M`、`CN`、`COL`、`RINGVIS`、`RING_NAME`、`RING_COL`、`TURNCFG`、`SUBC`、`TEAMC`、`FS`、`SKILL_CN`/`JOB_CN`/`TOOL_CN`/`PRESET_CN`、`tr`、`cn`、`rotOf`、`clockNow`、`rgba`、`toolColor`、`debug`。不复制整份会话数据。

### `standalone/instrument.html`

- 删除页面内的 `CHAIN_PREV`/`HIT`/`R2GEO`/`RSPAN`/`JOBARC`/`SKILL_ANG`/`X2`/`segLine`/`hitReg`/`measure`/`buildWeb`/`resize`/`draw`/`hitAt` 与画布状态。
- 创建 renderer 并保留一个页面内的 `draw(t)` 薄包装（设置面板改完立即重绘时用当前墙钟）。
- 首帧前 `renderer.resize()` 再量一次 `.rings`（脚本执行时可能尚未完成布局）；窗口 resize 直接调用 `renderer.resize()`。
- 设置面板、主题/布局、会话选择、详情、悬浮提示、mousemove/click 仍由页面处理；命中查询改为 `renderer.hitAt(...)`。
- 会话切换/详情清理调用 `renderer.clearChain()` + `renderer.clearHit()`，不残留旧命中。
- 保留调试：
  - `window.__M`（状态镜像）
  - `window.__HIT = renderer.hit`
  - `window.__CHAIN`（`onChain` 回调）
  - `window.__draw`（页面薄包装）
  - `window.__DRAWERR`（frame catch）
  - 额外 `window.__R = renderer` 供几何检查。
  - `window.__ENV = pageEnv`（renderer 输入快照工厂，测试多实例用）。

### 构建

- `build.cjs` 的内联规则已覆盖 `modules/*.js`，本轮自动内联第三个模块。
- 产物仍是单文件：当前 `web/index.html` 176631 字符，语言包 5 个、前端模块 3 个、外链脚本 0 个。
- 上轮加入的“全部内联成功后才覆盖”原子构建逻辑继续生效。

## 对比与回归

- 用基线 `164e80b` 的旧页面生成 `test/fixtures/renderer-golden.json`（finished + rich 两种状态）。
- 新 renderer 对同一 mock 状态、1400×900 视口生成的圆心、半径集合、命中 kind 计数、子智能体小圆数、连线存在性逐项与旧页面一致。
- `rich` 状态额外包含 1 个子智能体会话和 2 人团队，覆盖小圆与团队弧。

## 新增测试

`test/frontend-renderer.test.cjs`（7 项，浏览器）：

1. 几何与命中结果与 `164e80b` 基线一致（finished + rich）。
2. 七环几何、命中 kind、连线 `__CHAIN`、调试接口、画布非空白。
3. 悬浮提示与节点点击仍可用。
4. 窗口缩放重算几何/画布尺寸并重建命中。
5. 切换会话立即清空旧命中，随后重建新命中。
6. 子智能体活动层连续多帧持久化，缺 `state` 时按工具/步骤变化推断。
7. 不同 renderer 实例的 SUBACT 状态互不共享。

同步更新 `test/frontend-build.test.cjs`（断言三个模块与内联代码）与 `test/frontend-built.test.cjs`（断言 `DSHVizRenderer` 可用）。

## 验收结果

| 项 | 结果 |
| --- | --- |
| `npm.cmd run test:host` | **80 pass / 0 fail**（约 10.3s） |
| `npm.cmd test` | **117 pass / 0 fail**（80 host + 4 shot + 33 frontend，约 62s） |
| 原有 110 项 | 全部通过（现总计 117） |
| `node build.cjs` | 176631 字符、语言包 5、模块 3、外链脚本 0 |
| `node check-docs.cjs` | 全部通过 |
| `npm pack --dry-run` | 37 个文件；`web/index.html` 已内联模块，发行包不需要额外前端文件 |
| 调试接口 | `__M` / `__HIT` / `__CHAIN` / `__draw` / `__DRAWERR` 均保留 |

## 交付物

- 新增：`standalone/modules/canvas-renderer.js`、`test/frontend-renderer.test.cjs`、`test/fixtures/renderer-golden.json`
- 修改：`standalone/instrument.html`、`web/index.html`（构建生成）、`test/frontend-build.test.cjs`、`test/frontend-built.test.cjs`、`package.json`
- 本记录：`.dsh-handoff/viz-2026-1205-frontend-module-02.md`
- 本地提交：见交付回复（未推送）

## 未验证项与风险

- renderer 仍是普通 `<script>` + 全局命名空间（`window.DSHVizRenderer`），非 ES module；与单文件/内联方式兼容。
- 状态通过 `getEnv()` 每帧取引用，模块不复制 `M`；页面仍负责 DOM/设置/详情/交互，Canvas 与 DOM 的边界已分开，但页面脚本仍是主控。
- 首帧前增加一次延迟 `resize()`，用于确保 `.rings` 布局完成；尺寸/几何计算本身未改。
- 新增 `window.__R` 仅调试用，不改变既有调试接口。
- 未改宿主代码、公开接口、业务算法、视觉、依赖或版本。

## 返工修复（基线 `247ae93`）

1. **SUBACT 纳入 renderer 实例**：`SUBACT` 从 `env.subAct`/页面 `window.__SUBACT` 迁到 renderer 工厂内部 `var SUBACT = {}`；每帧 `activeLayer` 读写同一实例状态，工具数/步骤数变化推断活动层的逻辑保持不变。
2. **实例隔离**：每个 `createCanvasRenderer` 拥有自己的 `SUBACT`；页面删除 `subAct` 注入，新增 `activity()` 只读快照供诊断。
3. **连续多帧回归**：覆盖 `TOOL → 缺 state+工具上涨 → 缺 state+步骤上涨 → STREAMING → 缺 state+再次工具上涨`，验证活动层跨帧保持与推断。
4. **实例隔离回归**：在页面内创建第二个 renderer（独立 canvas/rings/env），驱动其绘制后确认第一实例的 `SUBACT` 不包含第二实例的子智能体。
5. **尾随空白**：清理 `canvas-renderer.js`、`instrument.html`、`frontend-renderer.test.cjs` 的行尾空白；重新构建。
6. 调试接口新增 `window.__ENV`（renderer 输入快照工厂），用于多实例测试；其余调试能力不变。

## 状态

**待评审**（本地提交后停止，未推送、未发布）。
