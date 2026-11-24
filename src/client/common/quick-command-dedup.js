/**
 * 快速命令去重（纯函数，SSOT）
 *
 * 两条快速命令是"同一条又点了一次" ⇔ 规范化 name 相同且完整命令步骤语义相同。
 * delay 是执行节奏，不参与判重；name 或步骤序列为空时放行。
 */
import { quickCommandSteps } from './quick-command-steps.js'

const SEP = String.fromCharCode(0)

export function normalizeQuickCommand (text) {
  return String(text || '').replace(/\s+/g, ' ').trim().toLowerCase()
}

function text (v) {
  return typeof v === 'string' ? v.trim() : ''
}

function keyRepeat (value) {
  const repeat = Math.floor(Number(value))
  return Number.isFinite(repeat) && repeat > 0 ? repeat : 1
}

function stepPayloadKey (step) {
  if (step.type === 'key') {
    return ['key', text(step.value), String(keyRepeat(step.repeat))].join(SEP)
  }
  if (step.type === 'wait') {
    return ['wait', text(step.value), String(step.timeout)].join(SEP)
  }
  if (step.type === 'prompt') {
    return ['prompt', text(step.value), String(step.hidden), String(step.enter)].join(SEP)
  }
  return [
    'command',
    normalizeQuickCommand(step.value),
    String(step.enter)
  ].join(SEP)
}

function commandSequenceKey (qm) {
  return quickCommandSteps(qm).map(stepPayloadKey).join(SEP)
}

/** 语义连接键；name 或命令序列为空 → 空串（判不了就放行） */
export function quickCommandConnKey (qm) {
  if (!qm || typeof qm !== 'object') {
    return ''
  }
  const name = normalizeQuickCommand(qm.name)
  const seq = commandSequenceKey(qm)
  if (!name || !seq) {
    return ''
  }
  return name + SEP + seq
}

/** 标题键（只比 name）；空 name 不参与去重 */
export function quickCommandTitleKey (qm) {
  if (!qm || typeof qm !== 'object') {
    return ''
  }
  return normalizeQuickCommand(qm.name)
}

/** 两条快速命令是不是同一条：同名且完整命令序列一致 */
export function isSameQuickCommand (a, b) {
  const conn = quickCommandConnKey(a)
  return !!conn && conn === quickCommandConnKey(b)
}

/** 存量里和它重复的那几条（排除自己） */
export function findDuplicateQuickCommands (item, list, selfId) {
  if (!quickCommandConnKey(item)) {
    return []
  }
  return (list || []).filter(q => {
    if (!q || (selfId !== undefined && String(q.id) === String(selfId))) {
      return false
    }
    return isSameQuickCommand(item, q)
  })
}

/** 存量重复聚堆；组内保持原列表顺序，默认保留第一条 */
export function groupDuplicateQuickCommands (list) {
  const buckets = new Map()
  for (const q of list || []) {
    const key = quickCommandConnKey(q)
    if (!key) {
      continue
    }
    const hit = buckets.get(key)
    if (hit) {
      hit.items.push(q)
    } else {
      buckets.set(key, { key, title: String(q.name || '').trim(), items: [q] })
    }
  }
  const groups = []
  for (const g of buckets.values()) {
    if (g.items.length > 1) {
      groups.push(g)
    }
  }
  groups.sort((a, b) => b.items.length - a.items.length || a.title.localeCompare(b.title))
  return groups
}

/** 清单入口徽标：多出来的条数，不是组数 */
export function countDuplicateQuickCommands (list) {
  return groupDuplicateQuickCommands(list).reduce((n, g) => n + g.items.length - 1, 0)
}

/** 给人看的简短描述：name + 首个步骤摘要 */
export function describeQuickCommand (qm) {
  if (!qm) {
    return ''
  }
  const name = String(qm.name || '').trim()
  const first = quickCommandSteps(qm)[0]
  let summary = ''
  if (first) {
    if (first.type === 'key') {
      summary = '[' + first.value + ']'
    } else if (first.type === 'wait') {
      summary = 'wait: ' + first.value
    } else if (first.type === 'prompt') {
      summary = 'prompt: ' + first.value
    } else {
      summary = first.value
    }
  }
  return name + (summary ? ' · ' + summary : '')
}

/** 通用导入去重：来源幂等键优先，缺失时用语义键 */
export function isImportedQuickCommand (item, source) {
  if (!item || !source) {
    return false
  }
  if (typeof source.isSameSource === 'function' && source.isSameSource(item)) {
    return true
  }
  return isSameQuickCommand(item, {
    name: source.name !== undefined ? source.name : source.label,
    commands: source.commands !== undefined
      ? source.commands
      : (source.text ? [{ command: source.text }] : [])
  })
}

/** 通用 JSON 导入：同时按 id 和语义剔除存量重复与批内重复，保留首次出现 */
export function pickNewQuickCommands (items, existing) {
  const fresh = []
  const skipped = []
  const ids = new Set(
    (existing || []).map(item => item && item.id).filter(id => id !== undefined && id !== null && id !== '').map(String)
  )
  const keys = new Set(
    (existing || []).map(quickCommandConnKey).filter(Boolean)
  )
  for (const item of items || []) {
    const id = item && item.id
    const key = quickCommandConnKey(item)
    const duplicateId = id !== undefined && id !== null && id !== '' && ids.has(String(id))
    if (duplicateId || (key && keys.has(key))) {
      skipped.push(item)
      continue
    }
    fresh.push(item)
    if (id !== undefined && id !== null && id !== '') {
      ids.add(String(id))
    }
    if (key) {
      keys.add(key)
    }
  }
  return { fresh, skipped }
}
