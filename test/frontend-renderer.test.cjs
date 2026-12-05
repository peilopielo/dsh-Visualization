/* 画布渲染器专项回归：七环几何/命中表/连线、悬浮与点击、缩放、会话切换清理。 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')

const { launch } = require('../standalone/shot.cjs')
const fixtures = require('./frontend-fixtures.cjs')
const { startServer } = require('./frontend-server.cjs')
const golden = require('./fixtures/renderer-golden.json')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function open(server, width, height) {
  const page = await launch({ width, height })
  await page.setViewport(width, height)
  await page.navigate(server.url + '/?debug=1')
  await page.waitFor('window.__M && window.__M.ok === true', { timeout: 10000, label: '渲染器首帧' })
  await page.raf(4)
  return page
}

/* finished 状态再补子智能体与团队，覆盖小圆/团队弧 */
function richState() {
  const s = fixtures.finishedState()
  s.children = [{
    id: 'sub-aaaaaaaa-1111-2222-3333-444444444444',
    preset: 'standard', running: true, state: 'TOOL',
    turn: 2, step: 1, steps: 2, tools: 2, errs: 0,
    ctx: 0.2, tokIn: 100, tokOut: 50, model: 'm', provider: 'p', effort: '',
    last: Date.now(),
  }]
  s.team = {
    enabled: true,
    members: [
      { id: s.session.id, name: 'lead', phase: 'active' },
      { id: s.children[0].id, name: 'sub-a', phase: 'active' },
    ],
  }
  return s
}

async function hitSummary(page) {
  return page.evaluate(`(function () {
    var h = window.__HIT || {};
    var items = h.items || [];
    var kinds = {};
    var radii = {};
    items.forEach(function (it) {
      kinds[it.kind] = (kinds[it.kind] || 0) + 1;
      radii[Number(it.r).toFixed(2)] = 1;
    });
    return {
      ox: Math.round(h.ox * 100) / 100,
      oy: Math.round(h.oy * 100) / 100,
      kinds: kinds,
      radii: Object.keys(radii).map(Number).sort(function (a, b) { return a - b }),
      dots: (h.dots || []).length,
      chain: Array.isArray(window.__CHAIN) ? window.__CHAIN.length > 0 : false
    };
  })()`)
}

async function rendererInfo(page) {
  return page.evaluate(`(function () {
    var c = document.getElementById('net');
    var rings = document.querySelector('.rings').getBoundingClientRect();
    var g = window.__R ? window.__R.geometry() : null;
    var h = window.__HIT || {};
    var ctx = c.getContext('2d');
    var img = ctx.getImageData(0, 0, c.width, c.height).data;
    var lit = 0, total = 0;
    for (var i = 0; i < img.length; i += 40) {
      total++;
      if (img[i + 3] > 8) lit++;
    }
    return {
      drawErr: window.__DRAWERR || '',
      geom: g ? { ox: g.ox, oy: g.oy, base: g.base, rad: g.rad.slice() } : null,
      rings: { x: rings.x, y: rings.y, w: rings.width, h: rings.height },
      hit: {
        ox: h.ox, oy: h.oy,
        items: (h.items || []).map(function (it) {
          return { kind: it.kind, r: it.r, a0: it.a0, a1: it.a1, label: it.label, name: it.data && it.data.name };
        }),
        dots: (h.dots || []).length
      },
      chain: Array.isArray(window.__CHAIN) ? window.__CHAIN.length : -1,
      painted: total ? lit / total : 0,
      team: window.__M && window.__M.team ? { enabled: window.__M.team.enabled, members: (window.__M.team.members || []).length } : null,
      subs: window.__M ? (window.__M.subs || []).length : -1,
      canvas: { w: c.width, h: c.height },
      debug: {
        m: typeof window.__M, hit: typeof window.__HIT, chainType: typeof window.__CHAIN,
        draw: typeof window.__draw, r: typeof window.__R
      }
    };
  })()`)
}

test('几何与命中结果与重构前基线一致', { timeout: 120000 }, async function () {
  const cases = [
    { name: 'finished', state: fixtures.finishedState(), expected: golden.finished },
    { name: 'rich', state: richState(), expected: golden.rich },
  ]
  for (const c of cases) {
    const server = await startServer({ state: c.state })
    let page = null
    try {
      page = await open(server, 1400, 900)
      const got = await hitSummary(page)
      assert.deepStrictEqual(got, c.expected, c.name + ' 的命中/半径/圆心应与 164e80b 基线一致')
    } finally {
      if (page) { try { await page.close() } catch (e) { } }
      try { await server.close() } catch (e) { }
    }
  }
})

