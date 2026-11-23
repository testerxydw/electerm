/**
 * WindTerm 配置文本读取与保守 JSON 解析（纯逻辑，不引 React / store）
 * 文件 API 由调用方注入（window.fs），单测可注入 spy 断言“留空主密码时不读凭据文件”。
 */
export const maxWindtermFileSize = 5 * 1024 * 1024

function hasReplacement (text) {
  return typeof text === 'string' && text.indexOf('\ufffd') >= 0
}

/**
 * 读取一个配置文件：UTF-8 优先，出现 U+FFFD 时用 TextDecoder('gb18030') 回退。
 * @returns {Promise<{ok:boolean,text:string,encoding:string,error:string}>}
 */
export async function readWindtermText (fsApi, filePath) {
  if (!fsApi || typeof fsApi.readFile !== 'function' || !filePath) {
    return { ok: false, text: '', encoding: '', error: 'no-file-api' }
  }
  try {
    const text = await fsApi.readFile(filePath)
    if (typeof text !== 'string') {
      return { ok: false, text: '', encoding: '', error: 'bad-encoding' }
    }
    if (!hasReplacement(text)) {
      return { ok: true, text, encoding: 'utf-8', error: '' }
    }
    if (typeof TextDecoder === 'undefined' || typeof fsApi.readFileAsBase64 !== 'function') {
      return { ok: true, text, encoding: 'utf-8', error: '' }
    }
    const base64 = await fsApi.readFileAsBase64(filePath)
    const bytes = Uint8Array.from(atob(base64), c => c.charCodeAt(0))
    const decoded = new TextDecoder('gb18030').decode(bytes)
    return {
      ok: true,
      text: decoded,
      encoding: hasReplacement(decoded) ? 'utf-8' : 'gb18030',
      error: ''
    }
  } catch (e) {
    return { ok: false, text: '', encoding: '', error: 'read-failed' }
  }
}

/** 只去掉字符串字面量之外的 // 与 /* *\/ 注释、尾逗号；不改字符串内容 */
export function stripJsonComments (text) {
  let out = ''
  let inString = false
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    const next = text[i + 1]
    if (lineComment) {
      if (ch === '\n' || ch === '\r') {
        lineComment = false
        out += ch
      }
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false
        i++
      }
      continue
    }
    if (inString) {
      out += ch
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
    } else if (ch === '/' && next === '/') {
      lineComment = true
      i++
    } else if (ch === '/' && next === '*') {
      blockComment = true
      i++
    } else {
      out += ch
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1')
}

/**
 * 严格 JSON 优先，失败后保守去注释再试。不做字段猜测。
 * @returns {{ok:boolean, value:any, error:string}}
 */
export function parseWindtermJson (text) {
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, value: null, error: 'empty' }
  }
  const bytes = typeof Buffer !== 'undefined' && typeof Buffer.byteLength === 'function'
    ? Buffer.byteLength(text, 'utf8')
    : text.length
  if (bytes > maxWindtermFileSize) {
    return { ok: false, value: null, error: 'too-large' }
  }
  try {
    return { ok: true, value: JSON.parse(text), error: '' }
  } catch (e) {
    try {
      return { ok: true, value: JSON.parse(stripJsonComments(text)), error: 'comments' }
    } catch (e2) {
      return { ok: false, value: null, error: 'bad-json' }
    }
  }
}

function isRecord (value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 身份键：扁平 `<prefix>.uuid` → 裸 `uuid` → 嵌套 `<prefix>.uuid`，且值必须是字符串 */
function hasIdentityKey (row, prefix) {
  if (!isRecord(row)) {
    return false
  }
  if (typeof row[prefix + '.uuid'] === 'string') {
    return true
  }
  if (typeof row.uuid === 'string') {
    return true
  }
  const nested = row[prefix]
  return isRecord(nested) && typeof nested.uuid === 'string'
}

/**
 * 结构级形状校验：顶层必须是数组，且至少有一行带身份键（uuid）——用来区分
 * 「这是 WindTerm 的配置文件」与「这是别的 JSON」。
 *
 * 语义变更（原为逐行强制 uuid/label/protocol/target 或 uuid/label/text 齐全）：
 * 逐行严格校验会把真实 WindTerm 2.7 配置整文件判非法。实测
 * `profiles/default.v10/terminal/quickbar.config` 共 56 行，其中 1 行是纯按钮
 * （只有 quick.uuid / quick.label / quick.type / quick.group / quick.icon，
 * 没有 quick.text）→ 旧实现返回 false，向导直接卡死在选目录这一步。
 * 所以单行缺字段不再让整文件失败，交由 parseSessions / parseQuickCommands
 * 按行记 `skipped`（见 windterm-parser.js 的 missing-field / unsupported-* 分支），
 * 坏一行只丢一行，用户可以继续导入其余数据。
 *
 * 字段形态兼容三种（2.7 实际落盘是第一种）：
 *   扁平点号键 `session.uuid` / `quick.text` —— WindTerm 2.7 真实形态；
 *   嵌套对象   `{ session: { uuid } }`        —— 早期合成样本；
 *   裸键       `{ uuid }`                     —— 理论上的最简形态。
 */
export function validateRootArray (value, kind) {
  if (!Array.isArray(value)) {
    return false
  }
  if (value.length === 0) {
    // 保持原行为（空数组返回 true）；「没有任何可导入数据」由调用方单独判并提示
    return true
  }
  const prefix = kind === 'sessions' ? 'session' : 'quick'
  return value.some(row => hasIdentityKey(row, prefix))
}
