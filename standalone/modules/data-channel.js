/* 前端数据通道：SSE / 轮询 / 重连 / 响应顺序 / 清理。
   状态与回调全部由调用方注入，不直接读写页面全局变量。
   - gen：传输代际（手动切换 / restart 时 +1），旧连接与旧响应一律丢弃；
   - seq / lastApplied：自动跟随（gen 不变）时的响应顺序保护；
   - SSE 消息会把 lastApplied 推到最新，使更早的在途轮询失效。
   浏览器里挂到 window.DSHVizData；Node 测试里挂到 globalThis。 */
(function (root) {
  'use strict'

  function createDataChannel(options) {
    var opts = options || {}
    var stateUrl = opts.stateUrl
    var eventsUrl = opts.eventsUrl
    var onState = opts.onState || function () { }
    var onError = opts.onError || function () { }
    var pollInterval = opts.pollInterval || function () { return 900 }
    var fetchImpl = opts.fetch || (typeof root.fetch === 'function' ? root.fetch.bind(root) : null)
    var EventSourceImpl = Object.prototype.hasOwnProperty.call(opts, 'EventSource')
      ? opts.EventSource
      : root.EventSource
    var retryDelay = opts.retryDelay == null ? 1500 : Number(opts.retryDelay)
    var maxRetries = opts.maxRetries == null ? 2 : Number(opts.maxRetries)

    var gen = 0
    var seq = 0
    var lastApplied = 0
    var es = null
    var pollTimer = 0
    var retryTimer = 0
    var esMiss = 0
    var fails = 0
    var disposed = false

    function urlOf(value) {
      return String(typeof value === 'function' ? value() : value)
    }

    function clearPolling() {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = 0 }
    }

    function clearRetry() {
      if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0 }
    }

    function closeStream() {
      if (es) { try { es.close() } catch (e) { } es = null }
    }

    function pollMs() {
      var v = typeof pollInterval === 'function' ? pollInterval() : pollInterval
      return Number(v) || 900
    }

    function pull(g) {
      g = (g == null) ? gen : g
      if (disposed || g !== gen || !fetchImpl) return
      var mySeq = ++seq
      fetchImpl(urlOf(stateUrl), { cache: 'no-store' }).then(function (r) {
        return r.json()
      }).then(function (j) {
        /* 代际 + 顺序双重保护：自动跟随切换时 gen 不变，靠 seq 丢弃旧响应 */
        if (disposed || g !== gen || mySeq <= lastApplied) return
        lastApplied = mySeq
        fails = 0                 /* 成功应用状态后，连续失败计数归零 */
        onState(j)
      }).catch(function (err) {
        if (disposed || g !== gen || mySeq <= lastApplied) return
        fails++
        onError(err, { fails: fails, gen: g })
      })
    }

    function startPolling(g) {
      g = (g == null) ? gen : g
      if (disposed || g !== gen || pollTimer) return
      ;(function loop() {
        if (disposed || g !== gen) return
        pull(g)
        if (disposed || g !== gen) return
        pollTimer = setTimeout(loop, pollMs())
      })()
    }

    function startStream(g) {
      g = (g == null) ? gen : g
      if (disposed || g !== gen) return
      closeStream()
      clearRetry()
      if (!EventSourceImpl) { startPolling(g); return }
      var s
      try {
        s = new EventSourceImpl(urlOf(eventsUrl))
      } catch (e) {
        startPolling(g)
        return
      }
      es = s
      s.onmessage = function (ev) {
        if (disposed || g !== gen || s !== es) return
        try {
          var j = JSON.parse(ev.data)
          lastApplied = ++seq       /* 推送比任何在途轮询都新 */
          fails = 0                 /* 成功应用状态后，连续失败计数归零 */
          onState(j)
        } catch (e) { }
      }
      s.onopen = function () {
        if (!disposed && g === gen && s === es) esMiss = 0
      }
      s.onerror = function () {
        if (disposed || g !== gen || s !== es) return
        try { s.close() } catch (e) { }
        if (es === s) es = null
        esMiss++
        if (esMiss <= maxRetries) {
          retryTimer = setTimeout(function () {
            retryTimer = 0
            if (!disposed && g === gen) startStream(g)
          }, retryDelay)
        } else {
          startPolling(g)
        }
      }
    }

    /* 首次加载：先取一次状态，再连 SSE（与旧实现一致） */
    function start() {
      if (disposed) return
      pull()
      startStream()
    }

    /* 作废当前传输代际：关闭连接/轮询、清重试，并让已发出的异步请求失效 */
    function invalidateTransport() {
      gen++
      closeStream()
      clearPolling()
      clearRetry()
    }

    /* 手动切换会话：传输代际 +1，关旧连接/轮询，重连新会话 */
    function restart() {
      if (disposed) return
      invalidateTransport()
      esMiss = 0
      fails = 0
      startStream(gen)
    }

    function stop() {
      invalidateTransport()
      esMiss = 0
      fails = 0
    }

    function close() {
      if (disposed) return
      disposed = true
      invalidateTransport()
      esMiss = 0
      fails = 0
    }

    function stats() {
      return {
        gen: gen, streaming: !!es, polling: !!pollTimer,
        esMiss: esMiss, fails: fails, seq: seq, lastApplied: lastApplied,
      }
    }

    return {
      start: start, restart: restart, pull: pull, stop: stop, close: close,
      stats: stats,
      currentGen: function () { return gen },
    }
  }

  root.DSHVizData = { createDataChannel: createDataChannel }
})(typeof globalThis !== 'undefined' ? globalThis : this)
