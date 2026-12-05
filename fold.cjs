// bridge.cjs —— 把 DSH 真实会话状态喂给 instrument.html
//
//   node bridge.cjs            → http://127.0.0.1:8787
//   node bridge.cjs 9000       → 换端口
//   node bridge.cjs 8787 <sessionId>  → 指定会话（默认取当前工作区最新的）
//
// 为什么需要它：页面如果是 file:// 打开的，浏览器不允许它读 ~/.dsh 下的文件。
// 桥用 node 读会话日志（zstd 压缩的 JSONL），折成一份小 JSON，页面每 900ms 拉一次。
//
// 数据源（只读，不写任何东西）：
//   ~/.dsh/sessions/<workspace>/<session-id>/session.v4.jsonl.zstd
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const zlib = require('node:zlib')
const { HAS_ZSTD, zstdFrames, unzstdAll } = require('./lib/zstd.cjs')
const { makeFolder, fold, shortArgs } = require('./lib/event-fold.cjs')
const { createNotifier } = require('./lib/notifier.cjs')

const PORT = 0
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const SESSIONS_ROOT = process.env.DSHVIZ_SESSIONS_ROOT || path.join(DSH_HOME, 'sessions')
const PROJ_CACHE = path.join(DSH_HOME, 'storages', 'session_projcache', 'sessions')
const { createSessionRegistry } = require('./lib/session-registry.cjs')
const registry = createSessionRegistry({ sessionsRoot: SESSIONS_ROOT, projCache: PROJ_CACHE })
const { listSessions, findById, logFileOf, resolveSession, pickSession, noteViewed, followInfo, childSessionsOf } = registry
const { createSessionStore, parseSessionCacheMax } = require('./lib/session-store.cjs')
const store = createSessionStore({ registry, sessionsRoot: SESSIONS_ROOT, port: PORT })
const { refresh, sessionCacheStats, sessionCacheLimit } = store
/* 显示选项：跟着插件走，不跟着浏览器——面板、壁纸、任意浏览器共用同一份 */
const PREFS_FILE = path.join(DSH_HOME, 'dsh-visualization-prefs.json')
const PAGE = path.join(__dirname, 'web', 'index.html')


/* ---------------- HTTP ---------------- */
/* 真实 http origin（桌面端是 dsh-app:// 协议，浏览器打不开） */
let ORIGIN = ''
function setOrigin(o) { ORIGIN = String(o || '').replace(/\/+$/, '') }

/* 响应体：会话状态 + 自动跟随标记 + 重放射影 */
/* ---------------- 子智能体（子会话） ----------------
   子会话的目录名是不带 session- 前缀的 uuid，第一条事件里带 parentSession。
   这里按 parentSession 找子会话，只折它自己（几百 KB 级，很轻），结果按 mtime+size 缓存。 */
const CHILD_CACHE = new Map()

function childStats(entry) {
  let st = null
  try { st = fs.statSync(entry.file) } catch (e) { return null }
  const key = st.mtimeMs + ':' + st.size
  const hit = CHILD_CACHE.get(entry.id)
  if (hit && hit.key === key) return hit.data

  let data = {
    id: entry.id, preset: entry.preset, depth: entry.depth,
    turn: null, step: 0, tools: 0, steps: 0, errs: 0,
    ctx: 0, tokIn: 0, tokOut: 0, state: '', model: '', provider: '', effort: '',
    last: 0, running: false,
  }
  try {
    const buf = fs.readFileSync(entry.file)
    const text = unzstdAll(buf).toString('utf8')
    const f = makeFolder()
    for (const line of text.split('\n')) {
      if (!line) continue
      let ev2 = null
      try { ev2 = JSON.parse(line) } catch (e) { continue }
      if (!ev2 || !ev2.type) continue
      f.push(ev2)
      /* 子会话自己的描述符：可能带着 agentModel / agentProvider（分队可以用别的模型） */
      if (ev2.type === 'subagent/descriptor') {
        const dd = ev2.data || {}
        if (dd.agentModel) data.agentModel = dd.agentModel
        if (dd.agentProvider) data.agentProvider = dd.agentProvider
        if (dd.agentReasoningEffort) data.agentEffort = dd.agentReasoningEffort
        if (dd.mode) data.mode = dd.mode
        if (dd.label) data.label = String(dd.label).slice(0, 40)
      }
      if (ev2.time && ev2.time > data.last) data.last = ev2.time
    }
    const S2 = f.result()
    data.turn = S2.turn
    data.tools = S2.toolCount || 0
    data.steps = (S2.sSteps || []).length
    data.skills = (S2.skills || []).length
    data.jobs = (S2.jobs || []).filter(function (j) { return j.state === 'RUN' }).length
    data.appr = S2.approvals || 0
    data.chg = (S2.changes || []).length
    data.errs = S2.errs || 0
    data.ctx = S2.ctxPct || 0
    data.tokIn = (S2.tok && S2.tok.in) || 0
    data.tokOut = (S2.tok && S2.tok.out) || 0
    data.step = S2.step || 0
    data.model = data.agentModel || S2.model || ''
    data.provider = data.agentProvider || S2.provider || ''
    data.effort = data.agentEffort || S2.effort || ''
    /* state 不在 result() 里，按 refresh() 同一套规则推：
       pending 工具 → TOOL；刚出过 assistant 文本 → STREAMING；否则 THINKING；回合结束 → IDLE */
    var pend = S2.pending ? S2.pending.size : 0
    data.state = !S2.turnOpen ? 'IDLE'
      : (pend ? 'TOOL'
        : ((Date.now() - (S2.lastAssistant || 0)) < 4000 ? 'STREAMING' : 'THINKING'))
    data.running = !!(S2.turnOpen || pend)
    data.pending = pend
    data.preset = S2.session.preset || data.preset
  } catch (e) { /* 读不了就只报 id */ }

  CHILD_CACHE.set(entry.id, { key, data })
  return data
}

