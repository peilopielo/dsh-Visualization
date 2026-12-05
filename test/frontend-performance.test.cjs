/* 渲染节拍回归：60/30 FPS 上限、隐藏暂停/恢复、即时重绘、脉冲衰减按真实时间。 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')

const { launch } = require('../standalone/shot.cjs')
const fixtures = require('./frontend-fixtures.cjs')
const { startServer } = require('./frontend-server.cjs')
const { fold } = require('../lib/event-fold.cjs')

/* 真实规模模拟：100 轮 × 10 步 × 3 工具，约 8.3k 事件 */
function largeHistoryState() {
  const id = 'session-perf-large-0000-0000-0000-000000000001'
  let t = Date.now() - 3600000
  const events = []
  const push = function (type, data) {
    t += 5
    events.push({ type: type, time: t, data: data })
  }
  push('session', { id: id, cwd: 'D:\\project\\dsh-Visualization', agentPreset: 'standard', delegationDepth: 0 })
  push('request/context', { contextWindow: 1000000, model: 'deepseek-v4.1-flash', provider: 'opencode-go' })
  for (let turn = 1; turn <= 100; turn++) {
    push('turn/start', { turn: turn })
    push('user/message', { content: [{ type: 'text', text: '第 ' + turn + ' 轮：继续处理长会话。' }], source: { kind: 'user' } })
    for (let step = 1; step <= 10; step++) {
      push('step/start', { turn: turn, step: step })
      for (let k = 1; k <= 3; k++) {
        const callId = 'perf-' + turn + '-' + step + '-' + k
        push('tool/call', { name: k === 1 ? 'read' : (k === 2 ? 'grep' : 'edit'), callId: callId, arguments: '{"n":' + k + '}', turn: turn, step: step })
        push('tool/result', { name: k === 1 ? 'read' : (k === 2 ? 'grep' : 'edit'), message: { source: { callId: callId }, isError: false }, turn: turn, step: step })
      }
      push('assistant/message', {
        turn: turn, step: step,
        usage: { inputTokens: 12000 + turn, outputTokens: 700, cacheReadTokens: 30000, totalTokens: 42700 },
        message: { content: [{ type: 'text', text: '第 ' + turn + ' 轮第 ' + step + ' 步完成。' }] },
      })
    }
    push('turn/end', { turn: turn, reason: 'done' })
  }
  const s = fold(events)
  s.ok = true
  s.sessionKey = id
  s.autoFollow = true
  s.replay = { on: false }
  s.session = Object.assign({ id: id, cwd: 'D:\\project\\dsh-Visualization', preset: 'standard' }, s.session || {})
  s.bridge = { port: 0, polledAt: Date.now(), file: '--perf--', bytes: 12345678, events: events.length }
  return { state: s, eventCount: events.length }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function open(state) {
  const server = await startServer({ state: state })
  const page = await launch({ width: 1400, height: 900 })
  await page.setViewport(1400, 900)
  await page.navigate(server.url + '/?debug=1')
  await page.waitFor('window.__M && window.__M.ok === true', { timeout: 20000, label: '性能首帧' })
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

test('60/75/90/120/144/165/240Hz 下长期平均帧率贴近 60/30 FPS', { timeout: 120000 }, async function () {
  const x = await open(fixtures.finishedState())
  try {
    const out = await x.page.evaluate(`(function () {
      var rates = [60, 75, 90, 120, 144, 165, 240];
      var res = {};
      rates.forEach(function (hz) {
        [60, 30].forEach(function (target) {
          var interval = 1000 / target;
          var next = 0, draws = 0;
          var frames = hz * 10;                 /* 模拟 10 秒 */
          for (var i = 0; i < frames; i++) {
            var ts = i * 1000 / hz;
            var p = window.__PLAN(ts, next, interval);
            next = p.next;
            if (p.draw) draws++;
          }
          res[hz + '/' + target] = draws / 10;
        });
      });
      return res;
    })()`)
    for (const hz of [60, 75, 90, 120, 144, 165, 240]) {
      const a = out[hz + '/60']
      const b = out[hz + '/30']
      assert.ok(Math.abs(a - 60) < 0.11, hz + 'Hz 活跃平均帧率应约 60，实际 ' + a)
      assert.ok(Math.abs(b - 30) < 0.11, hz + 'Hz 空闲平均帧率应约 30，实际 ' + b)
    }
  } finally {
    try { await x.page.close() } catch (e) { }
    try { await x.server.close() } catch (e) { }
  }
})

test('大型历史会话（约 8.3k 事件）仍保持 30 FPS 空闲节拍', { timeout: 120000 }, async function () {
  const large = largeHistoryState()
  assert.ok(large.eventCount > 8000, '模拟长会话事件数不足：' + large.eventCount)
  const x = await open(large.state)
  try {
    const loaded = await x.page.evaluate('({ events: __M.bridge.events, turn: __M.turn, err: window.__DRAWERR || "" })')
    assert.ok(loaded.events >= 8000, '页面应收到完整长会话事件数，实际 ' + loaded.events)
    assert.strictEqual(loaded.err, '', '长会话不应有绘制异常')
    await sleep(400)
    const s = await sample(x.page, 1000)
    assert.strictEqual(s.mode, 'idle')
    assert.ok(s.fps > 15 && s.fps < 45, '长会话空闲绘制率应约 30 FPS，实际 ' + s.fps.toFixed(1))
    assert.strictEqual(await x.page.evaluate('window.__DRAWERR || ""'), '', '长会话持续绘制不应报错')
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
