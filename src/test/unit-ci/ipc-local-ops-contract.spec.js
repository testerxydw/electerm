// P1-1：`ipc.js` 本地 IPC 操作外提的行为零变更契约。
//
// 背景：`src/app/lib/ipc.js` 相对上游基线 `6f0ec43c` 有 +338/-2，本地增量全在
// `asyncGlobals` / `documentDbGlobals` 两个分发对象里。分发键集合就是渲染层的
// 可调用面 —— 错一个不会报错，只会静默失效，所以不能靠"编译过"验收。
//
// 本 spec 不 require 产品模块：`ipc-local-ops.js` 顶层会 require mcp/client，
// 后者会 require glob-state（electron），node 单测进不去。全部按源码文本解析，
// 解析器是 `src/build/decouple/code-scan.js` 的共享纯函数，不是本 spec 的第二份实现。
//
// 基准：`src/build/decouple/ipc-ops-snapshot.json` 在外提之前从旧 ipc.js 落盘。

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const IPC = path.join(ROOT, 'src/app/lib/ipc.js')
const LOCAL = path.join(ROOT, 'src/app/lib/ipc-local-ops.js')
const SNAPSHOT = path.join(ROOT, 'src/build/decouple/ipc-ops-snapshot.json')

const { objectEntries, constValue } = require('../../build/decouple/code-scan.js')

const ipcSrc = fs.readFileSync(IPC, 'utf8')
const localSrc = fs.readFileSync(LOCAL, 'utf8')
const snapshot = JSON.parse(fs.readFileSync(SNAPSHOT, 'utf8'))

