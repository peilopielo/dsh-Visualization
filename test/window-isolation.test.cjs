/* 窗口隔离的宿主侧回归：node --test test/window-isolation.test.cjs
 *
 * 用假会话直接驱动 handle()，验证：
 * - 显式 ?session= 只认那个会话，找不到也不回落到别的窗口的会话；
 * - /calls 按请求里的会话取事件；
 * - 重放单实例：A 重放时 B 的 start/stop 只返回 busy，不打断 A；/select 不再偷偷停重放；
 * - 自动模式（不带 session）仍按全局 CURRENT / 自动跟随工作。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-win-'))
const SESSIONS_ROOT = path.join(ROOT, 'sessions')
const WS = path.join(SESSIONS_ROOT, '--win--')
fs.mkdirSync(WS, { recursive: true })

process.env.DSHVIZ_SESSIONS_ROOT = SESSIONS_ROOT
process.env.DSH_HOME = path.join(ROOT, 'home')

const core = require('../fold.cjs')

const A = 'session-aaaaaaaa-1111-1111-1111-111111111111'
const B = 'session-bbbbbbbb-2222-2222-2222-222222222222'
const C = 'session-cccccccc-3333-3333-3333-333333333333'

function ev(type, time, data) {
  return data === undefined ? { type, time } : { type, time, data }
}
function frameOf(events) {
  return zlib.zstdCompressSync(Buffer.from(events.map(function (e) { return JSON.stringify(e) }).join('\n') + '\n', 'utf8'))
}
function writeSession(id, toolName, turn) {
  const t = Date.now() - 60000
  const callId = 'call-' + id.slice(-4)
  const dir = path.join(WS, id)
  fs.mkdirSync(dir, { recursive: true })
  const events = [
    ev('session', t, { id: id, cwd: 'D:\\win', agentPreset: 'standard', delegationDepth: 0 }),
    ev('turn/start', t + 1, { turn: turn || 1 }),
    ev('step/start', t + 2, { turn: turn || 1, step: 1 }),
    ev('tool/call', t + 3, { name: toolName, callId: callId, arguments: '{"x":1}', turn: turn || 1, step: 1 }),
    ev('tool/result', t + 4, { name: toolName, message: { source: { callId: callId }, isError: false }, turn: turn || 1, step: 1 }),
    ev('turn/end', t + 5, { turn: turn || 1, reason: 'done' }),
  ]
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), frameOf(events))
}

function callHandle(url) {
  return new Promise(function (resolve, reject) {
    const req = {
      url: url, method: 'GET', headers: {},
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

test('显式 ?session= 只读那个会话；自动模式仍跟随全局', async function () {
  writeSession(A, 'read', 1)
  writeSession(B, 'write', 2)
  writeSession(C, 'glob', 3)

  const ra = await callHandle('/state?session=' + A)
  const rb = await callHandle('/state?session=' + B)
  assert.strictEqual(ra.body.session.id, A)
  assert.strictEqual(rb.body.session.id, B)
  assert.strictEqual(ra.body.sessionKey, A, '/state 应带宿主解析出的 sessionKey')
  assert.strictEqual(rb.body.sessionKey, B)
  assert.strictEqual(ra.body.toolStats[0].name, 'read')
  assert.strictEqual(rb.body.toolStats[0].name, 'write')

  /* 找不到的显式会话：报错，不回落到 A/B */
  const missing = await callHandle('/state?session=session-ffffffff-ffff-ffff-ffff-ffffffffffff')
  assert.strictEqual(missing.body.ok, false)
  assert.match(missing.body.error || '', /会话不存在/)

  await callHandle('/select?session=' + A)
  const pinned = await callHandle('/state')
  assert.strictEqual(pinned.body.session.id, A, '全局固定到 A 时 /state 跟随 CURRENT')
  assert.strictEqual(pinned.body.autoFollow, false, 'CURRENT 固定时 autoFollow 应为 false')

  await callHandle('/select?session=')
  const auto2 = await callHandle('/state')
  assert.strictEqual(auto2.body.autoFollow, true)
  assert.ok([A, B, C].indexOf(auto2.body.session.id) >= 0, '自动模式应挑到一个可用会话')
})

test('/calls 按请求里的 session 取事件，不跟随别的窗口', async function () {
  await callHandle('/select?session=' + B)   /* 全局跟随指向 B */

  const ca = await callHandle('/calls?tool=read&session=' + A)
  assert.strictEqual(ca.body.calls.length, 1, 'A 窗口应能拿到 read 调用')
  assert.strictEqual(ca.body.calls[0].turn, 1)

  const cb = await callHandle('/calls?tool=write&session=' + B)
  assert.strictEqual(cb.body.calls.length, 1)
  assert.strictEqual(cb.body.calls[0].turn, 2)

  const bad = await callHandle('/calls?tool=read&session=session-ffffffff-ffff-ffff-ffff-ffffffffffff')
  assert.strictEqual(bad.body.calls.length, 0, '显式会话不存在时不能拿别的会话顶替')
})

