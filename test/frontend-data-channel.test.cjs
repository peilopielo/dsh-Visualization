/* modules/data-channel.js 的独立回归：
 * - start 先拉一次状态再连 SSE；
 * - SSE 与轮询的响应顺序（旧轮询不覆盖新推送 / 新响应）；
 * - restart 关闭旧连接、增大传输代际，旧 SSE/旧响应被丢弃；
 * - SSE 失败重试后降级轮询，close 清理定时器与连接。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')

require('../standalone/modules/data-channel.js')
const createDataChannel = globalThis.DSHVizData.createDataChannel

const tick = () => new Promise((r) => setTimeout(r, 0))
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

function makeFetch() {
  const calls = []
  function fetch(url, opts) {
    const call = { url: url, opts: opts }
    call.promise = new Promise(function (resolve, reject) {
      call.resolve = function (obj) { resolve({ json: function () { return Promise.resolve(obj) } }) }
      call.reject = reject
    })
    calls.push(call)
    return call.promise
  }
  return { fetch: fetch, calls: calls }
}

class FakeES {
  constructor(url) {
    this.url = url
    this.closed = false
    this.onmessage = null
    this.onopen = null
    this.onerror = null
    FakeES.instances.push(this)
  }
  close() { this.closed = true }
  emit(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }) }
  fail() { if (this.onerror) this.onerror() }
}
FakeES.instances = []

function makeChannel(extra, fetchOverride) {
  FakeES.instances = []
  const f = makeFetch()
  const states = []
  const errors = []
  const ch = createDataChannel(Object.assign({
    stateUrl: function () { return '/state' },
    eventsUrl: function () { return '/events' },
    fetch: fetchOverride || f.fetch,
    EventSource: FakeES,
    retryDelay: 5,
    pollInterval: 10,
    onState: function (j) { states.push(j) },
    onError: function (e, info) { errors.push({ e: e, info: info }) },
  }, extra || {}))
  return { ch: ch, f: f, states: states, errors: errors }
}

test('start 先拉一次状态，再连 SSE 并应用推送', async function () {
  const x = makeChannel()
  x.ch.start()
  assert.strictEqual(x.f.calls.length, 1)
  assert.strictEqual(FakeES.instances.length, 1)
  assert.strictEqual(x.ch.stats().streaming, true)
  assert.strictEqual(x.ch.stats().gen, 0)

  x.f.calls[0].resolve({ id: 1 })
  await tick()
  assert.deepStrictEqual(x.states, [{ id: 1 }])

  FakeES.instances[0].emit({ id: 2 })
  assert.deepStrictEqual(x.states, [{ id: 1 }, { id: 2 }])
  x.ch.close()
  assert.strictEqual(FakeES.instances[0].closed, true)
  assert.strictEqual(x.ch.stats().streaming, false)
})

test('旧轮询响应不能覆盖更新的轮询响应', async function () {
  const x = makeChannel()
  x.ch.pull()
  x.ch.pull()
  assert.strictEqual(x.f.calls.length, 2)
  x.f.calls[1].resolve({ id: 'new' })
  await tick()
  x.f.calls[0].resolve({ id: 'old' })
  await tick()
  assert.deepStrictEqual(x.states, [{ id: 'new' }])
  x.ch.close()
})

test('SSE 推送会让在途轮询失效', async function () {
  const x = makeChannel()
  x.ch.start()
  assert.strictEqual(FakeES.instances.length, 1)
  FakeES.instances[0].emit({ id: 'sse' })
  x.f.calls[0].resolve({ id: 'poll' })
  await tick()
  assert.deepStrictEqual(x.states, [{ id: 'sse' }])
  x.ch.close()
})

test('restart 关闭旧 SSE、切换 URL，并丢弃旧连接与旧响应', async function () {
  let session = 'A'
  const x = makeChannel({
    stateUrl: function () { return '/state?s=' + session },
    eventsUrl: function () { return '/events?s=' + session },
  })
  x.ch.start()
  x.f.calls[0].resolve({ id: 'A' })
  await tick()
  const esA = FakeES.instances[0]
  assert.match(esA.url, /s=A/)

  /* 在切换前发起一次轮询，restart 后它才返回 */
  x.ch.pull()
  const staleCall = x.f.calls[x.f.calls.length - 1]

  session = 'B'
  x.ch.restart()
  assert.strictEqual(esA.closed, true, '旧 SSE 应关闭')
  assert.strictEqual(x.ch.stats().gen, 1)
  const esB = FakeES.instances[FakeES.instances.length - 1]
  assert.notStrictEqual(esB, esA)
  assert.match(esB.url, /s=B/)

  staleCall.resolve({ id: 'stale-A' })
  esA.emit({ id: 'old-event' })
  await tick()
  assert.ok(x.states.every(function (s) { return s.id !== 'stale-A' && s.id !== 'old-event' }))

  esB.emit({ id: 'B' })
  assert.strictEqual(x.states[x.states.length - 1].id, 'B')
  x.ch.close()
})

