/* 前端回归测试的固定模拟会话数据。
 *
 * 这里造的是 DSH 事件流（与 session.v4.jsonl 里一行一条同构），
 * 再交给 fold.cjs 折叠成 /state 的响应体 —— 所以页面拿到的是真实契约，
 * 不是手抄一份 JSON 再随代码漂移。数据完全固定，不读 ~/.dsh 下的真实日志。
 *
 * 时间戳以「现在」为锚点往前推，保证「多久之前」「本步耗时」看起来正常；
 * 断言不依赖具体时间文本。
 */
'use strict'
const core = require('../fold.cjs')

const MIN = 60 * 1000
const SID = 'session-mock-0000-1111-2222-333333333333'

function ev(type, time, data, extra) {
  const e = { type, time }
  if (data !== undefined) e.data = data
  if (extra) Object.assign(e, extra)
  return e
}

function head(t, title) {
  return [
    ev('session', t, {
      id: SID,
      cwd: 'D:\\project\\dsh-Visualization',
      agentPreset: 'standard',
      delegationDepth: 0,
      createdAt: t - 60 * MIN
    }),
    ev('session/title', t + 1, { title: title }),
  ]
}

/* 把事件折叠成 /state 的形状：字段与 fold.cjs 的 refresh() 保持一致 */
function buildState(events, extra) {
  extra = extra || {}
  const S = core.fold(events)
  /* 与 refresh() 一样压掉 args：详情走 /calls 按需拉 */
  S.tools = (S.tools || []).map(function (x) {
    return { name: x.name, t: x.t, ms: x.ms, ok: x.ok, turn: x.turn, step: x.step }
  })
  S.ok = true
  S.bridge = {
    port: 0, polledAt: Date.now(), file: 'mock-session',
    bytes: extra.bytes || 4096, events: events.length
  }
  S.running = !!(S.turnOpen || (S.pending && S.pending.size))
  S.state = extra.state || (!S.turnOpen ? 'IDLE' : (S.pending.size ? 'TOOL' : 'THINKING'))
  S.tps = 0
  S.ctxPct = S.ctxWin ? Math.min(1, S.ctxUsed / S.ctxWin) : 0
  S.conc = 0
  S.pendingIds = S.pending ? Array.from(S.pending) : []
  delete S.pending
  S.autoFollow = true
  S.follow = null
  S.children = []
  S.replay = { on: false }
  S.origin = ''
  return S
}

/* 空数据：会话存在，但还没开始任何一轮 */
function emptyEvents() {
  return head(Date.now() - 5 * MIN, '前端回归 · 空数据')
}

/* 执行中：T1 已结束，T2 正在跑，还有一个没返回的后台工具调用 */
function runningEvents() {
  const t = Date.now() - 6 * MIN
  const list = head(t, '前端回归 · 执行中')
  list.push(
    ev('request/context', t + 10, {
      contextWindow: 1000000, model: 'deepseek-v4.1-flash', provider: 'opencode-go'
    }),
    ev('model/selection', t + 20, {
      provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', turn: 1
    }),

    /* T1：读完文件，正常结束 */
    ev('turn/start', t + 1000, { turn: 1 }),
    ev('user/message', t + 1010, {
      content: [{ type: 'text', text: '先读一下 fold.cjs 的结构' }], source: { kind: 'user' }
    }),
    ev('step/start', t + 1100, { turn: 1, step: 1 }),
    ev('tool/call', t + 1200, {
      name: 'read', callId: 'call-r1', arguments: '{"file_path":"fold.cjs"}', turn: 1, step: 1
    }),
    ev('tool/result', t + 1700, {
      name: 'read', message: { source: { callId: 'call-r1' }, isError: false }, turn: 1, step: 1
    }),
    ev('assistant/message', t + 1900, {
      turn: 1, step: 1,
      usage: { inputTokens: 8200, outputTokens: 640, cacheReadTokens: 12000, totalTokens: 20840 },
      message: { content: [{ type: 'text', text: '结构已经读完。' }] }
    }),
    ev('turn/end', t + 2400, { turn: 1, reason: 'done' }),

    /* T2：还在执行 —— 有一个没返回的 pwsh，一个已返回的 skill */
    ev('turn/start', t + 5000, { turn: 2 }),
    ev('user/message', t + 5010, {
      content: [{ type: 'text', text: '继续改 UI' }], source: { kind: 'user' }
    }),
    ev('step/start', t + 5100, { turn: 2, step: 1 }),
    ev('tool/call', t + 5200, {
      name: 'grep', callId: 'call-g1', arguments: '{"pattern":"RINGVIS"}', turn: 2, step: 1
    }),
    ev('tool/result', t + 5600, {
      name: 'grep', message: { source: { callId: 'call-g1' }, isError: false }, turn: 2, step: 1
    }),
    ev('step/start', t + 5900, { turn: 2, step: 2 }),
    ev('tool/call', t + 6000, {
      name: 'skill', callId: 'call-s1', arguments: '{"name":"archify"}', turn: 2, step: 2
    }),
    ev('tool/result', t + 6200, {
      name: 'skill', message: { source: { callId: 'call-s1' }, isError: false }, turn: 2, step: 2
    }),
    ev('tool/call', t + 6300, {
      name: 'pwsh', callId: 'call-p1', arguments: '{"command":"node build.cjs"}', turn: 2, step: 2
    }),
    ev('job/registered', t + 6400, {
      jobId: 'job-run-1', kind: 'job', label: '后台命令 · node build.cjs', startedAt: t + 6400
    }),
    ev('assistant/message', t + 6600, {
      turn: 2, step: 2,
      usage: { inputTokens: 13200, outputTokens: 900, cacheReadTokens: 22000, totalTokens: 36200 },
      message: { content: [{ type: 'text', text: '正在构建。' }] }
    })
  )
  return list
}

