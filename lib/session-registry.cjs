/* 会话发现与自动跟随（从 fold.cjs 拆出）：
   - 扫描 ~/.dsh/sessions、识别日志版本、主/子会话身份与会话元数据；
   - 列表缓存、子会话发现；
   - CURRENT > VIEWED > AUTO > 最新会话 的跟随优先级与粘性逻辑。
   实例状态全部封装在 createSessionRegistry 内，模块不依赖 fold.cjs。
   时间参数可注入（默认与原实现一致），便于测试超时/粘性。 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { zstdFrames, zstdDecompress } = require('./zstd.cjs')

const DEFAULTS = {
  listTtl: 2000,              /* 会话列表缓存 2s */
  viewedTtl: 6 * 3600 * 1000, /* VIEWED 6 小时内有效 */
  liveMs: 12000,              /* 12 秒内有写入 = 正在活动 */
  idleMs: 45000,              /* 跟随目标安静 45 秒才让位 */
}

function createSessionRegistry(options) {
  const opts = options || {}
  const sessionsRoot = opts.sessionsRoot
  if (!sessionsRoot) throw new Error('createSessionRegistry: 需要 sessionsRoot')
  const projCache = opts.projCache || ''
  const listTtl = opts.listTtl === undefined ? DEFAULTS.listTtl : Number(opts.listTtl)
  const viewedTtl = opts.viewedTtl === undefined ? DEFAULTS.viewedTtl : Number(opts.viewedTtl)
  const liveMs = opts.liveMs === undefined ? DEFAULTS.liveMs : Number(opts.liveMs)
  const idleMs = opts.idleMs === undefined ? DEFAULTS.idleMs : Number(opts.idleMs)
  const now = opts.now || Date.now

  let currentId = null
  const viewed = { id: null, at: 0 }
  const auto = { id: null, liveAt: 0, since: 0 }
  let listCache = { at: 0, all: null }
  const metaCache = new Map()   /* id → { key, parent } / 'meta:'+id → { key, data } */

  /* ---------------- 找会话文件 ---------------- */
  function workspaceDir(cwd) {
    const enc = '--' + cwd.replace(/[:\\/]+/g, '-').replace(/^-+|-+$/g, '') + '--'
    const p = path.join(sessionsRoot, enc)
    if (fs.existsSync(p)) return p
    const base = path.basename(cwd).toLowerCase()
    let dirs = []
    try { dirs = fs.readdirSync(sessionsRoot) } catch (e) { return null }
    const hit = dirs.find((d) => d.toLowerCase().includes(base))
    return hit ? path.join(sessionsRoot, hit) : null
  }

  /* 会话日志文件名带版本号（session.v4.jsonl.zstd）。DSH 升版后不要直接失效，
     取目录里版本号最大的那个。 */
  function logFileOf(dirPath) {
    let best = null, bestV = -1
    try {
      const names = fs.readdirSync(dirPath)
      for (const nm of names) {
        const m = /^session\.v(\d+)\.jsonl\.zstd$/.exec(nm)
        if (!m) continue
        const v = Number(m[1])
        if (v > bestV) { bestV = v; best = nm }
      }
    } catch (e) { }
    return best ? path.join(dirPath, best) : path.join(dirPath, 'session.v4.jsonl.zstd')
  }

  function listSessions(limit) {
    const t = now()
    if (listCache.all && t - listCache.at < listTtl) {
      return limit ? listCache.all.slice(0, limit) : listCache.all.slice()
    }
    const all = listSessionsRaw(0)
    listCache = { at: t, all: all }
    return limit ? all.slice(0, limit) : all.slice()
  }

  function listSessionsRaw(limit) {
    const out = []
    let dirs = []
    try { dirs = fs.readdirSync(sessionsRoot) } catch (e) { return out }
    for (const ws of dirs) {
      let ids = []
      try { ids = fs.readdirSync(path.join(sessionsRoot, ws)) } catch (e) { continue }
      for (const id of ids) {
        if (!id.startsWith('session-')) continue
        const file = logFileOf(path.join(sessionsRoot, ws, id))
        let st
        try { st = fs.statSync(file) } catch (e) { continue }
        out.push({ id, ws, file, mtime: st.mtimeMs, bytes: st.size })
      }
    }
    out.sort((a, b) => b.mtime - a.mtime)
    const top = out.slice(0, limit || 40)
    /* 从投影缓存的前几百字节里抠出真实 cwd（比解码目录名靠谱） */
    for (const s of top) {
      s.cwd = ''
      try {
        const fd = fs.openSync(path.join(projCache, s.id + '.json'), 'r')
        const buf = Buffer.alloc(700)
        const n = fs.readSync(fd, buf, 0, 700, 0)
        fs.closeSync(fd)
        const m = buf.slice(0, n).toString('utf8').match(/"cwd":\s*"((?:[^"\\]|\\.)*)"/)
        if (m) s.cwd = JSON.parse('"' + m[1] + '"')
      } catch (e) { }
      s.short = s.id.replace('session-', '').slice(0, 8)
      if (!s.cwd) s.cwd = s.ws.replace(/^--|--$/g, '')
      delete s.file
    }
    return top
  }

  function findById(id) {
    const want = 'session-' + String(id).replace(/^session-/, '')
    let dirs = []
    try { dirs = fs.readdirSync(sessionsRoot) } catch (e) { return null }
    for (const ws of dirs) {
      const file = logFileOf(path.join(sessionsRoot, ws, want))
      try {
        const st = fs.statSync(file)
        return { id: want, ws, file, mtime: st.mtimeMs }
      } catch (e) { }
    }
    return null
  }

  /* 子会话的目录名不带 session- 前缀，findById 找不到它们；这里两种都试 */
  function locateAnySession(id) {
    const raw = String(id || '').replace(/^session-/, '')
    if (!raw) return null
    let dirs = []
    try { dirs = fs.readdirSync(sessionsRoot) } catch (e) { return null }
    for (const ws of dirs) {
      for (const cand of ['session-' + raw, raw]) {
        const file = logFileOf(path.join(sessionsRoot, ws, cand))
        try {
          const st = fs.statSync(file)
          return { id: raw, ws, file, mtime: st.mtimeMs, isChild: cand === raw }
        } catch (e) { /* 试下一个 */ }
      }
    }
    return null
  }

  /* 显式会话解析：主会话目录（session-*）和子会话目录（裸 uuid）都要认。
     返回带前缀的 id（主会话）或裸 id（子会话），与 fold.cjs 的缓存 key 一致。 */
  function resolveSession(id) {
    const raw = String(id || '').replace(/^session-/, '')
    if (!raw) return null
    const hit = locateAnySession(id)
    if (!hit) return null
    return {
      id: hit.isChild ? raw : 'session-' + raw,
      ws: hit.ws, file: hit.file, mtime: hit.mtime, isChild: !!hit.isChild
    }
  }

  function firstSessionEvent(file) {
    try {
      /* 只需要第一帧：读前 512KB 就够（一帧装不下时会退化成整文件） */
      let buf
      try {
        const fd = fs.openSync(file, 'r')
        const head = Buffer.alloc(Math.min(524288, fs.fstatSync(fd).size))
        fs.readSync(fd, head, 0, head.length, 0)
        fs.closeSync(fd)
        buf = head
      } catch (e) { buf = fs.readFileSync(file) }
      let frames = zstdFrames(buf)
      if (!frames.length) { buf = fs.readFileSync(file); frames = zstdFrames(buf) }
      if (!frames.length) return null
      const text = zstdDecompress(buf.slice(frames[0].start, frames[0].end)).toString('utf8')
      const first = text.split('\n')[0]
      return first ? JSON.parse(first) : null
    } catch (e) { return null }
  }

  /* 读一次首条事件，拿到 isChild / origin / depth（带缓存） */
  function sessionMeta(id) {
    const hit = locateAnySession(id)
    if (!hit || !hit.file) return null
    let st = null
    try { st = fs.statSync(hit.file) } catch (e) { return null }
    const key = st.mtimeMs + ':' + st.size
    const cached = metaCache.get('meta:' + id)
    if (cached && cached.key === key) return cached.data
    const ev = firstSessionEvent(hit.file)
    const sd = ev ? (ev.type === 'session' ? (ev.data || ev) : (ev.data || ev)) : null
    const data = {
      isChild: !!hit.isChild,
      origin: (sd && sd.origin) || '',
      depth: (sd && sd.delegationDepth) || 0,
      parent: (sd && sd.parentSession) || null,
    }
    metaCache.set('meta:' + id, { key, data })
    return data
  }

  function sessionParent(id) {
    const hit = locateAnySession(id)
    if (!hit || !hit.file) return null
    if (hit.isChild) return '(subagent)'   /* 目录名没有前缀 = 子会话 */

    /* 主会话也可能自己声明 parentSession（比如是某个会话的子智能体） */
    let st = null
    try { st = fs.statSync(hit.file) } catch (e) { return null }
    const key = st.mtimeMs + ':' + st.size
    const cached = metaCache.get(id)
    if (cached && cached.key === key) return cached.parent
    const ev = firstSessionEvent(hit.file)
    const sd = ev && (ev.type === 'session' ? (ev.data || ev) : (ev.data || ev))
    const parent = (sd && sd.parentSession) || null
    metaCache.set(id, { key, parent })
    return parent
  }

  function noteViewed(id) {
    const raw = String(id || '').replace(/^session-/, '')
    if (!/^[0-9a-f][0-9a-f-]{7,}$/i.test(raw)) return false
    const full = 'session-' + raw
    /* 只排除"真·子智能体"：目录名无前缀，或首条事件声明 origin=subagent / depth>0。
       注意不能只看 parentSession —— 分叉（fork）也可能带它，那是用户主动打开的会话。 */
    let meta = null
    try { meta = sessionMeta(full) } catch (e) { meta = null }
    if (meta && (meta.isChild || meta.origin === 'subagent' || (meta.depth || 0) > 0)) return false
    viewed.id = full
    viewed.at = now()
    return true
  }

  function activeIds(list) {
    const t = now()
    const live = list.filter((s) => t - s.mtime < liveMs)
    return { live, now: t }
  }

  function pickSession() {
    if (currentId) {
      const hit = findById(currentId)
      if (hit) { auto.id = null; return hit }
    }
    /* 0) 面板正在看某个会话 → 就跟着它（壁纸、独立浏览器页也一致） */
    if (viewed.id && (now() - viewed.at) < viewedTtl) {
      const v = findById(viewed.id)
      if (v) { auto.id = viewed.id; return v }
    }

    /* 插件跑在 harness 进程里，cwd 不是用户工作区 —— 跨工作区按最近写盘排序 */
    const list = listSessions(0)
    if (!list.length) return null
    const { live, now: t } = activeIds(list)

    /* 1) 已有跟随目标：它还在活动，或者安静得不够久 → 咬住不放 */
    if (auto.id) {
      const cur = list.find((s) => s.id === auto.id)
      if (cur) {
        const quietFor = t - cur.mtime
        const iAmLive = quietFor < liveMs
        if (iAmLive) auto.liveAt = cur.mtime
        /* 多个会话同时活动时绝不跳；只有一个活动且我已安静太久才让位 */
        if (iAmLive || quietFor < idleMs) {
          if (live.length > 1 && iAmLive) return findById(cur.id) || cur
          if (iAmLive) return findById(cur.id) || cur
          if (live.length >= 1) return findById(cur.id) || cur
          return findById(cur.id) || cur
        }
      }
      auto.id = null
    }

    /* 2) 没目标：挑一个。多会话并发时挑"最新开始活动的那一批里最早的那个"，
          这样拿到手之后就不会因为另一个更活跃而立刻换人。 */
    let pick = list[0]
    if (live.length > 1) {
      const byStart = live.slice().sort((a, b) => a.mtime - b.mtime)
      pick = byStart[0]
    }
    const hit = findById(pick.id)
    if (!hit) return null
    auto.id = pick.id
    auto.liveAt = pick.mtime
    auto.since = t
    return hit
  }

  /* 给状态页看：当前有几个会话在同时活动 */
  function followInfo() {
    const list = listSessions(0)
    const { live } = activeIds(list)
    return {
      auto: !currentId,
      viewed: viewed.id && (now() - viewed.at) < viewedTtl ? viewed.id : null,
      live: live.length,
      locked: !currentId && live.length > 1,
      following: auto.id || (currentId || null),
      liveOnes: live.slice(0, 6).map((s) => ({ id: s.id, ws: s.ws, mtime: s.mtime })),
    }
  }

  function childSessionsOf(parentId) {
    if (!parentId) return []
    const out = []
    let dirs = []
    try { dirs = fs.readdirSync(sessionsRoot) } catch (e) { return out }
    for (const ws of dirs) {
      const wsd = path.join(sessionsRoot, ws)
      let ids = []
      try { ids = fs.readdirSync(wsd) } catch (e) { continue }
      for (const id of ids) {
        if (id.startsWith('session-')) continue          /* 主会话 */
        if (out.length >= 24) break
        const dir = path.join(wsd, id)
        let file = null
        try { file = logFileOf(dir) } catch (e) { continue }
        if (!file) continue
        const ev = firstSessionEvent(file)
        if (!ev) continue
        const sd = ev.type === 'session' ? (ev.data || ev) : (ev.data || ev)
        if (sd.parentSession !== parentId) continue
        out.push({ id: sd.id || id, file, depth: sd.delegationDepth || 1, preset: sd.agentPreset || '', createdAt: sd.createdAt || 0 })
      }
    }
    return out
  }

  /* 全局固定会话（/select 的 CURRENT）：空 = 自动 */
  function setCurrent(id) {
    if (!id) { currentId = null; return null }
    currentId = 'session-' + String(id).replace(/^session-/, '')
    return currentId
  }

  function current() { return currentId }

  /* /focus 用：显式记录"用户正在看哪个会话" */
  function setViewed(id) {
    if (!id) return false
    viewed.id = String(id)
    viewed.at = now()
    return true
  }

  function viewedInfo() { return { id: viewed.id, at: viewed.at } }

  function state() {
    return {
      current: currentId,
      viewed: { id: viewed.id, at: viewed.at },
      auto: { id: auto.id, liveAt: auto.liveAt, since: auto.since },
      liveMs, idleMs, viewedTtl, listTtl,
    }
  }

  return {
    workspaceDir, logFileOf, listSessions, findById, locateAnySession, resolveSession,
    firstSessionEvent, sessionMeta, sessionParent, noteViewed, pickSession, followInfo,
    childSessionsOf, setCurrent, current, setViewed, viewed: viewedInfo, state,
  }
}

module.exports = { createSessionRegistry }
