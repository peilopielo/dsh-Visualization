/* 宿主 HTTP 接口契约（模块化收尾）：
 * 覆盖此前没有直接断言的端点：/prefs、/notify、/notify-test、/savehtml、
 * /sessions、/select、/focus、/calls、/replay、403、根页面与 404；
 * 以及 /state 的字段结构和 gzip 协商。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { EventEmitter } = require('node:events')

const ROOT = path.join(__dirname, '..')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-contract-'))
const SESSIONS_ROOT = path.join(TMP, 'sessions')
const WS = path.join(SESSIONS_ROOT, '--ws--')
const A = 'session-aaaa1111-0000-0000-0000-000000000001'
const B = 'session-bbbb2222-0000-0000-0000-000000000002'

function eventsFor(id, toolName) {
  const ev = []
  let t = 1000
  ev.push({ type: 'session', time: t++, data: { id: id, cwd: 'D:\\contract', agentPreset: 'standard', delegationDepth: 0 } })
  ev.push({ type: 'session/title', time: t++, data: { title: '契约 ' + id.slice(-4) } })
  ev.push({ type: 'turn/start', time: t++, data: { turn: 1 } })
  ev.push({ type: 'step/start', time: t++, data: { turn: 1, step: 1 } })
  for (let i = 0; i < 8; i++) {
    const callId = 'call-' + id.slice(-4) + '-' + i
    ev.push({ type: 'tool/call', time: t++, data: { name: toolName, callId: callId, arguments: '{"i":' + i + '}', turn: 1, step: 1 } })
    ev.push({ type: 'tool/result', time: t++, data: { name: toolName, message: { source: { callId: callId }, isError: false }, turn: 1, step: 1 } })
  }
  ev.push({ type: 'turn/end', time: t++, data: { turn: 1, reason: 'done' } })
  return ev
}

function writeSession(id, toolName) {
  const dir = path.join(WS, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(eventsFor(id, toolName).map(function (e) { return JSON.stringify(e) }).join('\n') + '\n', 'utf8'))
  )
}
writeSession(A, 'read')
writeSession(B, 'write')

process.env.DSHVIZ_SESSIONS_ROOT = SESSIONS_ROOT
process.env.DSH_HOME = path.join(TMP, 'home')
fs.mkdirSync(process.env.DSH_HOME, { recursive: true })
process.env.DSHVIZ_NOTIFY_DRYRUN = '1'
process.env.DSHVIZ_NOTIFY_MS = '50'

const core = require(path.join(ROOT, 'fold.cjs'))

function call(opts) {
  return new Promise(function (resolve) {
    const req = new EventEmitter()
    req.url = opts.url
    req.method = opts.method || 'GET'
    req.headers = opts.headers || {}
    req.socket = { remoteAddress: opts.remote || '127.0.0.1' }
    let status = 200
    let headers = {}
    const chunks = []
    const res = {
      writeHead: function (code, h) { status = code; headers = h || {} },
      write: function (c) { if (c) chunks.push(Buffer.from(c)) },
      end: function (c) {
        if (c) chunks.push(Buffer.from(c))
        resolve({ status: status, headers: headers, body: Buffer.concat(chunks) })
      },
    }
    core.handle(req, res)
    if (opts.body !== undefined) req.emit('data', Buffer.from(opts.body))
    if (req.method === 'POST') req.emit('end')
  })
}

function asJson(r) { return JSON.parse(r.body.toString('utf8')) }

test.after(function () {
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (e) { }
})

test('/state 字段结构完整，且显式 session 生效', async function () {
  const r = await call({ url: '/state?session=' + A })
  assert.strictEqual(r.status, 200)
  assert.match(String(r.headers['content-type']), /application\/json/)
  const b = asJson(r)
  assert.strictEqual(b.ok, true)
  assert.strictEqual(b.state, 'IDLE')
  assert.strictEqual(b.turn, 1)
  assert.strictEqual(b.step, 1)
  assert.strictEqual(b.turnOpen, false)
  assert.strictEqual(b.session.id, A)
  assert.strictEqual(b.sessionKey, A)
  assert.strictEqual(b.autoFollow, true)
  assert.strictEqual(typeof b.toolCount, 'number')
  assert.ok(Array.isArray(b.tools) && Array.isArray(b.steps) && Array.isArray(b.log))
  assert.ok(Array.isArray(b.toolStats) && Array.isArray(b.turnsList))
  assert.ok(Array.isArray(b.jobs) && Array.isArray(b.skills) && Array.isArray(b.children))
  assert.strictEqual(typeof b.tok, 'object')
  assert.strictEqual(typeof b.tok.in, 'number')
  assert.strictEqual(typeof b.bridge, 'object')
  assert.strictEqual(b.bridge.port, 0)
  assert.strictEqual(typeof b.bridge.bytes, 'number')
  assert.strictEqual(typeof b.bridge.events, 'number')
  assert.strictEqual(typeof b.replay, 'object')
  assert.strictEqual(b.replay.on, false)
})

test('/state 支持 gzip 协商', async function () {
  const r = await call({ url: '/state?session=' + A, headers: { 'accept-encoding': 'gzip' } })
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.headers['content-encoding'], 'gzip', '状态体应走 gzip（当前大小 ' + r.body.length + ' 字节）')
  const b = JSON.parse(zlib.gunzipSync(r.body).toString('utf8'))
  assert.strictEqual(b.session.id, A)
  assert.strictEqual(b.toolCount, 8)
})

test('/sessions、/select 响应结构与跟随语义', async function () {
  const sess = asJson(await call({ url: '/sessions' }))
  assert.ok(Array.isArray(sess.sessions))
  assert.strictEqual(sess.sessions.length, 2)
  assert.strictEqual(typeof sess.auto, 'boolean')
  assert.ok(sess.sessions.every(function (s) { return typeof s.id === 'string' && typeof s.short === 'string' }))

  const sel = asJson(await call({ url: '/select?session=' + A }))
  assert.strictEqual(sel.ok, true)
  assert.strictEqual(sel.current.id, A)
  assert.strictEqual(sel.auto, false)
  const pinned = asJson(await call({ url: '/state' }))
  assert.strictEqual(pinned.session.id, A)
  assert.strictEqual(pinned.autoFollow, false)

  const auto = asJson(await call({ url: '/select?session=' }))
  assert.strictEqual(auto.auto, true)
  const following = asJson(await call({ url: '/state' }))
  assert.strictEqual(following.autoFollow, true)
})

test('/focus 成功与失败的结构', async function () {
  await call({ url: '/select?session=' })
  const ok = asJson(await call({ url: '/focus?session=' + A.replace('session-', '') }))
  assert.strictEqual(ok.ok, true)
  assert.strictEqual(ok.viewed, A)
  const bad = asJson(await call({ url: '/focus?session=ffffffff-ffff-ffff-ffff-ffffffffffff' }))
  assert.strictEqual(bad.ok, false)
  assert.strictEqual(bad.viewed, A, '失败的 focus 不覆盖已记录的 VIEWED')
  assert.strictEqual(typeof bad.at, 'number')
})

test('/prefs GET/POST 与非法输入', async function () {
  assert.deepStrictEqual(asJson(await call({ url: '/prefs' })), {})
  const posted = asJson(await call({
    url: '/prefs', method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ theme: 'light', notify: 'off' }),
  }))
  assert.deepStrictEqual(posted, { ok: true })
  const saved = asJson(await call({ url: '/prefs' }))
  assert.strictEqual(saved.theme, 'light')
  assert.strictEqual(saved.notify, 'off')

  const bad = await call({
    url: '/prefs', method: 'POST',
    headers: { 'content-type': 'application/json' }, body: 'not json',
  })
  assert.strictEqual(bad.status, 400)
  assert.deepStrictEqual(asJson(bad), { ok: false })
})

test('/notify 与 /notify-test 结构（dry-run）', async function () {
  const stats = asJson(await call({ url: '/notify' }))
  assert.strictEqual(typeof stats.started, 'boolean')
  assert.strictEqual(typeof stats.sent, 'number')
  assert.strictEqual(typeof stats.watched, 'number')
  assert.strictEqual(typeof stats.platform, 'string')

  const tested = asJson(await call({ url: '/notify-test' }))
  assert.strictEqual(tested.ok, true)
  assert.ok(tested.sent >= 1, 'dry-run 应只计数')
  assert.strictEqual(typeof tested.started, 'boolean')
  assert.strictEqual(typeof tested.watched, 'number')
})

test('/calls 响应结构', async function () {
  const r = await call({ url: '/calls?tool=read&session=' + A })
  const b = asJson(r)
  assert.strictEqual(b.tool, 'read')
  assert.ok(Array.isArray(b.calls))
  assert.strictEqual(b.calls.length, 8)
  assert.strictEqual(typeof b.calls[0].t, 'number')
  assert.strictEqual(typeof b.calls[0].turn, 'number')
  assert.strictEqual(typeof b.calls[0].step, 'number')
  assert.strictEqual(typeof b.calls[0].args, 'string')
})

test('/replay start/stop/busy 响应结构', async function () {
  const started = asJson(await call({ url: '/replay?action=start&mode=seq&step=30&session=' + A }))
  assert.strictEqual(started.ok, true)
  assert.strictEqual(started.session, A)
  assert.strictEqual(started.replay.on, true)
  assert.strictEqual(started.replay.sid, A)
  assert.strictEqual(typeof started.replay.idx, 'number')

  const busy = asJson(await call({ url: '/replay?action=start&session=' + B }))
  assert.strictEqual(busy.ok, false)
  assert.strictEqual(busy.busy, true)
  assert.strictEqual(busy.replay.sid, A)

  const stopped = asJson(await call({ url: '/replay?action=stop&session=' + A }))
  assert.deepStrictEqual(stopped, { ok: true, replay: { on: false } })
})

test('根页面、404 与远程访问 403', async function () {
  const page = await call({ url: '/' })
  assert.strictEqual(page.status, 200)
  assert.match(String(page.headers['content-type']), /text\/html/)
  assert.match(page.body.toString('utf8'), /DSH Visualization/)

  const missing = await call({ url: '/definitely-not-a-route' })
  assert.strictEqual(missing.status, 404)

  const remote = await call({ url: '/state', remote: '10.1.2.3' })
  assert.strictEqual(remote.status, 403)
  assert.match(remote.body.toString('utf8'), /只允许本机访问/)
})

test('/savehtml 只接受 POST，写出后清理', async function () {
  const target = path.join(ROOT, 'instrument.recovered.html')
  const existed = fs.existsSync(target)
  const backup = existed ? fs.readFileSync(target) : null
  try {
    const r = await call({ url: '/savehtml', method: 'POST', body: '<html>ok</html>' })
    assert.deepStrictEqual(asJson(r), { ok: true, bytes: 15 })
    assert.ok(fs.existsSync(target))
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '<html>ok</html>')
  } finally {
    if (existed) fs.writeFileSync(target, backup)
    else { try { fs.rmSync(target, { force: true }) } catch (e) { } }
  }
})
