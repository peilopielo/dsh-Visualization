/* modules/format.js 的独立回归（纯函数，无 DOM/页面全局） */
'use strict'
const test = require('node:test')
const assert = require('node:assert')

require('../standalone/modules/format.js')
const F = globalThis.DSHVizFormat

test('格式化与缩写', function () {
  assert.strictEqual(F.fmt(999), '999')
  assert.strictEqual(F.fmt(1500), '1.5k')
  assert.strictEqual(F.fmt(2500000), '2.50M')
  assert.strictEqual(F.fmtTok(999), '999')
  assert.strictEqual(F.fmtTok(2917), '2.9k')
  assert.strictEqual(F.fmtTok(2500000), '2.50M')
  assert.strictEqual(F.fmtTok(3000000000), '3.00G')
  assert.match(F.hhmmss(1700000000000), /^\d{2}:\d{2}:\d{2}$/)
})

test('ago 使用注入的当前时间', function () {
  const now = 1700000000000
  assert.strictEqual(F.ago(0, now), '—')
  assert.strictEqual(F.ago(now - 5000, now), '5s')
  assert.strictEqual(F.ago(now - 120000, now), '2m')
  assert.strictEqual(F.ago(now - 7200000, now), '2.0h')
})

test('转义、模型名与颜色', function () {
  assert.strictEqual(F.esc('<a href="x">&</a>'), '&lt;a href=&quot;x&quot;&gt;&amp;&lt;/a&gt;')
  assert.strictEqual(F.esc(null), '')
  assert.strictEqual(F.shortModel('deepseek-v4.1-flash'), 'v4.1-flash')
  assert.strictEqual(F.shortModel('deepseek-very-long-model-name'), 'very-lo…-name')
  assert.strictEqual(F.shortModel(''), '')
  assert.strictEqual(F.rgba('#ff8000', 0.5), 'rgba(255,128,0,0.5)')
  assert.strictEqual(F.toolColor('read', 1), 'rgba(127,227,192,1)')
  assert.strictEqual(F.toolColor('edit', 1), 'rgba(255,122,92,1)')
  assert.strictEqual(F.toolColor('pwsh', 1), 'rgba(255,196,107,1)')
  assert.strictEqual(F.toolColor('web_search', 1), 'rgba(143,184,255,1)')
  assert.strictEqual(F.toolColor('skill', 1), 'rgba(143,208,232,1)')
  assert.strictEqual(F.toolColor('other', 1), 'rgba(168,180,196,1)')
})
