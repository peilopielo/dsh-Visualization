/* 前端自动化回归测试：node --test test/frontend.test.cjs
 *
 * 用无头浏览器（Edge/Chrome，CDP over pipes）打开 standalone/instrument.html，
 * 数据来自 test/frontend-fixtures.cjs 的固定模拟会话，经 test/frontend-server.cjs 提供。
 * 每个用例都会检查：JS 异常、Canvas 是否真的画了东西、页面是否空白。
 *
 * 失败时会在 shots/frontend/ 下留一张失败截图（shots/ 已被 .gitignore 忽略）。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const path = require('node:path')

const { launch } = require('../standalone/shot.cjs')
const fixtures = require('./frontend-fixtures.cjs')
const { startServer } = require('./frontend-server.cjs')

const SHOTS = path.join(__dirname, '..', 'shots', 'frontend')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- 页面会话 ---------------- */

async function openPage(server, opts) {
  opts = opts || {}
  const width = opts.width || 1600
  const height = opts.height || 1000
  const page = await launch({ width: width, height: height })
  try {
    const errors = []
    const consoleErrors = []

    page.on('Runtime.exceptionThrown', (p) => {
      const d = p && p.exceptionDetails
      errors.push(d ? ((d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown') : 'unknown')
    })
    page.on('Runtime.consoleAPICalled', (p) => {
      if (p && p.type === 'error') {
        consoleErrors.push((p.args || []).map((a) => a.value || a.description || '').join(' '))
      }
    })

    /* 在页面脚本之前装好错误收集器：首帧异常也要被抓到 */
    await page.send('Page.addScriptToEvaluateOnNewDocument', {
      source: [
        'window.__TEST_ERRORS = [];',
        "window.addEventListener('error', function (e) { window.__TEST_ERRORS.push('error: ' + (e.message || (e.error && e.error.message) || 'unknown')); });",
        "window.addEventListener('unhandledrejection', function (e) { window.__TEST_ERRORS.push('rejection: ' + String((e.reason && (e.reason.stack || e.reason.message)) || e.reason)); });"
      ].join('\n')
    })

    await page.setViewport(width, height)
    await page.navigate(server.url + '/?debug=1')
    await page.waitFor(opts.ready || 'window.__M && window.__M.ok === true', {
      timeout: opts.readyTimeout || 10000,
      label: '页面完成首次渲染'
    })
    await page.raf(2)

    page.collectErrors = async function () {
      let fromPage = []
      try { fromPage = await page.evaluate('window.__TEST_ERRORS || []') } catch (e) { }
      return Array.from(new Set(errors.concat(consoleErrors, fromPage || [])))
    }
    return page
  } catch (e) {
    /* 初始化失败也要关掉已启动的浏览器、删掉临时 profile */
    try { await page.close() } catch (e2) { }
    throw e
  }
}

/* 失败时留截图：先截图、再由调用方关页面 */
async function withPage(name, fixture, opts, fn) {
  const server = await startServer({ state: fixture })
  let page = null
  try {
    page = await openPage(server, opts)
    await fn(page, server)
  } catch (e) {
    if (page) {
      try {
        fs.mkdirSync(SHOTS, { recursive: true })
        await page.screenshot(path.join(SHOTS, 'failure-' + name + '.png'))
      } catch (e2) { /* 截图失败不掩盖原始错误 */ }
    }
    throw e
  } finally {
    if (page) { try { await page.close() } catch (e3) { } }
    try { await server.close() } catch (e4) { }
  }
}

/* ---------------- 断言工具 ---------------- */

async function assertNoJSErrors(page, label) {
  const errs = await page.collectErrors()
  assert.strictEqual(errs.length, 0, label + '：页面出现 ' + errs.length + ' 个 JS 异常\n  - ' + errs.join('\n  - '))
}

async function canvasStats(page) {
  return page.evaluate(`(function () {
    var c = document.getElementById('net');
    if (!c) return { missing: true };
    var w = c.width, h = c.height;
    if (!w || !h) return { w: w, h: h, lit: 0, total: 0, ratio: 0 };
    var ctx = c.getContext('2d');
    var d;
    try { d = ctx.getImageData(0, 0, w, h).data } catch (e) { return { error: String(e), w: w, h: h } }
    var lit = 0, total = 0;
    for (var i = 3; i < d.length; i += 28) { total++; if (d[i] > 8) lit++ }
    return { w: w, h: h, lit: lit, total: total, ratio: total ? lit / total : 0 };
  })()`)
}

/* Canvas 有内容 + 页面文字非空；任一不成立都算"空白"，直接失败 */
async function assertPagePainted(page, label) {
  const st = await canvasStats(page)
  assert.ok(st && !st.missing, label + '：页面上找不到 #net canvas')
  assert.ok(!st.error, label + '：读取 canvas 像素失败（' + st.error + '）')
  assert.ok(st.w > 100 && st.h > 100, label + '：canvas 尺寸异常（' + st.w + 'x' + st.h + '）')
  const pct = (st.ratio * 100).toFixed(2)
  assert.ok(st.ratio > 0.01, label + '：canvas 看起来是空白（亮像素占比 ' + pct + '%）')

  const info = await page.evaluate(`(function () {
    var b = document.body;
    var dash = document.querySelector('.dash');
    var rings = document.querySelector('.rings');
    var r = rings ? rings.getBoundingClientRect() : null;
    return {
      text: (b.innerText || '').trim().length,
      dash: !!dash,
      rings: r ? { w: r.width, h: r.height } : null
    };
  })()`)
  assert.ok(info.dash, label + '：.dash 布局节点不存在')
  assert.ok(info.rings && info.rings.w > 0 && info.rings.h > 0,
    label + '：.rings 尺寸为 0（坑表第 7 条），canvas 会直接停止绘制')
  assert.ok(info.text > 200, label + '：页面文字过少（' + info.text + ' 字符），疑似空白页')

  /* draw() 内部的异常被 RAF 循环自己 catch 到 window.__DRAWERR，不会冒泡到 window.onerror，
     所以必须单独断言；顺便确认 ?debug=1 的调试面真的挂上了，避免断言空转。 */
  const dbg = await page.evaluate('!!(window.__draw && window.__M)')
  assert.ok(dbg, label + '：调试面未挂载（需要 ?debug=1），无法检查 window.__DRAWERR')
  const drawErr = await page.evaluate('window.__DRAWERR || null')
  assert.strictEqual(drawErr, null,
    label + '：draw() 内部绘制异常（window.__DRAWERR）：' + String(drawErr).split('\n')[0])
}

async function textOf(page, sel) {
  return page.evaluate(`(function () {
    var e = document.querySelector(${JSON.stringify(sel)});
    return e ? e.textContent : null;
  })()`)
}

async function countOf(page, sel) {
  return page.evaluate(`document.querySelectorAll(${JSON.stringify(sel)}).length`)
}

/* 真实鼠标点击（走浏览器命中链路，不用合成事件绕过） */
async function clickAt(page, sel) {
  const box = await page.evaluate(`(function () {
    var e = document.querySelector(${JSON.stringify(sel)});
    if (!e) return null;
    var r = e.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  })()`)
  assert.ok(box, '找不到可点击元素：' + sel)
  assert.ok(box.w > 0 && box.h > 0, '元素不可见，无法点击：' + sel)
  await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' })
  await page.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1
  })
  await page.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1
  })
  await sleep(40)
}

