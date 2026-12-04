/* 宿主侧按会话隔离缓存的回归测试：node --test test/session-isolation.test.cjs
 *
 * 用临时目录造多个假会话（多帧 zstd 日志），验证：
 * - A/B 交替读取不串台；
 * - A 追加事件不影响 B 的缓存与统计；
 * - 单个会话日志读坏只影响它自己，修好后能恢复；
 * - 缓存超过上限按 LRU 淘汰，重看时从日志重新折叠；
 * - 历史日志被重写（帧数变少）时整份重折，不会接着旧折叠器算；
 * - 重放结果单独存放，开始/停止都不污染实时缓存。
 *
 * 容量上限在本文件里用 DSHVIZ_SESSION_CACHE_MAX=2 固定，便于确定性验证淘汰。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const crypto = require('node:crypto')
const { Writable } = require('node:stream')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-iso-'))
const SESSIONS_ROOT = path.join(ROOT, 'sessions')
const WS = path.join(SESSIONS_ROOT, '--iso--')
fs.mkdirSync(WS, { recursive: true })

process.env.DSHVIZ_SESSIONS_ROOT = SESSIONS_ROOT
process.env.DSH_HOME = path.join(ROOT, 'home')
process.env.DSHVIZ_SESSION_CACHE_MAX = '2'

const core = require('../fold.cjs')

const A = 'session-aaaaaaaa-0000-0000-0000-000000000001'
const B = 'session-bbbbbbbb-0000-0000-0000-000000000002'
const C = 'session-cccccccc-0000-0000-0000-000000000003'
const D = 'session-dddddddd-0000-0000-0000-000000000004'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function ev(type, time, data) {
  return data === undefined ? { type, time } : { type, time, data }
}
function frameOf(events) {
  return zlib.zstdCompressSync(Buffer.from(events.map(function (e) { return JSON.stringify(e) }).join('\n') + '\n', 'utf8'))
}
function dirOf(id) { return path.join(WS, id) }
function fileOf(id) { return path.join(dirOf(id), 'session.v4.jsonl.zstd') }
function writeSession(id, events) {
  fs.mkdirSync(dirOf(id), { recursive: true })
  fs.writeFileSync(fileOf(id), frameOf(events))
}
function appendSession(id, events) {
  fs.appendFileSync(fileOf(id), frameOf(events))
  const now = new Date(Date.now() + 1000)
  fs.utimesSync(fileOf(id), now, now)
}
function baseEvents(id, toolName) {
  const t = Date.now() - 120000
  const callId = 'call-' + id.slice(-4)
  return [
    ev('session', t, { id: id, cwd: 'D:\\iso', agentPreset: 'standard', delegationDepth: 0 }),
    ev('session/title', t + 1, { title: 'ISO ' + id.slice(-4) }),
    ev('turn/start', t + 10, { turn: 1 }),
    ev('step/start', t + 20, { turn: 1, step: 1 }),
    ev('tool/call', t + 30, { name: toolName, callId: callId, arguments: '{"x":1}', turn: 1, step: 1 }),
    ev('tool/result', t + 40, {
      name: toolName, message: { source: { callId: callId }, isError: false }, turn: 1, step: 1
    }),
    ev('turn/end', t + 50, { turn: 1, reason: 'done' }),
  ]
}

/* 固定 6 条事件、单帧的日志：用来验证「帧数不变但内容被重写」 */
function simpleLog(id, turn, toolName) {
  const t = Date.now() - 30000
  const callId = 'call-' + toolName + '-' + turn
  return [
    ev('session', t, { id: id, cwd: 'D:\\iso', agentPreset: 'standard', delegationDepth: 0 }),
    ev('turn/start', t + 1, { turn: turn }),
    ev('step/start', t + 2, { turn: turn, step: 1 }),
    ev('tool/call', t + 3, { name: toolName, callId: callId, arguments: '{}', turn: turn, step: 1 }),
    ev('tool/result', t + 4, {
      name: toolName, message: { source: { callId: callId }, isError: false }, turn: turn, step: 1
    }),
    ev('turn/end', t + 5, { turn: turn, reason: 'done' }),
  ]
}

