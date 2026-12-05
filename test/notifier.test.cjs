/* lib/notifier.cjs 工厂与实例隔离的回归：
 * - 两个 createNotifier 实例的状态、已读偏移、发送计数互不影响；
 * - 重复 start 不创建第二个轮询；
 * - dry-run 不弹真实通知；
 * - 历史不补发、新回合通知、截断重建基线、偏好行为；
 * - 模块不反向依赖 fold.cjs，复用 lib/zstd.cjs。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const { createNotifier } = require('../lib/notifier.cjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function frame(events) {
  return zlib.zstdCompressSync(Buffer.from(events.map(function (e) { return JSON.stringify(e) }).join('\n') + '\n', 'utf8'))
}
function writeSession(file, events) {
  fs.writeFileSync(file, frame(events))
}
function appendSession(file, events) {
  fs.appendFileSync(file, frame(events))
  const now = new Date(Date.now() + 1000)
  fs.utimesSync(file, now, now)
}

function makeEnv(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-notifier-'))
  const sessionsRoot = path.join(root, 'sessions')
  const ws = '--ws--'
  const id = 'session-' + tag + '-0000-0000-0000-000000000000'
  const dir = path.join(sessionsRoot, ws, id)
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  writeSession(file, [
    { type: 'session', time: 1, data: { id: id } },
    { type: 'turn/start', time: 2, data: { turn: 1 } },
    { type: 'turn/end', time: 3, data: { turn: 1 } },
  ])
  const env = {
    root: root,
    sessionsRoot: sessionsRoot,
    ws: ws,
    id: id,
    file: file,
    prefsFile: path.join(root, 'prefs.json'),
    listSessions: function () {
      return [{
        id: id, ws: ws, cwd: 'D:\\' + tag, short: tag,
        mtime: fs.statSync(file).mtimeMs,
      }]
    },
    pickSession: function () { return null },
    logFileOf: function (dirPath) { return path.join(dirPath, 'session.v4.jsonl.zstd') },
    cleanup: function () { try { fs.rmSync(root, { recursive: true, force: true }) } catch (e) { } },
  }
  return env
}

function makeNotifier(env, extraEnv) {
  const notifierEnv = Object.assign({}, process.env, {
    DSHVIZ_NOTIFY_DRYRUN: '1',
    DSHVIZ_NOTIFY_MS: '60',
  }, extraEnv || {})
  return createNotifier({
    sessionsRoot: env.sessionsRoot,
    prefsFile: env.prefsFile,
    listSessions: env.listSessions,
    pickSession: env.pickSession,
    logFileOf: env.logFileOf,
    env: notifierEnv,
  })
}

test('createNotifier 缺少注入参数时明确报错', function () {
  assert.throws(function () { createNotifier({}) }, /sessionsRoot/)
})

test('lib/notifier.cjs 复用 zstd 模块，不反向依赖 fold.cjs', function () {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'notifier.cjs'), 'utf8')
  assert.match(src, /require\('\.\/zstd\.cjs'\)/)
  assert.ok(!/require\(\s*['"][^'"]*fold\.cjs['"]\s*\)/.test(src), '不能 require fold.cjs')
})

test('历史不补发、新回合完成时通知、截断后重建基线', async function () {
  const env = makeEnv('a')
  const n = makeNotifier(env)
  let state = null
  try {
    state = n.start()
    assert.strictEqual(n.stats().sent, 0, '启动时历史 turn/end 不应补发')
    assert.strictEqual(n.stats().watched, 1)

    appendSession(env.file, [
      { type: 'turn/start', time: 10, data: { turn: 2 } },
      { type: 'step/start', time: 11, data: { turn: 2, step: 1 } },
      { type: 'tool/call', time: 12, data: { name: 'read', callId: 'c1', turn: 2, step: 1 } },
      { type: 'turn/end', time: 13, data: { turn: 2, reason: 'done' } },
    ])
    await sleep(20)
    n.tick()
    assert.ok(n.stats().sent >= 1, '新 turn/end 应通知，实际 ' + n.stats().sent)

    const before = n.stats().sent
    /* 截断/重写成一个更短、只含历史 turn/end 的文件：重建基线，不补发 */
    writeSession(env.file, [
      { type: 'turn/start', time: 20, data: { turn: 3 } },
      { type: 'turn/end', time: 21, data: { turn: 3 } },
    ])
    await sleep(20)
    n.tick()
    assert.strictEqual(n.stats().sent, before, '截断后不应补发历史通知')
  } finally {
    if (state && state.timer) clearInterval(state.timer)
    env.cleanup()
  }
})

