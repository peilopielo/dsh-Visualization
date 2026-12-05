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
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const SRC = path.join(ROOT, 'standalone', 'instrument.html')
const OUT = path.join(ROOT, 'web', 'index.html')
const BUILD = path.join(ROOT, 'build.cjs')

test('standalone 页面引用三个前端模块', function () {
  const src = fs.readFileSync(SRC, 'utf8')
  assert.match(src, /<script src="modules\/format\.js"><\/script>/)
  assert.match(src, /<script src="modules\/data-channel\.js"><\/script>/)
  assert.match(src, /<script src="modules\/canvas-renderer\.js"><\/script>/)
  assert.ok(fs.existsSync(path.join(ROOT, 'standalone', 'modules', 'format.js')))
  assert.ok(fs.existsSync(path.join(ROOT, 'standalone', 'modules', 'data-channel.js')))
  assert.ok(fs.existsSync(path.join(ROOT, 'standalone', 'modules', 'canvas-renderer.js')))
})

test('build 内联语言包与模块，产物为单文件且接口相对', function () {
  execFileSync(process.execPath, [BUILD], { cwd: ROOT, stdio: 'ignore' })
  const html = fs.readFileSync(OUT, 'utf8')

  assert.strictEqual((html.match(/<script[^>]+src="/g) || []).length, 0, '构建产物不应再有外链脚本')
  assert.match(html, /DSHVizFormat/)
  assert.match(html, /DSHVizData/)
  assert.match(html, /DSHVizRenderer/)
  assert.match(html, /function createDataChannel/)
  assert.match(html, /function createCanvasRenderer/)
  assert.match(html, /modules\/format\.js/)
  assert.match(html, /modules\/data-channel\.js/)
  assert.match(html, /modules\/canvas-renderer\.js/)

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

test('模块缺失时构建失败，且不覆盖上一次有效产物', function () {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshviz-build-'))
  try {
    fs.mkdirSync(path.join(tmp, 'standalone', 'modules'), { recursive: true })
    fs.mkdirSync(path.join(tmp, 'web'), { recursive: true })
    fs.copyFileSync(BUILD, path.join(tmp, 'build.cjs'))
    fs.copyFileSync(SRC, path.join(tmp, 'standalone', 'instrument.html'))
    fs.cpSync(path.join(ROOT, 'standalone', 'i18n'), path.join(tmp, 'standalone', 'i18n'), { recursive: true })
    /* 故意只放 format.js，缺 data-channel.js */
    fs.copyFileSync(
      path.join(ROOT, 'standalone', 'modules', 'format.js'),
      path.join(tmp, 'standalone', 'modules', 'format.js')
    )
    const oldHtml = '<!doctype html><title>old valid build</title>'
    fs.writeFileSync(path.join(tmp, 'web', 'index.html'), oldHtml, 'utf8')

    let r = spawnSync(process.execPath, [path.join(tmp, 'build.cjs')], { cwd: tmp, encoding: 'utf8' })
    assert.notStrictEqual(r.status, 0, '缺模块时构建应失败')
    assert.match(String(r.stderr || ''), /build 失败|缺少/, '应说明失败原因')
    assert.strictEqual(fs.readFileSync(path.join(tmp, 'web', 'index.html'), 'utf8'), oldHtml,
      '失败时不能破坏上一次有效产物')

    /* 补齐模块后应成功覆盖 */
    for (const m of ['data-channel.js', 'canvas-renderer.js']) {
      fs.copyFileSync(
        path.join(ROOT, 'standalone', 'modules', m),
        path.join(tmp, 'standalone', 'modules', m)
      )
    }
    r = spawnSync(process.execPath, [path.join(tmp, 'build.cjs')], { cwd: tmp, encoding: 'utf8' })
    assert.strictEqual(r.status, 0, '模块齐全后应构建成功：' + String(r.stderr || ''))
    const html = fs.readFileSync(path.join(tmp, 'web', 'index.html'), 'utf8')
    assert.notStrictEqual(html, oldHtml)
    assert.match(html, /createDataChannel/)
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch (e) { }
  }
})
