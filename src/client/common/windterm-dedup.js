/**
 * WindTerm 导入幂等键（纯函数）
 * 来源标记 importedFrom='windterm' + windtermUuid 不被用户编辑时，重复导入不堆副本。
 */
export const windtermSource = 'windterm'

export function normalizeQuickCommand (text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase()
}

export function hasWindtermUuid (item, uuid) {
  return !!item && item.importedFrom === windtermSource && !!uuid && item.windtermUuid === uuid
}

export function isImportedQuickCommand (item, dto) {
  if (!item || !dto) {
    return false
  }
  if (hasWindtermUuid(item, dto.uuid)) {
    return true
  }
  if (item.importedFrom) {
    return false
  }
  const first = Array.isArray(item.commands) && item.commands.length
    ? normalizeQuickCommand(item.commands[0].command)
    : ''
  // 无来源标记的历史项：name+command 两者都一致才算同一条，
  // 只比命令会把“同名不同用途”和“同命令不同名字”都误挡住。
  const sameName = normalizeQuickCommand(item.name) === normalizeQuickCommand(dto.label)
  return !!first && sameName && first === normalizeQuickCommand(dto.text)
}
