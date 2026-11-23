/**
 * WindTerm DTO → electerm Bookmark / BookmarkGroup / QuickCommand（纯函数）
 * 字段取舍以 windterm-import-design.md §4 为准；凭据由 credential-map 单独注入。
 */
import uid from './uid.js'
import { decodeWindtermEscapes, stripTrailingCarriageReturn } from './windterm-escape.js'
import { windtermSource } from './windterm-dedup.js'

const defaultColor = '#0088cc'
const defaultGroup = 'WindTerm · 未分组'

function text (value) {
  return typeof value === 'string' ? value.trim() : ''
}

function groupName (name) {
  return text(name) ? 'WindTerm · ' + text(name) : defaultGroup
}

export function mapSessionToBookmark (dto, options = {}) {
  const makeId = options.makeId || uid
  const host = text(dto.target)
  const parts = host.indexOf('@') > 0 ? host.split('@') : []
  const guessedUser = parts.length > 1 ? parts[0] : ''
  const realHost = parts.length > 1 ? parts.slice(1).join('@') : host
  const bookmark = {
    id: makeId(),
    title: text(dto.label) || realHost || 'WindTerm',
    type: dto.protocol === 'SHELL' ? 'local' : 'ssh',
    host: dto.protocol === 'SHELL' ? '' : realHost,
    startDirectoryLocal: dto.protocol === 'SHELL' ? realHost : undefined,
    port: dto.protocol === 'SSH' ? (Number(dto.port) || 22) : undefined,
    color: defaultColor,
    importedFrom: windtermSource,
    windtermUuid: dto.uuid
  }
  if (guessedUser) {
    bookmark.username = guessedUser
  }
  if (dto.ssh && dto.ssh.sftp === false) {
    bookmark.enableSftp = false
  }
  return Object.fromEntries(Object.entries(bookmark).filter(([, v]) => v !== undefined))
}

export function buildGroups (dtos, bookmarks, options = {}) {
  const makeId = options.makeId || uid
  const byTitle = new Map()
  // 按 windtermUuid 回查分组，不能拿 sessions 下标去配 bookmarks：
  // 判重跳过的 session 会让两边下标错位，把书签挂进别人的分组。
  const byUuid = new Map()
  dtos.forEach(dto => {
    if (dto && dto.uuid) {
      byUuid.set(dto.uuid, dto)
    }
  })
  for (const bookmark of bookmarks) {
    const dto = byUuid.get(bookmark.windtermUuid)
    const title = groupName(dto && dto.group)
    if (!byTitle.has(title)) {
      byTitle.set(title, {
        id: makeId(),
        title,
        bookmarkIds: [],
        bookmarkGroupIds: [],
        importedFrom: windtermSource
      })
    }
    byTitle.get(title).bookmarkIds.push(bookmark.id)
  }
  return [...byTitle.values()]
}

export function mapQuickCommand (dto, options = {}) {
  const makeId = options.makeId || uid
  const command = stripTrailingCarriageReturn(decodeWindtermEscapes(dto.text))
  const qm = {
    id: makeId(),
    name: text(dto.label) || 'WindTerm',
    commands: [{
      type: 'command',
      command,
      enter: false,
      delay: 100
    }],
    inputOnly: false,
    shortcut: '',
    clickCount: 0,
    importedFrom: windtermSource,
    windtermUuid: dto.uuid
  }
  if (text(dto.group)) {
    qm.labels = [text(dto.group)]
  }
  return qm
}
