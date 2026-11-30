/**
 * T07 契约：Vault 三分支、失败项形状、IPC 白名单、中途锁定、明文不外泄。
 * 同样只用合成 fixture，注入 status()/withDek() 模拟状态，不碰真磁盘与真 Vault。
 */
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')

const wc = require('../../app/lib/windterm-credential')
const fixture = require('../fixtures/windterm/onekeys.config.json')
const arg = () => ({
  password: fixture._testPassword,
  fingerprint: fixture._testFingerprint,
  onekeys: fixture.config
})

const depsOf = (status, withDek) => ({
  vaultStatus: () => status,
  withDek: withDek || (fn => fn(Buffer.alloc(32, 7)))
})

const sealedDeps = () => depsOf({ ok: true, enabled: true, unlocked: true })
const legacyDeps = () => depsOf({ ok: true, enabled: false, unlocked: false })
const lockedDeps = () => depsOf({ ok: true, enabled: true, unlocked: false })

describe('Vault 三分支', () => {
  it('sealed：有 _vault 封套，返回体里根本没有 password 字段', async () => {
    const r = await wc.decryptCredentials(arg(), sealedDeps())
    assert.equal(r.ok, true)
    assert.deepEqual(r.vault, { enabled: true, unlocked: true, mode: 'sealed' })
    assert.equal(r.totals.mapped, 2)
    assert.equal(r.totals.failed, 2)
    const imported = r.items.filter(item => item.ok && item.vault)
    assert.equal(imported.length, 2)
    for (const item of imported) {
      assert.equal(Object.prototype.hasOwnProperty.call(item, 'password'), false)
      assert.equal(Object.prototype.hasOwnProperty.call(item.vault, 'data'), true)
      assert.equal(item.vault.v, 1)
      assert.equal(typeof item.vault.data, 'string')
      assert.notEqual(item.vault.data, 'synthetic-secret-one')
    }
    assert.equal(JSON.stringify(r).includes('synthetic-secret-one'), false)
    assert.equal(JSON.stringify(r).includes(fixture._testPassword), false)
  })

  it('legacy：password 与 vault 互斥，只回明文给既有 enc: 写入路径', async () => {
    const r = await wc.decryptCredentials(arg(), legacyDeps())
    assert.equal(r.ok, true)
    assert.deepEqual(r.vault, { enabled: false, unlocked: false, mode: 'legacy' })
    assert.equal(r.totals.mapped, 2)
    const withPassword = r.items.filter(item => item.ok && item.password)
    assert.equal(withPassword.length, 2)
    for (const item of r.items) {
      assert.equal(Object.prototype.hasOwnProperty.call(item, 'vault') &&
        Object.prototype.hasOwnProperty.call(item, 'password'), false)
    }
    assert.equal(r.items.find(item => item.uuid === 'onekey-disabled').noteKey, 'windtermCredentialDisabled')
  })

  it('blocked：锁定时不解密、items 无任何凭据字段', async () => {
    const r = await wc.decryptCredentials(arg(), lockedDeps())
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'vault-locked')
    assert.equal(r.vault.mode, 'blocked')
    assert.deepEqual(r.items, [])
    assert.equal(JSON.stringify(r).includes('synthetic-secret-one'), false)
    assert.equal(r.messageKey, 'windtermVaultLocked')
  })

  it('Vault 状态读不出来时按锁定处理，不冒险回明文', async () => {
    const r = await wc.decryptCredentials(arg(), depsOf({ ok: false, reason: 'store-unavailable' }))
    assert.equal(r.vault.mode, 'blocked')
    assert.equal(r.items.length, 0)
  })

  it('中途锁定（withDek 抛错）→ 整批丢弃，不回半批封套', async () => {
    const r = await wc.decryptCredentials(arg(), depsOf(
      { ok: true, enabled: true, unlocked: true },
      () => { throw new Error('vault is locked') }
    ))
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'vault-locked')
    assert.deepEqual(r.items, [])
    assert.equal(JSON.stringify(r).includes('synthetic-secret-one'), false)
  })
})

