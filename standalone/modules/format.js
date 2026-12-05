/* 前端公共格式化 / 转义 / 颜色工具（纯函数，无页面全局依赖）。
   浏览器里挂到 window.DSHVizFormat；Node 测试里挂到 globalThis。 */
(function (root) {
  'use strict'

  function fmt(n) {
    n = Math.round(n || 0)
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'
    return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n)
  }

  function fmtTok(v) {
    var x = Number(v) || 0
    if (x >= 1e9) return (x / 1e9).toFixed(2) + 'G'
    if (x >= 1e6) return (x / 1e6).toFixed(2) + 'M'
    if (x >= 1e3) return (x / 1e3).toFixed(1) + 'k'
    return String(x)
  }

  function hhmmss(ms) {
    var d = ms ? new Date(ms) : new Date()
    var p = function (x) { return (x < 10 ? '0' : '') + x }
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
  }

  /* 传入当前时钟（页面在重放时用虚拟时间）；纯函数本身不读全局 */
  function ago(ms, nowMs) {
    if (!ms) return '—'
    var s = (Number(nowMs) - ms) / 1000
    if (s < 60) return s.toFixed(0) + 's'
    if (s < 3600) return (s / 60).toFixed(0) + 'm'
    return (s / 3600).toFixed(1) + 'h'
  }

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
  }

  function shortModel(n) {
    n = String(n || '')
    if (!n) return ''
    var s = n.replace(/^deepseek-/, '')
    if (s.length > 13) s = s.slice(0, 7) + '…' + s.slice(-5)
    return s
  }

  function rgba(hex, a) {
    var n = parseInt(hex.slice(1), 16)
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + a + ')'
  }

  function toolColor(name, a) {
    var c = '#a8b4c4'
    if (/^(read|glob|grep|ls)/.test(name) || name === 'read_image') c = '#7fe3c0'
    else if (/^(write|edit)/.test(name)) c = '#ff7a5c'
    else if (/^(bash|pwsh|job_|terminal)/.test(name)) c = '#ffc46b'
    else if (/^(web_|cordis_)/.test(name)) c = '#8fb8ff'
    else if (/^(skill|subagent)/.test(name)) c = '#8fd0e8'
    return rgba(c, a)
  }

  root.DSHVizFormat = {
    fmt: fmt, fmtTok: fmtTok, hhmmss: hhmmss, ago: ago,
    esc: esc, shortModel: shortModel, rgba: rgba, toolColor: toolColor,
  }
})(typeof globalThis !== 'undefined' ? globalThis : this)
