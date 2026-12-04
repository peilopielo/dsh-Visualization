/* 窗口隔离的前端回归：node --test test/frontend-window.test.cjs
 *
 * 用两个独立的无头页面模拟两个窗口：
 * - 各自手动选择会话时互不影响；
 * - 切换会话时旧响应不能回写、SSE 不重复；
 * - 工具详情 / 重放带上当前窗口的会话；
 * - 自动模式仍然跟随宿主的默认会话。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')

const { launch } = require('../standalone/shot.cjs')
const fixtures = require('./frontend-fixtures.cjs')
const { startServer } = require('./frontend-server.cjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const A = 'session-aaaa1111-0000-0000-0000-000000000001'
const B = 'session-bbbb2222-0000-0000-0000-000000000002'
const C = 'session-cccc3333-0000-0000-0000-000000000003'

function clone(o) { return JSON.parse(JSON.stringify(o)) }

function makeState(id, title, turn) {
  const s = clone(fixtures.finishedState())
  s.session.id = id
  s.sessionKey = id
  s.session.title = title
  s.turn = turn
  return s
}

const SESSIONS = [
  { id: A, ws: '--win--', cwd: 'D:\\win-a', short: 'aaaa1111', mtime: Date.now() },
  { id: B, ws: '--win--', cwd: 'D:\\win-b', short: 'bbbb2222', mtime: Date.now() - 1000 },
  { id: C, ws: '--win--', cwd: 'D:\\win-c', short: 'cccc3333', mtime: Date.now() - 2000 },
]

function makeServer(opts) {
  return startServer(Object.assign({
    states: { [A]: makeState(A, '窗口 A', 1), [B]: makeState(B, '窗口 B', 2), [C]: makeState(C, '窗口 C', 3) },
    sessions: SESSIONS,
    defaultSession: A,
  }, opts || {}))
}

async function openPage(server, session, opts) {
  opts = opts || {}
  const width = opts.width || 1400
  const height = opts.height || 900
  const page = await launch({ width: width, height: height })
  const errors = []
  page.on('Runtime.exceptionThrown', (p) => {
    const d = p && p.exceptionDetails
    errors.push(d ? ((d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown') : 'unknown')
  })
  page.collectErrors = () => errors
  if (opts.noEventSource) {
    /* 强制退回轮询：用来验证迟到的 /state 响应不会覆盖新会话 */
    await page.send('Page.addScriptToEvaluateOnNewDocument', { source: 'window.EventSource = undefined;' })
  }
  const q = session ? '?session=' + encodeURIComponent(session) + '&debug=1' : '?debug=1'
  await page.setViewport(width, height)
  await page.navigate(server.url + '/' + q)
  await page.waitFor('window.__M && window.__M.ok === true', { timeout: 10000, label: '页面首帧' })
  await page.raf(2)
  return page
}

async function pick(page, id) {
  await page.evaluate(`(function () {
    var s = document.getElementById('pick');
    s.value = ${JSON.stringify(id)};
    s.dispatchEvent(new Event('change', { bubbles: true }));
    return s.value;
  })()`)
}

async function titleOf(page) {
  return page.evaluate("(function () { var e = document.getElementById('tTitle'); return e ? e.textContent : null })()")
}

async function waitTitle(page, title) {
  await page.waitFor(`(function () { var e = document.getElementById('tTitle'); return e && e.textContent === ${JSON.stringify(title)} })()`, {
    timeout: 8000, label: '标题变成 ' + title
  })
}

async function waitFor(fn, label, timeout) {
  const end = Date.now() + (timeout || 5000)
  while (Date.now() < end) {
    if (await fn()) return
    await sleep(50)
  }
  throw new Error('等待超时：' + label)
}

async function closeQuietly(page, server) {
  if (page) { try { await page.close() } catch (e) { } }
  if (server) { try { await server.close() } catch (e) { } }
}

test('两个窗口分别查看 A、B，切换其中一个不影响另一个', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let p1 = null, p2 = null
  try {
    p1 = await openPage(server, A)
    p2 = await openPage(server, B)
    assert.strictEqual(await titleOf(p1), '窗口 A')
    assert.strictEqual(await titleOf(p2), '窗口 B')
    assert.strictEqual(await p1.evaluate('__M.sessionKey'), A)
    assert.strictEqual(await p2.evaluate('__M.sessionKey'), B)

    /* 窗口 1 切到 C：窗口 2 必须仍是 B */
    await pick(p1, C)
    await waitTitle(p1, '窗口 C')
    await sleep(200)
    assert.strictEqual(await titleOf(p2), '窗口 B', '窗口 2 不应被窗口 1 的切换带动')
    assert.strictEqual(await p2.evaluate('__M.sessionKey'), B)

    /* 窗口 2 切到 A：窗口 1 仍是 C */
    await pick(p2, A)
    await waitTitle(p2, '窗口 A')
    await sleep(200)
    assert.strictEqual(await titleOf(p1), '窗口 C', '窗口 1 不应被窗口 2 的切换带动')
    assert.strictEqual(await p1.evaluate('__M.sessionKey'), C)

    assert.deepStrictEqual(p1.collectErrors(), [], '窗口 1 不应有 JS 异常')
    assert.deepStrictEqual(p2.collectErrors(), [], '窗口 2 不应有 JS 异常')
  } finally {
    await closeQuietly(p1, null)
    await closeQuietly(p2, server)
  }
})

