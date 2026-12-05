/* DSH 会话事件折叠（从 fold.cjs 拆出）：纯计算，不碰文件/网络/缓存。 */
'use strict'

/* ---------------- 折叠事件 → 状态 ---------------- */
const clip = (s, n) => {
  s = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return s.length > n ? s.slice(0, n - 1) + '…' : s
}

/* token 数缩写：2917 → 2.9k */
function tokStr(v) {
  const x = Number(v) || 0
  if (x >= 1e6) return (x / 1e6).toFixed(1) + 'M'
  if (x >= 1e3) return (x / 1e3).toFixed(1) + 'k'
  return String(x)
}
function textOf(content) {
  if (!Array.isArray(content)) return ''
  return content.filter((c) => c && c.type === 'text').map((c) => c.text).join(' ')
}
function shortArgs(raw, max) {
  const lim = max || 88
  if (!raw) return ''
  try {
    const o = typeof raw === 'string' ? JSON.parse(raw) : raw
    const first = Object.entries(o).map(([k, v]) => k + '=' + (typeof v === 'string' ? v : JSON.stringify(v)))
    return clip(first.join(' '), lim)
  } catch (e) { return clip(raw, lim) }
}

/* 并发度：把每次工具调用看成一段区间，扫一遍算出「同时有几个在跑」
   返回最忙的并行数 + 重叠区间（给环上的弧段用） */
function concurrency(tools, winMs) {
  const cuts = []
  const from = Date.now() - (winMs || 120000)
  for (const t of tools) {
    const a = t.t
    const b = t.t + (t.ms == null ? (Date.now() - t.t) : t.ms)   // 没回来的算「还在跑」
    if (b < from) continue
    cuts.push([Math.max(a, from), 1], [b, -1])
  }
  cuts.sort((x, y) => x[0] - y[0] || x[1] - y[1])
  let n = 0, max = 0, prev = null
  const segs = []
  for (const [at, d] of cuts) {
    if (prev != null && at > prev && n >= 2) {
      if (at - prev >= 30) segs.push({ a: prev, b: at, n })
    }
    n += d
    if (n > max) max = n
    prev = at
  }
  return { max, segs: segs.slice(-60) }
}

