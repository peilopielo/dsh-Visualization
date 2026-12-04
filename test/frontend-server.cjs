/* 前端回归测试用的本地 mock 服务。
 *
 * 只做三件事：把 standalone/instrument.html 发给无头浏览器、按固定夹具回 `/state`
 * 与 `/events`、把页面会碰到的其它端点都答上（prefs / sessions / calls / select / replay）。
 * 不读 ~/.dsh，也不改仓库文件，可以反复跑。
 */
'use strict'
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const PAGE = path.join(ROOT, 'standalone', 'instrument.html')
const I18N = path.join(ROOT, 'standalone', 'i18n')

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
  const state = opts.state || { ok: false, error: '测试没有提供 /state 夹具' }
  const prefs = Object.assign({}, opts.prefs || {})
  const requests = { state: 0, events: 0, sessions: 0, prefsGet: 0, prefsPost: 0, calls: 0, select: 0, replay: 0, other: 0 }
  const prefsPosts = []
  const sseClients = new Set()
  const sessions = opts.sessions || [{
    id: 'session-mock-0000-1111-2222-333333333333',
    ws: '--mock--',
    cwd: 'D:\\project\\dsh-Visualization',
    short: 'mock0000',
    mtime: Date.now()
  }]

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
    const url = String(req.url || '/').split('?')[0]

    if (url === '/' || url === '/index.html' || url === '/instrument.html') {
      fs.readFile(PAGE, (err, buf) => {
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

    if (url.indexOf('/i18n/') === 0) {
      const name = path.basename(url)
      const file = path.join(I18N, name)
      if (!/^[a-z]+\.js$/.test(name) || !fs.existsSync(file)) {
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
      setTimeout(() => json(res, state), Number(opts.stateDelayMs || 0))
      return
    }

    if (url === '/events') {
      requests.events++
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'x-accel-buffering': 'no'
      })
      res.write('retry: 1000\n\n')
      /* 与宿主 /events 一样：连上先推一份当前状态 */
      res.write('data: ' + JSON.stringify(state) + '\n\n')
      sseClients.add(res)
      const ping = setInterval(() => {
        try { res.write(': ping\n\n') } catch (e) { }
      }, 15000)
      req.on('close', () => {
        clearInterval(ping)
        sseClients.delete(res)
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
      json(res, { sessions: sessions, current: sessions[0] || null, auto: true })
      return
    }

    if (url === '/calls') {
      requests.calls++
      json(res, { tool: '', calls: [] })
      return
    }

    if (url === '/select') {
      requests.select++
      json(res, { ok: true, current: sessions[0] || null, auto: false })
      return
    }

    if (url === '/replay') {
      requests.replay++
      json(res, { ok: true, replay: { on: false } })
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
        close() {
          for (const res of sseClients) {
            try { res.end() } catch (e) { }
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