/* 假的 req/res：直接驱动 handle()，用来测 /select 与 /replay */
function callHandle(url) {
  return new Promise(function (resolve, reject) {
    const req = {
      url: url,
      method: 'GET',
      headers: {},
      socket: { remoteAddress: '127.0.0.1' },
      on: function () { },
    }
    let body = ''
    let status = 200
    const res = {
      writeHead: function (code) { status = code },
      write: function (chunk) { if (chunk) body += chunk },
      end: function (chunk) {
        if (chunk) body += chunk
        try { resolve({ status: status, body: JSON.parse(body) }) } catch (e) { resolve({ status: status, body: body }) }
      },
    }
    try { core.handle(req, res) } catch (e) { reject(e) }
  })
}

test.after(function () {
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch (e) { }
})

/* 进程内驱动 handle() 的 SSE 流：不建真实网络连接，可验证 identity 与 gzip 两种编码。
   Host 测试必须离线可跑；真实 HTTP 集成放在 test/http.test.cjs。 */
function firstSseInProcess(urlPath, useGzip) {
  return new Promise(function (resolve, reject) {
    let settled = false
    let text = ''
    let closeHandler = null
    let gunzip = null

    function finish(err, value) {
      if (settled) return
      settled = true
      /* 首帧可能在 handle() 同步返回前就写出；延后一拍，等它注册好 close 回调、清掉定时器 */
      setImmediate(function () {
        clearTimeout(timer)
        try { if (gunzip) gunzip.destroy() } catch (e) { }
        try { if (closeHandler) closeHandler() } catch (e) { }
        try { res.destroy() } catch (e) { }
        if (err) reject(err); else resolve(value)
      })
    }

    function parse(s) {
      text += s
      const m = /(?:^|\n)data: ([^\n]*)\n\n/.exec(text)
      if (!m) return
      try { finish(null, JSON.parse(m[1])) } catch (e) { finish(e) }
    }

    const sink = new Writable({
      write: function (chunk, enc, cb) {
        const b = Buffer.from(chunk)
        if (gunzip) gunzip.write(b)
        else parse(b.toString('utf8'))
        cb()
      }
    })
    const res = Object.assign(sink, {
      writeHead: function (code, headers) { res.statusCode = code; res.headers = headers }
    })
    if (useGzip) {
      gunzip = zlib.createGunzip()
      gunzip.on('data', function (d) { parse(d.toString('utf8')) })
      gunzip.on('error', function (e) { finish(e) })
    }
    const req = {
      url: urlPath,
      method: 'GET',
      headers: { 'accept-encoding': useGzip ? 'gzip' : 'identity' },
      socket: { remoteAddress: '127.0.0.1' },
      on: function (ev, fn) { if (ev === 'close') closeHandler = fn }
    }
    const timer = setTimeout(function () {
      finish(new Error('进程内 SSE 首帧超时：' + urlPath))
    }, 3000)
    if (timer.unref) timer.unref()

    try { core.handle(req, res) } catch (e) { finish(e) }
  })
}

test('A/B 交替读取：状态与统计互不串台', function () {
  writeSession(A, baseEvents(A, 'read'))
  writeSession(B, baseEvents(B, 'write'))

  const a1 = core.refresh(true, A)
  const b1 = core.refresh(true, B)
  const a2 = core.refresh(true, A)

  assert.strictEqual(a1.state.session.id, A)
  assert.strictEqual(b1.state.session.id, B)
  assert.strictEqual(a1.state.toolCount, 1)
  assert.strictEqual(b1.state.toolCount, 1)
  assert.strictEqual(a1.state.toolStats[0].name, 'read')
  assert.strictEqual(b1.state.toolStats[0].name, 'write')
  assert.deepStrictEqual(a2.state.toolStats, a1.state.toolStats, '重复读 A 应得到同一份统计')

  const ids = core.sessionCacheStats().map(function (s) { return s.id })
  assert.ok(ids.indexOf(A) >= 0 && ids.indexOf(B) >= 0, 'A、B 应各自有独立缓存：' + ids.join(','))
})

