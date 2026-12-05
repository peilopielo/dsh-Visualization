/* lib/session-store.cjs 的回归：
 * - 相同模拟日志的 /state 输出与重构前黄金快照一致；
 * - 两个 store 的会话缓存、重放状态互不影响；
 * - 重放只污染自己的重放槽，实时状态不受影响；
 * - 模块不反向依赖 fold.cjs，复用 zstd/event-fold。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const { createSessionStore, parseSessionCacheMax } = require('../lib/session-store.cjs')
const { createSessionRegistry } = require('../lib/session-registry.cjs')

function mktmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-store-'))
}

function writeSession(root, ws, id, events) {
  const dir = path.join(root, 'sessions', ws, id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(Buffer.from(events.map(function (e) { return JSON.stringify(e) }).join('\n') + '\n', 'utf8'))
  )
  return dir
}

function makeStore(root, opts) {
  const registry = createSessionRegistry(Object.assign({
    sessionsRoot: path.join(root, 'sessions'),
    projCache: path.join(root, 'proj'),
    listTtl: 0,
  }, (opts && opts.registry) || {}))
  return createSessionStore(Object.assign({
    registry: registry,
    sessionsRoot: path.join(root, 'sessions'),
    port: 0,
  }, (opts && opts.store) || {}))
}

test('相同模拟日志的 /state 输出与重构前黄金快照一致', function () {
  const golden = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'state-golden.json'), 'utf8'))
  const root = mktmp()
  try {
    const id = 'session-golden-0000-0000-0000-000000000001'
    writeSession(root, '--golden--', id, golden.events)
    const store = makeStore(root)
    const c = store.refresh(true, id)
    assert.strictEqual(c.error, null, '不应有错误：' + c.error)
    const actual = JSON.parse(JSON.stringify(c.state))
    delete actual.bridge.polledAt
    assert.deepStrictEqual(actual, golden.expected, '状态应逐字段与重构前一致')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('lib/session-store.cjs 不反向依赖 fold.cjs', function () {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-store.cjs'), 'utf8')
  assert.ok(!/require\(\s*['"](?:\.\.?\/)?fold\.cjs['"]\s*\)/.test(src), '不能 require fold.cjs')
  assert.match(src, /require\('\.\/zstd\.cjs'\)/)
  assert.match(src, /require\('\.\/event-fold\.cjs'\)/)
  assert.strictEqual(parseSessionCacheMax('abc'), 8)
  assert.strictEqual(parseSessionCacheMax('3'), 3)
})

test('两个 store 的会话缓存与重放状态互不影响', function () {
  const rootA = mktmp()
  const rootB = mktmp()
  try {
    const idA = 'session-aaaaaaaa-0000-0000-0000-000000000001'
    const idB = 'session-bbbbbbbb-0000-0000-0000-000000000002'
    const mk = function (id) {
      return [
        { type: 'session', time: 1, data: { id: id } },
        { type: 'turn/start', time: 2, data: { turn: 1 } },
        { type: 'step/start', time: 3, data: { turn: 1, step: 1 } },
        { type: 'tool/call', time: 4, data: { name: 'read', callId: 'c-' + id.slice(-2), turn: 1, step: 1 } },
        { type: 'tool/result', time: 5, data: { name: 'read', message: { source: { callId: 'c-' + id.slice(-2) }, isError: false }, turn: 1, step: 1 } },
        { type: 'turn/end', time: 6, data: { turn: 1, reason: 'done' } },
      ]
    }
    writeSession(rootA, '--a--', idA, mk(idA))
    writeSession(rootB, '--b--', idB, mk(idB))
    const sa = makeStore(rootA)
    const sb = makeStore(rootB)

    const ca = sa.refresh(true, idA)
    const cb = sb.refresh(true, idB)
    assert.strictEqual(ca.state.session.id, idA)
    assert.strictEqual(cb.state.session.id, idB)
    assert.deepStrictEqual(sa.sessionCacheStats().map(function (s) { return s.id }), [idA])
    assert.deepStrictEqual(sb.sessionCacheStats().map(function (s) { return s.id }), [idB])

    const liveA = sa.refresh(false, idA)
    const started = sa.replayAction({ action: 'start', sessionId: idA, mode: 'seq', step: '30' })
    assert.strictEqual(started.ok, true, JSON.stringify(started))
    assert.strictEqual(started.replay.on, true)
    assert.strictEqual(sa.replaySnapshot().sid, idA)
    assert.strictEqual(sb.replaySnapshot().on, false, '另一个 store 不应有重放')

    const rpA = sa.refresh(false, idA)
    const liveB = sb.refresh(false, idB)
    assert.notStrictEqual(rpA.state, liveA.state, '重放状态与实时状态是两个对象')
    assert.strictEqual(liveB.state.toolCount, 1, 'B 的实时状态不受 A 重放影响')
    assert.strictEqual(sa.replayInfo(idA).on, true)
    assert.strictEqual(sb.replayInfo(idB).on, false)

    const stopped = sa.replayAction({ action: 'stop', sessionId: idA })
    assert.strictEqual(stopped.replay.on, false)
    assert.strictEqual(sa.refresh(false, idA).state.session.id, idA)
  } finally {
    fs.rmSync(rootA, { recursive: true, force: true })
    fs.rmSync(rootB, { recursive: true, force: true })
  }
})
