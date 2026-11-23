/**
 * KDF 回退护栏（A6）：本轮"单测全绿、真机全红"的根因是
 * **测试跑在 OpenSSL、产品跑在 BoringSSL**：
 *   - 系统 Node 有 sha3-512，`pbkdf2Sync` 正常 → 所有单测绿；
 *   - Electron 44.11.5 的 BoringSSL `getHashes()` 里一个 SHA3 变体都没有
 *     （`pbkdf2Sync(...,'sha3-512')` → "Invalid digest: sha3-512"）→ 真机整批
 *     `kdf-unavailable`，用户输对主密码也全是「需手工补填」。
 *
 * 所以这里不测"能不能解出"（那条 native 路径已经绿了很久），而是钉死：
 *   1. 纯 JS 回退与原生 `pbkdf2Sync(...,'sha3-512')` **逐字节相等**（多组向量，含中文 salt）；
 *   2. 原生不可用时（注入 BoringSSL 式 stub）仍能派生并解出，绝不落回 kdf-unavailable；
 *   3. 分片让出预算 < 20ms，且派生期间事件循环真的被让出；
 *   4. 两条路径（native / 回退）的完整解密结果一致。
 *
 * 纪律：只用合成 fixture，不读 ~/.wind，不打印任何凭据内容。
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const w = require('../../app/common/windterm-crypto')
const fixture = require('../fixtures/windterm/onekeys.config.json')

const password = fixture._testPassword
const fingerprint = fixture._testFingerprint
const KEY_LEN = 32
const IV_LEN = 16

/** BoringSSL 形态的 crypto：没有 sha3，其余（AES）正常 */
function boringSslLike () {
  return {
    pbkdf2Sync () {
      throw new Error('Invalid digest: sha3-512')
    },
    createDecipheriv (alg, key, iv) {
      return crypto.createDecipheriv(alg, key, iv)
    }
  }
}

describe('KDF 回退 · 与原生逐字节一致', () => {
  const vectors = [
    { label: 'ASCII salt', pwd: 'synthetic-pwd-A', salt: 'synthetic-salt-A', c: 1 },
    { label: '中文 salt', pwd: '合成口令-中文', salt: '指纹-中文-9f8e7d6c', c: 1000 },
    { label: '空口令边界', pwd: '', salt: 'salt-only', c: 64 }
  ]

  it('回退实现与 pbkdf2Sync(...,sha3-512) 输出逐字节相等', async () => {
    for (const v of vectors) {
      const expected = crypto.pbkdf2Sync(
        Buffer.from(v.pwd, 'utf8'),
        Buffer.from(v.salt, 'utf8'),
        v.c,
        48,
        'sha3-512'
      )
      const actual = await w.pbkdf2FallbackAsync(
        Buffer.from(v.pwd, 'utf8'),
        Buffer.from(v.salt, 'utf8'),
        v.c,
        48
      )
      assert.ok(actual, `${v.label}: 回退必须可用`)
      assert.equal(actual.length, 48)
      assert.deepEqual(Buffer.from(actual), expected, `${v.label}: 与原生不等价`)
    }
  })

  it('回退派生的 key/iv 切分与同参数原生派生一致（前 32 / 后 16）', async () => {
    const iterations = 500
    const expected = crypto.pbkdf2Sync(
      Buffer.from(password, 'utf8'),
      Buffer.from(fingerprint, 'utf8'),
      iterations,
      48,
      'sha3-512'
    )
    const derived = await w.deriveKeyIvAsync(password, fingerprint, {
      forceFallback: true,
      iterations
    })
    assert.equal(derived.ok, true)
    assert.equal(derived.key.length, KEY_LEN)
    assert.equal(derived.iv.length, IV_LEN)
    assert.deepEqual(derived.key, expected.subarray(0, KEY_LEN))
    assert.deepEqual(derived.iv, expected.subarray(KEY_LEN, 48))
    w.zeroKey(derived.key)
    w.zeroKey(derived.iv)
  })
})