test('A 新增事件不影响 B 的缓存与统计', function () {
  const bBefore = core.refresh(false, B)
  const bStats = JSON.stringify(bBefore.state.toolStats)
  const bKey = bBefore.key

  appendSession(A, [
    ev('turn/start', Date.now(), { turn: 2 }),
    ev('step/start', Date.now() + 1, { turn: 2, step: 1 }),
    ev('tool/call', Date.now() + 2, { name: 'grep', callId: 'call-a2', arguments: '{}', turn: 2, step: 1 }),
  ])

  const aNew = core.refresh(false, A)
  assert.strictEqual(aNew.state.toolCount, 2, 'A 应看到新增的工具调用')
  const aStat = core.sessionCacheStats().filter(function (s) { return s.id === A })[0]
  assert.ok(aStat && aStat.frames >= 2, 'A 应走增量解帧（日志至少 2 帧），实际 frames=' + (aStat && aStat.frames))
  assert.strictEqual(aStat.events, 10, 'A 应保留基础 7 条 + 追加 3 条事件')

  const bAfter = core.refresh(false, B)
  assert.strictEqual(bAfter.key, bKey, 'B 的缓存键不应因为 A 的变化而变化')
  assert.strictEqual(bAfter.state, bBefore.state, 'B 应直接命中自己的缓存对象，而不是重折')
  assert.strictEqual(JSON.stringify(bAfter.state.toolStats), bStats, 'B 的统计不应被 A 影响')
})

test('异常日志只影响自己，修好后能恢复', function () {
  const good = core.refresh(true, B)
  assert.strictEqual(good.state.toolCount, 1)

  writeSession(D, [])
  fs.writeFileSync(fileOf(D), Buffer.from('this is not a zstd frame\n', 'utf8'))
  const bad = core.refresh(true, D)
  assert.strictEqual(bad.state, null, '坏日志不应产出状态')
  assert.ok(bad.error && bad.error.length > 0, '坏日志应给出具体错误')

  const stillGood = core.refresh(true, B)
  assert.strictEqual(stillGood.state.session.id, B, 'B 仍应可读')
  assert.strictEqual(stillGood.state.toolCount, good.state.toolCount, 'B 的统计不应被 D 的坏日志影响')

  writeSession(D, baseEvents(D, 'edit'))
  const fixed = core.refresh(true, D)
  assert.strictEqual(fixed.state.session.id, D, '修好日志后应恢复')
  assert.strictEqual(fixed.state.toolStats[0].name, 'edit')
})

test('缓存淘汰：超过上限淘汰最久未用，重看时从日志重新折叠', function () {
  writeSession(C, baseEvents(C, 'glob'))

  core.refresh(true, A)
  core.refresh(true, B)
  core.refresh(true, C)

  const ids = core.sessionCacheStats().map(function (s) { return s.id }).sort()
  assert.strictEqual(ids.length, 2, '缓存会话数不应超过上限 2，实际：' + ids.join(','))
  assert.deepStrictEqual(ids, [B, C].sort(), '应淘汰最久未用的 A，只留 B、C')

  /* A 已被淘汰：重新读要从日志重新解帧 + 折叠 */
  const aAgain = core.refresh(true, A)
  assert.strictEqual(aAgain.state.session.id, A)
  assert.strictEqual(aAgain.state.toolCount, 2, 'A 应包含之前的追加事件（read + grep）')
  const aEntry = core.sessionCacheStats().filter(function (s) { return s.id === A })[0]
  assert.ok(aEntry, 'A 应重新进入缓存')
  assert.strictEqual(aEntry.events, 10, 'A 的 10 条事件应重新解出来（7 基础 + 3 追加）')

  /* B 被淘汰后也应能重新折叠，结果不变 */
  const bAgain = core.refresh(true, B)
  assert.strictEqual(bAgain.state.session.id, B)
  assert.strictEqual(bAgain.state.toolStats[0].name, 'write')
})

test('历史日志被重写（帧数变少）时整份重新折叠', function () {
  const rewritten = [
    ev('session', Date.now(), { id: A, cwd: 'D:\\iso', agentPreset: 'standard', delegationDepth: 0 }),
    ev('turn/start', Date.now() + 1, { turn: 9 }),
    ev('step/start', Date.now() + 2, { turn: 9, step: 1 }),
    ev('tool/call', Date.now() + 3, { name: 'present', callId: 'call-new', arguments: '{}', turn: 9, step: 1 }),
    ev('tool/result', Date.now() + 4, {
      name: 'present', message: { source: { callId: 'call-new' }, isError: false }, turn: 9, step: 1
    }),
    ev('turn/end', Date.now() + 5, { turn: 9, reason: 'done' }),
  ]
  writeSession(A, rewritten)

  const a = core.refresh(true, A)
  assert.strictEqual(a.state.turn, 9, '应按重写后的日志折叠')
  assert.strictEqual(a.state.toolCount, 1, '旧的 read/grep 不应残留')
  assert.strictEqual(a.state.toolStats[0].name, 'present')
  assert.strictEqual(a.state.toolStats[0].count, 1)
})

