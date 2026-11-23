/**
 * WindTerm 凭据结果 → 书签/预览的渲染层映射（纯函数，零 React、零 store）
 *
 * 这一层**不做任何密码学运算**，也不读取配置文件：主进程已经返回
 * `DecryptCredentialsResult`，这里只负责
 *   1. 按 uuid 建索引（session.oneKey 只作关联键，不落库）；
 *   2. 给预览提供三态（imported / manual / unavailable）；
 *   3. 把 username / authType / password 或 _vault 封套合并到书签；
 *   4. 按“实际被引用的书签”回填 totals（主进程只见 onekeys，不见 sessions）。
 *
 * 安全口径：任何函数都不打印、不序列化凭据；`password` 只用于最终写 store 的书签对象，
 * 预览状态里只有 state/noteKey/reason。
 */

export const credentialStates = Object.freeze({
  imported: 'imported',
  manual: 'manual',
  unavailable: 'unavailable'
})

function isObject (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function oneKeyOf (session) {
  if (!isObject(session)) {
    return ''
  }
  const inner = isObject(session.session) ? session.session : session
  return typeof inner.oneKey === 'string' ? inner.oneKey : ''
}

/**
 * 建 uuid → 凭据条目索引。入参不修改；sealed 模式只有 vault，legacy 模式只有 password，
 * 二者互斥由主进程保证，这里只透传不重算。
 * @param {object} result DecryptCredentialsResult
 * @returns {object} key 为 uuid 的普通对象（无原型键污染）
 */
export function buildCredentialMap (result) {
  const map = Object.create(null)
  const items = result && Array.isArray(result.items) ? result.items : []
  for (const item of items) {
    if (!isObject(item) || typeof item.uuid !== 'string') {
      continue
    }
    const entry = {
      uuid: item.uuid,
      ok: item.ok === true,
      state: item.ok === true
        ? (item.vault || item.password ? credentialStates.imported : credentialStates.manual)
        : credentialStates.unavailable,
      passwordEnabled: item.passwordEnabled === true,
      noteKey: typeof item.noteKey === 'string' ? item.noteKey : ''
    }
    if (typeof item.username === 'string') {
      entry.username = item.username
    }
    if (typeof item.authType === 'string') {
      entry.authType = item.authType
    }
    if (isObject(item.vault)) {
      entry.vault = { v: item.vault.v, data: item.vault.data }
    }
    if (typeof item.password === 'string') {
      entry.password = item.password
    }
    if (typeof item.reason === 'string') {
      entry.reason = item.reason
    }
    map[item.uuid] = entry
  }
  return map
}

/**
 * 预览三态。主密码留空（passwordSupplied=false）时一律 manual，等价原 P0。
 * @returns {'imported'|'manual'|'unavailable'}
 */
export function credentialStateFor (uuid, credentialMap, options = {}) {
  if (!options.passwordSupplied || !uuid) {
    return credentialStates.manual
  }
  const entry = credentialMap && credentialMap[uuid]
  if (!entry) {
    return credentialStates.manual
  }
  return entry.state
}

/**
 * 把凭据写入一条书签。显式 session.user 覆盖 target@host 推测值；
 * 失败/禁用/无关联项时不写 password / _vault / authType，返回原对象的浅拷贝。
 */
export function applyCredentialToBookmark (bookmark, uuid, credentialMap, options = {}) {
  const next = isObject(bookmark) ? { ...bookmark } : {}
  if (!options.passwordSupplied || !uuid) {
    return next
  }
  const entry = credentialMap && credentialMap[uuid]
  if (!entry || !entry.ok) {
    return next
  }
  if (entry.username) {
    next.username = entry.username
  }
  if (entry.authType) {
    next.authType = entry.authType
  }
  if (entry.vault) {
    next._vault = { v: entry.vault.v, data: entry.vault.data }
    delete next.password
  } else if (entry.password) {
    next.password = entry.password
    delete next._vault
  }
  return next
}

/**
 * 结果页计数：主进程 totals 的 referenced/mapped/manualFill 是占位 0，
 * 这里按“书签是否真的引用该 oneKey”重算，并拆出封存/既有方式两个子计数。
 */
export function finalizeCredentialTotals (totals, credentialMap, sessions, options = {}) {
  const base = totals && typeof totals === 'object' ? totals : {}
  const map = credentialMap || Object.create(null)
  const rows = Array.isArray(sessions) ? sessions : []
  let referenced = 0
  let mapped = 0
  let manualFill = 0
  let sealedCount = 0
  let legacyCount = 0
  const supplied = options.passwordSupplied !== false
  for (const session of rows) {
    const uuid = oneKeyOf(session)
    const entry = uuid && supplied ? map[uuid] : null
    if (!entry) {
      // 留空主密码 / 无 oneKey / 找不到对应项都算“需手工补填”
      manualFill++
      continue
    }
    referenced++
    if (entry.state === credentialStates.imported) {
      mapped++
      if (entry.vault) {
        sealedCount++
      } else {
        legacyCount++
      }
    } else {
      // 禁用 / 解密失败同样要用户手工补填（失败数另计 failed）
      manualFill++
    }
  }
  return {
    ...base,
    referenced,
    mapped,
    manualFill,
    sealedCount,
    legacyCount,
    failed: Number(base.failed) || 0,
    blocked: Number(options.blocked) || 0
  }
}
