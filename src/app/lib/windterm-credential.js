/**
 * WindTerm 凭据导入的 IPC 动作编排（P0 增强 T06/T07）
 *
 * 职责：白名单动作 + Vault 状态判定 + 解密结果封存/降级三分支。
 * 不做：读文件、拼路径、写日志、写 store、返回 DEK 或主密码。
 *
 * 三分支（设计 §5.1）：
 *   enabled+unlocked → sealed：主进程 sealRow 成 _vault 后返回，返回体无 password 字段；
 *   enabled+locked   → blocked：不解密、不回任何凭据字段；
 *   disabled         → legacy：回明文 password，沿用既有 enc:+safeStorage 落库路径。
 */
const {
  decryptOneKeysAsync,
  mapCredentialFields
} = require('../common/windterm-crypto')
const { sealRow } = require('./vault-secrets')

// Set.has 与 vault.js:381-387 的 own-property 白名单同口径，且不会命中原型链
const ACTIONS = Object.freeze(new Set(['decryptCredentials']))

/** 失败 reason → i18n key；只回 key，不回任何值 */
const MESSAGE_KEYS = Object.freeze({
  'no-password': 'windtermCredentialNoCredentials',
  'no-fingerprint': 'windtermCredentialUnsupported',
  'no-onekeys': 'windtermCredentialNoCredentials',
  'wrong-password': 'windtermWrongMasterPassword',
  // 运行时连纯 JS 回退都用不了（原生无 SHA3 且 @noble/hashes 缺失）时才到这里：
  // 与「配置本身不可解密」不是一回事，必须给用户可执行的解释（升级客户端 / 手工补填）。
  'kdf-unavailable': 'windtermCredentialKdfUnsupported',
  'bad-config': 'windtermCredentialUnsupported',
  'vault-locked': 'windtermVaultLocked'
})

function emptyTotals () {
  return {
    onekeys: 0,
    decrypted: 0,
    failed: 0,
    // 下面三项由渲染层按“书签实际引用”回填：主进程只见 onekeys，不见 sessions。
    referenced: 0,
    mapped: 0,
    manualFill: 0
  }
}

/**
 * 生产依赖惰性取：db.js / vault-instance 在启动早期不一定就绪，
 * 且 require('./vault-instance') 会碰磁盘，纯函数层不能承担。
 */
function defaultDeps () {
  return {
    vaultStatus () {
      return require('./vault-instance').getVaultService().status()
    },
    withDek (fn) {
      return require('./vault-instance').getVaultService().withDek(fn)
    }
  }
}

function modeOf (status) {
  if (!status || typeof status !== 'object' || Array.isArray(status)) {
    // 状态都读不出来时不能冒险回明文，按锁定处理（fail-closed）
    return 'blocked'
  }
  const s = status
  if (s.ok === false || typeof s.enabled !== 'boolean') {
    // 缺少 enabled 布尔位说明这不是 status() 的正常返回，按不可辨认处理
    return 'blocked'
  }
  if (s.enabled === true) {
    return s.unlocked === true ? 'sealed' : 'blocked'
  }
  return 'legacy'
}

function result (patch) {
  return {
    ok: false,
    vault: { enabled: false, unlocked: false, mode: 'legacy' },
    totals: emptyTotals(),
    items: [],
    messageKey: MESSAGE_KEYS['bad-config'],
    ...patch
  }
}

function messageFor (reason, mode) {
  if (reason && MESSAGE_KEYS[reason]) {
    return MESSAGE_KEYS[reason]
  }
  if (mode === 'sealed') {
    return 'windtermCredentialsSealed'
  }
  if (mode === 'legacy') {
    return 'windtermCredentialsLegacy'
  }
  return MESSAGE_KEYS['vault-locked']
}

/**
 * 主入口。args 只有 password / fingerprint / onekeys 三个字段，
 * 不接受文件路径；失败对象也不回显任何一个字段的值。
 *
 * **async**：KDF 在 Electron（BoringSSL，无 SHA3）下走分片异步纯 JS 回退，
 * 主进程不会被 2~3s 的派生卡住。调用方（ipc.js 的 windtermOp → asyncGlobals）
 * 本来就 await 返回值，IPC 契约与返回形状不变。
 *
 * @param {object} arg IPC 入参
 * @param {object} [deps] 可注入 { vaultStatus, withDek, cryptoDeps }（单测模拟中途锁定 /
 *   运行时缺 SHA3-512；cryptoDeps 只透传给纯函数层，不影响生产路径）
 */
