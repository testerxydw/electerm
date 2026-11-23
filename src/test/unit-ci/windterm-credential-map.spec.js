/**
 * T07 渲染层映射契约：三态、字段覆盖、计数回填。纯 ESM 模块，动态 import 后逐字断言。
 * 用自造结果对象，不含任何真实凭据。
 */
const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')

let m
before(async () => {
  m = await import('../../client/common/windterm-credential-map.js')
})

const sealedResult = () => ({
  ok: true,
  vault: { enabled: true, unlocked: true, mode: 'sealed' },
  totals: { onekeys: 3, decrypted: 2, failed: 1, referenced: 0, mapped: 0, manualFill: 0 },
  items: [
    {
      uuid: 'u1',
      ok: true,
      username: 'explicit-user',
      authType: 'password',
      passwordEnabled: true,
      noteKey: 'windtermCredentialImported',
      vault: { v: 1, data: 'vlt1:synthetic' }
    },
    { uuid: 'u2', ok: true, passwordEnabled: false, noteKey: 'windtermCredentialDisabled' },
    { uuid: 'u3', ok: false, reason: 'bad-base64' }
  ],
  messageKey: 'windtermSomeCredentialsFailed'
})

const legacyResult = () => ({
  ...sealedResult(),
  vault: { enabled: false, unlocked: false, mode: 'legacy' },
  items: sealedResult().items.map((item, i) => i === 0
    ? { uuid: 'u1', ok: true, username: 'explicit-user', authType: 'password', passwordEnabled: true, noteKey: 'windtermCredentialImported', password: 'synthetic-secret' }
    : item)
})

describe('i18n', () => {
  it('messageKey / noteKey / 三态文案在 en 与 zh_cn 都齐备（无驼峰回显）', () => {
    const locales = require('../../app/common/locales-extra')
    const keys = [
      'windtermSelectProfiles', 'windtermPreview', 'windtermBack', 'windtermImportEntry', 'windtermWebDisabled',
      'windtermMasterPassword', 'windtermMasterPasswordHelp', 'windtermCredentialColumn',
      'windtermCredentialImported', 'windtermCredentialSealed', 'windtermCredentialManualFill',
      'windtermCredentialUnavailable', 'windtermCredentialDisabled', 'windtermCredentialEmpty',
      'windtermCredentialNoCredentials', 'windtermCredentialUnsupported',
      'windtermWrongMasterPassword', 'windtermSomeCredentialsFailed', 'windtermVaultLocked',
      'windtermVaultSealedHint', 'windtermVaultLegacyHint', 'windtermVaultLockedHint',
      'windtermCredentialContinueWithout', 'windtermCredentialResult',
      'bad-base64', 'bad-json', 'decrypt-failed', 'missing-field', 'unsupported-oneKeyType'
    ]
    for (const key of keys) {
      assert.equal(typeof locales.en[key], 'string', 'en missing ' + key)
      assert.ok(locales.en[key].length > 0, 'en empty ' + key)
      assert.equal(typeof locales.zh_cn[key], 'string', 'zh_cn missing ' + key)
      assert.ok(locales.zh_cn[key].length > 0, 'zh_cn empty ' + key)
    }
  })
})

describe('三态', () => {
  it('主密码留空时全为 manual（等价原 P0）', () => {
    const map = m.buildCredentialMap(sealedResult())
    for (const uuid of ['u1', 'u2', 'u3', 'missing']) {
      assert.equal(m.credentialStateFor(uuid, map, { passwordSupplied: false }), 'manual')
    }
  })

  it('封存命中 imported、禁用/未命中 manual、失败 unavailable', () => {
    const map = m.buildCredentialMap(sealedResult())
    assert.equal(m.credentialStateFor('u1', map, { passwordSupplied: true }), 'imported')
    assert.equal(m.credentialStateFor('u2', map, { passwordSupplied: true }), 'manual')
    assert.equal(m.credentialStateFor('u3', map, { passwordSupplied: true }), 'unavailable')
    assert.equal(m.credentialStateFor('', map, { passwordSupplied: true }), 'manual')
    assert.equal(m.credentialStateFor('missing', map, { passwordSupplied: true }), 'manual')
  })

  it('索引不改入参，失败项不携带密码学字段', () => {
    const result = sealedResult()
    const snapshot = JSON.stringify(result)
    const map = m.buildCredentialMap(result)
    assert.equal(JSON.stringify(result), snapshot)
    assert.equal(Object.prototype.hasOwnProperty.call(map.u3, 'password'), false)
    assert.equal(Object.prototype.hasOwnProperty.call(map.u3, 'vault'), false)
    assert.equal(map.u3.reason, 'bad-base64')
  })
})

