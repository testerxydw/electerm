/**
 * 源码静态扫描工具：把「注释 / 字符串 / 模板串 / 正则」抹掉后再做结构判断。
 *
 * 为什么单独一个模块：`decouple-guard --mounts` 需要它判断哨兵块是否落在顶层，
 * `db-isolation-contract.spec.js` 与 `db-sql-ai-wiring.spec.js` 也需要它按括号
 * 取函数体。三处各写一份就等于三份真相 —— 有一份修好、另两份继续错，是最难查的
 * 那种漂移。所以这里只放纯函数，零 I/O、零 git、零产品依赖。
 *
 * 全部函数都要求：**下标基于原文**（掩码用等长空白，换行保留），
 * 这样调用方既能拿掩码文本数结构，又能用同一套下标从原文里切字符串。
 */

// `//` `/* */` 注释、'…' "…" 引号串、`…` 模板串、/…/ 正则里的括号都不算代码括号。
// 前一个非空白字符落在这些「期待一个操作数」的位置上时，`/` 才可能是正则起始；
// 否则是除号（`a / b`），不能当正则去吃掉后面的代码。
const REGEX_LEAD_RE = /[(,=:[!&|?{};+\-*%~^<>]$/

// ANSI 颜色码之类的控制字符在源码里不出现，这里只为把 ESC 写成合规形态
// （正则字面量里写控制字符会被 no-control-regex 拦）。
const ESC = String.fromCharCode(27)

/**
 * 把注释与字符串/模板串/正则字面量换成等长空白（换行保留），下标全部不变。
 * 逐字符从左到右扫，天然解决「注释里的反引号」「字符串里的 //」这类先后纠缠。
 * @param {string} src 源文本
 * @returns {string} 与 src 等长的「只有代码」文本
 */
function maskLiterals (src) {
  const text = String(src === null || src === undefined ? '' : src)
  const out = text.split('')
  const n = text.length
  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) {
      if (out[k] !== '\n') out[k] = ' '
    }
  }
  let i = 0
  while (i < n) {
    const c = text[i]
    const next = text[i + 1]
    if (c === '/' && next === '/') {
      let j = i
      while (j < n && text[j] !== '\n') j++
      blank(i, j)
      i = j
      continue
    }
    if (c === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2)
      const j = end < 0 ? n : end + 2
      blank(i, j)
      i = j
      continue
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1
      while (j < n) {
        if (text[j] === '\\') {
          j += 2
          continue
        }
        if (text[j] === c) {
          j++
          break
        }
        j++
      }
      blank(i, j)
      i = j
      continue
    }
    if (c === '/') {
      let k = i - 1
      while (k >= 0 && /\s/.test(text[k])) k--
      const lead = k < 0 ? '' : text[k]
      if (lead === '' || REGEX_LEAD_RE.test(lead)) {
        let j = i + 1
        let inClass = false
        while (j < n) {
          if (text[j] === '\\') {
            j += 2
            continue
          }
          if (text[j] === '[') inClass = true
          else if (text[j] === ']') inClass = false
          else if (text[j] === '/' && !inClass) {
            j++
            break
          } else if (text[j] === '\n') break
          j++
        }
        blank(i, j)
        i = j
        continue
      }
    }
    i++
  }
  return out.join('')
}

/**
 * 从 `openIndex` 处的 `{` 起找配对的 `}`，返回它的下标；配对不到返回 -1。
 *
 * 调用方必须自己把 -1 变成明确的错误 —— 让它一路传下去会造成
 * `slice(start, -1)` 静默返回空串，然后把「切片失败」报成「产品缺功能」。
 * @param {string} src 源文本
 * @param {number} openIndex `{` 的下标
 * @returns {number} 配对 `}` 的下标；找不到为 -1
 */
