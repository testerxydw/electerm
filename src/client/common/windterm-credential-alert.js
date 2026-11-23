/**
 * 凭据解密结果 → 弹窗顶部提示的决策（纯函数，零 React、零 window.translate）
 *
 * 为什么单独成模块：这段判断被 P3 抓过两个错——
 *   1. 成功也弹提示：早期只取 `messageKey` 不看 `ok`，于是「凭据按 electerm 既有
 *      加密方式导入」这种成功文案被渲染成 warning 告警色；
 *   2. 部分失败丢参数：`windtermSomeCredentialsFailed` 带 `{count}` 占位，
 *      没有 vars 就会把 `{count}` 原样吐给用户。
 * 抽出来后可以直接单测，不用起 React。
 *
 * 返回 `{ key, type, vars } | null`：
 *   null            → 不需要任何提示（全部成功，不打扰）
 *   type            → 'warning'（失败或部分失败都只是提示，不阻断导入）
 *   vars            → 占位符替换表，null 表示无占位符
 */

/** messageKey 缺省或当前语言包里没有时的兜底文案（配置不可解密） */
export const credentialAlertFallbackKey = 'windtermCredentialUnsupported'

/** 部分失败时使用的 key：主进程在 decrypted>0 且有失败项时回的也是它 */
export const credentialPartialFailureKey = 'windtermSomeCredentialsFailed'

/**
 * @param {object} credResult 主进程 decryptCredentials 返回体
 * @param {(key:string)=>boolean} [hasKey] 语言包里是否存在该 key（缺省视为都存在）
 * @returns {{key:string,type:string,vars:object|null}|null}
 */
export function credentialAlertOf (credResult, hasKey = () => true) {
  if (!credResult || typeof credResult !== 'object' || Array.isArray(credResult)) {
    return null
  }
  // vault-locked 有独立的「解锁 / 不导入凭据继续」按钮区，这里不重复提示
  if (credResult.reason === 'vault-locked') {
    return null
  }
  const totals = credResult.totals && typeof credResult.totals === 'object'
    ? credResult.totals
    : {}
  const failed = typeof totals.failed === 'number' && totals.failed > 0
    ? totals.failed
    : 0

  // 全部成功：不弹任何提示（凭据状态在预览表里逐行可见）
  if (credResult.ok === true && failed === 0) {
    return null
  }

  if (credResult.ok === true) {
    // 部分成功：必须带上 {count}，否则用户看到的是字面量 {count}
    return { key: credentialPartialFailureKey, type: 'warning', vars: { count: String(failed) } }
  }

  const rawKey = typeof credResult.messageKey === 'string' ? credResult.messageKey : ''
  const key = rawKey && hasKey(rawKey) ? rawKey : credentialAlertFallbackKey
  return { key, type: 'warning', vars: null }
}
