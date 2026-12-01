// A5 快速连接 URI 解析（设计 §3.2）
// mysql://user:pass@host:3306/db
// postgres://...  postgresql://...
// redis://:pass@host:6379/0   rediss 不解析：SCHEME_MAP 未收录该 scheme，TLS 走表单的 dbSsl 字段
// 密码含特殊字符须 percent-encoding；URI 解析错误一律显式报错，不产生半成品 tab

import { dbDefaultPortMap } from './db-constants'

const SCHEME_MAP = {
  mysql: { dbType: 'mysql' },
  postgres: { dbType: 'postgres' },
  postgresql: { dbType: 'postgres' },
  kingbase: { dbType: 'kingbase' },
  redis: { dbType: 'redis' }
}

// 不支持的已知协议：给出明确文案而非笼统 invalid
const REDISS = 'rediss'
// sqlite 是本地文件引擎：没有 host/port，URI 里没有它能表达的东西。
// 不给"unsupported scheme"这种把人推向"是不是我写错了"的文案，直接说去哪儿连
const SQLITE_SCHEMES = ['sqlite', 'sqlite3']

export function parseDbUri (uri) {
  const raw = String(uri || '').trim()
  if (!raw) {
    throw new Error('empty database uri')
  }
  const schemeGuess = raw.split('://')[0].toLowerCase()
  if (schemeGuess === REDISS) {
    throw new Error('rediss (redis over TLS) is not supported yet')
  }
  if (SQLITE_SCHEMES.indexOf(schemeGuess) !== -1) {
    throw new Error('sqlite opens a local file — pick it in the connection form instead of a uri')
  }
  let u
  try {
    u = new URL(raw)
  } catch (e) {
    throw new Error('invalid database uri')
  }
  const scheme = (u.protocol || '').replace(/:$/, '').toLowerCase()
  const hit = SCHEME_MAP[scheme]
  if (!hit) {
    throw new Error('unsupported scheme: ' + (scheme || '(none)'))
  }
  if (!u.hostname) {
    throw new Error('database uri missing host')
  }
  const base = {
    dbType: hit.dbType,
    dbHost: u.hostname,
    dbPort: u.port
      ? Number(u.port)
      : dbDefaultPortMap[hit.dbType],
    // URL 属性返回 percent-encoded 串，需 decode 还原特殊字符
    dbUser: safeDecode(u.username),
    dbPassword: safeDecode(u.password)
  }
  if (hit.dbType === 'redis') {
    // path 形如 /0 → dbIndex；缺省 0
    const idx = parseInt(u.pathname.replace(/^\//, ''), 10)
    return {
      ...base,
      dbIndex: Number.isInteger(idx) ? idx : 0
    }
  }
  return {
    ...base,
    dbName: safeDecode(u.pathname.replace(/^\//, ''))
  }
}

function safeDecode (s) {
  if (!s) {
    return ''
  }
  try {
    return decodeURIComponent(s)
  } catch (e) {
    return s
  }
}
