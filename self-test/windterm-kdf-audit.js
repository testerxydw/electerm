#!/usr/bin/env node
/**
 * WindTerm 凭据解密（P1a 纯 JS 回退）三项独立审计
 *
 *   审计 1 字节等价：pbkdf2FallbackAsync（noble/纯 JS）与原生 pbkdf2Sync('sha3-512')
 *          逐字节相同；含中文/emoji 盐与密码，含生产参数 100000 轮。
 *   审计 2 事件循环让出：10 万轮回退期间 setInterval(1ms) 真的在跑（tick > 0、最大间隔小），
 *          并用一段同步忙等当"对照组"，证明 tick 计数器确实能测出阻塞。
 *   审计 3 安全与清零：返回体不含入参密码；密码 / 派生串 / key / iv 在成功、失败、
 *          抛错三条路径上都清零；u/t/dk/salted 四个中间数组在 finally 里清零。
 *
 * 用法（两种运行时各跑一次，缺一不可）：
 *   node self-test/windterm-kdf-audit.js
 *   ELECTRON_RUN_AS_NODE=1 ./node_modules/.bin/electron self-test/windterm-kdf-audit.js
 *
 * 退出码：0 全 PASS / 1 有 FAIL。
 * 纪律：不打印任何密码、盐、密钥、派生串；凡涉及秘密只输出长度与布尔。
 */
const crypto = require('crypto')
const { execFileSync } = require('child_process')
const path = require('path')

const KDF = require(path.join(__dirname, '..', 'src', 'app', 'common', 'windterm-crypto.js'))

const DERIVED_LEN = 48
const KEY_LEN = 32
const IV_LEN = 16

const results = []
function check (name, ok, evidence) {
  results.push({ name, ok: !!ok })
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name +
    (evidence === undefined ? '' : ' :: ' + JSON.stringify(evidence)))
}

const utf8 = s => Buffer.from(String(s), 'utf8')
const hex = buf => Buffer.from(buf).toString('hex')

/**
 * 原生参考值。Electron 的 BoringSSL 没有 SHA3，此时借系统 node（OpenSSL）算，
 * 保证"参考实现"始终是真正的 SHA3-512 标准实现。
 */
function nativeRef (password, salt, iterations) {
  try {
    return {
      hex: crypto.pbkdf2Sync(utf8(password), utf8(salt), iterations, DERIVED_LEN, 'sha3-512').toString('hex'),
      source: 'in-process'
    }
  } catch (e) {
    const code = [
      'const c = require("crypto")',
      'process.stdout.write(c.pbkdf2Sync(Buffer.from(process.argv[1], "utf8"),',
      '  Buffer.from(process.argv[2], "utf8"), Number(process.argv[3]), Number(process.argv[4]),',
      '  "sha3-512").toString("hex"))'
    ].join('\n')
    const out = execFileSync('node', ['-e', code, password, salt, String(iterations), String(DERIVED_LEN)],
      { encoding: 'utf8' })
    return { hex: out.trim(), source: 'system-node(/usr/bin/node)' }
  }
}

function firstDiff (a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    if (a[i] !== b[i]) return i
  }
  return a.length === b.length ? -1 : n
}

/** 递归找对象里所有叫 wanted 的键路径（只回路径，不回值） */
function findAllKeys (obj, wanted, prefix, out, seen) {
  const at = prefix || ''
  const paths = out || []
  const visited = seen || new Set()
  if (!obj || typeof obj !== 'object' || visited.has(obj)) return paths
  visited.add(obj)
  for (const k of Object.keys(obj)) {
    const p = at ? at + '.' + k : k
    if (k === wanted) paths.push(p)
    findAllKeys(obj[k], wanted, p, paths, visited)
  }
  return paths
}

