/* 前端构建回归：
 * - standalone 页面仍引用 modules/*.js；
 * - build.cjs 把语言包与模块内联成单个 HTML（无外链 script）；
 * - 接口路径保持相对（插件前缀下可用）；
 * - 构建产物可重复生成（连续两次一致）。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'standalone', 'instrument.html')
const OUT = path.join(ROOT, 'web', 'index.html')
const BUILD = path.join(ROOT, 'build.cjs')

test('standalone 页面引用两个前端模块', function () {
  const src = fs.readFileSync(SRC, 'utf8')
  assert.match(src, /<script src="modules\/format\.js"><\/script>/)
  assert.match(src, /<script src="modules\/data-channel\.js"><\/script>/)
  assert.ok(fs.existsSync(path.join(ROOT, 'standalone', 'modules', 'format.js')))
  assert.ok(fs.existsSync(path.join(ROOT, 'standalone', 'modules', 'data-channel.js')))
})

test('build 内联语言包与模块，产物为单文件且接口相对', function () {
  execFileSync(process.execPath, [BUILD], { cwd: ROOT, stdio: 'ignore' })
  const html = fs.readFileSync(OUT, 'utf8')

  assert.strictEqual((html.match(/<script[^>]+src="/g) || []).length, 0, '构建产物不应再有外链脚本')
  assert.match(html, /DSHVizFormat/)
  assert.match(html, /DSHVizData/)
  assert.match(html, /function createDataChannel/)
  assert.match(html, /modules\/format\.js/)
  assert.match(html, /modules\/data-channel\.js/)

  for (const ep of ['sessions', 'state', 'savehtml']) {
    assert.ok(html.indexOf("'/" + ep + "'") < 0, '接口 ' + ep + ' 应改成相对路径')
  }
  for (const ep of ['replay', 'calls', 'select']) {
    assert.ok(html.indexOf("'/" + ep + "?") < 0, '接口 ' + ep + ' 应改成相对路径')
  }
})

test('连续两次构建产物一致', function () {
  execFileSync(process.execPath, [BUILD], { cwd: ROOT, stdio: 'ignore' })
  const a = fs.readFileSync(OUT, 'utf8')
  execFileSync(process.execPath, [BUILD], { cwd: ROOT, stdio: 'ignore' })
  const b = fs.readFileSync(OUT, 'utf8')
  assert.strictEqual(a, b, '构建应可重复，无时间戳/随机内容')
})