test('重复 start 不创建第二个轮询', function () {
  const env = makeEnv('b')
  const n = makeNotifier(env)
  const real = global.setInterval
  let calls = 0
  let state = null
  global.setInterval = function () {
    calls++
    return real.apply(global, arguments)
  }
  try {
    state = n.start()
    const again = n.start()
    assert.strictEqual(again, state, '重复 start 应返回同一实例状态')
    assert.strictEqual(calls, 1, '只应创建一个轮询定时器')
    assert.strictEqual(n.stats().started, true)
  } finally {
    global.setInterval = real
    if (state && state.timer) clearInterval(state.timer)
    env.cleanup()
  }
})

test('不同通知实例之间状态独立', async function () {
  const a = makeEnv('a')
  const b = makeEnv('b')
  const na = makeNotifier(a)
  const nb = makeNotifier(b)
  let sa = null, sb = null
  try {
    sa = na.start()
    sb = nb.start()
    assert.strictEqual(na.stats().sent, 0)
    assert.strictEqual(nb.stats().sent, 0)

    appendSession(a.file, [
      { type: 'turn/start', time: 30, data: { turn: 2 } },
      { type: 'turn/end', time: 31, data: { turn: 2 } },
    ])
    await sleep(20)
    na.tick()
    nb.tick()
    assert.strictEqual(na.stats().sent, 1, 'A 应收到自己的通知')
    assert.strictEqual(nb.stats().sent, 0, 'B 不应受到 A 的影响')

    appendSession(b.file, [
      { type: 'turn/start', time: 40, data: { turn: 2 } },
      { type: 'turn/end', time: 41, data: { turn: 2 } },
    ])
    await sleep(20)
    nb.tick()
    na.tick()
    assert.strictEqual(nb.stats().sent, 1, 'B 应收到自己的通知')
    assert.strictEqual(na.stats().sent, 1, 'A 不应重复发送')
    assert.strictEqual(na.stats().watched, 1)
    assert.strictEqual(nb.stats().watched, 1)
  } finally {
    if (sa && sa.timer) clearInterval(sa.timer)
    if (sb && sb.timer) clearInterval(sb.timer)
    a.cleanup(); b.cleanup()
  }
})

test('通知偏好：off 不发送，非法值回落 all，dry-run 不弹真实通知', function () {
  const env = makeEnv('c')
  const n = makeNotifier(env)
  let state = null
  try {
    assert.strictEqual(n.readPrefs(), 'all', '没有偏好文件时默认 all')
    fs.writeFileSync(env.prefsFile, JSON.stringify({ notify: 'off' }), 'utf8')
    assert.strictEqual(n.readPrefs(), 'off')
    fs.writeFileSync(env.prefsFile, JSON.stringify({ notify: 'bogus' }), 'utf8')
    assert.strictEqual(n.readPrefs(), 'all', '非法值回落 all')

    /* dry-run：只计数，不 spawn PowerShell */
    assert.strictEqual(n.toast('t', 'b'), true)
    assert.strictEqual(n.stats().sent, 1)
    state = n.start()
  } finally {
    if (state && state.timer) clearInterval(state.timer)
    env.cleanup()
  }
})
