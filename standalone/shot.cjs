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
//
// 启动失败时（浏览器被环境限制、崩溃、不响应）会把「浏览器路径 / 失败阶段 / 耗时 /
// 进程状态 / stderr」一起写进错误，并保证杀掉子进程、删掉临时 profile；
// 排查看 SHOT_BROWSER、SHOT_INIT_TIMEOUT_MS 两个环境变量。
//
// 临时目录清理只针对 launch() 自己 mkdtemp 出来的 dsh-shot-*，且删前再做一次路径校验；
// 调用方传入的 profile 只关闭浏览器、绝不删除，清理失败会走 stderr 并写进 close() 的返回值。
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

/* 只接受「本次 mkdtemp 在系统临时目录里创建的 dsh-shot-*」。
   路径先 realpath，避免 profile 被换成指向别处的 junction/symlink。 */
function isSafeTempProfile(dir) {
  if (!dir) return false
  try {
    const real = fs.realpathSync(dir)
    const tmp = fs.realpathSync(os.tmpdir())
    if (path.dirname(real).toLowerCase() !== tmp.toLowerCase()) return false
    return /^dsh-shot-[A-Za-z0-9]+$/.test(path.basename(real))
  } catch (e) { return false }
}

function reportCleanup(msg) {
  try { console.error('[shot] ' + msg) } catch (e) { }
}

/* 启动一个 headless 浏览器 + 一个空白页面会话。
   返回的控制器上：send / on / evaluate / waitFor / raf / setViewport / navigate / screenshot / close。 */
