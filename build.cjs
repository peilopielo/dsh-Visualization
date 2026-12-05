// 把工作区的 instrument.html 生成为插件里的页面（单一源，避免两份漂移）
// 语言包 i18n/<lang>.js 与前端模块 modules/*.js 都会内联进 web/index.html —— 页面本身仍是单文件
// 用法：node build.cjs
const fs = require('fs')
const path = require('path')

const src = path.join(__dirname, 'standalone', 'instrument.html')
const out = path.join(__dirname, 'web', 'index.html')

if (!fs.existsSync(src)) {
  console.log('（包内不含 instrument.html —— 这是仓库里的构建脚本，安装后的包不需要跑它）')
  process.exit(0)
}
let h = fs.readFileSync(src, 'utf8')

/* 1) 插件挂在 /dsh-visualization 前缀下，接口要改成相对路径 */
for (const ep of ['sessions', 'state', 'savehtml']) h = h.split("'/" + ep + "'").join("'" + ep + "'")
for (const ep of ['replay', 'calls', 'select']) h = h.split("'/" + ep + "?").join("'" + ep + "?")

/* 2) 把外链语言包与前端模块内联进来（产物必须是单文件，壁纸与离线阅读都靠它） */
let inlinedI18n = 0
let inlinedModules = 0
const missing = []
h = h.replace(/<script src="((?:i18n|modules)\/[a-z-]+\.js)"><\/script>/g, (m, rel) => {
  const f = path.join(__dirname, 'standalone', rel)
  if (!fs.existsSync(f)) { missing.push(rel); return m }
  if (rel.indexOf('i18n/') === 0) inlinedI18n++
  else inlinedModules++
  return '<script>\n/* ' + rel + ' */\n' + fs.readFileSync(f, 'utf8') + '</script>'
})

const leftover = (h.match(/<script[^>]+src="/g) || []).length
if (missing.length || leftover) {
  console.error('build 失败：' + (missing.length ? '缺少 ' + missing.join(', ') : '仍有 ' + leftover + ' 个外链脚本') +
    '；未覆盖 ' + path.relative(process.cwd(), out))
  process.exit(1)
}

/* 3) 全部内联成功后，才覆盖发行页面 */
fs.mkdirSync(path.dirname(out), { recursive: true })
fs.writeFileSync(out, h, 'utf8')
console.log('build → ' + path.relative(process.cwd(), out) + '  ' + h.length + ' bytes  · 内联语言包 ' +
  inlinedI18n + ' 个 · 内联前端模块 ' + inlinedModules + ' 个')
