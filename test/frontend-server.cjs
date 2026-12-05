/* 前端回归测试用的本地 mock 服务。
 *
 * 只做三件事：把 standalone/instrument.html 发给无头浏览器、按固定夹具回 `/state`
 * 与 `/events`、把页面会碰到的其它端点都答上（prefs / sessions / calls / select / replay）。
 * 支持多会话夹具（states）、默认会话切换与推送，以及按会话延迟 /state 响应，
 * 用来验证窗口隔离、旧响应不回写和 SSE 不重复。
 * 不读 ~/.dsh，也不改仓库文件，可以反复跑。
 */
'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const PAGE = path.join(ROOT, 'standalone', 'instrument.html')
const I18N = path.join(ROOT, 'standalone', 'i18n')
const MODULES = path.join(ROOT, 'standalone', 'modules')

function readBody(req, limit) {
  return new Promise((resolve) => {
    let body = ''
    let tooBig = false
    req.on('data', (c) => {
      body += c
      if (body.length > (limit || 32768)) { tooBig = true; req.destroy() }
    })
    req.on('end', () => resolve(tooBig ? null : body))
    req.on('error', () => resolve(null))
  })
}

function startServer(opts) {
  opts = opts || {}
  const states = opts.states ? Object.assign({}, opts.states) : null
  let singleState = opts.state || { ok: false, error: '测试没有提供 /state 夹具' }
  const prefs = Object.assign({}, opts.prefs || {})
  const sessions = opts.sessions || [{
    id: 'session-mock-0000-1111-2222-333333333333',
    ws: '--mock--',
    cwd: 'D:\\project\\dsh-Visualization',
    short: 'mock0000',
    mtime: Date.now()
  }]
  const pageFile = opts.pagePath || PAGE
  const basePath = String(opts.basePath || '').replace(/\/+$/, '')
  let defaultSession = opts.defaultSession || (sessions[0] && sessions[0].id) || '__default__'
  const delays = Object.assign({}, opts.delays || {})
  const defaultDelay = Number(opts.stateDelayMs || 0)
  let nextDelay = 0
  let callDelay = Number(opts.callDelay || 0)
  const callDelays = {}
  let replayDelay = 0
  let replayReply = opts.replayReply
    ? JSON.parse(JSON.stringify(opts.replayReply))
    : { ok: true, replay: { on: false } }

  const requests = {
    state: 0, events: 0, sessions: 0, prefsGet: 0, prefsPost: 0,
    calls: 0, select: 0, replay: 0, other: 0,
    stateSessions: [], callQueries: [], replayQueries: [], selectSessions: []
  }
  const prefsPosts = []
  const sseClients = new Set()
  let sseOpened = 0, sseClosed = 0, sseMax = 0

  function normSession(session) {
    if (!session) return ''
    if (!states) return session
    if (states[session]) return session
    const bare = String(session).replace(/^session-/, '')
    for (const key of Object.keys(states)) {
      if (key === session || key.replace(/^session-/, '') === bare) return key
    }
    return session
  }

  function stateFor(session) {
    if (!states) return singleState
    const key = normSession(session)
    return states[key] || states[defaultSession] || Object.values(states)[0]
  }

  function delayFor(session) {
    if (nextDelay) { const d = nextDelay; nextDelay = 0; return d }
    const key = normSession(session)
    if (key && delays[key] != null) return Number(delays[key]) || 0
    return defaultDelay
  }

  const json = (res, obj, code) => {
    const body = Buffer.from(JSON.stringify(obj), 'utf8')
    res.writeHead(code || 200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*',
      'content-length': body.length
    })
    res.end(body)
  }

  const server = http.createServer(async (req, res) => {
    const full = String(req.url || '/')
    const qi = full.indexOf('?')
    let url = qi >= 0 ? full.slice(0, qi) : full
    const q = new URLSearchParams(qi >= 0 ? full.slice(qi + 1) : '')
    /* 模拟插件挂在 /dsh-visualization 前缀下：剥掉前缀后按根路径路由 */
    if (basePath && (url === basePath || url.indexOf(basePath + '/') === 0)) {
      url = url.slice(basePath.length) || '/'
    }

    if (url === '/' || url === '/index.html' || url === '/instrument.html') {
      fs.readFile(pageFile, (err, buf) => {
        if (err) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end('页面读不到：' + err.message)
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(buf)
      })
      return
    }

    if (url.indexOf('/i18n/') === 0 || url.indexOf('/modules/') === 0) {
      const dir = url.indexOf('/i18n/') === 0 ? I18N : MODULES
      const name = path.basename(url)
      const file = path.join(dir, name)
      if (!/^[a-z][a-z-]*\.js$/.test(name) || !fs.existsSync(file)) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('not found')
        return
      }
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      res.end(fs.readFileSync(file))
      return
    }

    if (url === '/state') {
      requests.state++
      const session = q.get('session') || ''
      requests.stateSessions.push(session)
      /* 载荷在请求开始时快照；延迟模拟的是"旧响应晚到" */
      const payload = stateFor(session)
      setTimeout(() => json(res, payload), delayFor(session))
      return
    }

    if (url === '/events') {
      requests.events++
      const session = q.get('session') || ''
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      })
      res.write('retry: 1000\n\n')
      /* 与宿主 /events 一样：连上先推一份当前状态 */
      res.write('data: ' + JSON.stringify(stateFor(session)) + '\n\n')
      const client = { res: res, session: session }
      sseClients.add(client)
      sseOpened++
      if (sseClients.size > sseMax) sseMax = sseClients.size
      const ping = setInterval(() => {
        try { res.write(': ping\n\n') } catch (e) { }
      }, 15000)
      req.on('close', () => {
        clearInterval(ping)
        if (sseClients.delete(client)) sseClosed++
      })
      return
    }

    if (url === '/prefs') {
      if (req.method === 'POST') {
        requests.prefsPost++
        const body = await readBody(req)
        let parsed = null
        try { parsed = JSON.parse(body || 'null') } catch (e) { parsed = null }
        prefsPosts.push(parsed)
        json(res, { ok: true })
        return
      }
      requests.prefsGet++
      json(res, prefs)
      return
    }

    if (url === '/sessions') {
      requests.sessions++
      json(res, {
        sessions: sessions,
        current: sessions.filter(function (s) { return s.id === defaultSession })[0] || sessions[0] || null,
        auto: true
      })
      return
    }

    if (url === '/calls') {
      requests.calls++
      const query = { tool: q.get('tool') || '', session: q.get('session') || '' }
      requests.callQueries.push(query)
      const reply = {
        tool: query.tool,
        calls: [{ t: Date.now(), turn: 1, step: 1, args: 'tool=' + query.tool }]
      }
      const delay = callDelays[query.tool] != null ? Number(callDelays[query.tool]) : callDelay
      if (delay) setTimeout(() => json(res, reply), delay)
      else json(res, reply)
      return
    }

    if (url === '/select') {
      requests.select++
      const session = q.get('session') || ''
      requests.selectSessions.push(session)
      json(res, { ok: true, current: sessions[0] || null, auto: !session })
      return
    }

    if (url === '/replay') {
      requests.replay++
      const query = {
        action: q.get('action') || 'start',
        session: q.get('session') || '',
        mode: q.get('mode') || '',
        step: q.get('step') || ''
      }
      requests.replayQueries.push(query)
      const reply = JSON.parse(JSON.stringify(replayReply))
      if (replayDelay) setTimeout(() => json(res, reply), replayDelay)
      else json(res, reply)
      return
    }

    if (url === '/notify-test') {
      json(res, { ok: true, sent: 1, lastAt: Date.now() })
      return
    }

    requests.other++
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('not found: ' + url)
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      const api = {
        port: port,
        url: 'http://127.0.0.1:' + port,
        requests: requests,
        prefsPosts: prefsPosts,
        /* 等页面把设置 POST 上来（savePrefs 有 300ms 防抖） */
        waitForPref(predicate, timeout) {
          const end = Date.now() + (timeout || 5000)
          return new Promise((resolve2, reject2) => {
            (function loop() {
              const hit = prefsPosts.filter(predicate)[0]
              if (hit) return resolve2(hit)
              if (Date.now() > end) return reject2(new Error('等待 prefs POST 超时'))
              setTimeout(loop, 50)
            })()
          })
        },
        sseStats() {
          return { opened: sseOpened, closed: sseClosed, active: sseClients.size, max: sseMax }
        },
        pushAll() {
          for (const client of Array.from(sseClients)) {
            try {
              client.res.write('data: ' + JSON.stringify(stateFor(client.session)) + '\n\n')
            } catch (e) { }
          }
          return sseClients.size
        },
        setDefault(sessionId) {
          defaultSession = normSession(sessionId) || sessionId
          return defaultSession
        },
        setDelay(sessionId, ms) {
          delays[normSession(sessionId) || sessionId] = Number(ms) || 0
        },
        delayNextRequest(ms) {
          nextDelay = Number(ms) || 0
        },
        setCallDelay(ms) {
          callDelay = Number(ms) || 0
        },
        setCallDelayFor(tool, ms) {
          callDelays[tool] = Number(ms) || 0
        },
        setReplayDelay(ms) {
          replayDelay = Number(ms) || 0
        },
        setState(sessionId, body) {
          if (states) states[normSession(sessionId) || sessionId] = body
          else singleState = body
        },
        setReplayReply(reply) {
          replayReply = JSON.parse(JSON.stringify(reply))
        },
        close() {
          for (const client of Array.from(sseClients)) {
            try { client.res.end() } catch (e) { }
          }
          sseClients.clear()
          try { server.closeAllConnections() } catch (e) { }
          return new Promise((resolve2) => server.close(() => resolve2()))
        }
      }
      resolve(api)
    })
  })
}

module.exports = { startServer, PAGE }