async function hitKinds(page) {
  return page.evaluate(`(function () {
    var h = window.__HIT;
    return h && h.items ? h.items.map(function (i) { return i.kind }) : [];
  })()`)
}

async function waitForHits(page, expr, label) {
  await page.waitFor('window.__HIT && window.__HIT.items && (' + expr + ')', {
    timeout: 5000, label: label || '命中表更新'
  })
}

/* ---------------- 1. 首次加载 + 空数据 ---------------- */

test('前端 · 首次加载与空数据状态', { timeout: 120000 }, async () => {
  await withPage('empty', fixtures.emptyState(), {}, async (page) => {
    const m = await page.evaluate('({ ok: __M.ok, turn: __M.turn, step: __M.step, state: __M.state, open: __M.turnOpen })')
    assert.strictEqual(m.ok, true, '页面应成功应用 /state（实际 __M.ok=' + m.ok + '）')
    assert.strictEqual(m.turn, 0, '空数据会话轮次应为 0')
    assert.strictEqual(m.open, false, '空数据会话不应处于执行中')

    assert.strictEqual(await textOf(page, '#tTurn'), '0', '顶栏轮次应显示 0')
    assert.strictEqual(await textOf(page, '#tStep'), '0', '顶栏步骤应显示 0')
    assert.strictEqual(await textOf(page, '#tTools'), '0', '顶栏工具调用应显示 0')
    assert.strictEqual(await textOf(page, '#tSkills'), '0', '顶栏技能应显示 0')
    assert.match(await textOf(page, '#tState'), /IDLE/, '空数据状态徽标应为 IDLE')
    assert.strictEqual(await textOf(page, '#tTitle'), '前端回归 · 空数据', '顶栏标题应来自 session/title')

    assert.match(await textOf(page, '#turnTable'), /还没有轮次/, '轮次时间线应显示空态提示')
    assert.match(await textOf(page, '#rows'), /暂无事件/, '事件表应显示空态提示')
    assert.match(await textOf(page, '#taskTable'), /无后台任务/, '任务表应显示空态提示')
    assert.match(await textOf(page, '#callTable'), /还没有工具调用/, '工具表应显示空态提示')

    await assertPagePainted(page, '空数据状态')
    await assertNoJSErrors(page, '空数据状态')
  })
})

