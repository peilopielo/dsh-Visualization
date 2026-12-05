/* 渲染节拍回归：60/30 FPS 上限、隐藏暂停/恢复、即时重绘、脉冲衰减按真实时间。 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')

const { launch } = require('../standalone/shot.cjs')
const fixtures = require('./frontend-fixtures.cjs')
const { startServer } = require('./frontend-server.cjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function open(state) {
  const server = await startServer({ state: state })
  const page = await launch({ width: 1400, height: 900 })
  await page.setViewport(1400, 900)
  await page.navigate(server.url + '/?debug=1')
  await page.waitFor('window.__M && window.__M.ok === true', { timeout: 10000, label: '性能首帧' })
  await page.raf(2)
  return { server, page }
}

async function sample(page, ms) {
  const before = await page.evaluate('({ draws: __PERF.draws, frames: __PERF.frames, mode: __PERF.mode, target: __PERF.target })')
  await sleep(ms)
  const after = await page.evaluate('({ draws: __PERF.draws, frames: __PERF.frames, mode: __PERF.mode, target: __PERF.target })')
  return {
    draws: after.draws - before.draws,
    frames: after.frames - before.frames,
    mode: after.mode,
    target: after.target,
    fps: (after.draws - before.draws) / (ms / 1000),
  }
}

test('活跃状态绘制上限约 60 FPS', { timeout: 120000 }, async function () {
  const x = await open(fixtures.runningState())
  try {
    await sleep(250)
    const s = await sample(x.page, 1000)
    assert.strictEqual(s.mode, 'active')
    assert.ok(Math.abs(s.target - 1000 / 60) < 1, '目标间隔应约 16.67ms，实际 ' + s.target)
    /* 上限是 60 FPS；实际能画多少取决于单帧绘制成本（无头环境常低于 60） */
    assert.ok(s.fps < 70, '不应超过 60 FPS 上限，实际 ' + s.fps.toFixed(1))
    assert.ok(s.fps > 20, '活跃态仍应持续绘制，实际 ' + s.fps.toFixed(1))
    assert.ok(s.draws <= s.frames, '绘制次数不应超过 RAF 回调（raf=' + s.frames + ', draw=' + s.draws + '）')
  } finally {
    try { await x.page.close() } catch (e) { }
    try { await x.server.close() } catch (e) { }
  }
})

test('空闲状态绘制上限约 30 FPS，动画仍在继续', { timeout: 120000 }, async function () {
  const x = await open(fixtures.finishedState())
  try {
    await sleep(300)
    const s = await sample(x.page, 1000)
    assert.strictEqual(s.mode, 'idle')
    assert.ok(Math.abs(s.target - 1000 / 30) < 1, '目标间隔应约 33.33ms，实际 ' + s.target)
    assert.ok(s.fps > 18 && s.fps < 40, '空闲绘制率应接近 30 FPS，实际 ' + s.fps.toFixed(1))
    assert.ok(s.draws > 5, '空闲仍应持续动画绘制')
  } finally {
    try { await x.page.close() } catch (e) { }
    try { await x.server.close() } catch (e) { }
  }
})

test('页面隐藏暂停绘制，恢复可见立即重绘并重启循环', { timeout: 120000 }, async function () {
  const x = await open(fixtures.finishedState())
  try {
    await sleep(200)
    const before = await x.page.evaluate('window.__PERF.draws')
    await x.page.evaluate(`(function () {
      Object.defineProperty(document, 'hidden', { configurable: true, get: function () { return true; } });
      document.dispatchEvent(new Event('visibilitychange'));
    })()`)
    await sleep(450)
    const hidden = await x.page.evaluate('({ draws: window.__PERF.draws, hidden: window.__PERF.hidden, raf: window.__PERF.raf })')
    assert.strictEqual(hidden.hidden, true)
    assert.strictEqual(hidden.draws, before, '隐藏期间不应有 Canvas 绘制')
    assert.strictEqual(hidden.raf, 0, '隐藏时应停止单一 RAF 循环')

    const resumedAt = await x.page.evaluate(`(function () {
      Object.defineProperty(document, 'hidden', { configurable: true, get: function () { return false; } });
      document.dispatchEvent(new Event('visibilitychange'));
      return { draws: window.__PERF.draws, hidden: window.__PERF.hidden, raf: window.__PERF.raf };
    })()`)
    assert.strictEqual(resumedAt.hidden, false)
    assert.ok(resumedAt.draws > before, '恢复可见应立即重绘')
    assert.ok(resumedAt.raf > 0, '恢复可见应重新启动 RAF')
    const after = await sample(x.page, 400)
    assert.ok(after.draws > 0, '恢复后应继续按节拍绘制')
  } finally {
    try { await x.page.close() } catch (e) { }
    try { await x.server.close() } catch (e) { }
  }
})

test('设置/状态类即时重绘不受节拍限制', { timeout: 120000 }, async function () {
  const x = await open(fixtures.finishedState())
  try {
    await sleep(300)
    const out = await x.page.evaluate(`(function () {
      var before = window.__PERF.draws;
      window.__draw();
      return { before: before, after: window.__PERF.draws };
    })()`)
    assert.strictEqual(out.after, out.before + 1, '显式 draw 应立即增加一次绘制')

    const resized = await x.page.evaluate(`(function () {
      var before = window.__PERF.draws;
      window.dispatchEvent(new Event('resize'));
      return { before: before, after: window.__PERF.draws };
    })()`)
    assert.strictEqual(resized.after, resized.before + 1, '窗口缩放应立即重绘')
  } finally {
    try { await x.page.close() } catch (e) { }
    try { await x.server.close() } catch (e) { }
  }
})

test('脉冲衰减按真实时间计算，限帧不改变动画时长', { timeout: 120000 }, async function () {
  const x = await open(fixtures.finishedState())
  try {
    const out = await x.page.evaluate(`(function () {
      function makeEnv() {
        var e = window.__ENV();
        e.M = Object.assign({}, e.M);
        e.M.subs = [];
        e.M.team = null;
        e.M.sJobs = [];
        e.M.toolCount = 0;
        return e;
      }
      function host() {
        var h = document.createElement('div');
        h.style.cssText = 'position:fixed;left:0;top:0;width:900px;height:600px';
        document.body.appendChild(h);
        return h;
      }
      function drive(steps, dt) {
        var e = makeEnv();
        var h = host();
        var r = window.DSHVizRenderer.createCanvasRenderer({
          canvas: document.createElement('canvas'), rings: h, getEnv: function () { return e; }
        });
        r.resize();
        r.draw(10);
        e.M.toolCount = 1;
        r.draw(10);
        for (var i = 0; i < steps; i++) r.draw(10 + (i + 1) * dt);
        var p = r.pulse();
        h.parentNode.removeChild(h);
        return p;
      }
      return { p60: drive(60, 1 / 60), p30: drive(30, 1 / 30), pHalf: drive(15, 1 / 30) };
    })()`)
    assert.ok(Math.abs(out.p60 - out.p30) < 1e-9, '同样 1 秒内 60/30 FPS 的衰减应一致：' + JSON.stringify(out))
    assert.ok(out.pHalf > out.p60, '半秒的衰减应小于 1 秒')
  } finally {
    try { await x.page.close() } catch (e) { }
    try { await x.server.close() } catch (e) { }
  }
})