/** 审计 1：字节等价 */
async function auditEquivalence () {
  const vectors = [
    { name: 'v1 ascii', password: 'correct horse battery staple', salt: 'salt-2026-probe', iterations: 1000 },
    { name: 'v2 中文盐+中文密码+emoji', password: '中文密码·测试🔑', salt: '盐值salt-中文-测试', iterations: 1000 },
    { name: 'v3 生产参数（1 字符密码 + 100k 轮）', password: '1', salt: 'd41d8cd98f00b204e9800998ecf8427e0123456789abcdef0123456789abcdef01234567', iterations: 100000 }
  ]
  const rows = []
  for (const v of vectors) {
    const ref = nativeRef(v.password, v.salt, v.iterations)
    const got = await KDF.pbkdf2FallbackAsync(utf8(v.password), utf8(v.salt), v.iterations, DERIVED_LEN)
    const gotHex = got ? hex(got) : ''
    const diff = firstDiff(ref.hex, gotHex)
    rows.push({
      vector: v.name,
      iterations: v.iterations,
      refFrom: ref.source,
      len: got ? got.length : -1,
      equal: diff === -1 && !!got && got.length === DERIVED_LEN,
      firstDiff: diff
    })
    if (got) got.fill(0)
  }
  check('审计1 KDF 字节等价：纯 JS 回退 === 原生 SHA3-512 PBKDF2（3 组向量，含中文盐与生产参数）',
    rows.every(r => r.equal), rows)
  // 反证：把密码改一个字节，派生结果必须不同（否则"相等"可能是恒定输出造成的假绿）
  const a = await KDF.pbkdf2FallbackAsync(utf8('abc'), utf8('salt'), 100, DERIVED_LEN)
  const b = await KDF.pbkdf2FallbackAsync(utf8('abd'), utf8('salt'), 100, DERIVED_LEN)
  const differ = hex(a) !== hex(b)
  a.fill(0)
  b.fill(0)
  check('审计1b 反证：密码差 1 字节 → 派生结果不同（排除恒定输出的假相等）',
    differ, { differ })
}

/** 审计 2：事件循环让出 */
async function auditYield () {
  // 对照组：同步忙等 400ms，期间 1ms 定时器应当几乎不跑（证明计数器有效）
  let ctlTicks = 0
  const ctl = setInterval(() => { ctlTicks++ }, 1)
  const ctlStart = Date.now()
  while (Date.now() - ctlStart < 400) { /* 故意阻塞，模拟阻塞型实现 */ }
  clearInterval(ctl)
  const ctlMs = Date.now() - ctlStart

  let ticks = 0
  let maxGap = 0
  let last = Date.now()
  const timer = setInterval(() => {
    const now = Date.now()
    const gap = now - last
    if (gap > maxGap) maxGap = gap
    last = now
    ticks++
  }, 1)
  const t0 = Date.now()
  const dk = await KDF.pbkdf2FallbackAsync(utf8('1'), utf8('yield-probe-salt'), 100000, DERIVED_LEN)
  const ms = Date.now() - t0
  clearInterval(timer)
  if (dk) dk.fill(0)

  check('审计2 回退期间事件循环真的在转（100k 轮里 setInterval(1ms) tick > 0，最大间隔 < 200ms）',
    ticks > 0 && maxGap < 200, { ticks, maxGapMs: maxGap, ms, loopMs: ctlMs })
  check('审计2b 对照组：同步忙等 ' + ctlMs + 'ms 期间 tick 远少于回退期（计数器不是恒真）',
    ctlTicks < ticks, { ctlTicks, ctlLoopMs: ctlMs, fallbackTicks: ticks, fallbackMs: ms })
}

