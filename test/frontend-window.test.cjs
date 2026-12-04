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
const CHILD = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'   /* 子会话：裸 uuid，不带 session- 前缀 */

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
  await page.waitFor(opts.ready || 'window.__M && window.__M.ok === true', { timeout: 10000, label: '页面首帧' })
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

/* 点中工具环上的一个扇区，触发工具详情 */
async function clickTool(page) {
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
  return pt
}

async function toolNames(page) {
  return page.evaluate(`(function () {
    var h = window.__HIT;
    if (!h || !h.items) return [];
    var out = [];
    h.items.forEach(function (i) {
      if (i.kind === 'tool' && i.data && i.data.name && out.indexOf(i.data.name) < 0) out.push(i.data.name);
    });
    return out;
  })()`)
}

/* 直接向 canvas 派发点击：只验证异步请求顺序，不受详情卡遮挡影响 */
async function clickToolByName(page, name) {
  const pt = await page.evaluate(`(function () {
    var h = window.__HIT;
    var it = (h.items || []).filter(function (i) { return i.kind === 'tool' && i.data && i.data.name === ${JSON.stringify(name)}; })[0];
    if (!it) return null;
    var a = (it.a0 + it.a1) / 2;
    return { x: h.ox + Math.cos(a) * it.r, y: h.oy + Math.sin(a) * it.r };
  })()`)
  assert.ok(pt, '工具环上找不到 ' + name)
  await page.evaluate(`(function () {
    var e = document.getElementById('net');
    e.dispatchEvent(new MouseEvent('click', { clientX: ${pt.x}, clientY: ${pt.y}, bubbles: true }));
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

/* ---------------- 返工：异步响应代际、SSE/轮询顺序、子会话、重放控制 ---------------- */

function replayOnState(id, title, turn) {
  const s = makeState(id, title, turn)
  const now = Date.now()
  s.replay = {
    on: true, mode: 'seq', playing: true, speed: 50, stepMs: 90,
    idx: 1, total: 8, t0: now - 2000, t1: now + 2000,
    vtime: now - 1000, pct: 0.1, done: false
  }
  return s
}

test('切换查看窗口不停止共享重放，回到该会话仍显示重放', { timeout: 120000 }, async () => {
  const server = await startServer({
    states: { [A]: replayOnState(A, '窗口 A', 1), [B]: makeState(B, '窗口 B', 2) },
    sessions: SESSIONS, defaultSession: A
  })
  let page = null
  try {
    page = await openPage(server, A)
    await waitFor(async () => (await page.evaluate("document.getElementById('rpProg').textContent")).indexOf('事件') >= 0,
      'A 显示重放进度')

    await pick(page, B)
    await waitTitle(page, '窗口 B')
    await sleep(250)
    const stops = server.requests.replayQueries.filter((q) => q.action === 'stop')
    assert.strictEqual(stops.length, 0, '切换查看窗口不应发送 stop')

    await pick(page, A)
    await waitTitle(page, '窗口 A')
    await waitFor(async () => (await page.evaluate("document.getElementById('rpProg').textContent")).indexOf('事件') >= 0,
      '回到 A 仍显示重放')
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('重放冲突提示不会被下一次渲染清除', { timeout: 120000 }, async () => {
  const server = await makeServer()
  server.setReplayReply({
    ok: false, busy: true, error: '另一个会话正在重放（单实例）',
    replay: { on: true, sid: B, idx: 1, total: 8 }
  })
  let page = null
  try {
    page = await openPage(server, A)
    await page.evaluate("document.getElementById('rpPlay').click()")
    await waitFor(() => server.requests.replayQueries.length > 0, '重放请求')
    await waitFor(async () => (await page.evaluate("document.getElementById('rpProg').textContent")).indexOf('另一个会话正在重放') >= 0,
      '冲突提示出现')

    /* 强制一次渲染：普通 render 不能把提示冲掉 */
    server.pushAll()
    await sleep(300)
    const text = await page.evaluate("document.getElementById('rpProg').textContent")
    assert.ok(text.indexOf('另一个会话正在重放') >= 0, '冲突提示应保留，实际：' + text)
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('未确定会话身份时不发送重放请求', { timeout: 120000 }, async () => {
  const server = await startServer({ state: { ok: false, error: '模拟不可读' } })
  let page = null
  try {
    page = await openPage(server, '', { ready: "window.__M && window.__M.state === 'NO DATA'" })
    assert.strictEqual(await page.evaluate('__M.sessionKey'), '')
    await page.evaluate("document.getElementById('rpPlay').click()")
    await waitFor(async () => (await page.evaluate("document.getElementById('rpProg').textContent")).indexOf('未确定当前会话') >= 0,
      '未确定会话提示')
    await sleep(200)
    assert.strictEqual(server.requests.replayQueries.length, 0, '身份未知时不应发 /replay')
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('切换会话清理旧工具详情，迟到的 /calls 响应被丢弃', { timeout: 120000 }, async () => {
  const server = await makeServer()
  server.setCallDelay(500)
  let page = null
  try {
    page = await openPage(server, A)
    await clickTool(page)
    await waitFor(() => server.requests.callQueries.length > 0, '工具详情请求')
    const q = server.requests.callQueries[0]
    assert.strictEqual(q.session, A)

    await pick(page, B)
    await waitTitle(page, '窗口 B')
    await sleep(700)

    const detail = await page.evaluate(`(function () {
      var e = document.getElementById('tdetail');
      return { on: e.classList.contains('on'), html: e.innerHTML };
    })()`)
    assert.strictEqual(detail.on, false, '切换后详情卡应关闭')
    assert.strictEqual(detail.html, '', '切换后详情卡内容应清空，不能被迟到响应写回')
    assert.strictEqual(await titleOf(page), '窗口 B')
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('自动跟随切换时迟到的旧 /state 响应不覆盖新状态', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, '', { noEventSource: true })
    await waitFor(() => server.requests.stateSessions.length >= 1, '初始轮询')

    const before = server.requests.stateSessions.length
    server.delayNextRequest(1200)
    await waitFor(() => server.requests.stateSessions.length > before, '下一次轮询发出')
    /* 这个请求的快照是 A；在它返回前把默认会话切到 B */
    server.setDefault(B)

    await waitTitle(page, '窗口 B')
    await sleep(1500)   /* 等 A 的迟到响应到达 */
    assert.strictEqual(await titleOf(page), '窗口 B', '迟到的 A 不能覆盖 B')
    assert.strictEqual(await page.evaluate('__M.sessionKey'), B)
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('查看子智能体会话不影响自动跟随', { timeout: 120000 }, async () => {
  const childState = makeState(CHILD, '子智能体', 7)
  const server = await startServer({
    states: {
      [A]: makeState(A, '窗口 A', 1),
      [B]: makeState(B, '窗口 B', 2),
      [CHILD]: childState
    },
    sessions: SESSIONS, defaultSession: A
  })
  let autoPage = null, childPage = null
  try {
    autoPage = await openPage(server, '')
    childPage = await openPage(server, CHILD)
    assert.strictEqual(await titleOf(autoPage), '窗口 A')
    assert.strictEqual(await titleOf(childPage), '子智能体')
    assert.strictEqual(await childPage.evaluate('__M.sessionKey'), CHILD)

    server.setDefault(B)
    server.pushAll()
    await waitTitle(autoPage, '窗口 B')
    await sleep(250)
    assert.strictEqual(await titleOf(childPage), '子智能体', '子会话窗口不应被默认会话变化影响')
    assert.strictEqual(server.requests.selectSessions.length, 0, '查看子会话不应调用全局 /select')
    assert.deepStrictEqual(autoPage.collectErrors(), [], '自动窗口不应有 JS 异常')
    assert.deepStrictEqual(childPage.collectErrors(), [], '子会话窗口不应有 JS 异常')
  } finally {
    await closeQuietly(autoPage, null)
    await closeQuietly(childPage, server)
  }
})

/* ---------------- 返工：实际显示会话变化、工具详情序号、重放响应身份 ---------------- */

test('自动跟随切换会话时旧详情/提示失效，但不重连 SSE', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, '')          /* 自动模式：没有 WATCH，靠自动跟随 */
    await clickTool(page)
    const opened = server.sseStats().opened
    const detailBefore = await page.evaluate("document.getElementById('tdetail').classList.contains('on')")
    assert.strictEqual(detailBefore, true, '前提：详情卡已打开')

    server.setDefault(B)
    server.pushAll()
    await waitTitle(page, '窗口 B')
    await sleep(150)

    const after = await page.evaluate(`(function () {
      var d = document.getElementById('tdetail');
      var t = document.getElementById('tip');
      return { detailOn: d.classList.contains('on'), detailHtml: d.innerHTML, tipOn: t.classList.contains('on') };
    })()`)
    assert.strictEqual(after.detailOn, false, '自动跟随切会话后详情卡应关闭')
    assert.strictEqual(after.detailHtml, '', '详情内容应清空')
    assert.strictEqual(after.tipOn, false, '悬浮提示应收起')
    assert.strictEqual(server.sseStats().opened, opened, '自动跟随不应重连 SSE')
    assert.strictEqual(await page.evaluate('__M.sessionKey'), B)
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('同一会话内连续查看两个工具，迟到的旧详情不覆盖新详情', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, A)
    const names = await toolNames(page)
    assert.ok(names.length >= 2, '前提：至少有两个工具扇区，实际 ' + JSON.stringify(names))
    const first = names[0], second = names[1]
    server.setCallDelayFor(first, 500)

    await clickToolByName(page, first)
    await waitFor(() => server.requests.callQueries.some((q) => q.tool === first), '第一个工具请求')
    await clickToolByName(page, second)
    await waitFor(() => server.requests.callQueries.some((q) => q.tool === second), '第二个工具请求')

    await sleep(800)
    const text = await page.evaluate("document.getElementById('dcalls').innerText")
    assert.ok(text.indexOf('tool=' + second) >= 0, '应显示第二个工具，实际：' + text)
    assert.ok(text.indexOf('tool=' + first) < 0, '迟到的第一个工具响应不能覆盖，实际：' + text)
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('自动跟随切换后，迟到的重放响应不再提示', { timeout: 120000 }, async () => {
  const server = await makeServer()
  server.setReplayReply({
    ok: false, busy: true, error: '另一个会话正在重放（单实例）',
    replay: { on: true, sid: B, idx: 1, total: 8 }
  })
  server.setReplayDelay(500)
  let page = null
  try {
    page = await openPage(server, '')
    await page.evaluate("document.getElementById('rpPlay').click()")
    await waitFor(() => server.requests.replayQueries.length > 0, '重放请求发出')

    server.setDefault(B)
    server.pushAll()
    await waitTitle(page, '窗口 B')
    await sleep(700)

    const text = await page.evaluate("document.getElementById('rpProg').textContent")
    assert.ok(text.indexOf('另一个会话正在重放') < 0, '切走后的旧重放响应不应提示，实际：' + text)
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})

test('切换会话后清除旧会话的重放提示', { timeout: 120000 }, async () => {
  const server = await makeServer()
  server.setReplayReply({
    ok: false, busy: true, error: '另一个会话正在重放（单实例）',
    replay: { on: true, sid: B, idx: 1, total: 8 }
  })
  let page = null
  try {
    page = await openPage(server, A)
    await page.evaluate("document.getElementById('rpPlay').click()")
    await waitFor(async () => (await page.evaluate("document.getElementById('rpProg').textContent")).indexOf('另一个会话正在重放') >= 0,
      '冲突提示出现')

    await pick(page, C)
    await waitTitle(page, '窗口 C')
    const text = await page.evaluate("document.getElementById('rpProg').textContent")
    assert.ok(text.indexOf('另一个会话正在重放') < 0, '切换后旧提示应清除，实际：' + text)
  } finally {
    await closeQuietly(page, server)
  }
})

test('数据源失效后不再使用过期会话身份操作重放', { timeout: 120000 }, async () => {
  const server = await makeServer()
  let page = null
  try {
    page = await openPage(server, '')
    assert.ok(await page.evaluate('__M.sessionKey'), '前提：自动模式已拿到会话身份')

    server.setState(A, { ok: false, error: '模拟不可读' })
    server.pushAll()
    await waitFor(async () => (await page.evaluate('__M.state')) === 'NO DATA', '页面进入 NO DATA')
    assert.strictEqual(await page.evaluate('__M.sessionKey'), '', '失效后应清空过期 sessionKey')

    const before = server.requests.replayQueries.length
    await page.evaluate("document.getElementById('rpPlay').click()")
    await waitFor(async () => (await page.evaluate("document.getElementById('rpProg').textContent")).indexOf('未确定当前会话') >= 0,
      '未确定会话提示')
    await sleep(200)
    assert.strictEqual(server.requests.replayQueries.length, before, '失效后不应再发 /replay')
    assert.deepStrictEqual(page.collectErrors(), [], '不应有 JS 异常')
  } finally {
    await closeQuietly(page, server)
  }
})
