/* 真实 HTTP 集成测试（独立命令）：node --test test/http.test.cjs
 *
 * 只走 127.0.0.1 的临时端口，验证 /state 与 /events 的真实 socket 行为（含 gzip SSE）。
 * `npm run test:host` 不依赖它；没有可用的本地网络时只影响本命令，不影响默认测试。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const http = require('node:http')
const zlib = require('node:zlib')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-http-'))
const SESSIONS_ROOT = path.join(ROOT, 'sessions')
const WS = path.join(SESSIONS_ROOT, '--http--')
const SID = 'session-12121212-0000-0000-0000-000000000007'
const SESSION_DIR = path.join(WS, SID)
const LOG = path.join(SESSION_DIR, 'session.v4.jsonl.zstd')

fs.mkdirSync(SESSION_DIR, { recursive: true })
const T = Date.now() - 60000
const events = [
  { type: 'session', time: T, data: { id: SID, cwd: 'D:\\http', agentPreset: 'standard', delegationDepth: 0 } },
  { type: 'turn/start', time: T + 1, data: { turn: 1 } },
  { type: 'step/start', time: T + 2, data: { turn: 1, step: 1 } },
  { type: 'tool/call', time: T + 3, data: { name: 'read', callId: 'http-call-1', arguments: '{}', turn: 1, step: 1 } },
  { type: 'tool/result', time: T + 4, data: { name: 'read', message: { source: { callId: 'http-call-1' }, isError: false }, turn: 1, step: 1 } },
  { type: 'turn/end', time: T + 5, data: { turn: 1, reason: 'done' } },
]
fs.writeFileSync(LOG, zlib.zstdCompressSync(Buffer.from(events.map(function (e) { return JSON.stringify(e) }).join('\n') + '\n', 'utf8')))

process.env.DSHVIZ_SESSIONS_ROOT = SESSIONS_ROOT
process.env.DSH_HOME = path.join(ROOT, 'home')
const core = require('../fold.cjs')

let server = null
let port = 0

test.before(async function () {
  server = http.createServer(function (req, res) { core.handle(req, res) })
  await new Promise(function (resolve, reject) {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', function () { port = server.address().port; resolve() })
  })
})

test.after(async function () {
  try { if (server) server.closeAllConnections() } catch (e) { }
  if (server) await new Promise(function (r) { server.close(r) })
  try { fs.rmSync(ROOT, { recursive: true, force: true }) } catch (e) { }
})

function getJson(urlPath) {
  return new Promise(function (resolve, reject) {
    const req = http.get({
      host: '127.0.0.1', port: port, path: urlPath,
      headers: { 'accept-encoding': 'identity' }
    }, function (res) {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', function (c) { body += c })
      res.on('end', function () {
        try { resolve({ status: res.statusCode, body: JSON.parse(body) }) } catch (e) { reject(e) }
      })
      res.on('error', reject)
    })
    req.on('error', reject)
  })
}

/* 真实 socket 上读 /events 的第一条 data；gzip=true 时走真实 gzip 解压流 */
function firstSse(urlPath, useGzip) {
  return new Promise(function (resolve, reject) {
    let settled = false
    const req = http.get({
      host: '127.0.0.1', port: port, path: urlPath,
      headers: { 'accept-encoding': useGzip ? 'gzip' : 'identity' }
    }, function (res) {
      const stream = useGzip ? res.pipe(zlib.createGunzip()) : res
      let text = ''
      stream.setEncoding('utf8')
      stream.on('data', function (chunk) {
        if (settled) return
        text += chunk
        const m = /(?:^|\n)data: ([^\n]*)\n\n/.exec(text)
        if (!m) return
        settled = true
        req.destroy()
        try { resolve(JSON.parse(m[1])) } catch (e) { reject(e) }
      })
      stream.on('error', function (e) { if (!settled) { settled = true; reject(e) } })
      res.on('error', function (e) { if (!settled) { settled = true; reject(e) } })
    })
    req.on('error', function (e) { if (!settled) { settled = true; reject(e) } })
    const timer = setTimeout(function () {
      if (settled) return
      settled = true
      req.destroy()
      reject(new Error('SSE 首帧超时：' + urlPath))
    }, 5000)
    if (timer.unref) timer.unref()
  })
}

test('真实 HTTP：/state 返回模拟会话', async function () {
  const r = await getJson('/state')
  assert.strictEqual(r.status, 200)
  assert.strictEqual(r.body.ok, true)
  assert.strictEqual(r.body.session.id, SID)
  assert.strictEqual(r.body.toolCount, 1)
})

test('真实 HTTP：/events 首帧（identity）', async function () {
  const ev = await firstSse('/events?session=' + SID, false)
  assert.strictEqual(ev.session.id, SID)
  assert.strictEqual(ev.replay.on, false)
  assert.strictEqual(ev.toolCount, 1)
})

test('真实 HTTP：/events 首帧（gzip）', async function () {
  const ev = await firstSse('/events?session=' + SID, true)
  assert.strictEqual(ev.session.id, SID)
  assert.strictEqual(ev.replay.on, false)
  assert.strictEqual(ev.toolCount, 1)
})