const CHILDREN_TTL = 400
const CHILDREN_AT = new Map()

function childrenOf(parentId) {
  const now = Date.now()
  const hit = CHILDREN_AT.get(parentId)
  if (hit && now - hit.at < CHILDREN_TTL) return hit.data
  const data = childrenOfUncached(parentId)
  CHILDREN_AT.set(parentId, { at: now, data: data })
  return data
}

function childrenOfUncached(parentId) {
  return childSessionsOf(parentId).map(childStats).filter(Boolean)
}

function stateBody(c) {
  const body = c.state || { ok: false, error: c.error }
  /* 宿主解析出的会话身份（目录 id），页面用它统一 /calls /replay 的目标 */
  body.sessionKey = c.sessionId || ''
  body.autoFollow = !registry.current()
  try { body.follow = followInfo() } catch (e) { }
  /* 子智能体：派出去的分身（按 parentSession 关联，带缓存） */
  if (body.session && body.session.id) {
    try { body.children = childrenOf(body.session.id) } catch (e) { body.children = [] }
  }
  if (ORIGIN) body.origin = ORIGIN
  /* 只有重放目标会话才带重放信息；别的会话必须继续返回实时状态 */
  body.replay = store.replayInfo(c && c.sessionId)
  return body
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
function isLoopback(req) {
  const ip = (req.socket && (req.socket.remoteAddress || '')) || ''
  return LOOPBACK.has(ip)
}
let ALLOW_REMOTE = false
let sseClients = 0
function setPolicy(policy) {
  if (policy && typeof policy.allowRemote === 'boolean') ALLOW_REMOTE = policy.allowRemote
}


/* ---------------- 固定端口的"壁纸入口" ----------------
   DSH 的 Web 端口每次启动都会变，壁纸里写死端口就必然失效。
   这里在 127.0.0.1 上开一个固定端口（默认 8799，被占用就依次退），
   只转发到本进程的 handle()，所以壁纸永远访问同一个地址。 */
let HELPER = null

/* 通知实例：会话发现、偏好文件与日志路径由 fold.cjs 注入；模块不反向依赖 fold.cjs。
   /notify、/notify-test 与 startNotifier/notifyStats/notifierTick/readNotifyPrefs 的语义保持不变。 */
const notifier = createNotifier({
  sessionsRoot: SESSIONS_ROOT,
  prefsFile: PREFS_FILE,
  listSessions: listSessions,
  pickSession: pickSession,
  logFileOf: logFileOf,
})
function startNotifier() { return notifier.start() }
function notifyStats() { return notifier.stats() }
function notifierTick() { return notifier.tick() }
function readNotifyPrefs() { return notifier.readPrefs() }

function startHelper(preferredPort) {
  if (HELPER) return HELPER
  const http = require('node:http')
  const base = Number(preferredPort) || 8799
  let attempt = 0
  const tryListen = () => {
    if (attempt > 4) return null
    const port = base - attempt
    attempt++
    const srv = http.createServer((rq, rs) => {
      /* 把根路径映射成插件前缀，handle() 内部按 /dsh-visualization 路由 */
      rq.url = '/dsh-visualization' + (rq.url || '/')
      handle(rq, rs)
    })
    srv.on('error', () => { try { srv.close() } catch (e) { } tryListen() })
    srv.listen(port, '127.0.0.1', () => {
      HELPER = { port: port, server: srv }
      try { console.log('[dsh-visualization] wallpaper entry: http://127.0.0.1:' + port + '/') } catch (e) { }
    })
    return srv
  }
  tryListen()
  return HELPER
}

function helperPort() { return HELPER ? HELPER.port : 0 }

function handle(req, res) {
  if (!ALLOW_REMOTE && !isLoopback(req)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('DSH VISUALIZATION: 只允许本机访问（需要远程访问请在插件配置里打开 allowRemote）')
    return
  }
  const full = (req.url || '/').replace(/^\/dsh-visualization/, '') || '/'
  const url = full.split('?')[0]
  const q = new URLSearchParams(full.split('?')[1] || '')
  const json = (obj) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8')
    const ae = String(req.headers['accept-encoding'] || '')
    /* 状态里有几千条记录，gzip 能压到 1/5，值得做 */
    if (body.length > 2048 && /\bgzip\b/.test(ae)) {
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-encoding': 'gzip',
        vary: 'accept-encoding',
        'access-control-allow-origin': '*',
      })
      res.end(zlib.gzipSync(body))
      return
    }
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
    })
    res.end(body)
  }
  /* 救急：把浏览器里还开着的那一页 DOM 存回磁盘（instrument.html 被误覆盖时用） */
  if (req.method === 'POST' && url === '/savehtml') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      try {
        fs.writeFileSync(path.join(__dirname, 'instrument.recovered.html'), body, 'utf8')
        json({ ok: true, bytes: body.length })
      } catch (e) { res.writeHead(500); res.end(String(e.message)) }
    })
    return
  }

  /* 面板上报"我现在在看哪个会话" —— 壁纸/独立页面据此跟随 */
  if (url === '/focus') {
    const raw = String(q.get('session') || '').replace(/^session-/, '')
    /* 只收 uuid 形状，而且必须真的存在（页面 URL 里可能带的是工作区 id） */
    const exists = !!(raw && /^[0-9a-f][0-9a-f-]{7,}$/i.test(raw) && findById('session-' + raw))
    if (exists) {
      registry.setViewed('session-' + raw)
      json({ ok: true, viewed: registry.viewed().id })
    } else {
      json({ ok: false, viewed: registry.viewed().id, at: registry.viewed().at })
    }
    return
  }

  /* 显示选项的读写：GET 返回 JSON，POST 覆盖保存 */
  if (url === '/prefs') {
    if (req.method === 'POST') {
      let body = ''
      let tooBig = false
      req.on('data', (c) => {
        body += c
        if (body.length > 16384) { tooBig = true; req.destroy() }
      })
      req.on('end', () => {
        if (tooBig) return
        try {
          const o = JSON.parse(body)
          if (!o || typeof o !== 'object') throw new Error('not an object')
          fs.writeFileSync(PREFS_FILE, JSON.stringify(o), 'utf8')
          json({ ok: true })
        } catch (e) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'access-control-allow-origin': '*' })
          res.end('{"ok":false}')
        }
      })
      return
    }
    let saved = null
    try { saved = JSON.parse(fs.readFileSync(PREFS_FILE, 'utf8')) } catch (e) { saved = null }
    json(saved || {})
    return
  }

  /* 通知自检：立刻弹一条，方便确认系统通知是否可达 */
  if (url === '/notify-test') {
    const ok = notifier.toast('✓ dsh-visualization', '通知测试 · ' + new Date().toLocaleTimeString())
    json({ ok, ...notifyStats() })
    return
  }
  if (url === '/notify') {
    json(notifyStats())
    return
  }

  if (url === '/state') {
    const c = refresh(false, q.get('session') || null)
    json(stateBody(c))
    return
  }
  /* SSE：宿主这边一有变化就推，前端不必每 900ms 拉一次 */
  if (url === '/events') {
    if (sseClients >= 8) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('DSH VISUALIZATION: 同时打开的窗口太多了（上限 8）')
      return
    }
    sseClients++
    /* 一次状态推送有 300KB 上下（长会话更多），gzip 能压到 1/6；
       流式 gzip 每写一次 flush 一次，延迟不变 */
    const sseGz = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))
      ? zlib.createGzip({ level: 1 })
      : null
    const head = {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    }
    if (sseGz) { head['content-encoding'] = 'gzip'; head.vary = 'accept-encoding' }
    res.writeHead(200, head)
    if (sseGz) sseGz.pipe(res)
    const sseWrite = (s) => {
      try {
        if (sseGz) { sseGz.write(s); sseGz.flush() } else res.write(s)
      } catch (e) { }
    }
    sseWrite('retry: 2000\n\n')
    const sid = q.get('session') || null
    let last = ''
    let closed = false
    const tick = () => {
      if (closed) return
      try {
        const c = refresh(false, sid)
        const body = stateBody(c)
        /* 变化判据：文件版本 + 重放进度（仅重放目标）+ 运行状态 —— 没变就不发 */
        const replayIdx = store.replayIndexFor(c && c.sessionId)
        const key = String(c.key) + '|' + (replayIdx == null ? '' : replayIdx) + '|' +
          (body.state || '') + '|' + (body.turn || 0) + '|' + (body.step || 0)
        if (key === last) return
        last = key
        sseWrite('data: ' + JSON.stringify(body) + '\n\n')
      } catch (e) { /* 单次失败不影响连接 */ }
    }
    tick()
    const timer = setInterval(tick, 250)
    const ping = setInterval(() => {
      if (closed) return
      sseWrite(': ping\n\n')
    }, 15000)
    req.on('close', () => {
      closed = true
      sseClients = Math.max(0, sseClients - 1)
      clearInterval(timer); clearInterval(ping)
      try { if (sseGz) sseGz.end() } catch (e) { }
    })
    return
  }
  /* 某个工具的最近几次调用（含完整参数，按需拉，不进 /state 免得放大轮询） */
  if (url === '/calls') {
    const tool = q.get('tool') || ''
    const lim = Math.min(40, Number(q.get('limit') || 8))
    const wanted = q.get('session') || ''
    /* 显式会话只认它；找不到就返回空，绝不拿别的窗口的会话顶替 */
    const target = wanted ? resolveSession(wanted) : pickSession()
    let list = []
    if (target) {
      refresh(false, target.id)
      list = store.eventsFor(target.id)
    }
    const out = []
    for (let k = list.length - 1; k >= 0 && out.length < lim; k--) {
      const e = list[k]
      if (e.type !== 'tool/call' || !e.data || e.data.name !== tool) continue
      out.push({
        t: e.time, turn: e.data.turn, step: e.data.step,
        args: shortArgs(e.data.arguments, 240)
      })
    }
    json({ tool, calls: out })
    return
  }
  /* 重放：把选中会话的历史按虚拟时钟快进
     /replay?action=start|pause|resume|restart|stop&speed=50&session=<id>
     单实例控制与 busy 语义全部在 session-store 内。 */
  if (url === '/replay') {
    json(store.replayAction({
      action: q.get('action') || 'start',
      sessionId: q.get('session') || '',
      speed: q.get('speed'),
      mode: q.get('mode'),
      step: q.get('step'),
    }))
    return
  }
  /* 会话列表：跨工作区，最近写盘的在前 */
  if (url === '/sessions') {
    json({ sessions: listSessions(40), current: (refresh(false).state || {}).session || null, auto: !registry.current() })
    return
  }
  /* 切换会话：?session=<id 或空=自动跟最新>（全局跟随入口，保留给壁纸/旧客户端）
     不再顺带停止重放 —— 重放由 /replay 按会话控制，避免窗口之间互相打断 */
  if (url === '/select') {
    const id = q.get('session') || ''
    registry.setCurrent(id)
    const c = refresh(true)
    json({ ok: !!c.state, current: c.state ? c.state.session : null, auto: !registry.current(), error: c.error })
    return
  }
  if (url === '/' || url === '/index.html' || url === '/instrument.html') {
    fs.readFile(PAGE, (err, buf) => {
      if (err) { res.writeHead(500); res.end('instrument.html 读不到: ' + err.message); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(buf)
    })
    return
  }
  res.writeHead(404); res.end('not found')
}

module.exports = {
  startNotifier, notifyStats, notifierTick, readNotifyPrefs,
  handle, listSessions, pickSession, refresh, fold, makeFolder, childrenOf, followInfo, noteViewed, zstdFrames, unzstdAll,
  sessionCacheStats, sessionCacheLimit, parseSessionCacheMax,
  setOrigin, setPolicy, startHelper, helperPort, hasZstd: HAS_ZSTD,
}
