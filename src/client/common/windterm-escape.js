/**
 * WindTerm QuickBar 发送文本的转义序列解码（纯函数）
 * 官方表：\0 \a \b \t \n \v \f \r \\ \nnn \xHH \uHHHH \cx \mx
 * 只用于 quick.text；普通路径/URL 不经过这里，避免误伤反斜杠。
 */
const simple = Object.freeze({
  0: '\u0000',
  a: '\u0007',
  b: '\b',
  t: '\t',
  n: '\n',
  v: '\v',
  f: '\f',
  r: '\r',
  '\\': '\\'
})

function isHex (ch) {
  return !!ch && /[0-9a-fA-F]/.test(ch)
}

function isOctal (ch) {
  return !!ch && /[0-7]/.test(ch)
}

function hexValue (digits) {
  return parseInt(digits, 16)
}

/** 控制字符：\cX → X 的 ASCII 码 & 0x1f */
function ctrlValue (ch) {
  if (!ch) {
    return ''
  }
  return String.fromCharCode(ch.toUpperCase().charCodeAt(0) & 0x1f)
}

export function decodeWindtermEscapes (text) {
  if (typeof text !== 'string' || text.indexOf('\\') < 0) {
    return typeof text === 'string' ? text : ''
  }
  let out = ''
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch !== '\\' || i + 1 >= text.length) {
      out += ch
      continue
    }
    const mark = text[i + 1]
    if (Object.prototype.hasOwnProperty.call(simple, mark)) {
      out += simple[mark]
      i++
    } else if (isOctal(mark) && isOctal(text[i + 2]) && isOctal(text[i + 3])) {
      out += String.fromCharCode(parseInt(text.substr(i + 1, 3), 8))
      i += 3
    } else if (mark === 'x' && isHex(text[i + 2]) && isHex(text[i + 3])) {
      out += String.fromCharCode(hexValue(text.substr(i + 2, 2)))
      i += 3
    } else if (mark === 'u' && isHex(text[i + 2]) && isHex(text[i + 3]) &&
      isHex(text[i + 4]) && isHex(text[i + 5])) {
      out += String.fromCharCode(hexValue(text.substr(i + 2, 4)))
      i += 5
    } else if (mark === 'c' && i + 2 < text.length) {
      out += ctrlValue(text[i + 2])
      i += 2
    } else if (mark === 'm' && i + 2 < text.length) {
      out += text[i + 2]
      i += 2
    } else {
      // 不认识的转义原样保留，绝不吞字符
      out += ch
    }
  }
  return out
}

/**
 * 末尾真实 \r（可能重复）与 \n 都属于 WindTerm 的“发完回车”语义。
 * 导入默认 enter:false（只填入、不执行），因此必须把尾部换行全部剥掉——
 * 只剥一个 \r 时，真实样本里的 `\r\r` 或解码出的尾部 `\n` 会残留，
 * 贴进终端仍会被当作回车执行，违背“不自动执行”的承诺。
 */
export function stripTrailingCarriageReturn (text) {
  return typeof text === 'string' ? text.replace(/[\r\n]+$/, '') : text
}
