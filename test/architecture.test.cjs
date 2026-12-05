/* 宿主模块化收尾：静态架构检查
 * - fold.cjs 与 lib/*.cjs 的本地 require 图无环、方向正确；
 * - 关键状态只有一个所有者（SESSIONS/REPLAY/registry 状态）；
 * - fold.cjs 的公开导出完整且类型正确。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const FOLD = path.join(ROOT, 'fold.cjs')
const LIB = path.join(ROOT, 'lib')

function localDeps(file) {
  const src = fs.readFileSync(file, 'utf8')
  const out = []
  const re = /require\(\s*['"](\.{1,2}\/[^'"]+\.cjs)['"]\s*\)/g
  let m
  while ((m = re.exec(src)) !== null) out.push(path.resolve(path.dirname(file), m[1]))
  return out
}

function rel(p) { return path.relative(ROOT, p).replace(/\\/g, '/') }

test('模块依赖图无环，且 lib 不反向依赖 fold.cjs', function () {
  const files = [FOLD].concat(fs.readdirSync(LIB).filter((n) => n.endsWith('.cjs')).map((n) => path.join(LIB, n)))
  const graph = new Map()
  for (const f of files) graph.set(f, localDeps(f))

  const visiting = new Set()
  const done = new Set()
  function visit(file) {
    if (visiting.has(file)) throw new Error('检测到循环依赖：' + rel(file))
    if (done.has(file)) return
    visiting.add(file)
    for (const dep of graph.get(file) || []) {
      if (!graph.has(dep)) throw new Error(rel(file) + ' 依赖了未知本地模块 ' + rel(dep))
      visit(dep)
    }
    visiting.delete(file)
    done.add(file)
  }
  for (const f of files) visit(f)

  for (const f of files) {
    if (f === FOLD) continue
    for (const dep of graph.get(f)) {
      assert.notStrictEqual(dep, FOLD, rel(f) + ' 不能依赖 fold.cjs')
    }
  }
})

test('fold.cjs 的依赖方向正确', function () {
  const deps = localDeps(FOLD).map(rel).sort()
  assert.deepStrictEqual(deps, [
    'lib/event-fold.cjs',
    'lib/notifier.cjs',
    'lib/session-registry.cjs',
    'lib/session-store.cjs',
    'lib/zstd.cjs',
  ].sort())

  const store = localDeps(path.join(LIB, 'session-store.cjs')).map(rel).sort()
  assert.deepStrictEqual(store, ['lib/event-fold.cjs', 'lib/zstd.cjs'].sort())
  assert.deepStrictEqual(localDeps(path.join(LIB, 'notifier.cjs')).map(rel), ['lib/zstd.cjs'])
  assert.deepStrictEqual(localDeps(path.join(LIB, 'session-registry.cjs')).map(rel), ['lib/zstd.cjs'])
  assert.deepStrictEqual(localDeps(path.join(LIB, 'event-fold.cjs')), [])
})

test('关键状态只有单一所有者，没有重复声明', function () {
  const files = [FOLD].concat(fs.readdirSync(LIB).filter((n) => n.endsWith('.cjs')).map((n) => path.join(LIB, n)))
  const rules = [
    { name: 'SESSIONS Map', re: /const SESSIONS\s*=\s*new Map/, owner: 'lib/session-store.cjs' },
    { name: 'REPLAY', re: /let REPLAY\s*=\s*null/, owner: 'lib/session-store.cjs' },
    { name: 'registry viewed', re: /const viewed\s*=\s*\{\s*id:\s*null/, owner: 'lib/session-registry.cjs' },
    { name: 'registry auto', re: /const auto\s*=\s*\{\s*id:\s*null/, owner: 'lib/session-registry.cjs' },
  ]
  for (const rule of rules) {
    const hits = files.filter((f) => rule.re.test(fs.readFileSync(f, 'utf8'))).map(rel)
    assert.deepStrictEqual(hits, [rule.owner], rule.name + ' 应只在 ' + rule.owner + '，实际 ' + hits.join(','))
  }
  const foldSrc = fs.readFileSync(FOLD, 'utf8')
  assert.ok(!/let CURRENT\b/.test(foldSrc), 'fold.cjs 不应再持有 CURRENT')
  assert.ok(!/\bREPLAY\b/.test(foldSrc), 'fold.cjs 不应再直接操作 REPLAY')
  assert.ok(!/SESSIONS\.(get|set|delete)/.test(foldSrc), 'fold.cjs 不应直接操作 SESSIONS')
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8')
    assert.ok(!/let FOLDER\b/.test(src), rel(f) + ' 不应有旧的 FOLDER 状态')
    assert.ok(!/const NOTIFY\b/.test(src), rel(f) + ' 不应有旧的 NOTIFY 全局状态')
  }
})

test('fold.cjs 公开导出完整且类型正确', function () {
  const core = require(FOLD)
  const expected = [
    'startNotifier', 'notifyStats', 'notifierTick', 'readNotifyPrefs',
    'handle', 'listSessions', 'pickSession', 'refresh', 'fold', 'makeFolder',
    'childrenOf', 'followInfo', 'noteViewed', 'zstdFrames', 'unzstdAll',
    'sessionCacheStats', 'sessionCacheLimit', 'parseSessionCacheMax',
    'setOrigin', 'setPolicy', 'startHelper', 'helperPort',
  ]
  for (const k of expected) assert.strictEqual(typeof core[k], 'function', '缺少导出 ' + k)
  assert.strictEqual(typeof core.hasZstd, 'boolean')
})

test('插件入口 index.js 可加载并导出 apply/name/inject', async function () {
  const mod = await import(pathToFileURL(path.join(ROOT, 'index.js')).href)
  assert.strictEqual(mod.name, 'dsh-visualization')
  assert.ok(Array.isArray(mod.inject) && mod.inject.indexOf('webServer') >= 0)
  assert.strictEqual(typeof mod.apply, 'function')
})