test('重放不污染实时会话缓存', async function () {
  await callHandle('/select?session=' + A)
  const liveBefore = core.refresh(false, A)
  assert.ok(liveBefore.state, '重放前应有实时状态')
  const liveTurn = liveBefore.state.turn

  try {
    const started = await callHandle('/replay?action=start&mode=seq&step=20')
    assert.strictEqual(started.status, 200)
    assert.strictEqual(started.body.ok, true, '重放应能启动：' + JSON.stringify(started.body))
    assert.strictEqual(started.body.replay.on, true)

    await sleep(80)
    const rp = core.refresh(false, A)
    assert.ok(rp.state, '重放中应有状态')
    assert.notStrictEqual(rp.state, liveBefore.state, '重放状态应是另一份对象')
    assert.ok(rp.state.bridge.events <= liveBefore.state.bridge.events, '重放只喂虚拟时间之前的事件')
    const during = core.sessionCacheStats().filter(function (s) { return s.id === A })[0]
    assert.ok(during && during.hasReplay, '重放结果应保存在 entry.replay')
    assert.ok(during.hasState, '实时缓存应同时保留')
  } finally {
    /* 断言失败也必须停止重放，避免污染后续用例 */
    await callHandle('/replay?action=stop')
  }

  const stopped = await callHandle('/replay?action=stop')
  assert.strictEqual(stopped.body.replay.on, false)

  const back = core.refresh(false, A)
  assert.strictEqual(back.state, liveBefore.state, '停止重放后应立即命中重放前的实时缓存对象')
  assert.strictEqual(back.state.turn, liveTurn)
  const after = core.sessionCacheStats().filter(function (s) { return s.id === A })[0]
  assert.strictEqual(after.hasReplay, false, '停止后重放缓存应被清掉')
})

test('HTTP /state 按 session 参数返回对应会话，互不串台', async function () {
  await callHandle('/select?session=' + B)
  const rb = await callHandle('/state?session=' + B)
  assert.strictEqual(rb.status, 200)
  assert.strictEqual(rb.body.ok, true)
  assert.strictEqual(rb.body.session.id, B, '?session=B 应返回 B 的状态')

  const ra = await callHandle('/state?session=' + A)
  assert.strictEqual(ra.body.session.id, A, '?session=A 应返回 A 的状态')
  assert.strictEqual(ra.body.turn, 9, 'A 的轮次应来自它自己的缓存')

  const auto = await callHandle('/state')
  assert.strictEqual(auto.body.session.id, B, '不带参数时应跟随 CURRENT（B）')
})

/* ---------------- 返工：重放目标隔离 / 重写检测 / 失败缓存 / 身份 / 容量 ---------------- */

test('重放只作用于目标会话：refresh、stateBody、SSE 对 B 保持实时', async function () {
  await callHandle('/select?session=' + A)
  const liveB = core.refresh(false, B)
  assert.ok(liveB.state, 'B 应有实时状态')
  const liveBStats = JSON.stringify(liveB.state.toolStats)
  const liveBTurn = liveB.state.turn

  try {
    const started = await callHandle('/replay?action=start&mode=seq&step=30')
    assert.strictEqual(started.body.replay.on, true)
    await sleep(40)

    /* refresh(B) 不能被 A 的重放替换 */
    const bDuring = core.refresh(false, B)
    assert.strictEqual(bDuring.state, liveB.state, 'refresh(B) 应命中自己的实时缓存')
    assert.strictEqual(JSON.stringify(bDuring.state.toolStats), liveBStats)

    /* /state：B 无重放信息，A 有 */
    const rb = await callHandle('/state?session=' + B)
    assert.strictEqual(rb.body.session.id, B)
    assert.strictEqual(rb.body.replay.on, false, 'B 的 /state 不应带重放信息')
    assert.strictEqual(rb.body.turn, liveBTurn)
    const ra = await callHandle('/state?session=' + A)
    assert.strictEqual(ra.body.replay.on, true, 'A 的 /state 应处于重放')

    /* SSE：进程内模拟流，identity 与 gzip 都验 */
    const evB = await firstSseInProcess('/events?session=' + B, false)
    assert.strictEqual(evB.session.id, B)
    assert.strictEqual(evB.replay.on, false, 'B 的 SSE 不应带重放信息')
    assert.strictEqual(evB.turn, liveBTurn)

    const evBgz = await firstSseInProcess('/events?session=' + B, true)
    assert.strictEqual(evBgz.session.id, B)
    assert.strictEqual(evBgz.replay.on, false, 'B 的 gzip SSE 也应保持实时')

    const evAgz = await firstSseInProcess('/events?session=' + A, true)
    assert.strictEqual(evAgz.replay.on, true, 'A 的 gzip SSE 应处于重放')
  } finally {
    await callHandle('/replay?action=stop')
  }
})

