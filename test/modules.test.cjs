/* 宿主模块化第一阶段的回归：
 * - lib/zstd.cjs、lib/event-fold.cjs 可被独立 require，且不反向依赖 fold.cjs；
 * - fold.cjs 复用同一批函数（导出身份一致）；
 * - 同一份固定模拟日志的折叠结果与重构前保存的黄金快照完全一致。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const ROOT = path.join(__dirname, '..')
const core = require(path.join(ROOT, 'fold.cjs'))
const zstd = require(path.join(ROOT, 'lib', 'zstd.cjs'))
const eventFold = require(path.join(ROOT, 'lib', 'event-fold.cjs'))

const normalize = (v) => JSON.parse(JSON.stringify(v, function (k, x) {
  return x instanceof Set ? Array.from(x).sort() : x
}))

test('lib/zstd.cjs 可独立使用：多帧切分与解压', () => {
  const a = Buffer.from(JSON.stringify({ type: 'session', id: 'x1' }) + '\n', 'utf8')
  const b = Buffer.from(JSON.stringify({ type: 'turn/start', turn: 1 }) + '\n', 'utf8')
  const buf = Buffer.concat([zlib.zstdCompressSync(a), zlib.zstdCompressSync(b)])

  const frames = zstd.zstdFrames(buf)
  assert.strictEqual(frames.length, 2)
  assert.strictEqual(zstd.zstdFrameEnd(buf, 0), frames[0].end)
  const text = zstd.unzstdAll(buf).toString('utf8')
  assert.match(text, /session/)
  assert.match(text, /turn\/start/)
  assert.strictEqual(zstd.zstdDecompress(zlib.zstdCompressSync(a)).toString('utf8'), a.toString('utf8'))
  assert.strictEqual(typeof zstd.HAS_ZSTD, 'boolean')
})

test('lib/event-fold.cjs 可独立折叠，且不反向依赖 fold.cjs', () => {
  assert.strictEqual(typeof eventFold.makeFolder, 'function')
  assert.strictEqual(typeof eventFold.fold, 'function')
  assert.strictEqual(core.fold, eventFold.fold, 'fold.cjs 应复用同一实现')
  assert.strictEqual(core.makeFolder, eventFold.makeFolder, 'makeFolder 应复用同一实现')
  assert.strictEqual(core.zstdFrames, zstd.zstdFrames, 'zstdFrames 应复用同一实现')
  assert.strictEqual(core.unzstdAll, zstd.unzstdAll)
  assert.strictEqual(core.hasZstd, zstd.HAS_ZSTD)

  for (const rel of ['lib/zstd.cjs', 'lib/event-fold.cjs']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8')
    assert.ok(!/require\(\s*['"][^'"]*fold\.cjs['"]\s*\)/.test(src), rel + ' 不能 require fold.cjs')
  }
  const foldSrc = fs.readFileSync(path.join(ROOT, 'lib', 'event-fold.cjs'), 'utf8')
  assert.ok(foldSrc.indexOf('require(') < 0, 'event-fold 是纯计算模块，不应有任何 require')
})

test('同一份模拟日志的折叠结果与重构前黄金快照一致', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'fold-golden.json'), 'utf8'))
  const viaCore = normalize(core.fold(fixture.events))
  const viaLib = normalize(eventFold.fold(fixture.events))
  assert.deepStrictEqual(viaCore, fixture.expected, 'fold.cjs 折叠结果应与黄金快照一致')
  assert.deepStrictEqual(viaLib, fixture.expected, 'lib/event-fold.cjs 折叠结果应与黄金快照一致')
})