/** 审计 3：安全与清零 */
async function auditZeroing () {
  // ---- 3a 中间数组（u/t/dk/salted）在 finally 清零 ----
  // 手法：临时包一层 Uint8Array.prototype.fill（noble 产出的是 Uint8Array，Buffer 有自己的
  // 同名方法不受影响），记录所有 value===0 的填充及其长度；跑 1024 轮，快且足以走完 finally。
  const fills = []
  const origFill = Uint8Array.prototype.fill
  // 审计手法：临时包一层 fill 观测"是否真的被 fill(0)"，finally 里无条件还原。
  // 只在本探针进程内、只包 Uint8Array（Buffer 有自己的同名方法，不受影响）。
  // eslint-disable-next-line no-extend-native
  Uint8Array.prototype.fill = function (value, ...rest) {
    if (value === 0) fills.push(this.length)
    return origFill.call(this, value, ...rest)
  }
  let small = null
  try {
    small = await KDF.pbkdf2FallbackAsync(utf8('pwd'), utf8('0123456789abcdef'), 1024, DERIVED_LEN)
  } finally {
    // eslint-disable-next-line no-extend-native
    Uint8Array.prototype.fill = origFill
  }
  if (small) small.fill(0)
  // hLen=64 → u/t/dk(blocks*hLen) 都是 64；salted = salt.length + 4 = 20
  const need = [64, 64, 64, 20]
  const uniq = [...new Set(fills)].sort((x, y) => x - y)
  const covered = need.every(n => uniq.includes(n))
  check('审计3a 中间数组 u/t/dk/salted 在 finally 里被清零（观察到 64/64/64/saltLen+4 四处 fill(0)）',
    covered, { fillCount: fills.length, uniqueLens: uniq, need })

  // ---- 3b 成功路径：zeroKey 收到"非零的真实素材"，且 pwd 字节数 + 派生串 48 都被清 ----
  const secret = 'probe-master-' + crypto.randomBytes(6).toString('hex') // 本次随机，不打印
  const fp = crypto.randomBytes(44).toString('hex')
  const wiped = []
  const spy = buf => {
    const isBuf = Buffer.isBuffer(buf)
    wiped.push({ len: buf.length, isBuffer: isBuf, nonzeroBefore: buf.some(x => x !== 0) })
    if (isBuf) buf.fill(0)
  }
  const d1 = await KDF.deriveKeyIvAsync(secret, fp, { zeroKey: spy, forceFallback: true, iterations: 1000 })
  const pwdBytes = utf8(secret).length
  check('审计3b 派生成功路径：密码 Buffer 与 48B 派生串都被清零，且清零前是非常零的真实素材',
    d1.ok && d1.key.length === KEY_LEN && d1.iv.length === IV_LEN &&
    wiped.some(w => w.len === pwdBytes && w.isBuffer && w.nonzeroBefore) &&
    wiped.some(w => w.len === DERIVED_LEN && w.isBuffer && w.nonzeroBefore),
    {
      ok: d1.ok,
      keyLen: d1.key ? d1.key.length : -1,
      ivLen: d1.iv ? d1.iv.length : -1,
      pwdBytes,
      wiped: wiped.map(w => w.len + (w.nonzeroBefore ? '/nz' : '/zero'))
    })

  // ---- 构造一条真实密文（原生 AES 加密，密钥来自上面的回退派生），供 3c/3d/3e 用 ----
  const secretPassword = 'vault-secret-' + crypto.randomBytes(6).toString('hex') // 待解出的目标密码
  const base = await KDF.deriveKeyIvAsync(secret, fp, { forceFallback: true, iterations: 1000 })
  if (!base.ok) {
    check('审计3c/3d/3e（需先派生 key/iv）', false, base)
    return
  }
  const payload = JSON.stringify({ session: { user: 'probe-user' }, Password: secretPassword, PasswordEnabled: true })
  const cipher = crypto.createCipheriv('aes-256-cbc', base.key, base.iv)
  const auth = Buffer.concat([cipher.update(Buffer.from(payload, 'utf8')), cipher.final()]).toString('base64')
  base.key.fill(0)
  base.iv.fill(0)

  const callSpy = () => {
    const seen = []
    return {
      seen,
      zeroKey: buf => {
        const isBuf = Buffer.isBuffer(buf)
        seen.push({ len: buf.length, isBuffer: isBuf })
        if (isBuf) buf.fill(0)
      }
    }
  }

  // ---- 3c 成功路径：能解出、返回体无入参密码、key/iv 被清零 ----
  const sp = callSpy()
  const okBody = await KDF.decryptOneKeysAsync(
    { password: secret, fingerprint: fp, onekeys: [{ uuid: 'u1', auth }] },
    { zeroKey: sp.zeroKey, forceFallback: true, iterations: 1000 })
  const okJson = JSON.stringify(okBody)
  const leaked = okJson.includes(secret) // 入参主密码是否出现在返回体里
  // 返回体里合法的 password 键只有一条：items[*].fields.password —— 那是**解出来的目标密码**
  // （不返回它就没法导入）。安全要求的是"入参主密码不得回流"，所以这里把合法路径排除后
  // 再要求"不存在任何别的 password 键"，并单独断言入参密码不是任何子串。
  const pwdPaths = findAllKeys(okBody, 'password')
  const legit = pwdPaths.filter(p => /^items\.\d+\.fields\.password$/.test(p))
  const badPaths = pwdPaths.filter(p => !/^items\.\d+\.fields\.password$/.test(p))
  const topLevelPwd = Object.prototype.hasOwnProperty.call(okBody, 'password')
  check('审计3c 解密成功：解出的密码正确，但入参主密码不回流（无 name=password 的越界键、无子串）',
    okBody.ok === true &&
    okBody.items.length === 1 &&
    okBody.items[0].fields &&
    okBody.items[0].fields.password === secretPassword &&
    !leaked && badPaths.length === 0 && !topLevelPwd && legit.length === 1,
    {
      ok: okBody.ok,
      decrypted: okBody.counts.decrypted,
      inputPasswordInBody: leaked,
      legitPasswordPaths: legit,
      badPasswordPaths: badPaths,
      topLevelPasswordKey: topLevelPwd,
      zeroedLens: sp.seen.map(z => z.len)
    })
  check('审计3c2 成功路径上 key(32)/iv(16)/派生串(48)/密码 Buffer 全部经过清零钩子',
    sp.seen.some(z => z.len === KEY_LEN) && sp.seen.some(z => z.len === IV_LEN) &&
    sp.seen.some(z => z.len === DERIVED_LEN) && sp.seen.some(z => z.len === pwdBytes),
    { zeroedLens: sp.seen.map(z => z.len) })

  // ---- 3d 失败路径：错主密码 ----
  const spWrong = callSpy()
  const wrongPwd = secret + '-wrong'
  const wrongBytes = utf8(wrongPwd).length
  const wrongBody = await KDF.decryptOneKeysAsync(
    { password: wrongPwd, fingerprint: fp, onekeys: [{ uuid: 'u1', auth }] },
    { zeroKey: spWrong.zeroKey, forceFallback: true, iterations: 1000 })
  check('审计3d 失败路径（错主密码）：只回枚举 reason，无明文/无异常文本，密码与 key/iv 仍清零',
    wrongBody.ok === false &&
    (wrongBody.reason === 'wrong-password' || wrongBody.reason === 'bad-config') &&
    !JSON.stringify(wrongBody).includes(secret) &&
    spWrong.seen.some(z => z.len === KEY_LEN) && spWrong.seen.some(z => z.len === IV_LEN) &&
    spWrong.seen.some(z => z.len === wrongBytes),
    {
      reason: wrongBody.reason,
      counts: wrongBody.counts,
      items: wrongBody.items,
      wrongPwdBytes: wrongBytes,
      zeroedLens: spWrong.seen.map(z => z.len)
    })

  // ---- 3e 抛错路径①：原生 pbkdf2Sync 抛错 → 回退接管，密码仍清零 ----
  const spThrow = callSpy()
  const throwingCrypto = {
    getHashes: () => ['sha3-512'], // 谎称支持，强制走原生分支再抛错（覆盖 catch 分支）
    pbkdf2Sync: () => { throw new Error('injected-native-failure') },
    createDecipheriv: crypto.createDecipheriv.bind(crypto),
    createCipheriv: crypto.createCipheriv.bind(crypto)
  }
  const throwBody = await KDF.decryptOneKeysAsync(
    { password: secret, fingerprint: fp, onekeys: [{ uuid: 'u1', auth }] },
    { zeroKey: spThrow.zeroKey, cryptoLib: throwingCrypto, forceFallback: true, iterations: 1000 })
  check('审计3e 抛错路径①（原生派生抛错被吞掉→回退接管）：结果正确且密码 Buffer 仍被清零',
    throwBody.ok === true && throwBody.counts.decrypted === 1 &&
    spThrow.seen.some(z => z.len === pwdBytes),
    { ok: throwBody.ok, decrypted: throwBody.counts.decrypted, zeroedLens: spThrow.seen.map(z => z.len) })

  // ---- 3f 抛错路径②：AES 抛错 → 每条 decrypt-failed，key/iv 由 finally 清零 ----
  const spAes = callSpy()
  const aesCrypto = {
    getHashes: () => [],
    pbkdf2Sync: () => { throw new Error('unused') },
    createDecipheriv: () => { throw new Error('injected-aes-failure') }
  }
  const aesBody = await KDF.decryptOneKeysAsync(
    { password: secret, fingerprint: fp, onekeys: [{ uuid: 'u1', auth }, { uuid: 'u2', auth }] },
    { zeroKey: spAes.zeroKey, cryptoLib: aesCrypto, forceFallback: true, iterations: 1000 })
  check('审计3f 抛错路径②（AES 抛错）：每条只回 decrypt-failed，key/iv 仍被清零、无异常文本外泄',
    aesBody.ok === false && aesBody.counts.failed === 2 &&
    aesBody.items.every(i => i.ok === false && i.reason === 'decrypt-failed') &&
    !JSON.stringify(aesBody).includes('injected-aes-failure') &&
    spAes.seen.some(z => z.len === KEY_LEN) && spAes.seen.some(z => z.len === IV_LEN),
    {
      reason: aesBody.reason,
      counts: aesBody.counts,
      items: aesBody.items,
      zeroedLens: spAes.seen.map(z => z.len)
    })
}