describe('书签合并', () => {
  it('sealed：写入 _vault 封套与显式 username，不写明文 password', () => {
    const map = m.buildCredentialMap(sealedResult())
    const next = m.applyCredentialToBookmark(
      { id: 'b1', username: 'guessed-from-target' },
      'u1',
      map,
      { passwordSupplied: true }
    )
    assert.equal(next.username, 'explicit-user', 'session.user must beat target@host guess')
    assert.equal(next.authType, 'password')
    assert.deepEqual(next._vault, { v: 1, data: 'vlt1:synthetic' })
    assert.equal(Object.prototype.hasOwnProperty.call(next, 'password'), false)
  })

  it('legacy：写 password 且不残留封套；禁用/失败时原样保留', () => {
    const map = m.buildCredentialMap(legacyResult())
    const next = m.applyCredentialToBookmark({ id: 'b1', _vault: { v: 1, data: 'old' } }, 'u1', map, { passwordSupplied: true })
    assert.equal(next.password, 'synthetic-secret')
    assert.equal(Object.prototype.hasOwnProperty.call(next, '_vault'), false)

    const disabled = m.applyCredentialToBookmark({ id: 'b2', username: 'guessed' }, 'u2', map, { passwordSupplied: true })
    assert.deepEqual(disabled, { id: 'b2', username: 'guessed' })
    const failed = m.applyCredentialToBookmark({ id: 'b3' }, 'u3', map, { passwordSupplied: true })
    assert.deepEqual(failed, { id: 'b3' })
  })

  it('留空密码时不改既有字段（与 store 默认行为一致）', () => {
    const map = m.buildCredentialMap(legacyResult())
    const next = m.applyCredentialToBookmark({ id: 'b1' }, 'u1', map, { passwordSupplied: false })
    assert.deepEqual(next, { id: 'b1' })
  })
})

describe('结果计数', () => {
  it('按书签实际引用回填 referenced/mapped/manualFill 并拆出封存/既有子计数', () => {
    const sessions = [
      { session: { oneKey: 'u1' } },
      { session: { oneKey: 'u2' } },
      { session: { oneKey: 'u3' } },
      { session: { oneKey: 'u1' } },
      { session: {} }
    ]
    const sealedMap = m.buildCredentialMap(sealedResult())
    const totals = m.finalizeCredentialTotals(sealedResult().totals, sealedMap, sessions, { blocked: 0 })
    assert.equal(totals.referenced, 4)
    assert.equal(totals.mapped, 2)
    assert.equal(totals.manualFill, 3)
    assert.equal(totals.failed, 1)
    const noPassword = m.finalizeCredentialTotals(sealedResult().totals, sealedMap, sessions, { passwordSupplied: false })
    assert.equal(noPassword.manualFill, 5, 'empty password means every session needs manual fill')
    assert.equal(noPassword.mapped, 0)
    assert.equal(totals.sealedCount, 2)
    assert.equal(totals.legacyCount, 0)

    const legacyMap = m.buildCredentialMap(legacyResult())
    const legacyTotals = m.finalizeCredentialTotals(legacyResult().totals, legacyMap, sessions, { blocked: 2 })
    assert.equal(legacyTotals.sealedCount, 0)
    assert.equal(legacyTotals.legacyCount, 2)
    assert.equal(legacyTotals.blocked, 2)
  })
})