/* ---------------- 2. 会话执行中 ---------------- */

test('前端 · 会话执行中状态', { timeout: 120000 }, async () => {
  await withPage('running', fixtures.runningState(), {}, async (page) => {
    const m = await page.evaluate('({ state: __M.state, open: __M.turnOpen, turn: __M.turn, tools: __M.tools.length })')
    assert.strictEqual(m.state, 'TOOL', '执行中且有未返回工具调用时状态应为 TOOL')
    assert.strictEqual(m.open, true, '执行中的会话 turnOpen 应为 true')
    assert.strictEqual(m.turn, 2, '当前应处于第 2 轮')
    assert.ok(m.tools >= 3, '应折叠出工具调用记录（实际 ' + m.tools + '）')

    assert.strictEqual(await textOf(page, '#tState'), 'TOOL', '顶栏状态应显示 TOOL')
    assert.strictEqual(await textOf(page, '#cState'), 'TOOL', '中心状态应显示 TOOL')
    assert.match(await textOf(page, '#tTasks'), /^\d+\.\d+s$/, '本步耗时应是秒数')

    assert.strictEqual(await countOf(page, '#tstrip i.cur'), 1, '进度条应有一段「当前轮」高亮')
    const pending = await page.evaluate('__M.tools.filter(function (t) { return t.ms == null }).length')
    assert.ok(pending >= 1, '应有一个还没返回的工具调用（实际 ' + pending + '）')
    const runningJobs = await page.evaluate('__M.jobs.filter(function (j) { return j.state === "RUN" }).length')
    assert.strictEqual(runningJobs, 1, '应有一个运行中的后台任务')

    await assertPagePainted(page, '执行中状态')
    await assertNoJSErrors(page, '执行中状态')
  })
})

/* ---------------- 3. 会话已完成 ---------------- */

test('前端 · 会话已完成状态', { timeout: 120000 }, async () => {
  await withPage('finished', fixtures.finishedState(), {}, async (page) => {
    const m = await page.evaluate('({ state: __M.state, open: __M.turnOpen, turns: (__M.turnsList || []).length })')
    assert.strictEqual(m.open, false, '已完成的会话 turnOpen 应为 false')
    assert.strictEqual(m.turns, 3, '应有 3 轮记录')
    assert.strictEqual(m.state, 'IDLE', '完成后的状态应为 IDLE')

    assert.match(await textOf(page, '#tState'), /^✓\s*本轮完成$/, '顶栏应显示「本轮完成」')
    assert.strictEqual(await textOf(page, '#cState'), '本轮完成', '中心应显示「本轮完成」')
    assert.strictEqual(await countOf(page, '#tstrip i.cur'), 0, '完成后不应有当前轮高亮')
    assert.strictEqual(await countOf(page, '#turnTable .row2'), 3, '轮次时间线应有 3 行')

    const cmp = await page.evaluate(`(function () {
      var e = document.querySelector('#ctxCmp');
      return e ? { display: getComputedStyle(e).display, text: e.textContent } : null;
    })()`)
    assert.ok(cmp && cmp.display !== 'none', '发生压缩后应显示压缩摘要行')
    assert.match(cmp.text, /压缩/, '压缩摘要行应写明压缩次数')

    const rt = await page.evaluate(`(function () {
      var e = document.querySelector('#rtBlock');
      var s = document.querySelector('#rtSandbox');
      return { display: e ? getComputedStyle(e).display : null, sandbox: s ? s.textContent : null };
    })()`)
    assert.ok(rt.display !== 'none', '有沙箱/权限信息时应显示运行时块')
    assert.strictEqual(rt.sandbox, 'danger-full-access', '沙箱模式应来自 sandbox/mode 事件')

    const stats = await page.evaluate('__M.toolStats.length')
    assert.strictEqual(await countOf(page, '#callTable .rw'), stats + 1, '工具统计行数应等于工具种类 + 表头')

    await assertPagePainted(page, '已完成状态')
    await assertNoJSErrors(page, '已完成状态')
  })
})