function makeFolder() {
  const S = {
    session: { id: '', cwd: '', preset: '', depth: 0, title: '', createdAt: 0 },
    turn: 0, step: 0, turnOpen: false, turns: 0, model: '', provider: '', effort: '',
    /* 每次 model/selection 记一条，时间线标出“第几轮换了模型” */
    modelHist: [],
    ctxWin: 0, ctxUsed: 0,
    tok: { in: 0, out: 0, cache: 0 },
    tools: [], toolCount: 0, pending: new Set(),
    jobs: [], steps: [], turns: [], pendingPrompt: '', skills: [], ticks: [], toolAgg: {},
    approvalsList: [], changes: [], delivs: [],
    subagents: 0, approvals: 0, todos: 0, files: 0,
    /* 上下文压缩、模型失败、运行时模式 */
    compactions: [], prunedTokens: 0,
    llmErrors: 0, lastError: '', retries: 0,
    sandbox: '', permission: '', planMode: false,
    /* 智能体团队：team/mode、team/member、team/task 事件累积 */
    team: { enabled: false, teamId: null, members: [], tasks: [], msgs: 0 },
    log: [], lastEvent: 0, lastAssistant: 0, prevAssistant: 0, lastOut: 0,
    text: '', errs: 0
  }
  S.turnRec = []
  const byCall = new Map()
  const byJob = new Map()
  let NOWT = 0
  let NOWTURN = 0

  /* 步骤节奏：每个 step 从 step/start 到下一条 step/start（或本轮结束）的时长 */
  const closeStep = (at) => {
    const s = S.steps[S.steps.length - 1]
    if (s && !s.end && at > s.t) s.end = at
  }

  const addLog = (layer, name, detail, ms, ok) => {
    S.log.push({
      atMs: NOWT, turn: NOWTURN, layer, name: clip(name, 40),
      detail: clip(detail, 120), ms: ms == null ? null : ms, ok: ok !== false
    })
    if (S.log.length > 400) S.log.shift()
    return S.log[S.log.length - 1]
  }

  const push = function (e) {
    const d = e.data || {}
    NOWT = e.time || 0
    if (typeof d.turn === 'number') NOWTURN = d.turn
    S.lastEvent = Math.max(S.lastEvent, e.time || 0)
    switch (e.type) {
      case 'session': {
        const sd = (e.id ? e : (e.data || {}))
        S.session.id = sd.id || ''
        S.session.cwd = sd.cwd || ''
        S.session.preset = sd.agentPreset || ''
        S.session.depth = sd.delegationDepth || 0
        S.session.createdAt = sd.createdAt || 0
        break
      }
      case 'session/title':
        S.session.title = d.title || ''
        break
      case 'request/context':
        if (d.contextWindow) S.ctxWin = d.contextWindow
        if (d.model) S.model = d.model
        if (d.provider) S.provider = d.provider
        break
      /* 模型选择的权威事件：{ provider, model, reasoningEffort? }。
         切换模型后下一次请求前就能反映出来，request/context 会晚一步。 */
      case 'model/selection': {
        var changed = (d.provider || '') !== S.provider || (d.model || '') !== S.model
          || (d.reasoningEffort || '') !== S.effort
        if (d.model) S.model = d.model
        if (d.provider) S.provider = d.provider
        S.effort = d.reasoningEffort || ''
        if (changed || !S.modelHist.length) {
          S.modelHist.push({
            turn: d.turn || NOWTURN, t: e.time,
            provider: S.provider, model: S.model, effort: S.effort,
          })
          if (S.modelHist.length > 60) S.modelHist.shift()
        }
        break
      }
      /* 上下文压缩：start → prune(裁掉多少) → summary(摘要) → end */
      case 'compaction/start': {
        const cid = d.compactionId || ''
        S.compactions.push({ id: cid, turn: d.turn || NOWTURN, t: e.time, pruned: 0, summary: '', done: false })
        if (S.compactions.length > 20) S.compactions.shift()
        addLog('state', 'compact', '上下文压缩开始 · T' + (d.turn || NOWTURN))
        break
      }
      case 'compaction/prune': {
        const cut = Number(d.shadowedTokenCount) || 0
        S.prunedTokens += cut
        const lastP = S.compactions[S.compactions.length - 1]
        if (lastP) lastP.pruned += cut
        addLog('state', 'prune', '裁掉 ' + tokStr(cut) + ' tokens')
        break
      }
      case 'compaction/summary': {
        let sTxt = ''
        if (Array.isArray(d.summary)) {
          sTxt = d.summary.map(function (x) { return (x && x.text) || '' }).join(' ').trim()
        }
        const lastS = S.compactions[S.compactions.length - 1]
        if (lastS) lastS.summary = clip(sTxt, 200)
        addLog('state', 'compact', '压缩摘要 · ' + clip(sTxt, 80))
        break
      }
      case 'compaction/end': {
        const lastE = S.compactions[S.compactions.length - 1]
        if (lastE) { lastE.done = true; lastE.endT = e.time }
        break
      }
      /* 运行时模式 */
      case 'sandbox/mode':
        S.sandbox = d.mode || S.sandbox
        addLog('state', 'sandbox', String(S.sandbox))
        break
      case 'permission/preset':
        S.permission = d.preset || S.permission
        addLog('state', 'permission', String(S.permission))
        break
      case 'plan/mode':
        S.planMode = !!d.enabled
        addLog('state', 'plan', S.planMode ? '开启' : '关闭')
        break
      /* 模型重试与失败尝试 */
      case 'llm/retry':
      case 'llm/retry-started':
        S.retries++
        addLog('state', 'retry', '模型重试 ' + S.retries)
        break
      case 'assistant/attempt': {
        /* stream 里如果有 finish.reason.kind==='error'，说明这次调用失败了 */
        let fail = null
        const stream = Array.isArray(d.stream) ? d.stream : []
        for (let ai = 0; ai < stream.length; ai++) {
          const ch = stream[ai] && stream[ai].chunk
          if (ch && ch.type === 'finish' && ch.reason && ch.reason.kind === 'error') {
            fail = ch.reason.failure || {}
          }
        }
        if (fail) {
          S.llmErrors++
          S.lastError = clip(String(fail.message || fail.code || 'unknown'), 240)
          addLog('state', 'llm-err', clip(S.lastError, 100), null, false)
        }
        break
      }
      case 'turn/start':
        S.turn = d.turn; S.step = 0; S.turnOpen = true
        S.turnRec.push({
          no: d.turn, start: e.time, end: 0, prompt: S.pendingPrompt || '',
          steps: 0, tools: 0, files: 0, reason: ''
        })
        S.pendingPrompt = ''
        addLog('session', 'TURN ' + d.turn, '会话开始')
        break
      case 'turn/end': {
        S.turnOpen = false
        closeStep(e.time)
        const tr = S.turnRec[S.turnRec.length - 1]
        if (tr && !tr.end) { tr.end = e.time; tr.reason = clip(d.reason || '', 40) }
        addLog('session', 'TURN ' + d.turn, '结束 · ' + clip(d.reason || '', 20))
        break
      }
      case 'step/start': {
        S.turn = d.turn; S.step = d.step
        closeStep(e.time)
        S.steps.push({ turn: d.turn, step: d.step, t: e.time, end: 0 })
        const t2 = S.turnRec[S.turnRec.length - 1]
        if (t2) t2.steps++
        break
      }
      case 'user/message': {
        const txt = textOf(d.content)
        const kind = (d.source && d.source.kind) || 'user'
        /* 只把真人说的话当"这一轮的请求"；runtime-context / time-context / skill-catalog 是系统注入的 */
        if (kind === 'user') {
          const cur = S.turnRec[S.turnRec.length - 1]
          if (cur && !cur.end && !cur.prompt) cur.prompt = clip(txt, 60)
          else S.pendingPrompt = clip(txt, 60)
        }
        addLog('user', kind === 'user' ? 'user' : kind, txt)
        break
      }
      case 'assistant/message': {
        S.turn = d.turn || S.turn; S.step = d.step || S.step
        const u = d.usage
        if (u) {
          S.tok.in += u.inputTokens || 0
          S.tok.out += u.outputTokens || 0
          S.tok.cache += u.cacheReadTokens || 0
          S.ctxUsed = u.totalTokens || S.ctxUsed
          S.prevAssistant = S.lastAssistant
          S.lastAssistant = e.time
          S.lastOut = u.outputTokens || 0
        }
        const blocks = (d.message && d.message.content) || []
        const txt = textOf(blocks)
        if (txt) { S.text = clip(txt, 160); addLog('session', 'assistant', clip(txt, 90)) }
        break
      }
      case 'tool/call': {
        S.toolCount++
        const rec = { name: d.name, args: shortArgs(d.arguments).slice(0, 40), t: e.time, ms: null, ok: true, id: d.callId, turn: d.turn || 0, step: d.step || 0 }
        S.tools.push(rec)
        if (S.tools.length > 1500) S.tools.shift()
        /* 常驻记忆：全程每次调用的时间点（给环上的淡痕），以及按工具的累计 */
        S.ticks.push(e.time)
        if (S.ticks.length > 1500) S.ticks.shift()
        const agg = S.toolAgg[d.name] || (S.toolAgg[d.name] = { name: d.name, count: 0, ms: 0, fail: 0, last: 0 })
        agg.count++; agg.last = e.time
        const curT = S.turnRec[S.turnRec.length - 1]
        if (curT) curT.tools++
        byCall.set(d.callId, rec)
        S.pending.add(d.callId)
        if (d.name === 'skill') {
          let nm = 'skill'
          try { nm = JSON.parse(d.arguments).name || nm } catch (err) { }
          const sk = S.skills.find((s) => s.name === nm)
          if (sk) { sk.uses++; sk.last = e.time } else S.skills.push({ name: nm, uses: 1, last: e.time })
        }
        if (d.name === 'subagent' || d.name === 'subagent_fork') S.subagents++
        rec.entry = addLog('tool', d.name, shortArgs(d.arguments), null, true)
        break
      }
      case 'tool/result': {
        // 注意：调用 id 藏在 message.source.callId 里，data 顶层没有 toolCallId
        const rid = d.toolCallId
          || (d.message && d.message.source && d.message.source.callId)
          || (d.message && d.message.toolCallId) || ''
        const rec = byCall.get(rid)
        if (rid) S.pending.delete(rid)
        const bad = !!(d.message && d.message.isError)
        if (bad) S.errs++
        if (rec) {
          rec.ms = e.time - rec.t; rec.ok = !bad
          if (rec.entry) { rec.entry.ms = rec.ms; rec.entry.ok = !bad }
          const agg = S.toolAgg[rec.name]
          if (agg) { if (rec.ms != null) agg.ms += rec.ms; if (bad) agg.fail++ }
        }
        break
      }
      case 'job/registered': {
        const j = { id: d.jobId, kind: d.kind || 'job', label: clip(d.label, 64), state: 'RUN', t: d.startedAt || e.time, end: 0, turn: NOWTURN }
        S.jobs.push(j); byJob.set(d.jobId, j)
        addLog('task', d.kind || 'job', j.label)
        break
      }
      case 'job/settled': {
        const j = byJob.get(d.jobId)
        if (j) { j.state = d.status || 'DONE'; j.end = d.finishedAt || e.time }
        addLog('task', d.kind || 'job', 'settled · ' + (d.status || ''))
        break
      }
      case 'team/mode':
        S.team.enabled = !!d.enabled
        break
      case 'team/member': {
        const m = d.member || {}
        if (d.teamId) S.team.teamId = d.teamId
        const i2 = S.team.members.findIndex(function (x) { return x.id === m.id })
        const rec = { id: m.id || '', name: clip(m.name || 'member', 40), phase: m.phase || '', provider: m.provider || '', own: 0 }
        if (i2 >= 0) S.team.members[i2] = rec
        else S.team.members.push(rec)
        addLog('state', 'team', rec.name + ' · ' + rec.phase)
        break
      }
      case 'team/task': {
        const k = d.task || {}
        if (d.teamId) S.team.teamId = d.teamId
        const i3 = S.team.tasks.findIndex(function (x) { return x.id === k.id })
        const rec2 = {
          id: k.id || '', rev: k.revision || 0, subject: clip(k.subject || '', 70),
          status: k.status || 'pending', ownerId: k.ownerId || '',
          blocked: (k.blockedBy || []).length,
        }
        if (i3 >= 0) S.team.tasks[i3] = rec2
        else S.team.tasks.push(rec2)
        addLog('state', 'team task', rec2.subject)
        break
      }
      case 'team/message/queued':
      case 'team/message/delivered':
        S.team.msgs++
        break
      case 'approval/asked':
        S.approvals++
        S.approvalsList.push({ t: e.time, id: d.id, tool: d.toolName || '', outcome: '' })
        addLog('state', 'approval', d.toolName + ' · ' + clip(d.reason || '', 60))
        break
      case 'approval/decided': {
        const ap = S.approvalsList.filter(function (x) { return x.id === d.id })[0]
        if (ap) ap.outcome = d.outcome || 'done'
        else S.approvalsList.push({ t: e.time, id: d.id, tool: '', outcome: d.outcome || 'done' })
        break
      }
      case 'workspace/changes':
        S.changes.push({ t: e.time, turn: d.turn || NOWTURN })
        break
      case 'todo/write':
        S.todos = Array.isArray(d.todos) ? d.todos.length : S.todos
        addLog('state', 'todo', S.todos + ' 项待办')
        break
      case 'deliverables/presented': {
        const nf = Array.isArray(d.files) ? d.files.length : 0
        S.files += nf
        S.delivs.push({ t: e.time, turn: d.turn || NOWTURN, n: nf })
        const curD = S.turnRec[S.turnRec.length - 1]
        if (curD) curD.files += nf
      }
        addLog('state', 'present', S.files + ' 个文件')
        break
      default: break
    }
  }
  /* 每个事件单独兜住：一个事件解析失败不该让整份状态静默变空 */
  const pushSafe = function (e) {
    try {
      push(e)
    } catch (err) {
      S.warn = S.warn || { count: 0, last: '', lastType: '' }
      S.warn.count++
      S.warn.last = String((err && err.message) || err).slice(0, 160)
      S.warn.lastType = String((e && e.type) || '?')
    }
  }

  /* 输出：字段照旧，但不在累加器上做破坏性删除 —— 这样同一个折叠器可以一直 push 下去 */
  const result = function () {
    const out = {}
    for (const k in S) {
      if (k === 'turnRec' || k === 'pendingPrompt' || k === 'toolAgg') continue
      out[k] = S[k]
    }
    out.jobs = S.jobs.length > 200 ? S.jobs.slice(-200) : S.jobs
    out.steps = S.steps.length > 1200 ? S.steps.slice(-1200) : S.steps
    out.log = S.log.length > 300 ? S.log.slice(-300) : S.log
    out.turnsList = S.turnRec.slice(-60)
    out.toolStats = Object.keys(S.toolAgg).map(function (k) { return S.toolAgg[k] })
      .sort(function (a, b) { return b.count - a.count })
    return out
  }

  return { push: pushSafe, result: result }
}

/* 全量折叠（重放、测试用）；线上走增量 */
function fold(events) {
  const f = makeFolder()
  for (const e of events) f.push(e)
  return f.result()
}

module.exports = {
  clip, tokStr, textOf, shortArgs, concurrency, makeFolder, fold,
}
