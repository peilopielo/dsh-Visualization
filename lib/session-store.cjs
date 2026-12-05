/* 会话缓存与重放（从 fold.cjs 拆出）：
   - 按会话缓存 + LRU 淘汰
   - 增量日志读取 / 前缀校验 / 原子提交
   - 增量事件折叠与 /state 形状生成
   - 单实例重放状态、虚拟时钟与操作控制
   通过注入 session-registry 实例复用会话发现；复用 lib/zstd.cjs 与 lib/event-fold.cjs。
   不依赖 fold.cjs。 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { HAS_ZSTD, zstdFrames, zstdDecompress } = require('./zstd.cjs')
const { makeFolder, fold, concurrency } = require('./event-fold.cjs')

const DEFAULT_SESSION_CACHE_MAX = 8

/* 非法配置（非数字、小数、0/负数、Infinity、空串）一律回落到默认值 */
function parseSessionCacheMax(raw) {
  if (raw === undefined || raw === null) return DEFAULT_SESSION_CACHE_MAX
  const txt = String(raw).trim()
  if (!txt) return DEFAULT_SESSION_CACHE_MAX
  const n = Number(txt)
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) return DEFAULT_SESSION_CACHE_MAX
  return n
}

function createSessionStore(options) {
  const opts = options || {}
  const registry = opts.registry
  const sessionsRoot = opts.sessionsRoot
  if (!registry || typeof registry.resolveSession !== 'function' || typeof registry.pickSession !== 'function') {
    throw new Error('createSessionStore: 需要 registry（resolveSession / pickSession）')
  }
  const port = opts.port || 0
  const now = opts.now || Date.now
  const env = opts.env || process.env
  const cacheMax = opts.cacheMax !== undefined
    ? parseSessionCacheMax(opts.cacheMax)
    : parseSessionCacheMax(env.DSHVIZ_SESSION_CACHE_MAX)

  const SESSIONS = new Map()
  /* 单调递增的访问序号：同一毫秒内的访问也能排出确定的 LRU 顺序 */
  let SESSION_TICK = 0

  /* REPLAY：把会话自己的历史按虚拟时钟快进播放
     t0/t1 = 首末事件时间；elapsed = 已播放的真实毫秒；vtime = t0 + elapsed*speed
     重放结果单独放在 entry.replay，绝不覆盖实时缓存。 */
  let REPLAY = null

  function replayAdvance() {
    if (!REPLAY) return
    const nowMs = now()
    const dt = nowMs - REPLAY.lastTick
    REPLAY.lastTick = nowMs
    if (!REPLAY.playing) return
    if (REPLAY.mode === 'seq') {
      /* 事件序列：每 stepMs 走一条事件，事件之间的真实间隔一律不保留 */
      REPLAY.elapsed += dt
      const k = Math.floor(REPLAY.elapsed / REPLAY.stepMs)
      if (k > 0) {
        REPLAY.elapsed -= k * REPLAY.stepMs
        REPLAY.idx = Math.min(REPLAY.total - 1, REPLAY.idx + k)
        if (REPLAY.idx >= REPLAY.total - 1) REPLAY.playing = false
      }
    } else {
      REPLAY.elapsed += dt * REPLAY.speed
    }
  }

  function replayVTime() {
    if (!REPLAY) return 0
    if (REPLAY.mode === 'seq') return REPLAY.vtime || REPLAY.t0
    const v = REPLAY.t0 + REPLAY.elapsed
    if (v >= REPLAY.t1) {
      REPLAY.playing = false
      REPLAY.elapsed = REPLAY.t1 - REPLAY.t0
      return REPLAY.t1
    }
    return v
  }

  /* 给 /replay 的响应体用：单实例重放的状态快照（busy / stop 时也能告诉调用方现状） */
  function replaySnapshot() {
    if (!REPLAY) return { on: false }
    const vt = replayVTime()
    return {
      on: true, sid: REPLAY.sid, mode: REPLAY.mode, playing: REPLAY.playing,
      speed: REPLAY.speed, stepMs: REPLAY.stepMs, idx: REPLAY.idx, total: REPLAY.total,
      t0: REPLAY.t0, t1: REPLAY.t1, vtime: vt,
      pct: REPLAY.mode === 'seq'
        ? (REPLAY.total > 1 ? REPLAY.idx / (REPLAY.total - 1) : 0)
        : (REPLAY.t1 > REPLAY.t0 ? (vt - REPLAY.t0) / (REPLAY.t1 - REPLAY.t0) : 0),
      done: REPLAY.mode === 'seq' ? REPLAY.idx >= REPLAY.total - 1 : vt >= REPLAY.t1,
    }
  }

  /* 给 stateBody 用：只有重放目标会话才带重放信息；字段与原 stateBody 一致 */
  function replayInfo(sessionId) {
    if (!REPLAY || !sessionId || REPLAY.sid !== sessionId) return { on: false }
    const vt = replayVTime()
    return {
      on: true, mode: REPLAY.mode, playing: REPLAY.playing, speed: REPLAY.speed,
      stepMs: REPLAY.stepMs, idx: REPLAY.idx, total: REPLAY.total,
      t0: REPLAY.t0, t1: REPLAY.t1, vtime: vt,
      pct: REPLAY.mode === 'seq'
        ? (REPLAY.total > 1 ? REPLAY.idx / (REPLAY.total - 1) : 0)
        : (REPLAY.t1 > REPLAY.t0 ? (vt - REPLAY.t0) / (REPLAY.t1 - REPLAY.t0) : 0),
      done: REPLAY.mode === 'seq' ? REPLAY.idx >= REPLAY.total - 1 : vt >= REPLAY.t1,
    }
  }

  /* SSE 变化判据用：只有重放目标会话才返回 idx，其他会话返回 null */
  function replayIndexFor(sessionId) {
    return (REPLAY && sessionId && REPLAY.sid === sessionId) ? REPLAY.idx : null
  }

  function newSessionEntry(id) {
    return {
      id: id,
      cache: { key: '', at: 0, state: null, error: null },       /* 实时状态 */
      events: { key: '', list: [], file: '', frames: 0, off: 0, sig: '' }, /* 解帧结果 + 前缀指纹 */
      folder: null,                                              /* 增量折叠器 */
      folded: 0,                                                 /* 已 push 进 folder 的事件数 */
      replay: null,                                              /* 重放结果（与实时分开） */
      lastUsed: 0,
    }
  }

  function sessionEntry(id) {
    let e = SESSIONS.get(id)
    if (!e) { e = newSessionEntry(id); SESSIONS.set(id, e) }
    e.lastUsed = ++SESSION_TICK
    return e
  }

  /* 淘汰最久未用的会话；本次正在用的 keepId 不淘汰 */
  function evictSessions(keepId) {
    if (SESSIONS.size <= cacheMax) return
    const victims = Array.from(SESSIONS.values())
      .filter(function (e) { return e.id !== keepId })
      .sort(function (a, b) { return a.lastUsed - b.lastUsed })
    while (SESSIONS.size > cacheMax && victims.length) {
      SESSIONS.delete(victims.shift().id)
    }
  }

  /* 测试/诊断用：每个会话缓存里有多少东西（不暴露内容） */
  function sessionCacheStats() {
    return Array.from(SESSIONS.values()).map(function (e) {
      return {
        id: e.id, lastUsed: e.lastUsed,
        events: e.events.list.length, frames: e.events.frames, folded: e.folded,
        off: e.events.off, sig: e.events.sig,
        hasState: !!e.cache.state, hasReplay: !!e.replay,
      }
    })
  }

  /* 当前生效的缓存容量（非法配置已回落默认值） */
  function sessionCacheLimit() { return cacheMax }

  /* 前缀指纹：区分「日志追加」与「日志被整份重写」。
     只凭帧数判断会漏掉重写后帧数不变的情况，这里对已消费的字节做校验。 */
  function hashPrefix(buf, n) {
    return crypto.createHash('sha1').update(buf.subarray(0, n)).digest('hex')
  }

  /* 读日志 + 增量解帧；结果按会话记在 entry.events。
     返回 { events, readFrom }：-1 = 命中缓存没读盘；0 = 整份重读；>0 = 只追加了后半段。
     原子提交：新事件先解到临时数组，校验全部通过后才写 entry.events；
     失败时旧列表 / 帧数 / 偏移 / 指纹一律不动。追加提交只 push 新事件，不复制历史。 */
  function loadSessionEvents(entry, s, st, key) {
    const E = entry.events
    if (E.key === key) return { events: E.list, readFrom: -1 }
    /* 日志是多帧追加的：只解「上次之后新追加的帧」，不必每次啃完 14MB。
       但必须先确认已消费的前缀没被改写：帧数一样也可能是整份重写。 */
    const buf = fs.readFileSync(s.file)
    const frames = zstdFrames(buf)
    const heads = frames.length ? frames.map(function (f) { return f.start }) : [0]
    const prevOff = Number(E.off) || 0
    const sameFile = E.file === s.file
    let canAppend = false
    if (sameFile && E.frames > 0 && prevOff > 0 && E.sig && buf.length >= prevOff && heads.length >= E.frames) {
      canAppend = hashPrefix(buf, prevOff) === E.sig
    }
    const from = canAppend ? E.frames : 0
    const readFrom = from
    const keep = canAppend ? E.list.length : 0
    const fresh = []                 /* 本次新解出的事件：校验前不碰 E.list */
    const chunks = []
    let used = 0, parseFails = 0
    for (let i = from; i < heads.length; i++) {
      const stop = frames.length ? frames[i].end : buf.length
      const seg = buf.slice(heads[i], stop)
      try {
        chunks.push(zstdDecompress(seg))
        used++
      } catch (e) {
        break   /* 尾帧还没写完：停在这里，下次从这一帧继续 */
      }
    }
    const text = chunks.length ? Buffer.concat(chunks).toString('utf8') : ''
    for (const line of text.split('\n')) {
      if (!line) continue
      try { fresh.push(JSON.parse(line)) } catch (e) { parseFails++ }
    }
    let events = fresh
    let wholeRead = false
    /* 帧是按魔数切出来的，理论上可能切错。发现解析失败就整包再解一次，
       取数量多的那一份 —— 宁可慢一次，也不静默丢事件。 */
    if (parseFails > 0) {
      try {
        const whole = zstdDecompress(buf).toString('utf8')
        const alt = []
        for (const line of whole.split('\n')) {
          if (!line) continue
          try { alt.push(JSON.parse(line)) } catch (e) { }
        }
        if (alt.length > keep + fresh.length) { events = alt; wholeRead = true }
      } catch (e) { }
    }

    /* 先校验，再提交：空日志 / 写到一半的日志不能被标记成有效缓存 */
    const count = wholeRead ? events.length : (keep + fresh.length)
    if (count < 5 && st.size > 50000) throw new Error('会话日志正在写入（读到 ' + count + ' 条），稍后重试')
    if (count === 0) throw new Error('会话日志还是空的')

    if (wholeRead) {
      /* 整包兜底后帧边界不可信：保留旧 key，下次强制整份重读 */
      entry.events = { key: E.key, list: events, file: s.file, frames: 0, off: 0, sig: '' }
    } else if (canAppend) {
      /* 校验已通过，才把新事件并入旧列表（只 push 新事件，不复制完整历史） */
      for (let i = 0; i < fresh.length; i++) E.list.push(fresh[i])
      const off = used > 0 && frames.length ? frames[from + used - 1].end : prevOff
      const sig = used > 0 ? hashPrefix(buf, off) : E.sig
      entry.events = { key: key, list: E.list, file: s.file, frames: from + used, off: off, sig: sig }
    } else {
      const off = used > 0 && frames.length ? frames[from + used - 1].end : prevOff
      const sig = used > 0 ? hashPrefix(buf, off) : ''
      entry.events = { key: key, list: fresh, file: s.file, frames: used, off: off, sig: sig }
    }
    /* 整份重读（重写 / 截断 / 重放期间被重写）→ 实时折叠器必须失效 */
    if (readFrom === 0) { entry.folder = null; entry.folded = 0 }
    return { events: entry.events.list, readFrom: wholeRead ? 0 : readFrom }
  }

  /* 收尾：压成 /state 的形状，写进对应槽位（实时 entry.cache / 重放 entry.replay） */
  function finishState(slot, S, s, st, count, isReplay, key) {
    /* 压包体：页面只用得到这几个字段（args 走 /calls 按需拉） */
    if (S.tools) {
      S.tools = S.tools.map(function (x) {
        return { name: x.name, t: x.t, ms: x.ms, ok: x.ok, turn: x.turn, step: x.step }
      })
    }
    S.ok = true
    S.bridge = { port: port, polledAt: now(), file: path.basename(path.dirname(s.file)), bytes: st.size, events: count }
    S.running = S.turnOpen || S.pending.size > 0
    S.state = !S.turnOpen ? 'IDLE' : (S.pending.size ? 'TOOL'
      : ((now() - S.lastAssistant) < 4000 && !isReplay ? 'STREAMING' : 'THINKING'))
    S.tps = (S.lastAssistant && S.prevAssistant && S.lastAssistant > S.prevAssistant)
      ? Math.round(S.lastOut / Math.max(0.4, (S.lastAssistant - S.prevAssistant) / 1000)) : 0
    S.ctxPct = S.ctxWin ? Math.min(1, S.ctxUsed / S.ctxWin) : 0
    S.conc = concurrency(S.tools, 120000)
    S.pendingIds = [...S.pending]
    delete S.pending
    slot.key = key
    slot.at = now()
    slot.state = S
    slot.error = null
    slot.sessionId = s.id            /* 供 stateBody / SSE 判断这是哪个会话的槽位 */
    return slot
  }

  /* 清掉当前重放会话的重放缓存；实时缓存原样保留 */
  function clearReplaySlot() {
    if (!REPLAY || !REPLAY.sid) return
    const e = SESSIONS.get(REPLAY.sid)
    if (e) e.replay = null
  }

  /* 读某个会话的事件列表（重放启动/工具详情用）；失败只返回错误，不影响别的会话 */
  function ensureSessionEvents(sessionId) {
    const s = sessionId ? registry.resolveSession(sessionId) : registry.pickSession()
    if (!s) return { id: sessionId || null, events: [], error: '会话不存在：' + String(sessionId || '') }
    if (!HAS_ZSTD) return { id: s.id, events: [], error: '这个运行环境不支持 zstd 解压（需要 Node ≥ 22.15）' }
    const entry = sessionEntry(s.id)
    evictSessions(s.id)
    try {
      const st = fs.statSync(s.file)
      const key = s.id + ':' + st.size + ':' + st.mtimeMs
      const loaded = loadSessionEvents(entry, s, st, key)
      return { id: s.id, events: loaded.events, error: null }
    } catch (e) {
      return { id: s.id, events: [], error: String(e.message || e) }
    }
  }

  function refresh(force, sessionId) {
    /* 显式指定会话时只认它：找不到就报错，绝不回落到别的会话（窗口隔离的关键） */
    let s = null
    if (sessionId) {
      s = registry.resolveSession(sessionId)
      if (!s) return { key: '', at: now(), state: null, error: '会话不存在：' + String(sessionId) }
    } else {
      s = registry.pickSession()
    }
    if (!s) {
      let why
      try {
        if (!fs.existsSync(sessionsRoot)) why = '还没找到 DSH 会话目录（' + sessionsRoot + '），确认 DSH_HOME 是否正确'
        else if (!fs.readdirSync(sessionsRoot).length) why = '会话目录是空的 —— 先在这个 profile 里跑一轮对话'
        else why = '这些会话里还没有可读的日志 —— 先跑一轮对话'
      } catch (e) { why = String(e.message || e) }
      return { key: '', at: now(), state: null, error: why }
    }
    if (!HAS_ZSTD) {
      return {
        key: '', at: now(), state: null,
        error: '这个运行环境不支持 zstd 解压（需要 Node ≥ 22.15），DSH VISUALIZATION 读不了会话日志。Node 版本：' +
          process.version,
      }
    }

    const entry = sessionEntry(s.id)
    evictSessions(s.id)

    /* 重放只作用于 REPLAY.sid 这个会话；别的会话照常返回实时状态 */
    const isReplayTarget = !!(REPLAY && REPLAY.sid === s.id)

    let st
    try { st = fs.statSync(s.file) } catch (e) {
      const slot = isReplayTarget
        ? (entry.replay = entry.replay || { key: '', at: 0, state: null, error: null })
        : entry.cache
      slot.at = now()
      slot.error = String(e.message || e)
      slot.sessionId = s.id
      return slot
    }
    const key = s.id + ':' + st.size + ':' + st.mtimeMs

    /* 重放：单独算、单独存，不碰实时 cache / folder，也不影响别的会话 */
    if (isReplayTarget) {
      entry.replay = entry.replay || { key: '', at: 0, state: null, error: null }
      try {
        const loaded = loadSessionEvents(entry, s, st, key)
        const events = loaded.events
        let use = events
        replayAdvance()
        if (REPLAY.mode === 'seq') {
          use = events.slice(0, REPLAY.idx + 1)
          let vt = REPLAY.t0
          for (let k = use.length - 1; k >= 0; k--) {
            if (typeof use[k].time === 'number') { vt = use[k].time; break }
          }
          REPLAY.vtime = vt
        } else {
          const vtime = replayVTime()
          use = events.filter(function (e) { return typeof e.time !== 'number' || e.time <= vtime })
        }
        const S = fold(use)                       /* 重放喂的是切片，只能整体折 */
        return finishState(entry.replay, S, s, st, use.length, true, key)
      } catch (e) {
        entry.replay.key = key
        entry.replay.at = now()
        entry.replay.error = String(e.message || e)
        entry.replay.sessionId = s.id
        return entry.replay
      }
    }

    if (!force && key === entry.cache.key) return entry.cache
    try {
      const loaded = loadSessionEvents(entry, s, st, key)
      const events = loaded.events
      /* 增量折叠：同一份日志追加时接着 push；整份重读或日志缩短就重建 */
      if (!entry.folder || entry.folded > events.length || loaded.readFrom === 0) {
        entry.folder = makeFolder()
        entry.folded = 0
      }
      for (let i = entry.folded; i < events.length; i++) entry.folder.push(events[i])
      entry.folded = events.length
      const S = entry.folder.result()
      return finishState(entry.cache, S, s, st, events.length, false, key)
    } catch (e) {
      entry.cache = {
        key: key, at: now(), state: entry.cache.state,
        error: String(e.message || e), sessionId: s.id
      }
      return entry.cache
    }
  }

  /* 当前会话的事件列表（/calls 用）；不存在返回空数组 */
  function eventsFor(sessionId) {
    const e = SESSIONS.get(sessionId)
    return e ? e.events.list : []
  }

  /* 重放操作：完整复刻原 /replay 路由的语义与响应结构 */
  function replayAction(params) {
    const p = params || {}
    const act = p.action || 'start'
    const rawSid = p.sessionId || ''
    let targetSid = null
    if (rawSid) {
      const hit = registry.resolveSession(rawSid)
      if (!hit) return { ok: false, error: '会话不存在：' + rawSid, replay: replaySnapshot() }
      targetSid = hit.id
    } else if (REPLAY) {
      targetSid = REPLAY.sid
    } else {
      const cur = registry.pickSession()
      targetSid = cur ? cur.id : null
    }
    if (!targetSid) return { ok: false, error: '没有可用会话', replay: replaySnapshot() }

    /* 其他会话正在重放：不 start / pause / resume / stop 它 */
    if (REPLAY && REPLAY.sid !== targetSid) {
      return { ok: false, busy: true, error: '另一个会话正在重放（单实例）', replay: replaySnapshot() }
    }

    if (act === 'stop') {
      if (!REPLAY) return { ok: true, replay: { on: false } }
      clearReplaySlot()
      REPLAY = null
      return { ok: true, replay: { on: false } }
    }

    if (!REPLAY || act === 'start' || act === 'restart') {
      const info = ensureSessionEvents(targetSid)
      const list = info.events || []
      if (!list.length) {
        return { ok: false, error: info.error || '这个会话没有事件可重放', replay: replaySnapshot() }
      }
      const timed = list.filter((e) => typeof e.time === 'number')
      const t0 = timed.length ? timed[0].time : now()
      const t1 = timed.length ? timed[timed.length - 1].time : t0
      const speed = Math.max(1, Math.min(2000, Number(p.speed || (REPLAY ? REPLAY.speed : 50)) || 50))
      const mode = p.mode || (REPLAY ? REPLAY.mode : 'seq')
      const stepMs = Math.max(16, Math.min(3000, Number(p.step || (REPLAY ? REPLAY.stepMs : 110)) || 110))
      REPLAY = {
        sid: targetSid, mode, t0, t1, speed, stepMs, total: list.length, idx: 0,
        playing: true, elapsed: 0, lastTick: now(), vtime: t0
      }
    } else {
      if (act === 'pause' && REPLAY.playing) { replayAdvance(); REPLAY.playing = false }
      if (act === 'resume' && !REPLAY.playing) { REPLAY.playing = true; REPLAY.lastTick = now() }
      const sp = Number(p.speed || 0)
      if (sp) REPLAY.speed = Math.max(1, Math.min(2000, sp))
      const st = Number(p.step || 0)
      if (st) REPLAY.stepMs = Math.max(16, Math.min(3000, st))
    }
    const c = refresh(true, targetSid)
    return { ok: !!c.state, session: targetSid, replay: replaySnapshot() }
  }

  function state() {
    return { sessions: sessionCacheStats(), replay: replaySnapshot(), cacheMax: cacheMax }
  }

  return {
    refresh, ensureSessionEvents, eventsFor, replayAction,
    replaySnapshot, replayInfo, replayIndexFor,
    sessionCacheStats, sessionCacheLimit, state,
  }
}

module.exports = { createSessionStore, parseSessionCacheMax }