describe('KDF 回退 · 原生不可用时接管', () => {
  it('注入 BoringSSL 式 crypto 后仍能派生（不落回 kdf-unavailable）', async () => {
    const lib = boringSslLike()
    assert.equal(w.isKdfAvailable(lib), false, '前提：模拟环境没有原生 sha3-512')
    assert.equal(w.hasUsableKdf(lib), true, '有纯 JS 回退就算可用')

    const derived = await w.deriveKeyIvAsync(password, fingerprint, {
      cryptoLib: lib,
      iterations: 400
    })
    assert.equal(derived.ok, true)
    assert.equal(derived.key.length, KEY_LEN)
    assert.equal(derived.iv.length, IV_LEN)
    w.zeroKey(derived.key)
    w.zeroKey(derived.iv)
  })

  it('原生 + 回退都没有时才是 kdf-unavailable，且不带任何值', async () => {
    const r = await w.decryptOneKeysAsync({
      password,
      fingerprint,
      onekeys: fixture.config
    }, { cryptoLib: boringSslLike(), disableFallback: true })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'kdf-unavailable')
    assert.deepEqual(r.items, [])
    assert.equal(r.counts.total, 0)
    assert.equal(JSON.stringify(r).includes(password), false)
  })

  it('回退路径下错误主密码仍判 wrong-password，不产生假成功', async () => {
    const r = await w.decryptOneKeysAsync({
      password: 'definitely-wrong-password',
      fingerprint,
      onekeys: fixture.config
    }, { cryptoLib: boringSslLike(), iterations: 400 })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'wrong-password')
    assert.equal(r.counts.decrypted, 0)
    for (const item of r.items) {
      assert.deepEqual(Object.keys(item).sort(), ['ok', 'reason', 'uuid'])
    }
  })

  it('两条路径（native / 回退）的完整解密结果一致', async () => {
    // 用低迭代次数现造密文（fixture 是 100k 的，跑两遍太贵）：
    // 同一份明文在两条派生路径下必须解出同一组字段。
    const iterations = 500
    const pwd = 'synthetic-two-path-pwd'
    const fp = 'synthetic-two-path-fp'
    const plain = { Password: 'synthetic-two-path-secret', PasswordEnabled: true, session: { user: 'u-two-path' } }
    const derived = crypto.pbkdf2Sync(
      Buffer.from(pwd, 'utf8'), Buffer.from(fp, 'utf8'), iterations, 48, 'sha3-512'
    )
    const cipher = crypto.createCipheriv(
      'aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48)
    )
    const auth = Buffer.concat([
      cipher.update(JSON.stringify(plain), 'utf8'),
      cipher.final()
    ]).toString('base64')
    const input = { password: pwd, fingerprint: fp, onekeys: [{ uuid: 'two-path', auth }] }

    const native = await w.decryptOneKeysAsync(input, { iterations })
    const fallback = await w.decryptOneKeysAsync(input, { forceFallback: true, iterations })
    assert.equal(native.ok, true)
    assert.equal(fallback.ok, true)
    assert.deepEqual(fallback.counts, native.counts)
    assert.deepEqual(fallback.items, native.items)
    assert.equal(fallback.items[0].fields.password, 'synthetic-two-path-secret')
    assert.equal(fallback.items[0].fields.username, 'u-two-path')
  })

  it('生产参数（100000 次）下回退可解出正例', async () => {
    const t0 = Date.now()
    const r = await w.decryptOneKeysAsync({
      password,
      fingerprint,
      onekeys: fixture.config
    }, { forceFallback: true })
    const ms = Date.now() - t0
    assert.equal(r.ok, true)
    assert.equal(r.counts.decrypted, 3, 'fixture 里 3 条正例必须解出')
    assert.equal(r.counts.failed, 2)
    // 上限只防"回退悄悄退化成极慢实现"，不当作性能基准
    assert.ok(ms < 30000, `100k 次回退派生耗时异常：${ms}ms`)
  })
})

describe('KDF 回退 · 主进程阻塞预算', () => {
  it('分片让出间隔必须远小于单次阻塞预算 20ms', () => {
    assert.equal(typeof w.KDF_ASYNC_TICK_MS, 'number')
    assert.ok(w.KDF_ASYNC_TICK_MS > 0)
    assert.ok(w.KDF_ASYNC_TICK_MS < 20, 'asyncTick 必须 < 20ms，否则主进程仍会明显卡顿')
  })

  it('派生期间事件循环真的被让出（回退不是一次同步阻塞）', async () => {
    // 用 setInterval 计数：派生若全程同步占用主线程，回调一次都排不上
    let ticks = 0
    const timer = setInterval(() => { ticks++ }, 1)
    const t0 = Date.now()
    const derived = await w.deriveKeyIvAsync(password, fingerprint, {
      forceFallback: true,
      iterations: 60000
    })
    const ms = Date.now() - t0
    clearInterval(timer)
    assert.equal(derived.ok, true)
    w.zeroKey(derived.key)
    w.zeroKey(derived.iv)
    assert.ok(ms > 200, `本次派生太快，无法验证让出（${ms}ms）`)
    assert.ok(ticks > 0, '派生过程中事件循环必须被让出（否则主进程整段卡死）')
  })
})
