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