test('日志重写但帧数不变：必须重新折叠', function () {
  const before = core.refresh(true, A)
  assert.strictEqual(before.state.turn, 9, '前提：A 当前是第 9 轮')
  const stat = core.sessionCacheStats().filter(function (s) { return s.id === A })[0]
  assert.strictEqual(stat.frames, 1, '前提：A 当前是单帧日志')

  const rewritten = simpleLog(A, 21, 'glob')
  assert.strictEqual(rewritten.length, 6)
  writeSession(A, rewritten)              /* 仍是 1 帧，帧数不变 */

  const after = core.refresh(true, A)
  assert.strictEqual(after.state.turn, 21, '重写后应按新内容折叠')
  assert.strictEqual(after.state.toolCount, 1)
  assert.strictEqual(after.state.toolStats[0].name, 'glob')
})

test('重放期间日志重写：停止后实时折叠器必须失效', async function () {
  await callHandle('/select?session=' + A)
  const liveBefore = core.refresh(false, A)
  assert.strictEqual(liveBefore.state.turn, 21, '前提：A 当前是第 21 轮')
  const liveState = liveBefore.state        /* 捕获状态对象本身：槽位对象的 .state 会被替换 */

  try {
    await callHandle('/replay?action=start&mode=seq&step=30')
    await sleep(40)

    writeSession(A, simpleLog(A, 31, 'present'))   /* 重放期间整份重写（帧数仍为 1） */
    await callHandle('/state?session=' + A)         /* 让重放侧读到重写 */
    await sleep(20)
  } finally {
    await callHandle('/replay?action=stop')
  }

  const after = core.refresh(false, A)
  assert.strictEqual(after.state.turn, 31, '停止重放后应基于重写后的日志重建')
  assert.strictEqual(after.state.toolStats[0].name, 'present')
  assert.notStrictEqual(after.state, liveState, '应生成新状态，而不是复用重写前的对象')
})

test('空日志重复读取保持错误，恢复后能重新读取', function () {
  fs.mkdirSync(dirOf(D), { recursive: true })
  fs.writeFileSync(fileOf(D), Buffer.alloc(0))

  const e1 = core.refresh(true, D)
  assert.strictEqual(e1.state, null, '空日志不应产出状态')
  assert.ok(e1.error, '空日志应带错误信息')

  const e2 = core.refresh(true, D)
  assert.strictEqual(e2.state, null, '重复读取不能把空事件列表当成有效缓存')
  assert.ok(e2.error, '重复读取仍应保持错误')

  writeSession(D, baseEvents(D, 'recover'))
  const e3 = core.refresh(true, D)
  assert.strictEqual(e3.state.session.id, D, '日志恢复后应能重新读取')
  assert.strictEqual(e3.state.toolStats[0].name, 'recover')
})

test('/calls 使用宿主解析的会话身份，不依赖事件里的 id 格式', async function () {
  const E = 'session-eeeeeeee-0000-0000-0000-000000000005'
  const events = baseEvents(E, 'read')
  events[0].data.id = 'opaque-event-id'       /* 和目录 id 不同 */
  writeSession(E, events)

  await callHandle('/select?session=' + E)
  const state = await callHandle('/state?session=' + E)
  assert.strictEqual(state.body.session.id, 'opaque-event-id', '前提：事件里的 id 不是目录 id')

  const r = await callHandle('/calls?tool=read&limit=5')
  assert.strictEqual(r.body.calls.length, 1, '/calls 应能找到这个会话的工具调用')
  assert.strictEqual(r.body.calls[0].turn, 1)
})