test('SSE 连续失败后退回轮询，close 清理', async function () {
  let calls = 0
  const fetchAuto = function () {
    calls++
    return Promise.resolve({ json: function () { return Promise.resolve({ id: 'poll-' + calls }) } })
  }
  const x = makeChannel({ maxRetries: 1, retryDelay: 5, pollInterval: 10 }, fetchAuto)
  x.ch.start()
  assert.strictEqual(FakeES.instances.length, 1)
  FakeES.instances[0].fail()
  await wait(25)
  assert.strictEqual(FakeES.instances.length, 2, '第一次失败应重连一次')
  FakeES.instances[1].fail()
  await wait(25)
  const st = x.ch.stats()
  assert.strictEqual(st.streaming, false)
  assert.strictEqual(st.polling, true, '重试次数用尽后应降级轮询')
  await wait(25)
  assert.ok(x.states.length >= 1, '轮询应继续拉取')
  x.ch.close()
  assert.strictEqual(x.ch.stats().polling, false)
})

test('没有 EventSource 时直接使用轮询', async function () {
  let calls = 0
  const fetchAuto = function () {
    calls++
    return Promise.resolve({ json: function () { return Promise.resolve({ id: 'p' }) } })
  }
  const x = makeChannel({ EventSource: null, pollInterval: 10 }, fetchAuto)
  x.ch.start()
  assert.strictEqual(x.ch.stats().polling, true)
  await wait(25)
  assert.ok(calls >= 1)
  x.ch.close()
})

test('成功应用状态后重置连续失败计数', async function () {
  const x = makeChannel()
  x.ch.pull()
  x.f.calls[0].reject(new Error('first'))
  await tick()
  assert.strictEqual(x.errors.length, 1)
  assert.strictEqual(x.errors[0].info.fails, 1)

  x.ch.pull()
  x.f.calls[1].resolve({ id: 'ok' })
  await tick()
  assert.deepStrictEqual(x.states, [{ id: 'ok' }])
  assert.strictEqual(x.ch.stats().fails, 0, '成功应用后 fails 应归零')

  x.ch.pull()
  x.f.calls[2].reject(new Error('second'))
  await tick()
  assert.strictEqual(x.errors.length, 2)
  assert.strictEqual(x.errors[1].info.fails, 1, '不连续的失败不应累计')
  x.ch.close()
})

test('stop 使已发出的异步请求失效，迟到的响应不回调', async function () {
  const x = makeChannel()
  x.ch.start()
  const es = FakeES.instances[0]
  assert.strictEqual(x.ch.stats().streaming, true)

  x.ch.stop()
  assert.strictEqual(es.closed, true, 'stop 应关闭 SSE')
  assert.strictEqual(x.ch.stats().gen, 1, 'stop 应推进传输代际')
  assert.strictEqual(x.ch.stats().polling, false)

  x.f.calls[0].resolve({ id: 'late-poll' })
  es.emit({ id: 'late-sse' })
  await tick()
  assert.deepStrictEqual(x.states, [], 'stop 后迟到的状态不能应用')
  assert.deepStrictEqual(x.errors, [], 'stop 后迟到的错误不能回调')

  /* 再停一次，覆盖在途错误的场景 */
  x.ch.pull()
  const pending = x.f.calls[x.f.calls.length - 1]
  x.ch.stop()
  pending.reject(new Error('late-error'))
  await tick()
  assert.deepStrictEqual(x.errors, [], 'stop 后迟到的错误不能触发 onError')
})