/* ---------------- 4. 七环绘制与开关 ---------------- */

test('前端 · 七环绘制与开关交互', { timeout: 120000 }, async () => {
  await withPage('rings', fixtures.finishedState(), {}, async (page) => {
    assert.strictEqual(await countOf(page, '#ringToggles [data-ring]'), 7, '应有七环开关')
    await waitForHits(page, 'window.__HIT.items.length > 0', '首帧命中表')

    let kinds = await hitKinds(page)
    for (const k of ['turn', 'step', 'skill', 'tool']) {
      assert.ok(kinds.indexOf(k) >= 0, '默认可见的环应登记命中：' + k + '（实际 ' + kinds.join(',') + '）')
    }
    for (const k of ['job', 'approval', 'change', 'deliv']) {
      assert.ok(kinds.indexOf(k) < 0, '默认隐藏的环不应登记命中：' + k)
    }

    /* 打开 ⑤⑥⑦ */
    await clickAt(page, '#ringToggles [data-ring="4"]')
    await clickAt(page, '#ringToggles [data-ring="5"]')
    await clickAt(page, '#ringToggles [data-ring="6"]')
    await page.raf(3)
    await waitForHits(page, [
      "['job','approval'].every(function (k) { return window.__HIT.items.some(function (i) { return i.kind === k }) })",
      "window.__HIT.items.some(function (i) { return i.kind === 'change' || i.kind === 'deliv' })"
    ].join(' && '), '⑤⑥⑦ 环登记命中')

    kinds = await hitKinds(page)
    for (const k of ['turn', 'step', 'skill', 'tool', 'job', 'approval']) {
      assert.ok(kinds.indexOf(k) >= 0, '七环开启后应登记命中：' + k)
    }
    assert.ok(kinds.indexOf('change') >= 0 || kinds.indexOf('deliv') >= 0, '变更环应登记命中')

    const onCount = await page.evaluate(`document.querySelectorAll('#ringToggles [data-ring].on').length`)
    assert.strictEqual(onCount, 7, '七个环开关都应为选中态（实际 ' + onCount + '）')

    /* 关掉 ① 会话环：命中表里不应再有 turn */
    await clickAt(page, '#ringToggles [data-ring="0"]')
    await page.raf(3)
    await waitForHits(page,
      "!window.__HIT.items.some(function (i) { return i.kind === 'turn' })",
      '关闭会话环后命中表移除 turn')
    const offClass = await page.evaluate(`document.querySelector('#ringToggles [data-ring="0"]').className`)
    assert.ok(!/\bon\b/.test(offClass), '关闭后会话环开关应失去选中态（实际 class="' + offClass + '"）')

    /* 再打开：turn 回来 */
    await clickAt(page, '#ringToggles [data-ring="0"]')
    await page.raf(3)
    await waitForHits(page, "window.__HIT.items.some(function (i) { return i.kind === 'turn' })",
      '重新打开会话环后命中表恢复 turn')

    await assertPagePainted(page, '七环交互后')
    await assertNoJSErrors(page, '七环交互')
  })
})

/* ---------------- 5. 设置面板 ---------------- */

