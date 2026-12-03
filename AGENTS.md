**[中文](AGENTS.md)** | [English](AGENTS.en.md)

# AGENTS — 修改 dsh-visualization

## 1. 三个命令

```powershell
node build.cjs                  # standalone/instrument.html → web/index.html
```

改 `fold.cjs` / `index.js`（宿主侧）**必须重启 DSH**——插件开关只重挂路由，不会重新求值已加载的 ESM。

## 2. 文件地图

| 路径 | 作用 |
|---|---|
| `standalone/instrument.html` | **页面唯一源文件**，改它再 build |
| `standalone/i18n/*.js` | 语言包（en/ja/ko/ru/hi）：`dict` 整串、`rules` 正则、`fn` 带逻辑；构建时内联进 `web/index.html` |
| `web/index.html` | **生成物**，不要手改 |
| `fold.cjs` | 宿主：会话发现、zstd 帧解析、增量折叠、HTTP/SSE、固定端口服务 |
| `index.js` | 宿主入口：注册路由、注入 origin/策略、启动固定端口 |
| `client.js` | 客户端：侧栏图标 + 主面板 iframe |
| `build.cjs` | 从源页面重新生成 `web/index.html` |
| `wallpaper/` | Lively 壁纸包（`lively/` + `lively-package.zip`），见该目录 README |

## 3. 会咬人的规矩

1. **单一源**：只改 `standalone/instrument.html`，然后 `node build.cjs`。手改 `web/index.html` 会被覆盖。
2. **改宿主必须重启 DSH**。
3. **绝不用单行命令整篇覆盖页面**——它被这样毁过一次。
4. **壁纸只用 Lively**，不要重新引入 Wallpaper Engine：它的渲染器合成不了这个页面。旧实现见 git 历史。

## 4. 数据流

```
日志 → zstdFrames()（按 RFC 8878 精确切帧）→ 只解新帧 → makeFolder().push(新事件)
     → /state（一次性、gzip）或 /events（SSE，变化才推）→ applyState() → render() + draw()
```

实测（约 8.7k 事件）：首次折叠 240~260 ms，之后每次变化 7~12 ms；空闲 SSE 零字节。

**传输**：`/state` 与 `/events` 都按 `accept-encoding` 协商 gzip。状态推送一次 270KB 上下（2 万事件的会话），
gzip 后约 10%（实测 551KB → 57.8KB）。SSE 是流式 gzip，每次写后 `flush()`，延迟不变。
改这块时别把 `sseWrite()` 换回 `res.write()`——那样浏览器收到的是 gzip 字节流，EventSource 直接断。

**自动跟随的优先级**（`fold.cjs` 的 `pickSession`）：

```
① CURRENT（?session= 或下拉框手动选）
② VIEWED  你选中的 / 最后发消息的会话（6 小时有效）
③ AUTO    粘性跟随：多会话并发时咬住不放（LIVE 12s / IDLE 45s）
④ list[0] 最新的会话
```

VIEWED 有三个写入入口：`agent/created`（建 Agent 时，每个会话只发生一次）、`api-session/activity`（你发消息）、
客户端拦 `uiWorkspace.openSession` / `sessions.retain`（**每次点侧栏都触发，最可靠**）。
`noteViewed()` 会过滤子智能体——目录名不带 `session-` 前缀的就是子会话。


## 5. 加东西的落点

**新环** —— `RINGVIS`/`RING_NAME`/`RING_COL`、`draw()` 里的绘制块、`hitReg(...)` 登记、`showDetail()` 分支。

**新语言** —— 复制 `standalone/i18n/en.js` 改成 `<代码>.js`，在 `standalone/instrument.html` 顶部加一行 `<script src="i18n/<代码>.js"></script>`，再把代码加进 `LANGS`。`dict` 管整串、`rules` 管带数字的模板（**替换串要用 `$1`，不要写函数**——`tr()` 是按 `k.replace(re, str)` 调的）、`fn` 管需要分支的句子。

**新配色** —— `toolColor(name)`。

## 6. 调试手段

| 手段 | 作用 |
|---|---|
| `GET/POST /prefs` | 显示选项的宿主侧存储（`~/.dsh/dsh-visualization-prefs.json`），面板与壁纸共用 |
| `?debug=1` | 挂出 `window.__M` / `__HIT` / `__CHAIN` |
| `http://127.0.0.1:8799/state` | 壁纸用的固定端口 |
| `node standalone/shot.cjs <url> out.png W H` | 截图任意页面（CDP over pipes） |
| `SHOT_EVAL=...` | 在页面里求值并打印 |

## 7. 发布流程

```powershell
node build.cjs                      # 先构建，web/index.html 才是要发的
# 改 package.json 的 version
npm publish --access public
git add -A; git commit -m "..."; git push
# 市场条目一般不用动（字段没变的话）
```

## 8. 坑表

