// shot.cjs —— 用 CDP over pipes 截图（本机唯一能跑的自动截图方式）
//
//   node shot.cjs preview.html shot.png [宽] [高]
//
// 为什么不用 --screenshot：Edge/Chrome 的 --screenshot 在本机不出图（沙箱挡命名管道的老问题，
// README 第 7 节记过）。这里改用 `--remote-debugging-pipe`：CDP 消息走子进程的 stdio[3]/[4]，
// 每条 JSON 以 \0 结尾，完全绕开命名管道和 9222 端口。archify 技能包里的
// bin/visual-check.mjs 用的就是这套办法，这里抽出来做成通用小工具。
//
// 同一个文件也导出 launch()：给 test/frontend.test.cjs 复用同一套 CDP 会话
// （仍然是 Node 内置模块，零运行时依赖）。命令行行为与参数保持不变。
'use strict'
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const BROWSERS = [
  process.env.SHOT_BROWSER,
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
].filter(Boolean)

function findBrowser() {
  return BROWSERS.find((p) => fs.existsSync(p)) || null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* 启动一个 headless 浏览器 + 一个空白页面会话。
   返回的控制器上：send / on / evaluate / waitFor / raf / setViewport / navigate / screenshot / close。 */
async function launch(opts = {}) {
  const width = Number(opts.width || 1920)
  const height = Number(opts.height || 1080)
  const browser = opts.browser || findBrowser()
  if (!browser) throw new Error('no Edge/Chrome found（可用 SHOT_BROWSER 指定浏览器路径）')

  const profile = opts.profile || fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shot-'))
  const child = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--mute-audio',
    '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe', '--user-data-dir=' + profile,
    '--window-size=' + width + ',' + height, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })

  const failures = []
  child.stderr.on('data', (d) => {
    const s = String(d)
    if (/FATAL|pipe|CDP/i.test(s)) failures.push(s.trim().slice(0, 200))
  })

  const listeners = new Map()
  const pending = new Map()
  let buf = ''
  let nextId = 1
  let exited = false
  let disposed = false

  const emit = (method, params) => {
    const fns = listeners.get(method)
    if (fns) fns.forEach((fn) => { try { fn(params) } catch (e) { } })
  }

  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, [])
    listeners.get(method).push(fn)
  }

  function rawSend(method, params = {}, sessionId) {
    if (exited) return Promise.reject(new Error('浏览器已退出：' + method))
    const id = nextId++
    const msg = { id, method, params }
    if (sessionId) msg.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error('timeout: ' + method))
        }
      }, 20000)
      pending.set(id, { resolve, reject, timer })
      try {
        child.stdio[3].write(JSON.stringify(msg) + '\0')
      } catch (e) {
        clearTimeout(timer)
        pending.delete(id)
        reject(e)
        return
      }
    })
  }

  child.stdio[4].setEncoding('utf8')
  child.stdio[4].on('data', (chunk) => {
    buf += chunk
    let i
    while ((i = buf.indexOf('\0')) >= 0) {
      const raw = buf.slice(0, i); buf = buf.slice(i + 1)
      let msg
      try { msg = JSON.parse(raw) } catch (e) { continue }
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id); pending.delete(msg.id)
        clearTimeout(entry.timer)
        msg.error ? entry.reject(new Error(msg.error.message)) : entry.resolve(msg.result)
      } else if (msg.method) {
        emit(msg.method, msg.params)
      }
    }
  })

  child.on('exit', () => {
    exited = true
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(new Error('浏览器进程退出'))
    }
    pending.clear()
  })

  function waitForEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待事件超时：' + method)), timeoutMs || 15000)
      on(method, (params) => { clearTimeout(timer); resolve(params) })
    })
  }

  /* 建目标 → attach（flatten）→ 开 Page/Runtime 域 */
  const { targetId } = await rawSend('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await rawSend('Target.attachToTarget', { targetId, flatten: true })
  await rawSend('Page.enable', {}, sessionId)
  await rawSend('Runtime.enable', {}, sessionId)
  await rawSend('Emulation.setDeviceMetricsOverride', {
    width, height, deviceScaleFactor: 1, mobile: false
  }, sessionId)

  const page = {
    browser,
    profile,
    width,
    height,
    failures,
    send: (method, params) => rawSend(method, params, sessionId),
    rawSend,
    on,

    /* 在页面里求值；脚本抛异常时直接失败，避免"看起来跑过了" */
    async evaluate(expression) {
      const r = await rawSend('Runtime.evaluate', {
        expression, returnByValue: true, awaitPromise: true, userGesture: true
      }, sessionId)
      if (r && r.exceptionDetails) {
        const d = r.exceptionDetails
        const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text || 'unknown'
        throw new Error('页面脚本异常：' + String(desc).split('\n')[0])
      }
      return r && r.result && 'value' in r.result ? r.result.value : undefined
    },

    /* 轮询直到表达式为真；超时把最后一次求值错误也带上 */
    async waitFor(expression, opts2 = {}) {
      const timeout = opts2.timeout || 8000
      const interval = opts2.interval || 50
      const label = opts2.label || expression
      const deadline = Date.now() + timeout
      let lastErr = ''
      while (Date.now() < deadline) {
        try {
          if (await page.evaluate('!!(' + expression + ')')) return true
        } catch (e) { lastErr = e.message }
        await sleep(interval)
      }
      throw new Error('等待超时（' + timeout + 'ms）：' + label + (lastErr ? ' · 最后错误：' + lastErr : ''))
    },

    /* 等 n 个动画帧，确保 draw() 已经按新状态重画 */
    async raf(n = 2) {
      await page.evaluate('new Promise(function (r) { var k = ' + Number(n) + ';' +
        '(function f() { if (--k <= 0) return r(1); requestAnimationFrame(f) })() })')
    },

    async setViewport(w, h) {
      await rawSend('Emulation.setDeviceMetricsOverride', {
        width: Number(w), height: Number(h), deviceScaleFactor: 1, mobile: false
      }, sessionId)
      await page.waitFor('window.innerWidth === ' + Number(w) + ' && window.innerHeight === ' + Number(h), {
        timeout: 5000, label: '视口调整为 ' + w + 'x' + h
      })
    },

    async navigate(url, opts2 = {}) {
      const loaded = waitForEvent('Page.loadEventFired', opts2.timeout || 15000)
      await rawSend('Page.navigate', { url }, sessionId)
      await loaded
    },

    async screenshot(file) {
      const { data } = await rawSend('Page.captureScreenshot', { format: 'png' }, sessionId)
      fs.writeFileSync(path.resolve(file), Buffer.from(data, 'base64'))
      return fs.statSync(path.resolve(file)).size
    },

    async close() {
      if (disposed) return
      disposed = true
      /* 先挂退出监听再 kill：浏览器秒退时不会白等 3 秒 */
      const waitExit = new Promise((r) => { if (exited) r(); else child.once('exit', r) })
      try { child.kill() } catch (e) { }
      await Promise.race([waitExit, sleep(3000)])
      /* Windows 上浏览器子进程释放 profile 有延迟：删不掉就重试几次 */
      for (let i = 0; i < 6; i++) {
        try {
          fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
          break
        } catch (e) { await sleep(150) }
      }
    },
  }

  return page
}

