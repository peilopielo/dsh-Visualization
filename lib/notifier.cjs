/* 会话完成通知（从 fold.cjs 拆出）：工厂化，实例状态独立。
   不依赖 fold.cjs；会话发现、日志路径与偏好文件由调用方注入。
   复用 lib/zstd.cjs 解帧，不重复实现。 */
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { zstdFrames, zstdDecompress } = require('./zstd.cjs')

/* PowerShell 脚本：优先 WinRT Toast，失败退 NotifyIcon 气泡；标题/正文走环境变量 */
const PS_TOAST = `
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  $tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
  $x = $tpl.GetElementsByTagName('text')
  $x.Item(0).AppendChild($tpl.CreateTextNode($env:DSHVIZ_TITLE)) | Out-Null
  $x.Item(1).AppendChild($tpl.CreateTextNode($env:DSHVIZ_BODY)) | Out-Null
  $n = [Windows.UI.Notifications.ToastNotification]::new($tpl)
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('dsh-visualization').Show($n)
} catch {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $ni = New-Object System.Windows.Forms.NotifyIcon
  $ni.Icon = [System.Drawing.SystemIcons]::Information
  $ni.Visible = $true
  $ni.ShowBalloonTip(6000, $env:DSHVIZ_TITLE, $env:DSHVIZ_BODY, [System.Windows.Forms.ToolTipIcon]::Info)
  Start-Sleep -Milliseconds 700
  $ni.Visible = $false
  $ni.Dispose()
}
`