1. **别指望 Wallpaper Engine**：它的渲染器跑不动这个页面（Chrome 146 复现，与协议、样式表、iframe 包装都无关）。壁纸只支持 Lively。
2. **多帧 zstd**：日志是追加写的多帧；别扫魔数（真实日志里有 4838 处魔数），用 `zstdFrames()` 解析帧头块头。
3. **覆盖层的 `pointer-events`**：全屏遮罩若没有 `pointer-events:none`，canvas 的悬停/点击全部失效。
4. **初始化顺序**：`M.sSteps/sJobs/sTools/sLog/sStats` 必须在首帧前是 `[]`，否则画布卡死；`DEBUG` 要在模块作用域。
5. **`CN.turns = 0` 表示「全部」**：用 `turnLimit = CN.turns || 999` 兜底，否则一条线都不画。
6. **`tool/result` 的 id 在 `message.source.callId`**，不在 `data.toolCallId`。
7. **`.rings` 尺寸为 0 会让 `draw()` 直接 return**：面板空白但无报错，先查这个元素的包围盒。
8. **别在设置里把 `ui-settings` 自己关掉**——关掉后设置界面永久空白，因为设置页就是这个插件渲染的。恢复：编辑 `~/.dsh/profiles/desktop/cordis.patch.yml`，把
    ```yaml
    - id: ui-settings
      name: "@deepseek-ai/dsh-client-ui-settings"
      config:
        enabled: false
    ```
    改成 `enabled: true`（或整条删掉）。这个文件改动会被实时重载，不用重启。
9. **`cordis.patch.yml` 被清空成 `[]` → 插件"包在、条目没了"**：插件管理器把"已安装插件"记在 patch 的 `insert` 条目里，清空 patch 就只剩 `package.json` 里的依赖和 `node_modules` 的 junction，加载器没有条目可读。
    症状：`plugin_manager list_plugins` 里**搜不到自己的 entryId**、固定端口（8799）不监听、插件页显示未安装。
    恢复：`remove_bundle` → `install_bundle`（本地 link 装一次，几秒，不走网络），条目就重建了。判断依据：`package.json` 依赖还在 + `node_modules/<name>` junction 还在 + 列表里没有条目，三件事同时成立就是这个坑。

10. **`team/member` 是历史事件**：新版 DSH 里队友是 Lead 的 subagent catalog 里的 **continuable 条目**，不再发 `team/member`。
    症状：开了团队模式、也有 `team/task`，但「智能体团队」块里只有 `lead` 一行。
    另外 `model/selection` 才是模型选择的权威事件（带 `reasoningEffort`），`request/context` 会晚一步；
    子会话的 `subagent/descriptor` 里可能有 `agentModel` / `agentProvider` 覆盖。

11. **压缩 / 失败 / 模式各有自己的事件族**：`compaction/start|prune|summary|end`（`shadowedTokenCount` 才是裁掉的 token 数）、
    `assistant/attempt`（失败看 `stream[].chunk.reason.kind === 'error'`，`failure.message` 是原文）、
    `sandbox/mode` / `permission/preset` / `plan/mode`。这些事件在 fold.cjs 里各自有 case，别按类型前缀糊一起处理。

12. **完成通知在宿主侧轮询**：`fold.cjs` 里的 `startNotifier()`（由 `index.js` 在插件加载时启动，和面板开不开无关）。
    每 2 秒扫一次所有根会话（`listSessions(12)`，只认最近 6 小时），从各自日志的"上次读完的偏移"继续解帧，看到新的 `turn/end` 就弹一条。
    子会话（目录名不带 `session-`）天然被 `listSessions` 过滤掉，不会因为分队刷屏。
    弹窗用 PowerShell 调 WinRT Toast，失败退化成 NotifyIcon 气泡；标题/正文走环境变量，避免中文引号转义。
    测试开关：`DSHVIZ_NOTIFY_DRYRUN=1`（只计数不弹窗）、`DSHVIZ_NOTIFY_MS`（轮询间隔）、`DSHVIZ_SESSIONS_ROOT`（指向假会话目录）。

## 11.5 版本策略（2026-12 决定）

**现在停在 0.1.x**，不急着发 1.0.0。理由：SemVer 里 `0.y.z` 表示"初始开发、不承诺兼容"，而当前还在快速加功能
（模型跟踪、压缩、通知、设置面板都刚落地）。查到市场目录里 **72% 的插件也是 0.x**，0 开头不是"不成熟"的意思。

发 1.0.0 的触发条件 = 下面这些**对外接口冻结、愿意承诺"改它们必须升大版本"**：

| 对外接口 | 位置 |
|---|---|
| 插件清单 | `package.json` 的 `dsh` 字段 + `cordis.patch.yml` |
| 配置项 | `wallpaperPort`、`allowRemote` |
| HTTP 端点 | `/state` `/events` `/prefs` `/notify` `/notify-test` `/focus` `/select` `/calls` |
| 偏好文件字段 | `~/.dsh/dsh-visualization-prefs.json` 的键名 |
| 导出 JSON 结构 | 设置里"存成 JSON"那份 |

注意：npm 版本号只能往上加，1.0.0 发出去就回不去；**不要在还打算大改接口的时候发**。

## 9. 壁纸

只有 Lively 一条路：`wallpaper/lively/` + `lively-package.zip`（WebView2 满帧、鼠标可交互）。

> Wallpaper Engine 的整套实验（截图流水线、混合页、CEF 调试脚本）已移除：WE 的渲染器跑不动
> 这个页面，只能截图近似（约 5 fps、不可交互），维护成本不值得。历史实现见 git 历史。

## 10. 页面被覆盖后怎么救

1. 先看 `instrument.bak.html` 和 `git status` / `git diff`
2. 浏览器里还开着页面时，在控制台执行：
   `fetch('/savehtml',{method:'POST',body:document.documentElement.outerHTML})`
   → 宿主写出 `instrument.recovered.html`
3. 重新补最后的改动，然后 `node build.cjs`