test('前端 · 设置面板打开与关闭', { timeout: 120000 }, async () => {
  await withPage('settings', fixtures.finishedState(), {}, async (page) => {
    const panel = () => page.evaluate(`(function () {
      var e = document.querySelector('#cfgPanel');
      if (!e) return null;
      var r = e.getBoundingClientRect();
      return { display: getComputedStyle(e).display, inline: e.style.display, w: r.width, h: r.height };
    })()`)

    let p = await panel()
    assert.ok(p, '页面上应有 #cfgPanel')
    assert.strictEqual(p.display, 'none', '设置面板初始应关闭')

    await clickAt(page, '#cfgBtn')
    await page.raf(2)
    p = await panel()
    assert.notStrictEqual(p.display, 'none', '点击设置按钮后应打开面板')
    assert.ok(p.w > 300 && p.h > 100, '打开后的面板应可见（' + Math.round(p.w) + 'x' + Math.round(p.h) + '）')

    await clickAt(page, '#cfgBtn')
    await page.raf(2)
    p = await panel()
    assert.strictEqual(p.display, 'none', '再点一次应关闭面板')

    /* 紧凑布局：隐藏右栏，然后把右栏恢复 */
    await clickAt(page, '#cfgBtn')
    await page.raf(2)
    await clickAt(page, '#cfgPanel [data-lay="compact"]')
    await page.raf(3)
    const compact = await page.evaluate(`({
      cls: document.body.classList.contains('compact'),
      side: getComputedStyle(document.querySelector('.side')).display
    })`)
    assert.strictEqual(compact.cls, true, '切到紧凑布局后 body 应有 compact 类')
    assert.strictEqual(compact.side, 'none', '紧凑布局应隐藏右栏')

    await clickAt(page, '#cfgPanel [data-lay="wide"]')
    await page.raf(3)
    const wide = await page.evaluate(`({
      cls: document.body.classList.contains('compact'),
      side: getComputedStyle(document.querySelector('.side')).display
    })`)
    assert.strictEqual(wide.cls, false, '切回标准布局后 body 应移除 compact 类')
    assert.notStrictEqual(wide.side, 'none', '标准布局应恢复右栏')

    await assertPagePainted(page, '设置面板交互后')
    await assertNoJSErrors(page, '设置面板')
  })
})

/* ---------------- 6. 深色 / 浅色主题 ---------------- */

test('前端 · 深色与浅色主题切换', { timeout: 120000 }, async () => {
  await withPage('theme', fixtures.finishedState(), {}, async (page, server) => {
    const theme = () => page.evaluate(`({
      attr: document.documentElement.getAttribute('data-theme'),
      filter: getComputedStyle(document.body).filter,
      lightOn: document.querySelector('#cfgPanel [data-theme="light"]').classList.contains('on'),
      darkOn: document.querySelector('#cfgPanel [data-theme="dark"]').classList.contains('on'),
      autoOn: document.querySelector('#cfgPanel [data-theme="auto"]').classList.contains('on')
    })`)

    let t = await theme()
    assert.strictEqual(t.attr, null, '默认应是深色（无 data-theme 属性）')
    assert.ok(!/invert/.test(t.filter), '默认不应有反色滤镜（实际 ' + t.filter + '）')

    await clickAt(page, '#cfgBtn')
    await page.raf(2)
    await clickAt(page, '#cfgPanel [data-theme="light"]')
    await page.raf(2)
    t = await theme()
    assert.strictEqual(t.attr, 'light', '浅色主题应设置 data-theme="light"')
    assert.match(t.filter, /invert/, '浅色主题应通过反色滤镜呈现（实际 ' + t.filter + '）')
    assert.strictEqual(t.lightOn, true, '浅色按钮应为选中态')
    assert.match(await textOf(page, '#tTitle'), /前端回归/, '切主题不应影响已渲染的数据')

    /* 设置会以 300ms 防抖 POST 到宿主 */
    const posted = await server.waitForPref((p) => p && p.theme === 'light', 5000)
    assert.strictEqual(posted.theme, 'light', 'prefs POST 应带上 theme=light')

    await clickAt(page, '#cfgPanel [data-theme="dark"]')
    await page.raf(2)
    t = await theme()
    assert.strictEqual(t.attr, null, '深色主题应移除 data-theme 属性')
    assert.ok(!/invert/.test(t.filter), '深色主题不应有反色滤镜（实际 ' + t.filter + '）')
    assert.strictEqual(t.darkOn, true, '深色按钮应为选中态')

    await clickAt(page, '#cfgPanel [data-theme="auto"]')
    await page.raf(2)
    t = await theme()
    assert.strictEqual(t.attr, null, '跟随系统（默认深色）时不应带 data-theme')
    assert.strictEqual(t.autoOn, true, '跟随按钮应为选中态')

    await assertPagePainted(page, '主题切换后')
    await assertNoJSErrors(page, '主题切换')
  })
})

/* ---------------- 7. 不同窗口尺寸 ---------------- */