async function launch(opts = {}) {
  const width = Number(opts.width || 1920)
  const height = Number(opts.height || 1080)
  const browser = opts.browser || findBrowser()
  if (!browser) throw new Error('no Edge/Chrome found（可用 SHOT_BROWSER 指定浏览器路径）')

  const initTimeout = Math.max(1, Number(opts.initTimeout || process.env.SHOT_INIT_TIMEOUT_MS || 15000))
  /* 外部传入的 profile 只借来跑浏览器，关掉就结束；只有自己 mkdtemp 的才允许删 */
  const ownsProfile = !opts.profile
  const profile = ownsProfile ? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shot-')) : path.resolve(String(opts.profile))
  const startedAt = Date.now()
  const child = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-sandbox', '--hide-scrollbars', '--mute-audio',
    '--disable-extensions', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-pipe', '--user-data-dir=' + profile,
    '--window-size=' + width + ',' + height, 'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] })

  const failures = []
  const stderrLines = []
  child.stderr.on('data', (d) => {
    const s = String(d)
    for (const line of s.split(/\r?\n/)) {
      const t = line.trim()
      if (!t) continue
      stderrLines.push(t.slice(0, 300))
      if (stderrLines.length > 40) stderrLines.shift()
    }
    if (/FATAL|pipe|CDP/i.test(s)) failures.push(s.trim().slice(0, 200))
  })

  const listeners = new Map()
  const pending = new Map()
  let buf = ''
  let nextId = 1
  let exited = false
  let disposed = false
  let exitInfo = null
  let spawnError = null

  const emit = (method, params) => {
    const fns = listeners.get(method)
    if (fns) fns.forEach((fn) => { try { fn(params) } catch (e) { } })
  }

  function on(method, fn) {
    if (!listeners.has(method)) listeners.set(method, [])
    listeners.get(method).push(fn)
  }

  function rawSend(method, params = {}, sessionId, timeoutMs) {
    if (exited) {
      return Promise.reject(new Error('浏览器已退出，无法发送 ' + method +
        (exitInfo ? '（code=' + exitInfo.code + '，signal=' + exitInfo.signal + '）' : '')))
    }
    const wait = Math.max(1, Number(timeoutMs || 20000))
    const id = nextId++
    const msg = { id, method, params }
    if (sessionId) msg.sessionId = sessionId
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error('timeout: ' + method + '（' + wait + 'ms 无响应）'))
        }
      }, wait)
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

  child.on('error', (e) => {
    spawnError = e
    exited = true
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(new Error('浏览器启动失败：' + e.message))
    }
    pending.clear()
  })

  child.on('exit', (code, signal) => {
    exited = true
    exitInfo = { code: code, signal: signal }
    for (const [, p] of pending) {
      clearTimeout(p.timer)
      p.reject(new Error('浏览器进程退出（code=' + code + '，signal=' + signal + '）'))
    }
    pending.clear()
  })

  /* 杀掉浏览器、等它退出；只有自己创建的临时 profile 才删，失败要明确报出来。
     返回 { profile, externalProfile, profileRemoved, error, warning }，close() 也返回它。 */
  let cleanupResult = null
  async function cleanup() {
    if (disposed) return cleanupResult
    disposed = true
    const result = {
      profile: profile,
      externalProfile: !ownsProfile,
      profileRemoved: false,
      error: null,
      warning: '',
    }
    cleanupResult = result

    /* 先挂退出监听再 kill：浏览器秒退时不会白等 3 秒 */
    const waitExit = new Promise((r) => { if (exited) r(); else child.once('exit', r) })
    try { child.kill() } catch (e) { }
    await Promise.race([waitExit, sleep(3000)])

    /* 外部传入的浏览器配置目录：只关浏览器，绝不删除 */
    if (!ownsProfile) return result

    /* 目录已经不在：没有可删的，不当作失败 */
    if (!fs.existsSync(profile)) { result.profileRemoved = true; return result }

    /* 双重保险：路径必须仍是系统临时目录下的 dsh-shot-*，否则拒绝删除并报告 */
    if (!isSafeTempProfile(profile)) {
      result.error = new Error('临时目录路径校验未通过，拒绝删除：' + profile)
      result.warning = '临时目录清理失败（路径校验未通过，拒绝删除）：' + profile
      reportCleanup(result.warning)
      return result
    }

    /* Windows 上浏览器子进程释放 profile 有延迟：删不掉就重试几次 */
    for (let i = 0; i < 6; i++) {
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
        result.profileRemoved = true
        result.error = null
        break
      } catch (e) {
        result.error = e
        await sleep(150)
      }
    }
    if (!result.profileRemoved) {
      result.warning = '临时目录清理失败：' + profile + '（' +
        ((result.error && result.error.message) || '未知错误') + '）'
      reportCleanup(result.warning)
    }
    return result
  }

  /* 初始化失败的诊断：把环境问题与用例失败区分开 */
  function initFailure(cause, stage, ms) {
    const proc = exited
      ? ('已退出' + (exitInfo ? '（code=' + exitInfo.code + '，signal=' + exitInfo.signal + '）' : ''))
      : ('仍在运行，但未在 ' + initTimeout + 'ms 内回应')
    const lines = [
      '浏览器初始化失败：' + cause.message,
      '  · 浏览器：' + browser,
      '  · 失败阶段：' + stage,
      '  · 已等待：' + ms + 'ms',
      '  · 进程状态：' + proc,
    ]
    if (spawnError) lines.push('  · 启动错误：' + spawnError.message)
    if (stderrLines.length) {
      lines.push('  · stderr（最后 ' + Math.min(10, stderrLines.length) + ' 行）：\n    ' +
        stderrLines.slice(-10).join('\n    '))
    }
    lines.push('  · 说明：这是 CDP/浏览器启动问题，不是页面断言失败。')
    lines.push('  · 排查：确认该浏览器能以 --headless=new --remote-debugging-pipe 启动；' +
      '若当前运行环境限制了子进程管道/远程调试（例如沙箱），请在环境中放行浏览器进程，' +
      '或换到能运行浏览器的环境——不要绕过权限限制。')
    lines.push('  · 可用 SHOT_BROWSER 指定浏览器、SHOT_INIT_TIMEOUT_MS 调整等待时间。')
    const err = new Error(lines.join('\n'))
    err.code = exited ? 'BROWSER_INIT_EXITED' : 'BROWSER_INIT_TIMEOUT'
    err.stderr = stderrLines.slice()
    err.exit = exitInfo
    return err
  }

  function waitForEvent(method, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待事件超时：' + method)), timeoutMs || 15000)
      on(method, (params) => { clearTimeout(timer); resolve(params) })
    })
  }

  /* 建目标 → attach（flatten）→ 开 Page/Runtime 域；任何一步失败都清理干净再抛 */
  let stage = 'spawn'
  let sessionId = null
  try {
    stage = 'Target.createTarget'
    const target = await rawSend('Target.createTarget', { url: 'about:blank' }, undefined, initTimeout)
    stage = 'Target.attachToTarget'
    const attached = await rawSend('Target.attachToTarget', { targetId: target.targetId, flatten: true }, undefined, initTimeout)
    sessionId = attached.sessionId
    stage = 'Page.enable'
    await rawSend('Page.enable', {}, sessionId, initTimeout)
    stage = 'Runtime.enable'
    await rawSend('Runtime.enable', {}, sessionId, initTimeout)
    stage = 'Emulation.setDeviceMetricsOverride'
    await rawSend('Emulation.setDeviceMetricsOverride', {
      width, height, deviceScaleFactor: 1, mobile: false
    }, sessionId, initTimeout)
  } catch (e) {
    const err = initFailure(e, stage, Date.now() - startedAt)
    await cleanup()
    throw err
  }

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

    close: cleanup,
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

module.exports = { findBrowser, launch, isSafeTempProfile }
