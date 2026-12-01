/* 会话完成通知的单元测试：造一个假会话目录，追加 turn/end，看是否触发 */
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

test('会话完成通知：新的 turn/end 会触发，已有历史不会补发', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-notify-'))
  const home = path.join(tmp, 'home')
  const root = path.join(tmp, 'sessions')
  const wsDir = path.join(root, '--tmp-ws--')
  const sid = 'session-11111111-2222-3333-4444-555555555555'
  const dir = path.join(wsDir, sid)
  fs.mkdirSync(dir, { recursive: true })
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')

  const frame = (events) => zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'))

  /* 历史：一轮已经开始并结束（启动时不该为它通知） */
  fs.writeFileSync(logFile, Buffer.concat([
    frame([{ type: 'session', time: 1, data: { id: sid } }]),
    frame([{ type: 'session/title', time: 2, data: { title: '旧会话' } }]),
    frame([{ type: 'turn/start', time: 3, data: { turn: 1 } }, { type: 'turn/end', time: 4, data: { turn: 1, reason: 'done' } }]),
  ]))

  /* 用独立进程的环境变量指向假目录，再 require（模块级常量在 require 时求值） */
  process.env.DSHVIZ_SESSIONS_ROOT = root
  process.env.DSH_HOME = home
  process.env.DSHVIZ_NOTIFY_DRYRUN = '1'
  process.env.DSHVIZ_NOTIFY_MS = '80'

  delete require.cache[require.resolve(path.join(__dirname, '..', 'fold.cjs'))]
  const core = require(path.join(__dirname, '..', 'fold.cjs'))

  /* 基线：startNotifier 的第一次 tick 只记位置，不补发历史 */
  core.startNotifier()
  const before = core.notifyStats().sent
  assert.strictEqual(before, 0, '历史里的 turn/end 不应补发通知')

  /* 追加一轮新的完成 */
  fs.appendFileSync(logFile, frame([
    { type: 'turn/start', time: 10, data: { turn: 2 } },
    { type: 'step/start', time: 11, data: { turn: 2, step: 1 } },
    { type: 'tool/call', time: 12, data: { name: 'read', callId: 'c1' } },
    { type: 'turn/end', time: 13, data: { turn: 2, reason: 'done' } },
  ]))

  /* 会话列表有 2 秒缓存，等它过期 */
  await new Promise((r) => setTimeout(r, 2300))
  core.notifierTick()   /* 立刻再抖一次，不必等 2 秒轮询 */
  const after = core.notifyStats().sent
  assert.ok(after >= 1, '新的 turn/end 应触发通知，实际 sent=' + after)

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('readNotifyPrefs：非法值回落 all', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-prefs-'))
  process.env.DSH_HOME = tmp
  delete require.cache[require.resolve(path.join(__dirname, '..', 'fold.cjs'))]
  const core = require(path.join(__dirname, '..', 'fold.cjs'))

  const prefsFile = path.join(tmp, 'dsh-visualization-prefs.json')
  assert.strictEqual(core.readNotifyPrefs(), 'all', '没文件时默认 all')

  fs.writeFileSync(prefsFile, JSON.stringify({ notify: 'off' }), 'utf8')
  assert.strictEqual(core.readNotifyPrefs(), 'off')

  fs.writeFileSync(prefsFile, JSON.stringify({ notify: 'bogus' }), 'utf8')
  assert.strictEqual(core.readNotifyPrefs(), 'all', '非法值要回落')

  fs.rmSync(tmp, { recursive: true, force: true })
})

test('日志被截断时重新建基线，不会把历史 turn/end 当成新的', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-trunc-'))
  const home = path.join(tmp, 'home')
  const root = path.join(tmp, 'sessions')
  const sid = 'session-99999999-8888-7777-6666-555555555555'
  const dir = path.join(root, '--tmp-ws2--', sid)
  fs.mkdirSync(dir, { recursive: true })
  const logFile = path.join(dir, 'session.v4.jsonl.zstd')
  const frame = (events) => zlib.zstdCompressSync(Buffer.from(events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8'))

  fs.writeFileSync(logFile, Buffer.concat([
    frame([{ type: 'session', time: 1, data: { id: sid } }]),
    frame([{ type: 'turn/start', time: 3, data: { turn: 1 } }, { type: 'turn/end', time: 4, data: { turn: 1 } }]),
  ]))

  process.env.DSHVIZ_SESSIONS_ROOT = root
  process.env.DSH_HOME = home
  process.env.DSHVIZ_NOTIFY_DRYRUN = '1'
  delete require.cache[require.resolve(path.join(__dirname, '..', 'fold.cjs'))]
  const core = require(path.join(__dirname, '..', 'fold.cjs'))

  core.startNotifier()
  const sent0 = core.notifyStats().sent

  /* 换成一个更短的文件（模拟截断/重建），里面只有旧的 turn/end */
  fs.writeFileSync(logFile, frame([{ type: 'turn/start', time: 3, data: { turn: 1 } }, { type: 'turn/end', time: 4, data: { turn: 1 } }]))
  await new Promise((r) => setTimeout(r, 2300))
  core.notifierTick()
  const sent1 = core.notifyStats().sent
  assert.strictEqual(sent1, sent0, '截断后重读历史不应触发通知')

  fs.rmSync(tmp, { recursive: true, force: true })
})