test('前端 · 不同窗口尺寸下的布局', { timeout: 120000 }, async () => {
  const sizes = [
    { w: 1920, h: 1080 },
    { w: 1280, h: 720 },
    { w: 1024, h: 640 },
    { w: 900, h: 600 }
  ]
  await withPage('viewport', fixtures.finishedState(), { width: 1920, height: 1080 }, async (page) => {
    for (let i = 0; i < sizes.length; i++) {
      const s = sizes[i]
      await page.setViewport(s.w, s.h)
      await page.raf(3)

      const box = await page.evaluate(`(function () {
        var canvas = document.getElementById('net');
        var rings = document.querySelector('.rings').getBoundingClientRect();
        var side = document.querySelector('.side').getBoundingClientRect();
        return {
          iw: window.innerWidth, ih: window.innerHeight,
          cw: canvas.width, ch: canvas.height,
          cssW: canvas.style.width, cssH: canvas.style.height,
          rings: { left: rings.left, right: rings.right, top: rings.top, bottom: rings.bottom, w: rings.width, h: rings.height },
          side: { left: side.left, right: side.right, w: side.width },
          scrollW: document.documentElement.scrollWidth,
          scrollH: document.documentElement.scrollHeight
        };
      })()`)

      const tag = s.w + 'x' + s.h
      assert.strictEqual(box.iw, s.w, tag + '：页面宽度应为 ' + s.w + '（实际 ' + box.iw + '）')
      assert.strictEqual(box.ih, s.h, tag + '：页面高度应为 ' + s.h + '（实际 ' + box.ih + '）')
      assert.strictEqual(box.cw, s.w, tag + '：canvas 像素宽应跟随视口（实际 ' + box.cw + '）')
      assert.strictEqual(box.ch, s.h, tag + '：canvas 像素高应跟随视口（实际 ' + box.ch + '）')
      assert.strictEqual(box.cssW, s.w + 'px', tag + '：canvas CSS 宽应为 ' + s.w + 'px')
      assert.strictEqual(box.cssH, s.h + 'px', tag + '：canvas CSS 高应为 ' + s.h + 'px')
      assert.ok(box.rings.w > 100 && box.rings.h > 100,
        tag + '：环区尺寸过小（' + Math.round(box.rings.w) + 'x' + Math.round(box.rings.h) + '）')
      assert.ok(box.rings.right <= s.w + 1 && box.rings.bottom <= s.h + 1, tag + '：环区超出视口')
      assert.ok(box.side.w > 300, tag + '：右栏宽度异常（' + Math.round(box.side.w) + '）')
      assert.ok(box.side.left >= box.rings.right - 1, tag + '：右栏与环区重叠')
      assert.ok(box.scrollW <= s.w + 2, tag + '：出现横向溢出（scrollWidth=' + box.scrollW + '）')
      assert.ok(box.scrollH <= s.h + 2, tag + '：出现纵向溢出（scrollHeight=' + box.scrollH + '）')

      if (i === 0 || i === sizes.length - 1) await assertPagePainted(page, '视口 ' + tag)
      await assertNoJSErrors(page, '视口 ' + tag)
    }
  })
})

/* ---------------- 8. 数据源不可读：必须明确报错而不是白屏 ---------------- */

test('前端 · 数据源异常时显示错误状态', { timeout: 120000 }, async () => {
  await withPage('error', fixtures.errorState(), { ready: "window.__M && window.__M.state === 'NO DATA'" }, async (page) => {
    const m = await page.evaluate('({ ok: __M.ok, state: __M.state, err: __M.err })')
    assert.strictEqual(m.ok, false, '/state 返回 ok:false 时 __M.ok 应为 false')
    assert.strictEqual(m.state, 'NO DATA', '应进入 NO DATA 状态')
    assert.match(m.err, /模拟错误/, '错误原文应保留在状态里')

    assert.strictEqual(await textOf(page, '#tState'), 'NO DATA', '顶栏应显示 NO DATA，而不是停在旧数据')
    /* 中心徽标对未连接一律写 OFFLINE（页面既有行为），这里按实际契约断言 */
    assert.strictEqual(await textOf(page, '#cState'), 'OFFLINE', '中心状态应显示 OFFLINE')
    assert.strictEqual(await textOf(page, '#lkSrc'), '数据源：未连接', '数据源行应写明未连接')
    assert.match(await textOf(page, '#lkMeta'), /模拟错误/, '数据源行应给出具体错误原因')

    await assertPagePainted(page, '错误状态')
    await assertNoJSErrors(page, '错误状态')
  })
})