test('子智能体活动层跨帧持久化，缺少 state 时按工具/步骤推断', { timeout: 120000 }, async function () {
  const server = await startServer({ state: richState() })
  let page = null
  try {
    page = await open(server, 1400, 900)
    const frames = await page.evaluate(`(function () {
      var id = 'sub-cont-frame';
      function set(p) {
        var base = { id: id, running: true, state: '', turn: 1, step: 1, steps: 1, tools: 1, preset: 'standard' };
        Object.keys(p).forEach(function (k) { base[k] = p[k] });
        window.__M.subs = [base];
        window.__draw();
        var a = window.__R.activity()[id];
        return a ? { tools: a.tools, step: a.step, layer: a.layer } : null;
      }
      return {
        explicitTool: set({ state: 'TOOL', tools: 1, step: 1 }),
        noStateToolUp: set({ state: '', tools: 2, step: 1 }),
        noStateStepUp: set({ state: '', tools: 2, step: 2 }),
        streaming: set({ state: 'STREAMING', tools: 2, step: 2 }),
        noStateToolUpAgain: set({ state: '', tools: 3, step: 2 }),
      };
    })()`)
    assert.deepStrictEqual(frames.explicitTool, { tools: 1, step: 1, layer: 1 })
    assert.deepStrictEqual(frames.noStateToolUp, { tools: 2, step: 1, layer: 1 }, '缺 state 时工具数上涨应推断工具层')
    assert.deepStrictEqual(frames.noStateStepUp, { tools: 2, step: 2, layer: 2 }, '缺 state 时步骤数上涨应推断步骤层')
    assert.deepStrictEqual(frames.streaming, { tools: 2, step: 2, layer: 0 }, '明确 STREAMING 应回到轮次层')
    assert.deepStrictEqual(frames.noStateToolUpAgain, { tools: 3, step: 2, layer: 1 }, '缺 state 时再次工具上涨应推断工具层')
    const err = await page.evaluate('window.__DRAWERR || ""')
    assert.strictEqual(err, '', '连续帧不应有绘制异常')
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
})

test('不同 renderer 实例的 SUBACT 状态互不共享', { timeout: 120000 }, async function () {
  const server = await startServer({ state: richState() })
  let page = null
  try {
    page = await open(server, 1400, 900)
    const out = await page.evaluate(`(function () {
      var env1 = window.__ENV();
      var env2 = Object.assign({}, env1);
      env2.M = Object.assign({}, env1.M);
      env2.M.subs = [{ id: 'iso-sub-only', running: true, state: 'TOOL', turn: 1, step: 1, steps: 1, tools: 4 }];
      var host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px';
      document.body.appendChild(host);
      var cv = document.createElement('canvas');
      var r2 = window.DSHVizRenderer.createCanvasRenderer({
        canvas: cv, rings: host, getEnv: function () { return env2 }
      });
      r2.resize();
      try { r2.draw(1) } catch (e) { return { err: String((e && e.stack) || e) } }
      var a2 = r2.activity();
      var a1 = window.__R.activity();
      var shared = Object.keys(a2).filter(function (id) { return !!a1[id] });
      host.parentNode.removeChild(host);
      return { a2: a2, a1: a1, shared: shared, geom: r2.geometry() };
    })()`)
    assert.ok(!out.err, '第二个实例绘制异常：' + out.err)
    assert.ok(out.a2['iso-sub-only'], '第二个实例应记录自己的子智能体：' + JSON.stringify(out))
    assert.strictEqual(out.a2['iso-sub-only'].layer, 1)
    assert.strictEqual(out.a1['iso-sub-only'], undefined, '第一个实例不应看到第二个实例的状态')
    assert.deepStrictEqual(out.shared, [])
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
})

test('渲染器几何、七环命中与调试接口', { timeout: 120000 }, async function () {
  const server = await startServer({ state: richState() })
  let page = null
  try {
    page = await open(server, 1400, 900)
    const info = await rendererInfo(page)
    assert.strictEqual(info.drawErr, '', '不应有 Canvas 绘制异常')
    assert.ok(info.painted > 0.002, '画布应有可见绘制，实际 ' + info.painted)
    assert.ok(info.geom && info.geom.base > 0)
    assert.ok(Math.abs(info.geom.ox - (info.rings.x + info.rings.w / 2)) < 1, '圆心 x 应对齐 .rings')
    assert.ok(Math.abs(info.geom.oy - (info.rings.y + info.rings.h / 2)) < 1, '圆心 y 应对齐 .rings')
    assert.strictEqual(info.geom.rad.length, 7)
    assert.ok(Math.abs(info.geom.rad[0] - info.geom.base * 0.24) < 1, '内环半径')
    assert.ok(Math.abs(info.geom.rad[6] - info.geom.base * 0.66) < 1, '外环半径')
    assert.ok(info.geom.rad.every(function (v, i) { return i === 0 || v >= info.geom.rad[i - 1] - 0.001 }), '半径应递增')

    const kinds = info.hit.items.map(function (i) { return i.kind })
    assert.ok(info.hit.items.length > 0, '应有命中区域')
    assert.ok(kinds.indexOf('turn') >= 0 && kinds.indexOf('tool') >= 0, '至少登记轮次与工具命中：' + kinds.join(','))
    assert.ok(kinds.indexOf('skill') >= 0, '技能环应有命中')
    assert.ok(kinds.indexOf('team') >= 0, '团队弧应有命中：' + JSON.stringify({ kinds: kinds, team: info.team, subs: info.subs }))
    assert.ok(info.hit.dots > 0, '子智能体小圆应登记命中')
    assert.ok(info.chain > 0, '连线几何应被登记到 __CHAIN')

    assert.strictEqual(info.debug.m, 'object')
    assert.strictEqual(info.debug.hit, 'object')
    assert.strictEqual(info.debug.draw, 'function')
    assert.strictEqual(info.debug.r, 'object')
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
})

test('悬浮提示与节点点击仍可用', { timeout: 120000 }, async function () {
  const server = await startServer({ state: fixtures.finishedState() })
  let page = null
  try {
    page = await open(server, 1400, 900)
    /* 同一 JS 任务里取当前命中点并派发事件，避开旋转造成的坐标漂移 */
    const name = await page.evaluate(`(function () {
      var h = window.__HIT;
      var it = (h.items || []).filter(function (i) { return i.kind === 'tool'; })[0];
      if (!it) return null;
      var a = (it.a0 + it.a1) / 2;
      var x = h.ox + Math.cos(a) * it.r;
      var y = h.oy + Math.sin(a) * it.r;
      document.getElementById('net').dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true }));
      return { name: it.data && it.data.name, label: it.label };
    })()`)
    assert.ok(name && name.name, '应能定位一个工具节点')
    await sleep(60)
    const tip = await page.evaluate(`(function () {
      var t = document.getElementById('tip');
      return { on: t.classList.contains('on'), text: t.textContent || '' };
    })()`)
    assert.strictEqual(tip.on, true, '悬浮应显示提示')
    assert.ok(tip.text.indexOf(name.name) >= 0 || tip.text.length > 0, '提示应包含节点信息')

    await page.evaluate(`(function () {
      var h = window.__HIT;
      var it = (h.items || []).filter(function (i) { return i.kind === 'tool'; })[0];
      if (!it) return;
      var a = (it.a0 + it.a1) / 2;
      var x = h.ox + Math.cos(a) * it.r;
      var y = h.oy + Math.sin(a) * it.r;
      document.getElementById('net').dispatchEvent(new MouseEvent('click', { clientX: x, clientY: y, bubbles: true }));
    })()`)
    await page.waitFor('(function () { var d = document.getElementById("tdetail"); return d && d.textContent.trim().length > 0 })()', {
      timeout: 8000, label: '点击后的详情'
    })
    const err = await page.evaluate('window.__DRAWERR || ""')
    assert.strictEqual(err, '', '交互后不应有绘制异常')
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
})

test('窗口缩放会重算几何与画布尺寸', { timeout: 120000 }, async function () {
  const server = await startServer({ state: fixtures.finishedState() })
  let page = null
  try {
    page = await open(server, 1400, 900)
    const before = await rendererInfo(page)
    await page.setViewport(1000, 700)
    await sleep(150)
    await page.raf(2)
    const after = await rendererInfo(page)
    assert.strictEqual(after.drawErr, '', '缩放后不应有绘制异常')
    assert.notStrictEqual(after.geom.ox, before.geom.ox, '圆心应随窗口变化')
    assert.strictEqual(after.canvas.w, 1000, '画布宽度应更新')
    assert.strictEqual(after.canvas.h, 700, '画布高度应更新')
    assert.ok(after.hit.items.length > 0, '缩放后命中表仍应重建')
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
})

test('切换会话清空旧命中，随后重建新命中', { timeout: 120000 }, async function () {
  const server = await startServer({ state: fixtures.finishedState() })
  let page = null
  try {
    page = await open(server, 1400, 900)
    const before = await page.evaluate('window.__HIT.items.length')
    assert.ok(before > 0)

    /* switchSession 同步 clearHit 后立即重绘的是空的切换态：不应保留旧工具/技能/子智能体命中 */
    const switched = await page.evaluate(`(function () {
      var s = document.getElementById('pick');
      s.value = s.options.length > 1 ? s.options[1].value : '';
      s.dispatchEvent(new Event('change', { bubbles: true }));
      var h = window.__HIT;
      var kinds = {};
      (h.items || []).forEach(function (it) { kinds[it.kind] = (kinds[it.kind] || 0) + 1 });
      return { kinds: kinds, dots: (h.dots || []).length };
    })()`)
    assert.ok(!switched.kinds.tool, '切换后不应残留旧工具命中')
    assert.ok(!switched.kinds.skill, '切换后不应残留旧技能命中')
    assert.strictEqual(switched.dots, 0, '切换后不应残留旧子智能体命中')

    await page.waitFor('window.__M && window.__M.ok === true', { timeout: 10000, label: '切换后的首帧' })
    await page.raf(4)
    const after = await page.evaluate('window.__HIT.items.length')
    assert.ok(after > 0, '新会话应重新登记命中')
    const err = await page.evaluate('window.__DRAWERR || ""')
    assert.strictEqual(err, '', '切换后不应有绘制异常')
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    try { await server.close() } catch (e) { }
  }
})
