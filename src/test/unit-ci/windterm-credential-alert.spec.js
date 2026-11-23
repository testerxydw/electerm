/**
 * 凭据提示决策契约（P3 回归）：`credentialAlertOf` 是纯函数，不出 React。
 *
 * 抓的两个真错：
 *   1. 成功也弹提示 —— 只看 `messageKey` 不看 `ok`，把「凭据按 electerm 既有加密
 *      方式导入」渲染成 warning 告警色（QA 真机截图 05 顶部那条）；
 *   2. 部分失败丢占位符 —— `windtermSomeCredentialsFailed` 带 `{count}`，
 *      没有 vars 就把字面量 `{count}` 吐给用户。
 */
const { describe, it, before } = require('node:test')
const assert = require('node:assert/strict')

let mod
before(async () => {
  mod = await import('../../client/common/windterm-credential-alert.js')
})

describe('凭据提示 · 只在真有问题时出现', () => {
  it('全部成功 → 不弹任何提示（成功文案不得被渲染成告警）', () => {
    for (const messageKey of ['windtermCredentialsLegacy', 'windtermCredentialsSealed']) {
      assert.equal(mod.credentialAlertOf({
        ok: true,
        messageKey,
        totals: { failed: 0, mapped: 2 }
      }), null, `${messageKey} 属于成功文案，不该弹提示`)
    }
  })

  it('整批失败 → warning + 主进程给的 messageKey', () => {
    const alert = mod.credentialAlertOf({
      ok: false,
      reason: 'wrong-password',
      messageKey: 'windtermWrongMasterPassword',
      totals: { failed: 0 }
    })
    assert.deepEqual(alert, {
      key: 'windtermWrongMasterPassword',
      type: 'warning',
      vars: null
    })
  })

  it('部分成功（failed>0）→ warning 且必须带 {count}', () => {
    const alert = mod.credentialAlertOf({
      ok: true,
      messageKey: 'windtermSomeCredentialsFailed',
      totals: { failed: 3, decrypted: 5 }
    })
    assert.equal(alert.key, mod.credentialPartialFailureKey)
    assert.equal(alert.type, 'warning')
    assert.deepEqual(alert.vars, { count: '3' })
  })

  it('messageKey 缺失或语言包里没有 → 回落兜底文案，绝不吐驼峰 key', () => {
    const noKey = mod.credentialAlertOf({ ok: false, messageKey: '' })
    assert.equal(noKey.key, mod.credentialAlertFallbackKey)
    const unknown = mod.credentialAlertOf(
      { ok: false, messageKey: 'windtermNotInLocale' },
      key => key !== 'windtermNotInLocale'
    )
    assert.equal(unknown.key, mod.credentialAlertFallbackKey)
  })

  it('vault-locked 不在这里提示（有独立的解锁/免凭据按钮区）', () => {
    assert.equal(mod.credentialAlertOf({
      ok: false,
      reason: 'vault-locked',
      messageKey: 'windtermVaultLocked'
    }), null)
  })

  it('入参异常只回 null，不抛异常（IPC 返回体可能被版本改变）', () => {
    for (const bad of [null, undefined, 0, '', 'x', [], true]) {
      assert.equal(mod.credentialAlertOf(bad), null)
    }
    assert.equal(mod.credentialAlertOf({ ok: true, totals: 'not-an-object' }), null)
  })
})

describe('凭据提示 · 静态契约（防回退到"永远 raise"）', () => {
  it('向导用的是纯函数决策，且 raise 支持占位符', () => {
    const fs = require('node:fs')
    const path = require('node:path')
    const src = fs.readFileSync(path.join(
      __dirname, '../../client/components/windterm-import/windterm-import-modal.jsx'
    ), 'utf8')
    assert.match(src, /import \{ credentialAlertOf \} from '\.\.\/\.\.\/common\/windterm-credential-alert'/)
    assert.match(src, /const credAlert = credentialAlertOf\(credResult, key => e\(key\) !== key\)/)
    assert.match(src, /raise\(credAlert\.key, credAlert\.type, credAlert\.vars\)/)
    assert.match(src, /function formatMessage \(key, vars\)/)
    assert.match(src, /formatMessage\(warning, warningVars\)/)
    // 旧的"无条件 raise(messageKey)"实现必须已经消失
    assert.equal(/credentialFailureKey/.test(src), false)
  })
})