test('重放单实例：A 重放时 B 的 start/stop 返回 busy，/select 不打断 A', async function () {
  await callHandle('/select?session=' + A)
  const started = await callHandle('/replay?action=start&mode=seq&step=20&session=' + A)
  assert.strictEqual(started.body.ok, true, JSON.stringify(started.body))
  assert.strictEqual(started.body.replay.on, true)
  assert.strictEqual(started.body.replay.sid, A)

  const stateA = await callHandle('/state?session=' + A)
  assert.strictEqual(stateA.body.replay.on, true, 'A 窗口应看到重放')
  const stateB = await callHandle('/state?session=' + B)
  assert.strictEqual(stateB.body.replay.on, false, 'B 窗口必须仍是实时状态')
  assert.strictEqual(stateB.body.session.id, B)

  /* 切换全局跟随不应停掉 A 的重放 */
  await callHandle('/select?session=' + B)
  const stillReplay = await callHandle('/state?session=' + A)
  assert.strictEqual(stillReplay.body.replay.on, true, '/select 不应打断重放')

  /* B 另开重放：busy，且 A 继续 */
  const busy = await callHandle('/replay?action=start&mode=seq&step=20&session=' + B)
  assert.strictEqual(busy.body.ok, false)
  assert.strictEqual(busy.body.busy, true)
  assert.strictEqual(busy.body.replay.sid, A, 'busy 响应应报告正在重放的 A')

  /* B 停止：同样 busy，不许停 A */
  const stopB = await callHandle('/replay?action=stop&session=' + B)
  assert.strictEqual(stopB.body.ok, false)
  assert.strictEqual(stopB.body.busy, true)

  const stateA2 = await callHandle('/state?session=' + A)
  assert.strictEqual(stateA2.body.replay.on, true, 'A 的重放不应被 B 停掉')

  /* A 自己停 */
  const stopA = await callHandle('/replay?action=stop&session=' + A)
  assert.strictEqual(stopA.body.ok, true)
  assert.strictEqual(stopA.body.replay.on, false)
  const stateA3 = await callHandle('/state?session=' + A)
  assert.strictEqual(stateA3.body.replay.on, false)
})

test('显式会话支持子智能体目录，查看它不影响全局跟随', async function () {
  const CHILD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'   /* 子会话目录名不带 session- 前缀 */
  writeSession(CHILD, 'read', 7)
  /* 补一条 parentSession，明确这是 A 的子会话 */
  const dir = path.join(WS, CHILD)
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')
  const t = Date.now() - 30000
  const frame = zlib.zstdCompressSync(Buffer.from([
    JSON.stringify({ type: 'session', time: t, data: { id: CHILD, parentSession: A, delegationDepth: 1, agentPreset: 'standard' } }),
    JSON.stringify({ type: 'turn/start', time: t + 1, data: { turn: 7 } }),
    JSON.stringify({ type: 'tool/call', time: t + 2, data: { name: 'read', callId: 'child-call', arguments: '{"y":2}', turn: 7, step: 1 } }),
    JSON.stringify({ type: 'tool/result', time: t + 3, data: { name: 'read', message: { source: { callId: 'child-call' }, isError: false }, turn: 7, step: 1 } }),
    JSON.stringify({ type: 'turn/end', time: t + 4, data: { turn: 7, reason: 'done' } }),
  ].join('\n') + '\n', 'utf8'))
  fs.writeFileSync(logFile, frame)

  await callHandle('/select?session=' + A)
  const rc = await callHandle('/state?session=' + CHILD)
  assert.strictEqual(rc.body.ok, true, JSON.stringify(rc.body))
  assert.strictEqual(rc.body.session.id, CHILD)
  assert.strictEqual(rc.body.sessionKey, CHILD, '子会话也应有宿主解析出的 sessionKey')
  assert.strictEqual(rc.body.turn, 7)

  const cc = await callHandle('/calls?tool=read&session=' + CHILD)
  assert.strictEqual(cc.body.calls.length, 1, '子会话的工具调用也应能按会话取到')

  const stillMain = await callHandle('/state')
  assert.strictEqual(stillMain.body.session.id, A, '查看子会话不应改变全局自动跟随')

  const rp = await callHandle('/replay?action=start&mode=seq&step=20&session=' + CHILD)
  assert.strictEqual(rp.body.ok, true, JSON.stringify(rp.body))
  const stop = await callHandle('/replay?action=stop&session=' + CHILD)
  assert.strictEqual(stop.body.ok, true)
})

test('/focus、/select、/sessions 的全局跟随语义保持不变', async function () {
  await callHandle('/select?session=')   /* 先回到自动 */
  const focused = await callHandle('/focus?session=' + B.replace('session-', ''))
  assert.strictEqual(focused.body.ok, true)
  assert.strictEqual(focused.body.viewed, B)

  const viaViewed = await callHandle('/state')
  assert.strictEqual(viaViewed.body.session.id, B, 'VIEWED 优先于自动跟随')
  assert.strictEqual(viaViewed.body.autoFollow, true, 'CURRENT 为空时 autoFollow 仍为 true')

  await callHandle('/select?session=' + A)
  const pinned = await callHandle('/state')
  assert.strictEqual(pinned.body.session.id, A)
  assert.strictEqual(pinned.body.autoFollow, false, 'CURRENT 固定时 autoFollow 为 false')
  const sess = await callHandle('/sessions')
  assert.strictEqual(sess.body.auto, false)
  assert.strictEqual(sess.body.current.id, A)

  /* 非法/不存在的 focus 不改变已有 VIEWED */
  const bad = await callHandle('/focus?session=ffffffff-ffff-ffff-ffff-ffffffffffff')
  assert.strictEqual(bad.body.ok, false)
  assert.strictEqual(bad.body.viewed, B, '失败的 focus 不应清掉之前的 VIEWED')
})
