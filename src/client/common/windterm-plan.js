/**
 * ImportPlan 构建：映射 → 判重 → 凭据三态注入（纯函数，不碰 store）
 * 下划线前缀是 UI 元数据，落库前由 store/windterm-import.js 剥离。
 */
import { findDuplicateBookmarks } from './bookmark-dedup.js'
import { hasWindtermUuid, isImportedQuickCommand } from './windterm-dedup.js'
import { mapSessionToBookmark, buildGroups, mapQuickCommand } from './windterm-mapper.js'
import {
  applyCredentialToBookmark,
  credentialStateFor,
  finalizeCredentialTotals
} from './windterm-credential-map.js'

export const windtermItemStatus = Object.freeze({
  add: 'add',
  skip: 'skip'
})

/**
 * @param {object} options { sessions, quickCommands, store, credentialMap, passwordSupplied, blocked }
 * @returns {{bookmarks:Array,groups:Array,quickCommands:Array,skipped:Array,totals:object}}
 */
export function buildWindtermPlan (options = {}) {
  const sessions = Array.isArray(options.sessions) ? options.sessions : []
  const quickDtos = Array.isArray(options.quickCommands) ? options.quickCommands : []
  const store = options.store || {}
  const existingBookmarks = Array.isArray(store.bookmarks) ? store.bookmarks : []
  const existingQuickCommands = Array.isArray(store.quickCommands) ? store.quickCommands : []
  const credentialMap = options.credentialMap || Object.create(null)
  const passwordSupplied = options.passwordSupplied === true
  const makeId = options.makeId
  const skipped = []
  const bookmarks = []

  sessions.forEach((dto) => {
    const mapped = mapSessionToBookmark(dto, { makeId })
    // P0-1：映射之后、判重之前完成凭据注入（legacy → password/authType，
    // sealed → _vault 封套）。判重仍拿注入前的映射身份比，否则 session.user
    // 覆盖 username 后，“同主机同账号”的存量书签会被误判成两条。
    const withCredential = applyCredentialToBookmark(
      mapped,
      dto.oneKey,
      credentialMap,
      { passwordSupplied }
    )
    const duplicate = existingBookmarks.find(item => hasWindtermUuid(item, dto.uuid)) ||
      findDuplicateBookmarks(mapped, existingBookmarks)[0]
    if (duplicate) {
      // 跳过项不进 plan.bookmarks，上面的凭据拷贝随本次迭代结束被丢弃
      skipped.push({ kind: 'bookmark', uuid: dto.uuid, reason: 'duplicate' })
      return
    }
    const state = credentialStateFor(dto.oneKey, credentialMap, { passwordSupplied })
    const bookmark = {
      ...withCredential,
      _credentialState: state,
      _noteKey: state === 'unavailable' && credentialMap[dto.oneKey]
        ? credentialMap[dto.oneKey].reason
        : (credentialMap[dto.oneKey] && credentialMap[dto.oneKey].noteKey) || 'windtermCredentialManualFill'
    }
    bookmarks.push({
      ...bookmark,
      _checked: true,
      _status: windtermItemStatus.add,
      _reason: ''
    })
  })

  const groups = buildGroups(sessions, bookmarks, { makeId })

  const quickCommands = []
  const consideredQuickCommands = [...existingQuickCommands]
  quickDtos.forEach(dto => {
    const qm = mapQuickCommand(dto, { makeId })
    const duplicate = consideredQuickCommands.find(item => isImportedQuickCommand(item, qm))
    if (duplicate) {
      skipped.push({ kind: 'quickCommand', uuid: dto.uuid, reason: 'duplicate' })
      return
    }
    quickCommands.push({
      ...qm,
      _checked: true,
      _status: windtermItemStatus.add,
      _reason: ''
    })
    consideredQuickCommands.push(qm)
  })

  return {
    bookmarks,
    groups,
    quickCommands,
    skipped,
    totals: finalizeCredentialTotals(options.totals, credentialMap, sessions, {
      blocked: options.blocked || 0,
      passwordSupplied
    })
  }
}

// 只剥 UI 元数据；`_vault` 是 Vault 封套业务字段（vault-secrets.js:36），必须落库
const planUiFields = new Set([
  '_checked',
  '_status',
  '_reason',
  '_credentialState',
  '_noteKey'
])

/** 去掉 UI 元数据，保留 `_vault` 等业务字段 */
export function pickPlanItem (item) {
  if (!item || typeof item !== 'object') {
    return item
  }
  return Object.fromEntries(
    Object.entries(item).filter(([key]) => !planUiFields.has(key))
  )
}
