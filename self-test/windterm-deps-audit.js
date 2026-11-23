#!/usr/bin/env node
/**
 * P1a 依赖可达性审计：@noble/hashes 必须在**生产运行时**真的能被 require 到。
 *
 * 为什么单独审：单测跑的是 src/，而真机主进程跑的是 work/app/。两者依赖解析路径不同，
 * 且打包时 devDependencies 会被裁掉 —— 只把 @noble/hashes 写进 devDependencies 或只
 * 依赖"某个包的传递依赖"，在本机能跑、装到别人机器上就崩。
 *
 * 用法：ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron self-test/windterm-deps-audit.js
 *       node self-test/windterm-deps-audit.js      （两种运行时都应全绿）
 * 退出码：0 全 PASS / 1 有 FAIL。
 */
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

const REPO = path.join(__dirname, '..')
const SRC_APP = path.join(REPO, 'src', 'app')
const WORK_APP = path.join(REPO, 'work', 'app')
const WORK_LIB = path.join(WORK_APP, 'lib')
const PKG = require(path.join(REPO, 'package.json'))

const results = []
function check (name, ok, evidence) {
  results.push({ name, ok: !!ok })
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name +
    (evidence === undefined ? '' : ' :: ' + JSON.stringify(evidence)))
}
const sha256 = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')
const rel = p => path.relative(REPO, p)