test('读取失败保持旧事件缓存不变，恢复后不重复计数', function () {
  const G = 'session-99999999-0000-0000-0000-000000000006'
  const t = Date.now() - 60000
  writeSession(G, [
    ev('session', t, { id: G, cwd: 'D:\\iso', agentPreset: 'standard', delegationDepth: 0 }),
    ev('turn/start', t + 1, { turn: 1 }),
  ])

  const first = core.refresh(true, G)
  assert.strictEqual(first.state.turn, 1)
  assert.strictEqual(first.state.turnOpen, true)
  let stat = core.sessionCacheStats().filter(function (s) { return s.id === G })[0]
  const snapshot = { events: stat.events, frames: stat.frames, off: stat.off, sig: stat.sig }
  assert.strictEqual(snapshot.events, 2)
  assert.strictEqual(snapshot.frames, 1)

  /* 追加一个压缩后仍 >50KB 的帧：总事件数只有 3（<5），触发「正在写入」保护 */
  const blob = crypto.randomBytes(60000).toString('base64')
  appendSession(G, [ev('tool/call', Date.now(), {
    name: 'pad', callId: 'pad-1', arguments: JSON.stringify({ blob: blob }), turn: 1, step: 1
  })])

  const f1 = core.refresh(true, G)
  assert.ok(f1.error, '应报「会话日志正在写入」：' + JSON.stringify(f1.error))
  stat = core.sessionCacheStats().filter(function (s) { return s.id === G })[0]
  assert.deepStrictEqual(
    { events: stat.events, frames: stat.frames, off: stat.off, sig: stat.sig },
    snapshot, '第一次失败不得改动旧事件列表 / 帧数 / 偏移 / 指纹')

  const f2 = core.refresh(true, G)
  assert.ok(f2.error, '重复读取仍应失败')
  stat = core.sessionCacheStats().filter(function (s) { return s.id === G })[0]
  assert.deepStrictEqual(
    { events: stat.events, frames: stat.frames, off: stat.off, sig: stat.sig },
    snapshot, '重复失败也不得改动旧事件缓存')

  /* 日志恢复：再追加 3 条，总数 >=5，应该一次性成功且不重复计数 */
  appendSession(G, [
    ev('step/start', Date.now(), { turn: 1, step: 1 }),
    ev('tool/result', Date.now() + 1, {
      name: 'pad', message: { source: { callId: 'pad-1' }, isError: false }, turn: 1, step: 1
    }),
    ev('turn/end', Date.now() + 2, { turn: 1, reason: 'done' }),
  ])

  const ok = core.refresh(true, G)
  assert.strictEqual(ok.state.turnOpen, false)
  assert.strictEqual(ok.state.toolCount, 1, '恢复后工具调用不应重复计数')
  assert.strictEqual(ok.state.toolStats[0].count, 1)
  stat = core.sessionCacheStats().filter(function (s) { return s.id === G })[0]
  assert.strictEqual(stat.events, 6, '2 条旧事件 + 1 条大事件 + 3 条恢复事件，且不得重复')
})

test('缓存容量参数校验与确定性 LRU 淘汰', function () {
  assert.strictEqual(core.sessionCacheLimit(), 2, '本测试文件通过环境变量设为 2')
  const dflt = 8
  for (const v of ['abc', '0', '-3', '2.5', 'Infinity', 'NaN', ' ']) {
    assert.strictEqual(core.parseSessionCacheMax(v), dflt,
      '非法值 ' + JSON.stringify(v) + ' 应回落默认值')
  }
  assert.strictEqual(core.parseSessionCacheMax(undefined), dflt)
  assert.strictEqual(core.parseSessionCacheMax(null), dflt)
  assert.strictEqual(core.parseSessionCacheMax('3'), 3)
  assert.strictEqual(core.parseSessionCacheMax(' 4 '), 4)

  core.refresh(true, A)
  core.refresh(true, B)
  core.refresh(true, C)
  core.refresh(false, B)      /* 触碰 B，让它成为最新 */
  core.refresh(true, D)       /* 触发淘汰：应淘汰最久未用的 C */

  const ids = core.sessionCacheStats().map(function (s) { return s.id })
  assert.strictEqual(ids.length, 2, '缓存会话数不应超过上限')
  assert.ok(ids.indexOf(B) >= 0, '刚访问的 B 不应被淘汰：' + ids.join(','))
  assert.ok(ids.indexOf(D) >= 0, 'D 应进入缓存：' + ids.join(','))
  assert.ok(ids.indexOf(C) < 0, '最久未用的 C 应被淘汰：' + ids.join(','))
})
