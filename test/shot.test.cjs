/* shot.cjs 临时目录清理安全性的回归测试：node --test test/shot.test.cjs
 *
 * 规则：
 * - launch() 只删自己 mkdtemp 出来的系统临时目录（dsh-shot-*）；
 * - 调用方传入的 profile 只关浏览器，绝不删除；
 * - 删除前再做一次 realpath 校验，不在系统临时目录下就拒绝；
 * - 删除失败必须走 stderr 并把 warning/error 放进 close() 返回值。
 */
'use strict'
const test = require('node:test')
const assert = require('node:assert')
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { launch, isSafeTempProfile } = require('../standalone/shot.cjs')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const REAL_TMP = fs.realpathSync(os.tmpdir())

function mkdir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

/* 测试自己的清理：Windows 上浏览器/杀毒软件可能短暂占用目录，给足重试，
   实在删不掉只告警，不掩盖用例本身的断言结果。 */
function rmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  } catch (e) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch (e2) {
      console.warn('[shot.test] 临时目录清理失败（测试清理阶段）：' + dir + ' · ' + e2.message)
    }
  }
}

test('isSafeTempProfile：只接受系统临时目录下的 dsh-shot-*', () => {
  const ok = mkdir('dsh-shot-')
  const wrongPrefix = mkdir('dsh-other-')
  try {
    assert.strictEqual(isSafeTempProfile(ok), true, '系统临时目录下的 dsh-shot-* 应通过')
    assert.strictEqual(isSafeTempProfile(wrongPrefix), false, '前缀不符的目录不能删')
    assert.strictEqual(isSafeTempProfile(path.join(REAL_TMP, 'dsh-shot-not-exist')), false, '不存在的路径不能通过')
    assert.strictEqual(isSafeTempProfile(''), false, '空路径不能通过')
    assert.strictEqual(isSafeTempProfile('C:\\Windows'), false, '临时目录之外的路径不能通过')
    /* ../ 逃出临时目录后也不应通过 */
    assert.strictEqual(isSafeTempProfile(path.join(REAL_TMP, 'dsh-shot-x', '..', '..')), false)
  } finally {
    rmDir(ok)
    rmDir(wrongPrefix)
  }
})

test('本次创建的临时 profile 在 close 后删除', { timeout: 60000 }, async () => {
  const page = await launch({ width: 800, height: 600 })
  const profile = page.profile
  assert.strictEqual(path.dirname(fs.realpathSync(profile)).toLowerCase(), REAL_TMP.toLowerCase(),
    '自己创建的 profile 应位于系统临时目录下：' + profile)
  assert.strictEqual(isSafeTempProfile(profile), true)
  assert.ok(fs.existsSync(profile), '启动后 profile 应存在')

  const r = await page.close()
  assert.strictEqual(r.externalProfile, false, '自己创建的 profile 不应标记为外部')
  assert.strictEqual(r.error, null, '正常清理不应报错：' + (r.warning || ''))
  assert.strictEqual(r.profileRemoved, true, '应标记为已删除')
  assert.strictEqual(fs.existsSync(profile), false, 'close 后本次创建的 profile 应被删除')

  /* 幂等：重复 close 返回同一结果，不重复删也不报错 */
  const again = await page.close()
  assert.strictEqual(again, r)
})

test('外部传入的 profile 不会被删除（即使路径看起来合法）', { timeout: 60000 }, async () => {
  /* 故意用 dsh-shot- 前缀，证明起决定作用的是「谁创建的」，不是路径长什么样 */
  const external = mkdir('dsh-shot-')
  const sentinel = path.join(external, 'keep.txt')
  fs.writeFileSync(sentinel, 'keep')
  assert.strictEqual(isSafeTempProfile(external), true, '前提：这个外部目录本身通过路径校验')

  let page = null
  try {
    page = await launch({ width: 800, height: 600, profile: external })
    const r = await page.close()
    assert.strictEqual(r.externalProfile, true, '应标记为外部 profile')
    assert.strictEqual(r.profileRemoved, false, '外部 profile 不应被标记为已删除')
    assert.strictEqual(r.warning, '', '外部 profile 不删除，也不应报清理失败')
    assert.ok(fs.existsSync(sentinel), '外部 profile 里的文件必须保留')
  } finally {
    if (page) { try { await page.close() } catch (e) { } }
    rmDir(external)
  }
})

test('清理失败时明确报告，不静默假成功', { skip: process.platform !== 'win32' ? '用 Windows 目录占用制造删除失败' : false, timeout: 60000 }, async () => {
  const page = await launch({ width: 800, height: 600 })

  /* Windows 上把 profile 作为子进程的当前目录，rm 会返回 EPERM */
  const holder = spawn(process.execPath, ['-e', 'setTimeout(function () {}, 15000)'], {
    cwd: page.profile,
    stdio: 'ignore'
  })
  await new Promise((resolve, reject) => {
    holder.once('spawn', resolve)
    holder.once('error', reject)
  })
  await sleep(150)

  const oldError = console.error
  const stderr = []
  console.error = function () {
    stderr.push(Array.prototype.join.call(arguments, ' '))
  }
  let r
  try {
    r = await page.close()
  } finally {
    console.error = oldError
  }

  try {
    assert.ok(r && r.error, '清理失败应返回 error')
    assert.strictEqual(r.profileRemoved, false, '清理失败不能标记为已删除')
    assert.match(r.warning || '', /临时目录清理失败/, '返回值应包含明确警告')
    assert.ok(stderr.some((line) => line.indexOf('[shot] 临时目录清理失败') >= 0),
      'stderr 应明确报告，实际输出：' + JSON.stringify(stderr))
    assert.ok(fs.existsSync(page.profile), '删除失败时目录应仍然存在')
  } finally {
    holder.kill()
    await Promise.race([new Promise((res) => holder.once('exit', res)), sleep(2000)])
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(page.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
        break
      } catch (e) { await sleep(150) }
    }
  }
})