/* ---------------- 命令行入口（原有行为保持不变） ---------------- */
async function main() {
  const target = process.argv[2]
  const outFile = process.argv[3] || 'shot.png'
  const W = Number(process.argv[4] || 1920)
  const H = Number(process.argv[5] || 1080)
  const settle = Number(process.env.SHOT_SETTLE_MS || 1500)
  if (!target) { console.error('usage: node shot.cjs <html-or-url> [out.png] [W] [H]'); process.exit(2) }
  const url = /^https?:|^file:/.test(target) ? target : pathToFileURL(path.resolve(target)).href

  let page = null
  try {
    page = await launch({ width: W, height: H })
    await page.navigate(url, { timeout: 12000 })
    await sleep(settle)
    // SHOT_PRE：截图「之前」在页面里执行一段脚本（比如点开某个面板）
    if (process.env.SHOT_PRE) {
      await page.send('Runtime.evaluate', {
        expression: process.env.SHOT_PRE, returnByValue: true, awaitPromise: true
      })
      const post = Number(process.env.SHOT_POST_WAIT || 400)
      await sleep(post)
    }
    const bytes = await page.screenshot(outFile)
    console.log('OK ' + outFile + '  ' + W + 'x' + H + '  ' + bytes + ' bytes')

    // SHOT_EVAL：在页面里取一眼数据（查 DOM / 控制台错误），比瞎猜省事
    if (process.env.SHOT_EVAL) {
      const r = await page.send('Runtime.evaluate', {
        expression: process.env.SHOT_EVAL, returnByValue: true, awaitPromise: true
      })
      console.log('EVAL ' + JSON.stringify(r.result && 'value' in r.result ? r.result.value : r.result))
    }
    await page.close()
    process.exit(0)
  } catch (e) {
    console.error('FAIL ' + e.message)
    if (page && page.failures.length) console.error(page.failures.join('\n'))
    try { if (page) await page.close() } catch (e2) { }
    process.exit(1)
  }
}

if (require.main === module) main()

module.exports = { findBrowser, launch }