async function decryptCredentials (arg, deps = defaultDeps()) {
  const mode = modeOf(deps.vaultStatus())
  const status = { enabled: mode !== 'legacy', unlocked: mode === 'sealed' }
  const withDek = deps.withDek

  if (mode === 'blocked') {
    return result({
      reason: 'vault-locked',
      vault: { ...status, mode },
      messageKey: MESSAGE_KEYS['vault-locked']
    })
  }

  const dec = await decryptOneKeysAsync(arg, deps.cryptoDeps || {})
  if (!dec.ok) {
    return result({
      reason: dec.reason,
      vault: { ...status, mode },
      totals: { ...emptyTotals(), onekeys: dec.counts.total },
      messageKey: MESSAGE_KEYS[dec.reason] || MESSAGE_KEYS['bad-config']
    })
  }

  const items = []
  let mapped = 0
  let manualFill = 0
  try {
    for (const source of dec.items) {
      if (!source.ok) {
        // 失败项没有 username / password / vault：不回显密文与部分 JSON
        items.push({ uuid: source.uuid, ok: false, reason: source.reason })
        manualFill++
        continue
      }
      // 主进程内部再过一次映射层：解出的 JSON 结构可能被版本差异改变，
      // 绝不把原始 parsed 对象整包交给渲染层（会夹带 uuidSalt / expect.*）。
      const fields = mapCredentialFields({
        session: { user: source.fields.username },
        Password: source.fields.password,
        PasswordEnabled: source.fields.passwordEnabled
      })
      const item = {
        uuid: source.uuid,
        ok: true,
        passwordEnabled: fields.passwordEnabled,
        noteKey: fields.noteKey
      }
      if (fields.username) {
        item.username = fields.username
      }
      if (fields.authType) {
        // legacy 与 sealed 都要回 authType：书签若“有密码无 authType”，
        // 表单会按默认值走，但契约（设计 §3.3/§4.1）要求显式给出。
        item.authType = fields.authType
      }

      if (mode === 'sealed') {
        if (fields.password) {
          const sealed = withDek(dek => sealRow({
            username: fields.username,
            password: fields.password,
            authType: fields.authType
          }, dek))
          if (!sealed || !sealed._vault || typeof sealed._vault.data !== 'string') {
            // 封存失败不降级明文：整批拒绝，下面 catch 之外的返回也不会发生
            throw new Error('seal failed')
          }
          item.vault = { v: sealed._vault.v, data: sealed._vault.data }
          mapped++
        } else {
          manualFill++
        }
      } else {
        if (fields.password) {
          item.password = fields.password
          mapped++
        } else {
          manualFill++
        }
      }
      items.push(item)
    }
  } catch (e) {
    // 中途锁定/封存失败：丢弃整批，不把已构造的 items 泄露出去
    return result({
      reason: 'vault-locked',
      vault: { ...status, mode: 'blocked' },
      messageKey: MESSAGE_KEYS['vault-locked']
    })
  }

  const totals = {
    ...emptyTotals(),
    onekeys: dec.counts.total,
    decrypted: dec.counts.decrypted,
    failed: dec.counts.failed,
    mapped,
    manualFill
  }
  const messageKey = dec.counts.failed > 0
    ? 'windtermSomeCredentialsFailed'
    : messageFor(undefined, mode)
  return result({
    ok: true,
    vault: { ...status, mode },
    totals,
    items,
    messageKey
  })
}

/**
 * asyncGlobals 的单一入口（ipc.js:393 注册）。
 * action 按 own-property 白名单判定，与 vault.js:381-387 同口径。
 * 返回 Promise：decryptCredentials 现在是 async（KDF 回退要分片让出）。
 */
function windtermOp (action, arg) {
  if (!ACTIONS.has(action)) {
    return Promise.resolve(result({ reason: 'unknown-action' }))
  }
  try {
    return Promise.resolve(decryptCredentials(arg)).catch(
      () => result({ reason: 'bad-config' })
    )
  } catch (e) {
    // 不把异常对象（可能带栈/入参）跨 IPC 传出去
    return Promise.resolve(result({ reason: 'bad-config' }))
  }
}

module.exports = {
  ACTIONS,
  MESSAGE_KEYS,
  decryptCredentials,
  emptyTotals,
  modeOf,
  windtermOp
}