function balancedBlockEnd (src, openIndex) {
  const clean = maskLiterals(src)
  if (clean[openIndex] !== '{') return -1
  let depth = 0
  for (let i = openIndex; i < clean.length; i++) {
    if (clean[i] === '{') depth++
    else if (clean[i] === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

/**
 * `index` 处的花括号净深度（`{` 加一、`}` 减一，在掩码文本上数到 index 之前）。
 *
 * 用来判定一个语句是不是在**顶层**：顶层语句的深度必然是 0；被推进
 * `if (...) { }` / 函数体 / 对象字面量里的挂载点，深度就 > 0。比正则扫
 * `if (` 可靠得多 —— 它不依赖具体的包裹形态。
 * @param {string} src 源文本
 * @param {number} index 待判定的位置
 * @returns {number} 净深度（>= 0）
 */
function braceDepthAt (src, index) {
  const clean = maskLiterals(src)
  const end = Math.min(index, clean.length)
  let depth = 0
  for (let i = 0; i < end; i++) {
    if (clean[i] === '{') depth++
    else if (clean[i] === '}') depth--
  }
  return depth
}

/**
 * 解析一段文本里的 import 绑定名。
 *
 * - 默认导入 → `'default'`
 * - 命名导入 → `as` 之前的**导出名**（`import { a as b }` 记 `a`，因为
 *   requiredSymbols 描述的是"模块必须提供什么"，不是调用方的局部名）
 * - 命名空间导入 → `'*'`
 * @param {string} clause `from` 与 `import` 之间的那一段
 * @returns {string[]} 绑定名
 */
function parseBindingNames (clause) {
  const names = []
  let rest = String(clause || '').trim()
  const braces = rest.match(/\{([\s\S]*)\}/)
  if (braces) {
    for (const raw of braces[1].split(',')) {
      const item = raw.replace(/\/\/[^\n]*/g, '').trim()
      if (!item) continue
      const parts = item.split(/\s+as\s+/)
      names.push(parts[0].trim())
    }
    rest = rest.replace(/\{[\s\S]*\}/, '').replace(/,/g, ' ').trim()
  }
  const ns = rest.match(/\*\s*as\s+[\w$]+/)
  if (ns) names.push('*')
  rest = rest.replace(/\*\s*as\s+[\w$]+/, '').trim()
  if (rest && /^[\w$]+$/.test(rest)) names.push('default')
  return names
}

/**
 * 从一段文本里提取出向依赖：静态 import、动态 `import(...)`、以及 re-export。
 *
 * re-export（`export { x } from 'm'` / `export * from 'm'`）必须算进来：
 * 它同样是「本文件依赖 m」的硬事实，只是在语法上长得像导出。漏掉它的后果很具体 ——
 * `db-constants.js` 里唯一的出向依赖正是 `export { dbFileTypes } from './db-file.js'`，
 * 只认 import 的扫描器会把它判成「零依赖」，方向锁形同虚设。
 * @param {string} text 源文本
 * @returns {{spec: string, symbols: string[], form: string, index: number}[]}
 */
function importsIn (text) {
  const src = String(text === null || text === undefined ? '' : text)
  const out = []
  const fromRe = /import\s+([\s\S]{0,600}?)\s+from\s+'([^']+)'/g
  let m
  while ((m = fromRe.exec(src)) !== null) {
    out.push({
      spec: m[2],
      symbols: parseBindingNames(m[1]),
      form: 'static',
      index: m.index
    })
  }
  const lazyRe = /import\s*\(\s*'([^']+)'\s*\)/g
  while ((m = lazyRe.exec(src)) !== null) {
    out.push({ spec: m[1], symbols: ['default'], form: 'lazy', index: m.index })
  }
  const reExportRe = /export\s+(\*(?:\s+as\s+[\w$]+)?|\{[\s\S]{0,600}?\})\s+from\s+'([^']+)'/g
  while ((m = reExportRe.exec(src)) !== null) {
    const clause = m[1].trim()
    out.push({
      spec: m[2],
      symbols: clause.startsWith('*') ? ['*'] : parseBindingNames(clause),
      form: 're-export',
      index: m.index
    })
  }
  return out.sort((a, b) => a.index - b.index)
}

/**
 * 有向图里的强连通分量（Tarjan，迭代实现）。
 *
 * 用来做「DB 域内部无环」判定：环意味着两个模块互为上层，谁都不能被单独
 * 提出来，也意味着任何一个改动都可能触发另一侧的重新求值 —— 是解耦要消灭的
 * 形态。返回分量本身（不是具体路径）就够定位，环的入口候选就是分量成员。
 *
 * 用迭代而不是递归：`src/client` 的相对依赖链在深分页/巨型组件上会超过
 * node 默认调用栈，递归版在处理真实仓库时容易 RangeError。
 * @param {Map<string, string[]>} edges 邻接表；缺失的邻居按无出边处理
 * @returns {string[][]} 强连通分量（size > 1，或 size === 1 且自环），按字典序
 */
function stronglyConnectedGroups (edges) {
  const nodes = [...edges.keys()].sort()
  const index = new Map()
  const low = new Map()
  const onStack = new Set()
  const stack = []
  const groups = []
  let counter = 0

  for (const root of nodes) {
    if (index.has(root)) continue
    // 栈帧：{ node, edges, cursor }
    const frames = [{ node: root, edges: edges.get(root) || [], cursor: 0 }]
    index.set(root, counter)
    low.set(root, counter)
    counter++
    stack.push(root)
    onStack.add(root)

    while (frames.length) {
      const frame = frames[frames.length - 1]
      if (frame.cursor < frame.edges.length) {
        const next = frame.edges[frame.cursor]
        frame.cursor++
        // 只走图里存在的节点：跨域/第三方依赖不构成候选环
        if (!edges.has(next)) continue
        if (!index.has(next)) {
          index.set(next, counter)
          low.set(next, counter)
          counter++
          stack.push(next)
          onStack.add(next)
          frames.push({ node: next, edges: edges.get(next) || [], cursor: 0 })
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node), index.get(next)))
        }
        continue
      }
      frames.pop()
      if (frames.length) {
        const parent = frames[frames.length - 1].node
        low.set(parent, Math.min(low.get(parent), low.get(frame.node)))
      }
      if (low.get(frame.node) === index.get(frame.node)) {
        const group = []
        while (stack.length) {
          const popped = stack.pop()
          onStack.delete(popped)
          group.push(popped)
          if (popped === frame.node) break
        }
        const selfLoop = group.length === 1 &&
          (edges.get(group[0]) || []).includes(group[0])
        if (group.length > 1 || selfLoop) {
          group.sort()
          groups.push(group)
        }
      }
    }
  }
  return groups.sort((a, b) => a[0].localeCompare(b[0]))
}

module.exports = {
  ESC,
  maskLiterals,
  balancedBlockEnd,
  braceDepthAt,
  parseBindingNames,
  importsIn,
  stronglyConnectedGroups
}