function main () {
  console.log('ENV electron=' + (process.versions.electron || 'no') +
    ' node=' + process.versions.node + ' openssl=' + process.versions.openssl)

  // 1) 从生产目录 work/app/lib 出发能否解析到（这才是主进程的真实解析起点）
  let resolved = ''
  let resolveErr = ''
  try {
    resolved = require.resolve('@noble/hashes/sha3', { paths: [WORK_LIB] })
  } catch (e) {
    resolveErr = String((e && e.message) || e)
  }
  check('依赖1 从 work/app/lib 能解析 @noble/hashes/sha3（生产主进程的真实解析起点）',
    !!resolved, { resolved: rel(resolved || ''), error: resolveErr })

  // 2) 版本与"是不是根 node_modules 的同一份"
  let ver = ''
  let noblePkgPath = ''
  if (resolved) {
    noblePkgPath = path.join(path.dirname(resolved), 'package.json')
    try {
      ver = JSON.parse(fs.readFileSync(noblePkgPath, 'utf8')).version
    } catch (e) { ver = 'unreadable' }
  }
  const rootNoble = path.join(REPO, 'node_modules', '@noble', 'hashes', 'package.json')
  const rootVer = fs.existsSync(rootNoble)
    ? JSON.parse(fs.readFileSync(rootNoble, 'utf8')).version
    : ''
  check('依赖2 解析到的确实是 @noble/hashes 1.8.x（与根 node_modules 同版本）',
    /^1\.8\./.test(ver) && ver === rootVer, { resolvedVersion: ver, rootVersion: rootVer, pkg: rel(noblePkgPath) })

  // 3) 声明在 dependencies（而不是 devDependencies）——打包裁剪的关键
  const deps = PKG.dependencies || {}
  const devDeps = PKG.devDependencies || {}
  check('依赖3 package.json 把它声明在 dependencies（打包不会裁掉），不在 devDependencies',
    typeof deps['@noble/hashes'] === 'string' && devDeps['@noble/hashes'] === undefined,
    { dependencies: deps['@noble/hashes'], devDependencies: devDeps['@noble/hashes'] || null })

  // 4) lock 文件里也是直接依赖（CI 用 npm ci 装出来的才会一致）
  let lockDirect = null
  try {
    const lock = JSON.parse(fs.readFileSync(path.join(REPO, 'package-lock.json'), 'utf8'))
    lockDirect = lock.packages && lock.packages[''] && lock.packages[''].dependencies
      ? lock.packages[''].dependencies['@noble/hashes'] || null
      : null
  } catch (e) { lockDirect = 'unreadable:' + String((e && e.message) || e) }
  check('依赖4 package-lock.json 里 @noble/hashes 是直接依赖（npm ci 结果一致）',
    typeof lockDirect === 'string' && /^\^?1\.8\./.test(lockDirect), { lockDirect })

  // 5) 真的能跑（不只是能 require）：sha3_512 输出 64B、hmac 能出值
  let shaOk = false
  let hmacOk = false
  let outLen = -1
  let ev = {}
  try {
    const sha3 = require(resolved)
    const hmac = require(require.resolve('@noble/hashes/hmac', { paths: [WORK_LIB] }))
    outLen = sha3.sha3_512.outputLen
    const d = sha3.sha3_512(new Uint8Array([1, 2, 3]))
    shaOk = d.length === 64 && outLen === 64
    const h = hmac.hmac(sha3.sha3_512, new Uint8Array([4, 5]), new Uint8Array([6]))
    hmacOk = h.length === 64
    d.fill(0)
    h.fill(0)
    ev = { outLen, sha3Len: 64, hmacLen: h.length }
  } catch (e) {
    ev = { error: String((e && e.message) || e) }
  }
  check('依赖5 在 Electron 运行时里 sha3_512/hmac 真的算得出（outputLen=64）',
    shaOk && hmacOk, ev)

  // 6) 生产副本与源码逐字节相同（防止 work/app 落后于 src/app 的经典事故）
  const pairs = [
    ['common/windterm-crypto.js'],
    ['lib/windterm-credential.js'],
    ['common/locales-extra.js']
  ]
  const diff = []
  for (const [p] of pairs) {
    const a = path.join(SRC_APP, p)
    const b = path.join(WORK_APP, p)
    if (!fs.existsSync(b) || sha256(a) !== sha256(b)) diff.push(p)
  }
  check('依赖6 work/app 的生产副本与 src/app 逐字节一致（crypto / credential / locales）',
    diff.length === 0, { mismatched: diff })

  // 7) 直接加载生产副本，跑一次真实派生 + 校验 messageKey 重命名
  const prodCrypto = require(path.join(WORK_APP, 'common', 'windterm-crypto.js'))
  const prodCred = require(path.join(WORK_LIB, 'windterm-credential.js'))
  check('依赖7 生产副本 windterm-crypto：isKdfFallbackAvailable()=true 且 KDF 参数未漂移',
    prodCrypto.isKdfFallbackAvailable() === true &&
    prodCrypto.WINDTERM_KDF.iterations === 100000 &&
    prodCrypto.WINDTERM_KDF.digest === 'sha3-512' &&
    prodCrypto.WINDTERM_KDF.derivedLength === 48,
    {
      fallback: prodCrypto.isKdfFallbackAvailable(),
      native: prodCrypto.isKdfAvailable(require('crypto')),
      kdf: prodCrypto.WINDTERM_KDF
    })
  check('依赖8 生产副本 windterm-credential：kdf-unavailable 指向新 key，且 decryptCredentials 是 async',
    prodCred.MESSAGE_KEYS['kdf-unavailable'] === 'windtermCredentialKdfUnsupported' &&
    prodCred.decryptCredentials.constructor &&
    prodCred.decryptCredentials.constructor.name === 'AsyncFunction',
    {
      kdfKey: prodCred.MESSAGE_KEYS['kdf-unavailable'],
      kind: prodCred.decryptCredentials.constructor && prodCred.decryptCredentials.constructor.name
    })

  // 8) 生产副本的派生结果与源码副本一致（不是"能 require 但行为不同"）
  const msg = Buffer.from('deps-audit-pwd', 'utf8')
  const salt = Buffer.from('deps-audit-salt', 'utf8')
  const a = prodCrypto.pbkdf2FallbackAsync(msg, salt, 200, 48)
  return a.then(aOut => {
    const srcCrypto = require(path.join(SRC_APP, 'common', 'windterm-crypto.js'))
    return srcCrypto.pbkdf2FallbackAsync(msg, salt, 200, 48).then(bOut => {
      const same = !!aOut && !!bOut && Buffer.from(aOut).equals(Buffer.from(bOut))
      if (aOut) aOut.fill(0)
      if (bOut) bOut.fill(0)
      check('依赖9 生产副本与源码副本派生结果逐字节相同（排除"能加载但行为不同"）',
        same, { len: aOut ? aOut.length : -1 })
      return finish()
    })
  })
}

function finish () {
  const fail = results.filter(r => !r.ok)
  console.log('\n' + (results.length - fail.length) + ' PASS / ' + fail.length +
    ' FAIL（共 ' + results.length + ' 条）')
  if (fail.length) console.log('FAILED: ' + fail.map(f => f.name).join(' | '))
  process.exitCode = fail.length ? 1 : 0
}

try {
  const p = main()
  if (p && typeof p.then === 'function') {
    p.catch(e => {
      console.error('AUDIT-ERROR ' + String((e && e.stack) || e))
      process.exitCode = 1
    })
  }
} catch (e) {
  console.error('AUDIT-ERROR ' + String((e && e.stack) || e))
  process.exitCode = 1
}
