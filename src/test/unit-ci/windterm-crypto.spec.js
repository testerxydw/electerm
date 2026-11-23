/**
 * T06 解密内核契约：只用**合成 fixture**（已知测试口令、自造密文），
 * 不读用户目录、不重跑真实样本、不断言任何真实凭据明文。
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')

const w = require('../../app/common/windterm-crypto')
const fixture = require('../fixtures/windterm/onekeys.config.json')

const password = fixture._testPassword
const fingerprint = fixture._testFingerprint
const secretOne = 'synthetic-secret-one'

describe('KDF 派生', () => {
  it('PBKDF2-SHA3-512 / 100000 / 48B，key=前 32B、iv=后 16B', () => {
    assert.equal(w.WINDTERM_KDF.digest, 'sha3-512')
    assert.equal(w.WINDTERM_KDF.iterations, 100000)
    assert.equal(w.WINDTERM_KDF.derivedLength, 48)
    assert.equal(w.WINDTERM_KDF.keyLength, 32)
    assert.equal(w.WINDTERM_KDF.ivLength, 16)
    const d = w.deriveKeyIv(password, fingerprint)
    assert.equal(d.ok, true)
    assert.equal(d.key.length, 32)
    assert.equal(d.iv.length, 16)
    const expected = crypto.pbkdf2Sync(
      Buffer.from(password, 'utf8'),
      Buffer.from(fingerprint, 'utf8'),
      100000,
      48,
      'sha3-512'
    )
    assert.deepEqual(d.key, expected.subarray(0, 32))
    assert.deepEqual(d.iv, expected.subarray(32, 48))
    w.zeroKey(d.key)
    w.zeroKey(d.iv)
  })

  it('fingerprint 按 UTF-8 原文用，不做 base64 解码', () => {
    const asText = w.deriveKeyIv(password, 'YWJjZA==')
    const asDecoded = w.deriveKeyIv(password, 'abcd')
    assert.equal(asText.ok, true)
    assert.equal(asDecoded.ok, true)
    assert.notDeepEqual(asText.key, asDecoded.key)
  })

  it('sha3-512 不可用时报 kdf-unavailable，不静默换 sha256', () => {
    const stub = {
      pbkdf2Sync: () => { throw new Error('Digest not supported') }
    }
    assert.equal(w.isKdfAvailable(stub), false)
    const r = w.decryptOneKeys({
      password,
      fingerprint,
      onekeys: fixture.config
    }, { cryptoLib: stub })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'kdf-unavailable')
    assert.deepEqual(r.items, [])
  })

  it('主密码 Buffer 与派生 key/iv 都过 zeroKey（含异常路径）', () => {
    const wiped = []
    const zeroKey = (buf) => {
      if (Buffer.isBuffer(buf)) {
        wiped.push(buf.length)
        buf.fill(0)
      }
    }
    const r = w.decryptOneKeys({ password, fingerprint, onekeys: fixture.config }, { zeroKey })
    assert.equal(r.ok, true)
    // 入参 password buffer(21) + derived(48) + key(32) + iv(16)
    assert.ok(wiped.includes(48), 'derived buffer must be wiped')
    assert.ok(wiped.includes(32), 'key must be wiped')
    assert.ok(wiped.includes(16), 'iv must be wiped')
    assert.ok(wiped.includes(Buffer.from(password, 'utf8').length), 'password buffer must be wiped')

    const failed = []
    w.deriveKeyIv(password, fingerprint, {
      zeroKey: (buf) => { failed.push(buf.length) },
      cryptoLib: { pbkdf2Sync: () => { throw new Error('boom') } }
    })
    assert.ok(failed.includes(Buffer.from(password, 'utf8').length), 'password wiped on KDF error')
  })

  it('原生与纯 JS 回退两条路径派生结果一致（防“单测绿、真机红”再次发生）', async () => {
    // Electron 的 BoringSSL 没有 SHA3，生产走 decryptOneKeysAsync 的回退分支；
    // 这里钉死两条路径给出同一把 key/iv，避免回退悄悄跑偏后真机才暴露。
    const iterations = 400
    const native = w.deriveKeyIv(password, fingerprint, {
      cryptoLib: Object.assign({}, crypto, {
        pbkdf2Sync: (p, s, iter, len, digest) => crypto.pbkdf2Sync(p, s, iterations, len, digest)
      })
    })
    const fallback = await w.deriveKeyIvAsync(password, fingerprint, {
      forceFallback: true,
      iterations
    })
    assert.equal(native.ok, true)
    assert.equal(fallback.ok, true)
    assert.deepEqual(fallback.key, native.key)
    assert.deepEqual(fallback.iv, native.iv)
    for (const d of [native, fallback]) {
      w.zeroKey(d.key)
      w.zeroKey(d.iv)
    }
  })
})

describe('单条解密', () => {
  it('合成密文解出合法 JSON，字段映射只取已确证字段', () => {
    const d = w.deriveKeyIv(password, fingerprint)
    const r = w.decryptOne(d.key, d.iv, fixture.config[0].auth)
    assert.equal(r.ok, true)
    assert.equal(r.fields.username, 'tester1')
    assert.equal(r.fields.password, secretOne)
    assert.equal(r.fields.passwordEnabled, true)
    assert.equal(r.fields.authType, 'password')
    assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'uuidSalt'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'expect'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'session'), false)
  })

  it('PasswordEnabled=false 时忽略 Password、不写 authType', () => {
    const d = w.deriveKeyIv(password, fingerprint)
    const r = w.decryptOne(d.key, d.iv, fixture.config[1].auth)
    assert.equal(r.ok, true)
    assert.equal(r.fields.passwordEnabled, false)
    assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'password'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'authType'), false)
    assert.equal(r.fields.noteKey, 'windtermCredentialDisabled')
  })

  it('坏 base64 / 非 JSON 明文 → 枚举 reason，不拖垮整批', () => {
    const d = w.deriveKeyIv(password, fingerprint)
    assert.equal(w.decryptOne(d.key, d.iv, fixture.config[2].auth).reason, 'bad-base64')
    assert.equal(w.decryptOne(d.key, d.iv, fixture.config[3].auth).reason, 'bad-json')
    const all = w.decryptOneKeys({ password, fingerprint, onekeys: fixture.config })
    assert.equal(all.ok, true)
    assert.equal(all.counts.total, 5)
    assert.equal(all.counts.decrypted, 3)
    assert.equal(all.counts.failed, 2)
    const failed = all.items.filter(item => !item.ok)
    assert.deepEqual(failed.map(item => item.reason).sort(), ['bad-base64', 'bad-json'])
  })

  it('同一把 key/iv 复用解出多条不同密文（key/iv 是全局 fingerprint 派生、与单条无关）', () => {
    // 这是把"复用假设"从隐式钉成显式契约：WindTerm 的 onekey 密文用同一把派生 key/iv，
    // 不按条目各自加盐（否则 decryptWithKey 里逐条复用 derived.key/iv 会整批失败）。
    // 用 fixture 里两条不同 valid 密文验证同一派生 key/iv 都能解出合法 JSON。
    const d = w.deriveKeyIv(password, fingerprint)
    const valid = fixture.config.filter(row => row.uuid.startsWith('onekey-valid'))
    assert.ok(valid.length >= 2, 'fixture 需至少两条 valid 密文来验证复用')
    for (const row of valid) {
      const r = w.decryptOne(d.key, d.iv, row.auth)
      assert.equal(r.ok, true, `${row.uuid} 应用同一派生 key/iv 解出`)
      // 解密产物绝不含 uuidSalt / expect.* / session 整包：它们既不回流也不参与派生
      assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'uuidSalt'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'expect'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(r.fields, 'session'), false)
    }
    w.zeroKey(d.key)
    w.zeroKey(d.iv)
  })

  it('全是坏 base64/非 JSON（无 AES 失败）→ bad-config 而非 wrong-password', () => {
    // 未启用主密码 / 字段布局差异 / 配置损坏时，auth 连合法密文形态都不像
    // （bad-base64 / bad-json），没有任何 decrypt-failed → 归 bad-config，不误判成密码错。
    const r = w.decryptOneKeys({
      password,
      fingerprint,
      onekeys: fixture.config.slice(2, 4) // onekey-badb64 + onekey-badjson
    })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'bad-config')
    assert.equal(r.counts.decrypted, 0)
    assert.equal(r.counts.failed, 2)
  })

  it('错误口令全批失败：0 成功、reason=wrong-password、不回任何值', () => {
    const r = w.decryptOneKeys({
      password: 'definitely-wrong-password',
      fingerprint,
      onekeys: fixture.config
    })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'wrong-password')
    assert.equal(r.counts.decrypted, 0)
    assert.equal(r.counts.failed, 5)
    for (const item of r.items) {
      assert.deepEqual(Object.keys(item).sort(), ['ok', 'reason', 'uuid'])
    }
  })
})

describe('入口参数与泄漏面', () => {
  it('空口令 / 无 fingerprint / 无 onekeys 都只回枚举 reason', () => {
    assert.equal(w.decryptOneKeys({ password: '', fingerprint, onekeys: fixture.config }).reason, 'no-password')
    assert.equal(w.decryptOneKeys({ password, fingerprint: '', onekeys: fixture.config }).reason, 'no-fingerprint')
    assert.equal(w.decryptOneKeys({ password, fingerprint, onekeys: [] }).reason, 'no-onekeys')
  })

  it('任何返回路径都不回显主密码或解出的明文', () => {
    const ok = w.decryptOneKeys({ password, fingerprint, onekeys: fixture.config })
    const bad = w.decryptOneKeys({ password: 'wrong-one', fingerprint, onekeys: fixture.config })
    assert.equal(JSON.stringify(ok).includes(password), false, 'master password must never be echoed')
    assert.equal(JSON.stringify(bad).includes(secretOne), false, 'wrong password must not produce plaintext')
    // 成功路径的 fields 是主进程内部暂存（马上交给封存层），这里只钉“没有主密码回显”；
    // “明文不跨 IPC”由 windterm-credential-ipc.spec.js 钉死。
  })

  it('authType 常量与 zod 三值枚举中的 password 一致（SSOT 契约）', () => {
    const src = require('node:fs').readFileSync(
      require('node:path').join(__dirname, '../../app/common/bookmark-zod-schemas.js'),
      'utf8'
    )
    const enumLine = src.match(/authType:\s*z\.enum\(\[([^\]]+)\]\)/)
    assert.ok(enumLine, 'authType enum must exist in bookmark-zod-schemas.js')
    const values = enumLine[1].split(',').map(s => s.trim().replace(/['"]/g, ''))
    assert.deepEqual(values, ['password', 'privateKey', 'profiles'])
    assert.ok(values.includes(w.PASSWORD_AUTH_TYPE))
  })
})
