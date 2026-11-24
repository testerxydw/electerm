/**
 * WindTerm 导入幂等键（纯函数）
 * 来源标记 importedFrom='windterm' + windtermUuid 不被用户编辑时，重复导入不堆副本。
 *
 * 语义判重委托给 quick-command-dedup.js（SSOT），本模块只提供 windterm 专属的
 * 幂等判定回调（hasWindtermUuid）。依赖方向单向：windterm-dedup → quick-command-dedup。
 */
import {
  isImportedQuickCommand as isImportedBySemantics,
  normalizeQuickCommand
} from './quick-command-dedup.js'

export const windtermSource = 'windterm'
export { normalizeQuickCommand }

export function hasWindtermUuid (item, uuid) {
  return !!item && item.importedFrom === windtermSource && !!uuid && item.windtermUuid === uuid
}

// 既可接 WindTerm DTO，也可接已映射的快速命令；后者使用真实 enter 语义。
export function isImportedQuickCommand (item, source) {
  const uuid = source && (source.uuid || source.windtermUuid)
  if (hasWindtermUuid(item, uuid)) {
    return true
  }
  // 用户改名或改过内容的 WindTerm 项仍是独立项，不按语义误挡。
  if (item && item.importedFrom) {
    return false
  }
  return isImportedBySemantics(item, {
    name: source && source.name,
    label: source && source.label,
    commands: source && source.commands,
    text: source && source.text
  })
}