describe('失败项与 reason', () => {
  it('单条失败只有 uuid + ok + reason，不带密文/明文/异常', async () => {
    const r = await wc.decryptCredentials(arg(), legacyDeps())
    const failed = r.items.filter(item => !item.ok)
    assert.equal(failed.length, 2)
    for (const item of failed) {
      assert.deepEqual(Object.keys(item).sort(), ['ok', 'reason', 'uuid'])
    }
  })

  it('错误主密码不回任何凭据，messageKey 指向错误提示', async () => {
    const input = { ...arg(), password: 'definitely-wrong' }
    const r = await wc.decryptCredentials(input, legacyDeps())
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'wrong-password')
    assert.equal(r.messageKey, 'windtermWrongMasterPassword')
    assert.deepEqual(r.items, [])
  })

  it('无密码 / 无 fingerprint / 无 onekeys 不触发 Vault 封存也不回值', async () => {
    const cases = [
      { ...arg(), password: '' },
      { ...arg(), fingerprint: '' },
      { ...arg(), onekeys: [] }
    ]
    for (const input of cases) {
      const r = await wc.decryptCredentials(input, sealedDeps())
      assert.equal(r.ok, false)
      assert.equal(r.items.length, 0)
      assert.equal(JSON.stringify(r).includes(fixture._testPassword), false)
    }
    assert.equal((await wc.decryptCredentials({ ...arg(), password: '' }, sealedDeps())).reason, 'no-password')
  })

  it('totals 的 referenced/mapped/manualFill 由渲染层按书签引用回填', async () => {
    const r = await wc.decryptCredentials(arg(), legacyDeps())
    assert.equal(r.totals.onekeys, 5)
    assert.equal(r.totals.referenced, 0)
    assert.equal(r.totals.mapped, 2)
    assert.ok(r.totals.manualFill > 0)
  })

  it('真机形态（原生无 SHA3）：纯 JS 回退接管，不再整批 kdf-unavailable', async () => {
    // 回归：真机 Electron 44.11.5 的 getHashes() 里一个 SHA3 变体都没有，
    // pbkdf2Sync(...,'sha3-512') 直接抛 Invalid digest。修复前整批凭据走
    // kdf-unavailable（用户输对密码也全「需手工补填」且无任何解释）。
    // 现在必须由分片异步的纯 JS PBKDF2 接管。密文用低迭代次数现造，控测试成本。
    const crypto = require('node:crypto')
    const pwd = 'synthetic-fallback-pwd'
    const fp = 'synthetic-fallback-fp'
    const iterations = 2000
    const derived = crypto.pbkdf2Sync(
      Buffer.from(pwd, 'utf8'), Buffer.from(fp, 'utf8'), iterations, 48, 'sha3-512'
    )
    const cipher = crypto.createCipheriv(
      'aes-256-cbc', derived.subarray(0, 32), derived.subarray(32, 48)
    )
    const auth = Buffer.concat([
      cipher.update(JSON.stringify({
        Password: 'synthetic-fallback-secret',
        PasswordEnabled: true,
        session: { user: 'fallback-user' }
      }), 'utf8'),
      cipher.final()
    ]).toString('base64')

    const boringsslLike = {
      pbkdf2Sync () {
        throw new Error('Invalid digest: sha3-512')
      },
      createDecipheriv: (alg, key, iv) => crypto.createDecipheriv(alg, key, iv)
    }
    const r = await wc.decryptCredentials(
      { password: pwd, fingerprint: fp, onekeys: [{ uuid: 'fb-1', auth }] },
      { ...legacyDeps(), cryptoDeps: { cryptoLib: boringsslLike, iterations } }
    )
    assert.equal(r.ok, true, '回退必须让解密成功，不能落回 kdf-unavailable')
    assert.equal(r.reason, undefined)
    assert.equal(r.totals.mapped, 1)
    assert.equal(r.items[0].username, 'fallback-user')
    assert.equal(r.items[0].password, 'synthetic-fallback-secret')
    assert.equal(JSON.stringify(r).includes(pwd), false, '主密码不得回显')
  })

  it('原生与回退都不可用时才 kdf-unavailable，且给专属 messageKey', async () => {
    const boringsslLike = {
      pbkdf2Sync () {
        throw new Error('Invalid digest: sha3-512')
      }
    }
    const r = await wc.decryptCredentials(arg(), {
      ...legacyDeps(),
      cryptoDeps: { cryptoLib: boringsslLike, disableFallback: true }
    })
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'kdf-unavailable')
    assert.equal(r.messageKey, 'windtermCredentialKdfUnsupported')
    assert.notEqual(r.messageKey, wc.MESSAGE_KEYS['bad-config'])
    assert.deepEqual(r.items, [])
    assert.equal(r.totals.onekeys, 0)
    assert.equal(JSON.stringify(r).includes(fixture._testPassword), false)
    // 每个 reason 的 key 必须是完整 i18n key（防驼峰回显）
    for (const key of Object.values(wc.MESSAGE_KEYS)) {
      assert.match(key, /^windterm[A-Za-z]+$/)
    }
  })

  it('kdf 兜底文案在 en / zh_cn 都存在，且说的是运行环境而非配置', () => {
    const locales = require('../../app/common/locales-extra')
    for (const lang of ['en', 'zh_cn']) {
      const txt = locales[lang].windtermCredentialKdfUnsupported
      assert.equal(typeof txt, 'string', `${lang} 缺 windtermCredentialKdfUnsupported`)
      assert.ok(txt.length > 0)
    }
    assert.match(locales.zh_cn.windtermCredentialKdfUnsupported, /SHA3/)
    assert.match(locales.en.windtermCredentialKdfUnsupported, /SHA3/)
  })

  it('渲染层必须真的把 messageKey 渲染出来（旧的吞掉实现会静默失败）', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    const src = fs.readFileSync(path.join(
      __dirname, '../../client/components/windterm-import/windterm-import-modal.jsx'
    ), 'utf8')
    // 决策逻辑已抽到 common/windterm-credential-alert.js（纯函数，有独立 spec）
    assert.match(src, /credentialAlertOf\(credResult/)
    assert.match(src, /raise\(credAlert\.key, credAlert\.type, credAlert\.vars\)/)
    assert.equal(/credentialFailureKey/.test(src), false, '旧的"只看 messageKey 不看 ok"实现必须消失')
  })
})