function createNotifier(options) {
  const opts = options || {}
  const sessionsRoot = opts.sessionsRoot
  const prefsFile = opts.prefsFile
  const listSessions = opts.listSessions
  const pickSession = opts.pickSession
  const logFileOf = opts.logFileOf
  const env = opts.env || process.env
  const platform = opts.platform || process.platform
  if (!sessionsRoot || typeof listSessions !== 'function' || typeof pickSession !== 'function' || typeof logFileOf !== 'function') {
    throw new Error('createNotifier: 需要 sessionsRoot / listSessions / pickSession / logFileOf')
  }

  const STATE = { timer: null, seen: new Map(), titles: new Map(), started: false, sent: 0, lastAt: 0 }

  function readPrefs() {
    try {
      const o = JSON.parse(fs.readFileSync(prefsFile, 'utf8'))
      const v = o && o.notify
      return (v === 'off' || v === 'other' || v === 'all') ? v : 'all'
    } catch (e) { return 'all' }
  }

  /* 从某个会话日志的「上次读完的位置」接着读，返回新事件 */
  function readNew(id, file, st) {
    const prev = STATE.seen.get(id) || { off: 0, lastEnd: 0, turn: 0, startAt: 0, steps: 0, tools: 0 }
    const size = st.size
    let from = prev.off
    if (!(from >= 0) || from > size) from = 0
    if (size === from) return { events: [], prev }
    const fd = fs.openSync(file, 'r')
    const buf = Buffer.alloc(size - from)
    try { fs.readSync(fd, buf, 0, buf.length, from) } catch (e) { }
    fs.closeSync(fd)
    const events = []
    let consumed = from
    let frames = []
    try { frames = zstdFrames(buf) } catch (e) { frames = [] }
    for (const fr of frames) {
      const seg = buf.slice(fr.start, fr.end)
      let txt = null
      try { txt = zstdDecompress(seg).toString('utf8') } catch (e) { break } /* 尾帧没写完 */
      consumed = from + fr.end
      for (const line of txt.split('\n')) {
        if (!line) continue
        try { events.push(JSON.parse(line)) } catch (e) { }
      }
    }
    return { events, prev, off: consumed }
  }

  function toast(title, body) {
    /* 测试用：只计数不弹窗 */
    if (env.DSHVIZ_NOTIFY_DRYRUN) { STATE.sent++; return true }
    if (platform !== 'win32') return false
    try {
      const enc = Buffer.from(PS_TOAST, 'utf16le').toString('base64')
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', enc], {
        windowsHide: true,
        detached: false,
        stdio: 'ignore',
        env: Object.assign({}, env, {
          DSHVIZ_TITLE: String(title || 'DSH'),
          DSHVIZ_BODY: String(body || ''),
        }),
      })
      child.on('error', () => { })
      child.unref()
      STATE.sent++
      return true
    } catch (e) { return false }
  }

  /* 一轮：找出这 2 秒内结束的回合，合并成一条通知 */
  function tick() {
    if (!STATE.started) return
    const mode = readPrefs()
    if (mode === 'off') return
    let list = []
    try { list = listSessions(12) } catch (e) { return }
    const now = Date.now()
    let cur = null
    try { cur = pickSession() } catch (e) { cur = null }
    const done = []

    for (const s of list) {
      if (!s || !s.id || !s.ws) continue
      if (now - s.mtime > 6 * 3600 * 1000) continue
      let file = null
      try { file = logFileOf(path.join(sessionsRoot, s.ws, s.id)) } catch (e) { file = null }
      if (!file) continue
      let st = null
      try { st = fs.statSync(file) } catch (e) { continue }
      const prev = STATE.seen.get(s.id)
      /* 第一次见到：只记位置，不补历史通知 */
      if (!prev) {
        const r = readNew(s.id, file, st)
        /* 建立基线时也扫一遍已有事件，把会话标题记下来 */
        for (const ev of r.events) {
          const d0 = ev.data || {}
          if (ev.type === 'session/title' && d0.title) STATE.titles.set(s.id, String(d0.title).slice(0, 60))
        }
        STATE.seen.set(s.id, {
          off: r.off !== undefined ? r.off : st.size,
          lastEnd: (r.prev && r.prev.lastEnd) || 0,
          turn: 0, startAt: 0, steps: 0, tools: 0, seeded: true,
        })
        continue
      }
      if (prev.off === st.size) continue
      if (prev.off > st.size) {
        /* 文件变小了 = 被截断或换了文件：当作重新认识，不补发历史 */
        const rr = readNew(s.id, file, st)
        for (const ev of rr.events) {
          const d1 = ev.data || {}
          if (ev.type === 'session/title' && d1.title) STATE.titles.set(s.id, String(d1.title).slice(0, 60))
        }
        STATE.seen.set(s.id, { off: rr.off !== undefined ? rr.off : st.size, lastEnd: 0, turn: 0, startAt: 0, steps: 0, tools: 0 })
        continue
      }
      const r = readNew(s.id, file, st)
      const acc = r.prev
      STATE.seen.set(s.id, {
        off: r.off !== undefined ? r.off : prev.off,
        lastEnd: acc.lastEnd, turn: acc.turn, startAt: acc.startAt,
        steps: acc.steps, tools: acc.tools, seeded: true,
      })
      for (const ev of r.events) {
        const d = ev.data || {}
        if (ev.type === 'session/title' && d.title) STATE.titles.set(s.id, String(d.title).slice(0, 60))
        if (ev.type === 'turn/start') {
          acc.turn = d.turn || acc.turn
          acc.startAt = ev.time || 0
          acc.steps = 0; acc.tools = 0
        }
        if (ev.type === 'step/start') acc.steps++
        if (ev.type === 'tool/call') acc.tools++
        if (ev.type === 'turn/end') {
          const dur = acc.startAt ? Math.max(0, Math.round(((ev.time || 0) - acc.startAt) / 1000)) : 0
          acc.lastEnd = ev.time || Date.now()
          done.push({
            id: s.id,
            name: STATE.titles.get(s.id) || (s.cwd ? String(s.cwd).split(/[\\/]/).pop() : '') || s.short || s.id.slice(0, 8),
            turn: d.turn || acc.turn,
            dur, steps: acc.steps, tools: acc.tools,
            cur: !!(cur && cur.id === s.id),
          })
        }
      }
      STATE.seen.set(s.id, {
        off: r.off !== undefined ? r.off : prev.off,
        lastEnd: acc.lastEnd, turn: acc.turn, startAt: acc.startAt,
        steps: acc.steps, tools: acc.tools,
      })
    }

    if (!done.length) return
    const want = done.filter(function (x) { return mode === 'all' || !x.cur })
    if (!want.length) return
    if (Date.now() - STATE.lastAt < 1500) return   /* 太密了就跳过这一批 */
    STATE.lastAt = Date.now()

    let title, body
    if (want.length === 1) {
      const d = want[0]
      title = '✓ ' + d.name
      body = '第 ' + d.turn + ' 轮完成' + (d.dur ? ' · ' + d.dur + 's' : '') +
        (d.steps ? ' · ' + d.steps + ' 步' : '') + (d.tools ? ' · ' + d.tools + ' 工具' : '')
    } else {
      title = '✓ ' + want.length + ' 个会话完成'
      body = want.slice(0, 3).map(function (d) { return d.name }).join(' · ') +
        (want.length > 3 ? ' 等' : '')
    }
    toast(title, body)
  }

  function start() {
    if (STATE.started) return STATE
    STATE.started = true
    try { tick() } catch (e) { }        /* 第一次只建基线 */
    const iv = Math.max(50, Number(env.DSHVIZ_NOTIFY_MS) || 2000)
    STATE.timer = setInterval(function () { try { tick() } catch (e) { } }, iv)
    if (STATE.timer.unref) STATE.timer.unref()
    return STATE
  }

  function stats() {
    return { started: STATE.started, sent: STATE.sent, watched: STATE.seen.size, platform: platform }
  }

  return { start: start, tick: tick, stats: stats, readPrefs: readPrefs, toast: toast }
}

module.exports = { createNotifier }