/* 已完成：3 轮全部结束，七环需要的数据（工具/技能/任务/审批/变更/交付）都齐 */
function finishedEvents() {
  let c = Date.now() - 20 * MIN
  const at = function (d) { c += d; return c }
  const list = head(c, '前端回归 · 已完成')
  list.push(
    ev('request/context', at(10), {
      contextWindow: 1000000, model: 'deepseek-v4.1-flash', provider: 'opencode-go'
    }),
    ev('model/selection', at(10), {
      provider: 'opencode-go', model: 'deepseek-v4.1-flash', reasoningEffort: 'high', turn: 1
    }),
    ev('sandbox/mode', at(10), { mode: 'danger-full-access' }),
    ev('permission/preset', at(10), { preset: 'danger-full-access' }),

    /* T1 */
    ev('turn/start', at(1000), { turn: 1 }),
    ev('user/message', at(10), {
      content: [{ type: 'text', text: '把设置面板重排一下' }], source: { kind: 'user' }
    }),
    ev('step/start', at(100), { turn: 1, step: 1 }),
    ev('tool/call', at(100), {
      name: 'read', callId: 'fin-r1', arguments: '{"file_path":"instrument.html"}', turn: 1, step: 1
    }),
    ev('tool/result', at(500), {
      name: 'read', message: { source: { callId: 'fin-r1' }, isError: false }, turn: 1, step: 1
    }),
    ev('assistant/message', at(300), {
      turn: 1, step: 1,
      usage: { inputTokens: 9000, outputTokens: 700, cacheReadTokens: 15000, totalTokens: 24700 },
      message: { content: [{ type: 'text', text: '我先看看当前结构。' }] }
    }),
    ev('turn/end', at(600), { turn: 1, reason: 'done' }),

    /* T2：换模型 + 压缩上下文 + 一次后台任务 + 一次审批 */
    ev('turn/start', at(2000), { turn: 2 }),
    ev('user/message', at(10), {
      content: [{ type: 'text', text: '按两列网格重排，顺便跑一下构建' }], source: { kind: 'user' }
    }),
    ev('model/selection', at(10), {
      provider: 'deepseek-account', model: 'deepseek-v4.1-pro', reasoningEffort: 'max', turn: 2
    }),
    ev('step/start', at(100), { turn: 2, step: 1 }),
    ev('tool/call', at(100), {
      name: 'grep', callId: 'fin-g1', arguments: '{"pattern":"cfgPanel"}', turn: 2, step: 1
    }),
    ev('tool/result', at(300), {
      name: 'grep', message: { source: { callId: 'fin-g1' }, isError: false }, turn: 2, step: 1
    }),
    ev('tool/call', at(100), {
      name: 'skill', callId: 'fin-s1', arguments: '{"name":"archify"}', turn: 2, step: 1
    }),
    ev('tool/result', at(200), {
      name: 'skill', message: { source: { callId: 'fin-s1' }, isError: false }, turn: 2, step: 1
    }),
    ev('step/start', at(500), { turn: 2, step: 2 }),
    ev('tool/call', at(100), {
      name: 'edit', callId: 'fin-e1', arguments: '{"file_path":"instrument.html"}', turn: 2, step: 2
    }),
    ev('tool/result', at(400), {
      name: 'edit', message: { source: { callId: 'fin-e1' }, isError: false }, turn: 2, step: 2
    }),
    ev('compaction/start', at(100), { compactionId: 'cp-1', turn: 2 }),
    ev('compaction/prune', at(50), { shadowedTokenCount: 2917 }),
    ev('compaction/summary', at(50), {
      compactionId: 'cp-1', summary: [{ type: 'text', text: '摘要：设置面板已经改成两列网格。' }]
    }),
    ev('compaction/end', at(50), { compactionId: 'cp-1', turn: 2 }),
    ev('assistant/message', at(100), {
      turn: 2, step: 2,
      usage: { inputTokens: 12000, outputTokens: 1100, cacheReadTokens: 25000, totalTokens: 38100 },
      message: { content: [{ type: 'text', text: '重排完成，开始构建。' }] }
    }),
    ev('job/registered', at(100), {
      jobId: 'fin-job-1', kind: 'job', label: '后台命令 · node build.cjs', startedAt: c
    }),
    ev('job/settled', at(1200), { jobId: 'fin-job-1', status: 'DONE', kind: 'job', finishedAt: c }),
    ev('approval/asked', at(100), { id: 'fin-ap-1', toolName: 'pwsh', reason: '执行构建命令' }),
    ev('approval/decided', at(100), { id: 'fin-ap-1', outcome: 'allow' }),
    ev('turn/end', at(400), { turn: 2, reason: 'done' }),

    /* T3：失败重试、一次拒绝审批、文件变更与交付 */
    ev('turn/start', at(2000), { turn: 3 }),
    ev('user/message', at(10), {
      content: [{ type: 'text', text: '再跑一遍，并交付截图' }], source: { kind: 'user' }
    }),
    ev('step/start', at(100), { turn: 3, step: 1 }),
    ev('tool/call', at(100), {
      name: 'pwsh', callId: 'fin-p1', arguments: '{"command":"node build.cjs"}', turn: 3, step: 1
    }),
    ev('tool/result', at(800), {
      name: 'pwsh', message: { source: { callId: 'fin-p1' }, isError: true }, turn: 3, step: 1
    }),
    ev('llm/retry', at(50), {}),
    ev('assistant/attempt', at(100), {
      turn: 3, step: 1,
      stream: [{
        type: 'chunk',
        chunk: { type: 'finish', reason: { kind: 'error', failure: { message: '400 upstream timeout', code: 'INVALID_REQUEST' } } }
      }]
    }),
    ev('step/start', at(500), { turn: 3, step: 2 }),
    ev('tool/call', at(100), {
      name: 'present', callId: 'fin-pr1', arguments: '{"files":["shots/frontend.png"]}', turn: 3, step: 2
    }),
    ev('tool/result', at(300), {
      name: 'present', message: { source: { callId: 'fin-pr1' }, isError: false }, turn: 3, step: 2
    }),
    ev('workspace/changes', at(100), { turn: 3, files: ['standalone/instrument.html'] }),
    ev('workspace/changes', at(100), { turn: 3, files: ['web/index.html'] }),
    ev('deliverables/presented', at(100), {
      turn: 3, files: [{ path: 'shots/frontend.png' }, { path: 'shots/frontend-light.png' }]
    }),
    ev('job/registered', at(100), {
      jobId: 'fin-job-2', kind: 'job', label: '后台命令 · 截图', startedAt: c
    }),
    ev('job/settled', at(900), { jobId: 'fin-job-2', status: 'FAILED', kind: 'job', finishedAt: c }),
    ev('approval/asked', at(100), { id: 'fin-ap-2', toolName: 'write', reason: '写入截图文件' }),
    ev('approval/decided', at(100), { id: 'fin-ap-2', outcome: 'deny' }),
    ev('assistant/message', at(100), {
      turn: 3, step: 2,
      usage: { inputTokens: 15000, outputTokens: 1300, cacheReadTokens: 31000, totalTokens: 48000 },
      message: { content: [{ type: 'text', text: '截图已交付。' }] }
    }),
    ev('turn/end', at(400), { turn: 3, reason: 'done' })
  )
  return list
}

module.exports = {
  SID,
  buildState,
  emptyState: function () { return buildState(emptyEvents(), { state: 'IDLE' }) },
  runningState: function () { return buildState(runningEvents(), { state: 'TOOL' }) },
  finishedState: function () { return buildState(finishedEvents(), { state: 'IDLE' }) },
  /* 数据源不可读：页面应显示 NO DATA，而不是白屏 */
  errorState: function () {
    return { ok: false, error: '模拟错误：会话日志不可读', autoFollow: true, replay: { on: false } }
  },
}