/** 归一化：去注释 + 折叠空白。只用于函数文本比对，不用于键名（键名逐字）。 */
function norm (src) {
  return String(src === null || src === undefined ? '' : src)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * 把简写属性（`{ createRecordFile }`）回填成它引用的源码文本。
 * 定义可能在 ipc.js（上游键）也可能在 ipc-local-ops.js（本地键），按来源查。
 */
function resolveValue (entry, src) {
  if (entry.value === entry.key && /^[\w$]+$/.test(entry.value)) {
    // 有顶层 const 定义就回填表达式；纯导入绑定没有定义，保留标识符。
    return constValue(src, entry.key) || entry.value
  }
  return entry.value
}

/** 按 spread 占位符展开成最终的 asyncGlobals 条目序列（保留位置与顺序）。 */
function finalAsyncEntries () {
  const groups = {}
  for (const name of ['vaultAndStorage', 'recording', 'mcp']) {
    groups[name] = objectEntries(localSrc, name).entries.map(e => ({
      key: e.key,
      value: resolveValue(e, localSrc)
    }))
  }
  return objectEntries(ipcSrc, 'asyncGlobals').entries.flatMap(entry => {
    if (entry.key) return [{ key: entry.key, value: resolveValue(entry, ipcSrc) }]
    const match = entry.value.match(/^\.\.\.localOps\.(\w+)$/)
    assert.ok(match, `未识别的 spread 占位符：${entry.value}`)
    assert.ok(groups[match[1]], `本地模块里没有分组 ${match[1]}`)
    return groups[match[1]]
  })
}

const asyncEntries = finalAsyncEntries()
const docEntries = objectEntries(localSrc, 'documentDbGlobals').entries
  .map(e => ({ key: e.key, value: resolveValue(e, localSrc) }))

// ---------------------------------------------------------------------------

describe('IPC 分发面契约：键名集合与快照逐字相等（含顺序）', () => {
  test('asyncGlobals：95 个键，顺序与外提前快照完全一致', () => {
    const expected = snapshot.asyncGlobals.keys
    const actual = asyncEntries.map(e => e.key)
    assert.equal(actual.length, expected.length,
      `键数变了：外提前 ${expected.length}，外提后 ${actual.length}`)
    assert.deepEqual(actual, expected,
      '键名或顺序漂移（渲染层可调用面变了，且不会报错只会静默失效）')
    assert.equal(new Set(actual).size, actual.length, '出现重复键')
  })

  test('documentDbGlobals：8 个键，顺序与外提前快照完全一致', () => {
    const expected = snapshot.documentDbGlobals.keys
    const actual = docEntries.map(e => e.key)
    assert.equal(actual.length, expected.length)
    assert.deepEqual(actual, expected, 'DB 文档 RPC 键名或顺序漂移')
    assert.equal(new Set(actual).size, actual.length, '出现重复键')
  })

  test('外提的 28 个 async 键全部来自本地模块，upstream 键一个没被搬错', () => {
    const localKeys = ['vaultAndStorage', 'recording', 'mcp']
      .flatMap(n => objectEntries(localSrc, n).keys)
    assert.equal(localKeys.length, 28)
    // 快照里恰好这 28 个键的实现原本就在本地增量里；其余 65 个应留在 ipc.js
    const spreadCount = objectEntries(ipcSrc, 'asyncGlobals').entries
      .filter(e => !e.key).length
    assert.equal(spreadCount, 3, 'ipc.js 必须有且只有三处 spread（顺序不能合并）')
    const remaining = objectEntries(ipcSrc, 'asyncGlobals').keys
    assert.equal(remaining.length, 67, '留在 ipc.js 的上游键应为 67 个（2026-12-19 上游 ff55b9f15 合并：709e80033 新增 focusWindow；2026-12-20 上游 00e223b9c 合并：e676665f2 新增 readClipboardPng）')
    for (const key of localKeys) {
      assert.ok(!remaining.includes(key), `${key} 不该在 ipc.js 与本地模块里各有一份`)
    }
  })
})

// ---------------------------------------------------------------------------

describe('IPC 函数文本核对：归一化后逐字比对，不写「语义显然等价」', () => {
  test('28 个本地 async 操作 + 8 个 documentDb 操作与快照逐字匹配', () => {
    const byKey = new Map(asyncEntries.map(e => [e.key, e.value]))
    for (const { key, value } of docEntries) {
      assert.ok(!byKey.has(key), `${key} 同时出现在 asyncGlobals 与 documentDbGlobals`)
      byKey.set(key, value)
    }
    const unmatched = []
    for (const [group, source] of [
      ['asyncGlobals', snapshot.asyncGlobals.functions],
      ['documentDbGlobals', snapshot.documentDbGlobals.functions]
    ]) {
      for (const [key, before] of Object.entries(source)) {
        const after = byKey.get(key)
        if (after === undefined) {
          unmatched.push(`${group}.${key}: 搬迁后找不到`)
          continue
        }
        if (norm(after) !== norm(before)) {
          unmatched.push(`${group}.${key}:\n    前 ${norm(before).slice(0, 160)}\n    后 ${norm(after).slice(0, 160)}`)
        }
      }
    }
    assert.deepEqual(unmatched, [],
      '以下函数文本与快照不一致（已去注释、折叠空白后仍不同）：\n  ' +
        unmatched.join('\n  '))
  })

  test('快照自身完整：93 + 8 个函数文本都非空', () => {
    for (const group of ['asyncGlobals', 'documentDbGlobals']) {
      for (const [key, value] of Object.entries(snapshot[group].functions)) {
        assert.ok(value && value.trim(), `快照里 ${group}.${key} 的函数文本为空`)
      }
    }
  })
})

// ---------------------------------------------------------------------------

describe('依赖注入：本地模块不得自己 require 共享单例', () => {
  test("不得 require('electron') / require('./glob-state') / require('./db')", () => {
    const forbidden = [
      ["require('electron')", /require\(\s*['"]electron['"]\s*\)/],
      ["require('./glob-state')", /require\(\s*['"]\.\/glob-state['"]\s*\)/],
      ["require('./db')", /require\(\s*['"]\.\/db['"]\s*\)/],
      ["require('./ipc')", /require\(\s*['"]\.\/ipc['"]\s*\)/]
    ]
    const hits = forbidden
      .filter(([, re]) => re.test(localSrc))
      .map(([name]) => name)
    assert.deepEqual(hits, [],
      '这些单例必须由 createLocalOps 的参数注入；本模块再 require 一次会出现第二份状态')
  })

  test('共享单例通过工厂参数进入：app / globalState / shell / log', () => {
    const match = localSrc.match(/function createLocalOps \(\{([^}]+)\}\)/)
    assert.ok(match, 'createLocalOps 必须用解构参数显式列出注入项')
    for (const name of ['app', 'globalState', 'shell', 'log']) {
      assert.ok(new RegExp(`\\b${name}\\b`).test(match[1]), `${name} 未通过工厂注入`)
    }
    const call = ipcSrc.match(/createLocalOps\(\{([^}]+)\}\)/)
    assert.ok(call, 'ipc.js 必须调用 createLocalOps 并注入依赖')
    for (const name of ['app', 'globalState', 'shell', 'log']) {
      assert.ok(new RegExp(`\\b${name}\\b`).test(call[1]), `ipc.js 未注入 ${name}`)
    }
  })
})

// ---------------------------------------------------------------------------

describe('白名单检查逻辑一个字不改', () => {
  test('isExportedIpcFunc 的定义与基线逐字一致', () => {
    const expected = [
      'function isExportedIpcFunc (obj, name) {',
      '  return Object.prototype.hasOwnProperty.call(obj, name) && typeof obj[name] === \'function\'',
      '}'
    ].join('\n')
    assert.ok(ipcSrc.includes(expected), '白名单判据被改写了（hasOwnProperty + typeof 双重校验）')
  })

  test('三条分发分支的检查调用逐字存在且顺序不变', () => {
    const lines = [
      'isExportedIpcFunc(ipcSyncFuncs, name)',
      'if (isExportedIpcFunc(asyncGlobals, name)) return asyncGlobals[name](...args)',
      'if (isExportedIpcFunc(documentDbGlobals, name)) {',
      'if (isExportedIpcFunc(documentGlobals, name)) return documentGlobals[name](documents, documentId, ...args)'
    ]
    let cursor = -1
    for (const line of lines) {
      const at = ipcSrc.indexOf(line, cursor + 1)
      assert.ok(at > cursor, `白名单检查缺失或顺序变了：${line}`)
      cursor = at
    }
  })

  test('documentDb 分支的授权判定仍在白名单检查之后', () => {
    const check = ipcSrc.indexOf('if (isExportedIpcFunc(documentDbGlobals, name)) {')
    const auth = ipcSrc.indexOf('if (!documents.isAuthorized(documentId) || documents.owner(documentId) !== event.sender) {')
    const call = ipcSrc.indexOf('return documentDbGlobals[name](documents, documentId, ...args)')
    assert.ok(check >= 0 && auth > check && call > auth,
      '顺序必须是：白名单检查 → 授权判定 → 调用，不能倒置或省略')
  })
})