describe('IPC 接线契约', () => {
  it('windtermOp 注册在 asyncGlobals 且 sender 校验未变', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    const src = fs.readFileSync(path.join(__dirname, '../../app/lib/ipc.js'), 'utf8')
    assert.match(src, /windtermOp:\s*async\s*\(action,\s*arg\)/)
    assert.match(src, /require\('\.\/windterm-credential'\)\.windtermOp\(action,\s*arg\)/)
    const parts = src.split("ipcMain.handle('async'")
    assert.equal(parts.length, 2, 'async channel handler must still exist')
    const handlerParts = parts[1].split("ipcMain.handle('show-open-dialog-sync'")
    assert.equal(handlerParts.length, 2, 'async channel handler must end before the next IPC entry')
    const handler = handlerParts[0]
    assert.match(handler, /isTrustedIpcSender\(event\)/)
    assert.match(handler, /isExportedIpcFunc\(asyncGlobals,\s*name\)/)
    assert.match(handler, /asyncGlobals\[name\]\(\.\.\.args\)/)
    assert.match(handler, /event\.senderFrame === event\.sender\.mainFrame/)
    assert.match(handler, /documents\.isAuthorized\(documentId\)/)
    assert.match(handler, /documents\.owner\(documentId\) !== event\.sender/)
  })
})

describe('IPC 动作白名单', () => {
  it('只有 decryptCredentials 可调用，且 action 按 own-property 判定', async () => {
    const unknown = await wc.windtermOp('__proto__', arg())
    assert.equal(unknown.ok, false)
    assert.equal(unknown.reason, 'unknown-action')
    const constructorCall = await wc.windtermOp('constructor', arg())
    assert.equal(constructorCall.ok, false)
    assert.equal(wc.ACTIONS.has('decryptCredentials'), true)
    assert.equal(wc.ACTIONS.size, 1)
  })

  it('默认依赖路径异常时也只回枚举 reason，不泄漏入参', async () => {
    // node:test 环境没有 Electron 主进程上下文，vault-instance 可能不可用；
    // 这里只钉“异常被收口、主密码不外泄”，具体 reason 由注入依赖的用例钉。
    const r = await wc.windtermOp('decryptCredentials', { ...arg(), password: '' })
    assert.equal(r.ok, false)
    assert.equal(typeof r.reason, 'string')
    assert.equal(JSON.stringify(r).includes(fixture._testPassword), false)
  })
})
