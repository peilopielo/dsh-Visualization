/* lib/session-registry.cjs 的回归：
 * - 会话发现、日志版本、列表缓存、cwd 元数据；
 * - 主会话 / 子会话 / 分叉会话身份；
 * - CURRENT > VIEWED > AUTO > 最新 的优先级与粘性超时；
 * - 不同 registry 实例状态互不影响。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const { createSessionRegistry } = require('../lib/session-registry.cjs')

const A = 'session-aaaaaaaa-0000-0000-0000-000000000001'
const B = 'session-bbbbbbbb-0000-0000-0000-000000000002'
const C = 'session-cccccccc-0000-0000-0000-000000000003'
const CHILD = 'aaaaaaaa-1111-2222-3333-444444444444'
const FORK = 'session-ffffffff-0000-0000-0000-000000000004'

function mktmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-registry-'))
}

function writeLog(root, ws, id, opts) {
  opts = opts || {}
  const dir = path.join(root, 'sessions', ws, id)
  fs.mkdirSync(dir, { recursive: true })
  const version = opts.version || 4
  const file = path.join(dir, 'session.v' + version + '.jsonl.zstd')
  const event = opts.event || { type: 'session', time: 1, data: { id: id } }
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n', 'utf8')))
  if (opts.mtime != null) {
    const d = new Date(opts.mtime)
    fs.utimesSync(file, d, d)
  }
  return { dir: dir, file: file }
}

function registryFor(root, clock, opts) {
  return createSessionRegistry(Object.assign({
    sessionsRoot: path.join(root, 'sessions'),
    projCache: path.join(root, 'proj'),
    listTtl: 0,
    now: function () { return clock.t },
  }, opts || {}))
}

test('会话发现：日志版本、排序、cwd 与短 id', function () {
  const root = mktmp()
  try {
    const old = Date.now()
    const a4 = writeLog(root, '--ws--', A, { version: 4, mtime: old - 3000 })
    writeLog(root, '--ws--', A, { version: 5, mtime: old - 3000, event: { type: 'session', time: 2, data: { id: A } } })
    writeLog(root, '--ws--', B, { mtime: old - 1000 })
    fs.mkdirSync(path.join(root, 'proj'), { recursive: true })
    fs.writeFileSync(path.join(root, 'proj', A + '.json'), JSON.stringify({ cwd: 'D:\\project\\alpha' }))

    const reg = registryFor(root, { t: old })
    assert.strictEqual(reg.logFileOf(a4.dir), path.join(a4.dir, 'session.v5.jsonl.zstd'))

    const list = reg.listSessions(10)
    assert.strictEqual(list.length, 2)
    assert.strictEqual(list[0].id, B, '按 mtime 降序，B 更新')
    assert.strictEqual(list[1].id, A)
    assert.strictEqual(list[1].cwd, 'D:\\project\\alpha', 'cwd 来自投影缓存')
    assert.strictEqual(list[1].short, A.replace('session-', '').slice(0, 8))
    assert.strictEqual(reg.findById(B).ws, '--ws--')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('身份识别：主会话、子会话、分叉会话', function () {
  const root = mktmp()
  try {
    writeLog(root, '--ws--', A, { event: { type: 'session', time: 1, data: { id: A } } })
    writeLog(root, '--ws--', CHILD, {
      event: { type: 'session', time: 1, data: { id: CHILD, parentSession: A, delegationDepth: 1 } },
    })
    writeLog(root, '--ws--', FORK, {
      event: { type: 'session', time: 1, data: { id: FORK, parentSession: A, delegationDepth: 0 } },
    })
    const reg = registryFor(root, { t: Date.now() })

    assert.strictEqual(reg.resolveSession(CHILD).isChild, true)
    assert.strictEqual(reg.resolveSession(CHILD).id, CHILD, '子会话 id 保持裸 uuid')
    assert.strictEqual(reg.resolveSession(A).isChild, false)
    assert.strictEqual(reg.resolveSession(A).id, A, '主会话 id 带 session- 前缀')

    const childMeta = reg.sessionMeta(CHILD)
    assert.strictEqual(childMeta.isChild, true)
    assert.strictEqual(childMeta.parent, A)
    const forkMeta = reg.sessionMeta(FORK)
    assert.strictEqual(forkMeta.isChild, false)
    assert.strictEqual(forkMeta.parent, A, '分叉会话保留 parentSession，但仍是主会话目录')

    assert.strictEqual(reg.noteViewed(CHILD), false, '子会话不能改变全局跟随')
    assert.strictEqual(reg.noteViewed(FORK), true, '分叉会话是用户主动打开的，应被跟随')
    assert.strictEqual(reg.noteViewed(A), true)

    const kids = reg.childSessionsOf(A)
    assert.deepStrictEqual(kids.map(function (k) { return k.id }), [CHILD])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('跟随优先级：CURRENT > VIEWED > AUTO > 最新', function () {
  const root = mktmp()
  try {
    const t0 = 1000000
    writeLog(root, '--ws--', A, { mtime: t0 - 1000 })
    writeLog(root, '--ws--', B, { mtime: t0 - 3000 })
    writeLog(root, '--ws--', C, { mtime: t0 - 2000 })
    const clock = { t: t0 }

    const r1 = registryFor(root, clock, { viewedTtl: 5000 })
    r1.setCurrent(B)
    assert.strictEqual(r1.pickSession().id, B, 'CURRENT 优先')
    clock.t = t0 + 999999
    assert.strictEqual(r1.pickSession().id, B, 'CURRENT 不受时间影响')

    clock.t = t0
    const r2 = registryFor(root, clock, { viewedTtl: 5000 })
    r2.setViewed(C)
    assert.strictEqual(r2.pickSession().id, C, 'VIEWED 优先于自动/最新')
    /* 超过 VIEWED TTL 且 C 已安静超过 IDLE：不再粘住 C，回到最新 A */
    clock.t = t0 + 50000
    assert.strictEqual(r2.pickSession().id, A, 'VIEWED 过期后回到自动/最新')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('粘性跟随：多会话并发不跳，超时后让位给新的活跃会话', function () {
  const root = mktmp()
  try {
    const t0 = 2000000
    const a = writeLog(root, '--ws--', A, { mtime: t0 - 1000 })
    writeLog(root, '--ws--', B, { mtime: t0 - 6000 })
    const clock = { t: t0 }
    const reg = registryFor(root, clock)

    assert.strictEqual(reg.pickSession().id, B, '多会话并发时挑最早开始活动的那个')
    const info = reg.followInfo()
    assert.strictEqual(info.auto, true)
    assert.strictEqual(info.locked, true, '无 CURRENT 且多会话活动时锁定')
    assert.strictEqual(info.following, B)

    /* A 更活跃，但 B 仍在活动 → 咬住 B */
    fs.utimesSync(a.file, new Date(clock.t - 500), new Date(clock.t - 500))
    assert.strictEqual(reg.pickSession().id, B, '并发活动时保持粘性')

    /* B 安静超过 IDLE，A 重新活跃 → 让位给 A */
    clock.t = t0 + 50000
    fs.utimesSync(a.file, new Date(clock.t - 1000), new Date(clock.t - 1000))
    assert.strictEqual(reg.pickSession().id, A, '粘性超时后切到新的活跃会话')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('列表缓存按 TTL 生效，过期后重新扫描', function () {
  const root = mktmp()
  try {
    writeLog(root, '--ws--', A, { mtime: 3000000 })
    const clock = { t: 3000000 }
    const reg = registryFor(root, clock, { listTtl: 1000 })
    assert.strictEqual(reg.listSessions(10).length, 1)

    writeLog(root, '--ws--', B, { mtime: 3000000 })
    clock.t += 500
    assert.strictEqual(reg.listSessions(10).length, 1, 'TTL 内使用缓存')
    clock.t += 600
    assert.strictEqual(reg.listSessions(10).length, 2, 'TTL 过期后重新扫描')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('不同 registry 实例的 CURRENT / VIEWED / 缓存互不影响', function () {
  const root1 = mktmp()
  const root2 = mktmp()
  try {
    writeLog(root1, '--ws--', A, { mtime: 4000000 })
    writeLog(root2, '--ws--', B, { mtime: 4000000 })
    const clock = { t: 4000000 }
    const r1 = registryFor(root1, clock)
    const r2 = registryFor(root2, clock)

    r1.setCurrent(A)
    assert.strictEqual(r1.pickSession().id, A)
    assert.strictEqual(r2.pickSession().id, B, 'r2 不受 r1 的 CURRENT 影响')
    assert.strictEqual(r1.current(), A)
    assert.strictEqual(r2.current(), null)

    r2.setViewed(B)
    assert.strictEqual(r2.followInfo().viewed, B)
    assert.strictEqual(r1.followInfo().viewed, null, 'VIEWED 也不共享')

    assert.strictEqual(r1.state().current, A)
    assert.strictEqual(r2.state().current, null)
  } finally {
    fs.rmSync(root1, { recursive: true, force: true })
    fs.rmSync(root2, { recursive: true, force: true })
  }
})