test('切换会话时旧响应不能覆盖新会话', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, A, { noEventSource: true })
    server.setDelay(C, 600)

    /* 先切到慢速的 C，再立刻切到 B：C 的迟到响应必须被丢弃 */
    await pick(page, C)
    await sleep(30)
    await pick(page, B)
    await waitTitle(page, '窗口 B')
    await sleep(900)

    assert.strictEqual(await titleOf(page), '窗口 B', '迟到的 C 响应不能覆盖 B')
    assert.strictEqual(await page.evaluate('__M.sessionKey'), B)
    assert.ok(server.requests.stateSessions.indexOf(C) >= 0, 'C 的请求确实发出过')
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('切换后只保留一条 SSE 连接', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, A)
    await waitFor(() => server.sseStats().active === 1, '初始 SSE 连接')

    await pick(page, C)
    await waitTitle(page, '窗口 C')
    await pick(page, B)
    await waitTitle(page, '窗口 B')

    await waitFor(() => server.sseStats().active === 1 && server.sseStats().closed >= 2, '旧 SSE 关闭、只剩一条')
    const st = server.sseStats()
    assert.strictEqual(st.active, 1, '最终应只有一条 SSE 连接')
    assert.ok(st.max <= 2, '切换过程中最多短暂并存两条，实际 ' + st.max)
    assert.ok(st.opened >= 3, '每次切换应重连一次，实际 opened=' + st.opened)
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('工具详情与重放使用当前窗口的会话', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, A)

    /* 重放：页面应带 session=A */
    await page.evaluate("document.getElementById('rpPlay').click()")
    await waitFor(() => server.requests.replayQueries.length > 0, '重放请求')
    const rq = server.requests.replayQueries[server.requests.replayQueries.length - 1]
    assert.strictEqual(rq.session, A, '重放应带当前窗口会话')

    /* 工具详情：点中工具环的扇区，/calls 应带 session=A */
    const pt = await page.evaluate(`(function () {
      var h = window.__HIT;
      if (!h || !h.items) return null;
      var items = h.items.filter(function (i) { return i.kind === 'tool'; });
      for (var k = 0; k < items.length; k++) {
        var it = items[k];
        var a = (it.a0 + it.a1) / 2;
        var x = h.ox + Math.cos(a) * it.r;
        var y = h.oy + Math.sin(a) * it.r;
        if (y > 80 && y < window.innerHeight - 80 && x > 40 && x < window.innerWidth - 460) {
          return { x: x, y: y };
        }
      }
      return null;
    })()`)
    assert.ok(pt, '应能在工具环上找到一个可点击点')
    await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y, button: 'none' })
    await page.send('Input.dispatchMouseEvent', {
      type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', buttons: 1, clickCount: 1
    })
    await page.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', buttons: 0, clickCount: 1
    })
    await waitFor(() => server.requests.callQueries.length > 0, '工具详情请求')
    const cq = server.requests.callQueries[server.requests.callQueries.length - 1]
    assert.strictEqual(cq.session, A, '工具详情应带当前窗口会话')
    assert.ok(cq.tool, '工具详情应带工具名')
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('自动模式跟随默认会话，手动窗口不受影响', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let autoPage = null, manualPage = null
  try {
    autoPage = await openPage(server, '')
    assert.strictEqual(await titleOf(autoPage), '窗口 A', '自动模式应显示默认会话 A')
    assert.strictEqual(await autoPage.evaluate("document.getElementById('pick').value"), '', '自动模式下拉应为「自动」')

    /* 宿主把默认会话切到 B 并推送：自动窗口跟随 */
    server.setDefault(B)
    server.pushAll()
    await waitTitle(autoPage, '窗口 B')
    assert.strictEqual(await autoPage.evaluate('__M.sessionKey'), B)

    /* 手动窗口固定在 C，默认会话再变也不受影响 */
    manualPage = await openPage(server, C)
    assert.strictEqual(await titleOf(manualPage), '窗口 C')
    server.setDefault(A)
    server.pushAll()
    await sleep(300)
    assert.strictEqual(await titleOf(manualPage), '窗口 C', '手动窗口不应跟随默认会话变化')
    assert.strictEqual(await titleOf(autoPage), '窗口 A', '自动窗口应跟随到 A')

    assert.ok(server.requests.stateSessions.indexOf('') >= 0, '自动窗口应发出不带 session 的请求')
    assert.deepStrictEqual(autoPage.collectErrors(), [], '自动窗口不应有 JS 异常')
    assert.deepStrictEqual(manualPage.collectErrors(), [], '手动窗口不应有 JS 异常')
  } finally {
    await closeQuietly(autoPage, null)
    await closeQuietly(manualPage, server)
  }
})
