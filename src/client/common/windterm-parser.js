/**
 * WindTerm JSON → DTO（纯函数）；只解析已实证字段，未知字段留给后续版本增量。
 *
 * 字段形态实测（本机 WindTerm 2.7.0 / Deepin 25）：
 *   user.sessions   条目是**扁平点号键**：session.uuid / session.label / session.protocol /
 *                   session.target / session.port / session.group / session.oneKey / session.icon，
 *                   SSH 子命名空间同形（ssh.verifyServerFingerprint / ssh.sftp）；
 *   quickbar.config 条目：quick.uuid / quick.label / quick.text / quick.group / quick.type；
 *   onekeys.config  条目：裸 uuid / auth（expect.* 在渲染层剥离）；
 *   user.config     application.fingerprint / application.masterPassword 也是扁平点号键。
 *
 * 早期合成样本用的是嵌套对象 `{ session: { uuid } }`，三种形态这里统一兼容，
 * 取值优先级「扁平点号键 → 嵌套对象 → 裸键」——扁平优先，因为它是 2.7 的真实落盘形态。
 */
function text (value) {
  return typeof value === 'string' ? value.trim() : ''
}

function hasOwn (obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}

function isRecord (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 取一个字段：扁平 `prefix.key` → 嵌套 `row[prefix][key]` → 裸 `row[key]`。
 * 用 hasOwn 而不是真值判定，才能区分「字段缺失」与「字段是空串」。
 */
function field (row, prefix, key) {
  const flatKey = prefix + '.' + key
  if (hasOwn(row, flatKey)) {
    return row[flatKey]
  }
  const nested = row[prefix]
  if (isRecord(nested) && hasOwn(nested, key)) {
    return nested[key]
  }
  return hasOwn(row, key) ? row[key] : undefined
}

/**
 * 收集子命名空间的全部字段（如 `ssh.*`）：嵌套对象先铺底，扁平键覆盖。
 * 只用于 mapper 读取 dto.ssh.sftp 这类可选子字段。
 */
function section (row, prefix) {
  const out = {}
  const nested = row[prefix]
  if (isRecord(nested)) {
    Object.assign(out, nested)
  }
  const head = prefix + '.'
  for (const key of Object.keys(row)) {
    if (key.startsWith(head)) {
      out[key.slice(head.length)] = row[key]
    }
  }
  return out
}

/** user.sessions[]：不支持的协议单独收集，不静默丢 */
export function parseSessions (root) {
  const rows = Array.isArray(root) ? root : []
  const sessions = []
  const skipped = []
  rows.forEach((row, index) => {
    if (!isRecord(row)) {
      skipped.push({ index, reason: 'bad-shape' })
      return
    }
    const uuid = text(field(row, 'session', 'uuid'))
    const label = text(field(row, 'session', 'label'))
    if (!uuid || !label) {
      skipped.push({ index, reason: 'missing-field' })
      return
    }
    const protocol = text(field(row, 'session', 'protocol')).toUpperCase()
    if (!['SSH', 'SHELL'].includes(protocol)) {
      skipped.push({ index, reason: 'unsupported-protocol', value: protocol })
      return
    }
    sessions.push({
      uuid,
      label,
      protocol,
      target: text(field(row, 'session', 'target')),
      port: Number(field(row, 'session', 'port')) || (protocol === 'SSH' ? 22 : 0),
      group: text(field(row, 'session', 'group')),
      icon: text(field(row, 'session', 'icon')),
      oneKey: text(field(row, 'session', 'oneKey')),
      ssh: section(row, 'ssh')
    })
  })
  return { sessions, skipped }
}

/** quickbar.config[]：只接受 Send Text；其他类型显式跳过 */
export function parseQuickCommands (root) {
  const rows = Array.isArray(root) ? root : []
  const quickCommands = []
  const skipped = []
  rows.forEach((row, index) => {
    if (!isRecord(row)) {
      skipped.push({ index, reason: 'bad-shape' })
      return
    }
    const type = text(field(row, 'quick', 'type')) || 'Send Text'
    if (type !== 'Send Text') {
      skipped.push({ index, reason: 'unsupported-type', value: type })
      return
    }
    const uuid = text(field(row, 'quick', 'uuid'))
    const label = text(field(row, 'quick', 'label'))
    const rawText = field(row, 'quick', 'text')
    if (!uuid || !label || typeof rawText !== 'string') {
      skipped.push({ index, reason: 'missing-field' })
      return
    }
    quickCommands.push({
      uuid,
      label,
      text: rawText,
      group: text(field(row, 'quick', 'group')),
      type
    })
  })
  return { quickCommands, skipped }
}

/**
 * 只从 onekeys.config 抽 uuid / auth：expect.*、name、type 在渲染层就剥离。
 * 主密码留空时调用方根本不应调用此函数。
 */
export function extractOneKeys (root) {
  const rows = Array.isArray(root) ? root : []
  return rows
    .filter(row => isRecord(row) && typeof row.uuid === 'string' && typeof row.auth === 'string')
    .map(row => ({ uuid: row.uuid, auth: row.auth }))
}

/** 只从 user.config 抽 fingerprint 原文（不做 base64 解码）。
 * 2.7 实际是扁平键 `application.fingerprint`；嵌套形态保留兼容。 */
export function extractFingerprint (root) {
  if (!isRecord(root)) {
    return ''
  }
  const flat = root['application.fingerprint']
  if (typeof flat === 'string') {
    return flat
  }
  const app = root.application
  if (isRecord(app) && typeof app.fingerprint === 'string') {
    return app.fingerprint
  }
  return typeof root.fingerprint === 'string' ? root.fingerprint : ''
}
