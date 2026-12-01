// text file attachment support for AI chat
// only text files are supported: content is read and inlined
// into the prompt, images/binaries are rejected
// 显式带 .js：node 的 ESM loader 不补扩展名，图片附件那层的单测要能直接 import 这里
import uid from '../../common/uid.js'

const imageTypes = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif'
}

export function attachmentImageType (file) {
  if (file.type.startsWith('image/')) return file.type
  const extension = /\.([a-z]+)$/i.exec(file.name)?.[1].toLowerCase()
  return Object.hasOwn(imageTypes, extension) ? imageTypes[extension] : ''
}

export const MAX_IMAGE_TOTAL_SIZE = 5 * 1024 * 1024
export const MAX_ATTACHMENT_FILE_SIZE = 50 * 1024
export const MAX_ATTACHMENT_TOTAL_SIZE = 100 * 1024

const BINARY_SNIFF_LEN = 8 * 1024
const decoder = new TextDecoder('utf-8')

// binary check: null byte anywhere, or too many control chars
function looksLikeText (buf) {
  const len = Math.min(buf.byteLength, BINARY_SNIFF_LEN)
  if (!len) {
    return false
  }
  const arr = new Uint8Array(buf, 0, len)
  let control = 0
  for (const b of arr) {
    if (b === 0) {
      return false
    }
    if (b < 9 || (b > 13 && b < 32)) {
      control++
    }
  }
  return control / len <= 0.1
}

// trailing U+FFFD means a multi-byte char got cut at the size boundary
function stripTrailingBadChars (str) {
  let end = str.length
  while (end > 0 && str[end - 1] === '\uFFFD') {
    end--
  }
  return str.slice(0, end)
}

export async function readAttachment (file, imageType) {
  if (imageType) {
    if (!Object.values(imageTypes).includes(imageType)) {
      throw new Error('Supported image formats are PNG, JPEG, WebP and GIF.')
    }
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = () => resolve(reader.result)
      reader.onerror = () => reject(reader.error)
      reader.readAsDataURL(file.slice(0, file.size, imageType))
    })
    return { dataUrl }
  }
  const buf = await file.slice(0, MAX_ATTACHMENT_FILE_SIZE).arrayBuffer()
  if (!looksLikeText(buf)) {
    throw new Error('Choose a text file or a PNG, JPEG, WebP or GIF image.')
  }
  const truncated = file.size > MAX_ATTACHMENT_FILE_SIZE
  let content = stripTrailingBadChars(decoder.decode(buf))
  if (truncated) {
    content += '\n...[truncated]'
  }
  const attachment = {
    id: uid(),
    name: file.name,
    size: file.size,
    truncated,
    content
  }
  attachment.fingerprint = attachmentFingerprint(attachment)
  return { attachment }
}

export function validateAttachmentTotal (list, extraSize = 0) {
  const total = list.reduce((s, a) => s + a.size, 0) + extraSize
  return total <= MAX_ATTACHMENT_TOTAL_SIZE
}

// 文本附件入口（ai-chat.jsx 使用）：二进制文件走 notTextFile 提示，
// 而不是让 readAttachment 抛异常。内部结构复用 readAttachment 返回的 attachment。
export async function readTextAttachment (file) {
  try {
    const { attachment } = await readAttachment(file)
    return { attachment }
  } catch (error) {
    return { error: 'notTextFile' }
  }
}

// FNV-1a over the content. Cheap, and good enough to tell "same file added
// twice" from "second screenshot that happens to have the same name and size".
// 图片附件也用同一个哈希（ai-image-attachments.js），两份实现迟早会漂
export function fnv1a (str) {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = (h + (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 11)) >>> 0
  }
  return h.toString(16)
}

// 去重身份。以前只看 name + size，而截图文件名几乎都是 image.png，
// 两张同样大小（同分辨率屏幕连拍）的截图会被误判成"同一个附件"而丢掉第二张。
export function attachmentFingerprint (attachment) {
  const name = String((attachment && attachment.name) || '')
  const size = Number((attachment && attachment.size) || 0)
  const content = String((attachment && attachment.content) || '')
  return name + ':' + size + ':' + fnv1a(content)
}

export function isDuplicateAttachment (list, attachment) {
  const fp = attachmentFingerprint(attachment)
  return (list || []).some(a => a.fingerprint === fp)
}

export function formatSize (n) {
  if (n < 1024) {
    return n + ' B'
  }
  if (n < 1024 * 1024) {
    return (n / 1024).toFixed(1) + ' KB'
  }
  return (n / 1024 / 1024).toFixed(1) + ' MB'
}

export function buildAttachmentsBlock (attachments) {
  if (!attachments || !attachments.length) {
    return ''
  }
  // 文件内容里的 `</file` 会被模型当成块结尾，随后的文字就成了"块外指令"。
  // 转义闭合标记里的斜杠后，块边界只由这里生成的那一个闭合标签决定。
  // 文件名同样要转义：它落在属性引号内，也能提前闭合块。
  const escapeClose = s => String(s).replace(/<\/file[\s>]/gi, m => '<\\/' + m.slice(2))
  // 图片附件（dataUrl）走多模态通道，不进 <file> 文本块
  return attachments.filter(a => !a.dataUrl).map(a => {
    const name = escapeClose(a.name).replace(/"/g, "'")
    const attr = a.truncated ? ' truncated="true"' : ''
    return `<file name="${name}"${attr}>\n${escapeClose(a.content)}\n</file>`
  }).join('\n\n')
}
