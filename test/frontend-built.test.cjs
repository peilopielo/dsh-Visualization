/* 构建后的发行页面回归：web/index.html 必须是单文件（无外链 script），
 * 模块已内联，且能在 mock 宿主下正常渲染；同时验证挂在 /dsh-visualization 前缀下。 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const { launch } = require('../standalone/shot.cjs')
const fixtures = require('./frontend-fixtures.cjs')
const { startServer } = require('./frontend-server.cjs')

const ROOT = path.join(__dirname, '..')
const BUILT = path.join(ROOT, 'web', 'index.html')

async function verifyBuilt(opts) {
  execFileSync(process.execPath, [path.join(ROOT, 'build.cjs')], { cwd: ROOT, stdio: 'ignore' })
  const server = await startServer({
    state: fixtures.finishedState(),
    pagePath: BUILT,
    basePath: opts.basePath || '',
  })
  let page = null
  const errors = []
  try {
    page = await launch({ width: 1400, height: 900 })
    page.on('Runtime.exceptionThrown', (p) => {
      const d = p && p.exceptionDetails
      errors.push(d ? ((d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown') : 'unknown')
    })
    await page.setViewport(1400, 900)
    await page.navigate(server.url + opts.path + '?debug=1')
    try {
      await page.waitFor('window.__M && window.__M.ok === true', { timeout: 30000, label: '发行页面首帧' })
    } catch (e) {
      throw new Error(e.message + '；页面异常：' + (errors.join(' | ') || '无') +
        '；__M=' + await page.evaluate('window.__M ? JSON.stringify({ok:__M.ok,state:__M.state,err:__M.err}) : "missing"'))
    }
    await page.raf(2)

    const info = await page.evaluate(`(function () {
      var scripts = document.querySelectorAll('script[src]');
      var rings = document.querySelector('.rings');
      var r = rings ? rings.getBoundingClientRect() : null;
      return {
        externalScripts: scripts.length,
        fmt: typeof window.DSHVizFormat === 'object' && typeof window.DSHVizFormat.fmt === 'function',
        data: typeof window.DSHVizData === 'object' && typeof window.DSHVizData.createDataChannel === 'function',
        renderer: typeof window.DSHVizRenderer === 'object' && typeof window.DSHVizRenderer.createCanvasRenderer === 'function',
        rings: r ? { w: r.width, h: r.height } : null,
        turn: window.__M.turn,
        sessionKey: window.__M.sessionKey,
        pathname: location.pathname
      };
    })()`)
    assert.strictEqual(info.externalScripts, 0, '发行页面不应再有外链脚本')
    assert.strictEqual(info.fmt, true, 'format 模块应内联并可用')
    assert.strictEqual(info.data, true, 'data-channel 模块应内联并可用')
    assert.strictEqual(info.renderer, true, 'canvas-renderer 模块应内联并可用')
    assert.ok(info.rings && info.rings.w > 0 && info.rings.h > 0, '.rings 应有尺寸')
    assert.strictEqual(info.turn, 3)
    assert.strictEqual(errors.length, 0, '发行页面不应有 JS 异常：' + errors.join(' | '))
    return info
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
}

test('构建后的发行页面可独立运行（单文件、模块内联）', { timeout: 120000 }, async function () {
  const info = await verifyBuilt({ path: '/' })
  assert.strictEqual(info.pathname, '/')
})

test('构建页面在宿主 /dsh-visualization 前缀下可用', { timeout: 120000 }, async function () {
  const info = await verifyBuilt({ basePath: '/dsh-visualization', path: '/dsh-visualization/' })
  assert.strictEqual(info.pathname, '/dsh-visualization/')
  assert.strictEqual(info.turn, 3)
})