async function main () {
  const hashes = typeof crypto.getHashes === 'function' ? crypto.getHashes() : []
  const sha3 = hashes.filter(h => /^sha3-/i.test(h))
  let nativeSha3 = true
  try {
    crypto.createHash('sha3-512').update('x').digest()
  } catch (e) {
    nativeSha3 = false
  }
  console.log('ENV electron=' + (process.versions.electron || 'no') +
    ' node=' + process.versions.node + ' openssl=' + process.versions.openssl +
    ' getHashes=' + hashes.length + ' sha3Variants=' + sha3.length +
    ' nativeSha3Usable=' + nativeSha3)
  console.log('ENV hasUsableKdf=' + KDF.isKdfAvailable(crypto) + '/' +
    KDF.hasUsableKdf(crypto) + ' fallbackAvailable=' + KDF.isKdfFallbackAvailable())

  await auditEquivalence()
  await auditYield()
  await auditZeroing()

  const fail = results.filter(r => !r.ok)
  console.log('\n' + (results.length - fail.length) + ' PASS / ' + fail.length + ' FAIL（共 ' +
    results.length + ' 条）')
  if (fail.length) console.log('FAILED: ' + fail.map(f => f.name).join(' | '))
  return fail.length
}

main().then(n => { process.exitCode = n ? 1 : 0 }).catch(e => {
  console.error('AUDIT-ERROR ' + String((e && e.stack) || e))
  process.exitCode = 1
})
