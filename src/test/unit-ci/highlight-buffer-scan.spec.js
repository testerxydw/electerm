const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

// decoration 高亮 v2 的纯函数单测：不依赖 xterm / 浏览器 / window.store。
// 校验三件事：cell 列映射（宽字符/代理对）、isWrapped 逻辑行合并、
// 签名与色值规范化；顺带锁住 SSOT 的超长文本与渲染预算常量。
const loadBufferScan = () => import('../../client/common/keyword-buffer-scan.js')
const loadCompile = () => import('../../client/common/keyword-compile.js')
const loadLimits = () => import('../../client/common/keyword-limits.js')

describe('keyword-buffer-scan: cell 列映射与逻辑行合并（纯函数）', async () => {
  const { textToCells, readLogicalRow, logicalRowSignature } = await loadBufferScan()

  test('textToCells: CJK 占 2 列，代理对两码元同列', () => {
    let r = textToCells('a中国b')
    assert.deepEqual(r.colOf, [0, 1, 3, 5])
    assert.equal(r.totalCols, 6)

    // 🌍 = U+1F30D，UTF-16 两个码元共享同一 cell 列，整体占 2 列
    r = textToCells('x🌍y')
    assert.deepEqual(r.colOf, [0, 1, 1, 3])
    assert.equal(r.totalCols, 4)

    // 空串与纯 ASCII 不产生额外列
    assert.deepEqual(textToCells(''), { colOf: [], totalCols: 0 })
    assert.deepEqual(textToCells('abc').colOf, [0, 1, 2])
  })

  test('readLogicalRow: 合并后续 isWrapped 物理行，返回下一条逻辑行起点', () => {
    const lines = [
      { text: 'ERROR at 10.1.', isWrapped: false },
      { text: '2.3 tail', isWrapped: true },
      { text: 'next line', isWrapped: false }
    ]
    const first = readLogicalRow(lines, 0, lines.length)
    assert.deepEqual(first, { text: 'ERROR at 10.1.2.3 tail', endRow: 2 })

    const second = readLogicalRow(lines, first.endRow, lines.length)
    assert.deepEqual(second, { text: 'next line', endRow: 3 })

    // end 上界（不含）会截断 wrapped 合并，不会越过窗口扫到窗口外
    assert.deepEqual(readLogicalRow(lines, 0, 1), {
      text: 'ERROR at 10.1.',
      endRow: 1
    })
  })

  test('readLogicalRow: 字符串行视作未换行，函数行源与数组同语义', () => {
    const plain = ['abc', 'def']
    assert.deepEqual(readLogicalRow(plain, 0, plain.length), { text: 'abc', endRow: 1 })

    const at = (r) => plain[r]
    assert.deepEqual(readLogicalRow(at, 1, 2), { text: 'def', endRow: 2 })
  })

  test('readLogicalRow: 缺失行安全返回空文本并推进一行', () => {
    assert.deepEqual(readLogicalRow([], 0, 0), { text: '', endRow: 1 })
    assert.deepEqual(readLogicalRow([null, 'ok'], 0, 2), { text: '', endRow: 1 })
    // wrapped 行缺失时停止合并，末行按自身成一条逻辑行（isWrapped 只在合并时生效）
    assert.deepEqual(readLogicalRow([
      { text: 'head', isWrapped: false },
      null
    ], 0, 2), { text: 'head', endRow: 1 })
    assert.deepEqual(readLogicalRow([{ text: 'orphan', isWrapped: true }], 0, 1), {
      text: 'orphan',
      endRow: 1
    })
  })

  test('logicalRowSignature: 文本直传，同内容同签名、异内容异签名', () => {
    assert.equal(logicalRowSignature('ERROR 10.1.2.3'), 'ERROR 10.1.2.3')
    assert.equal(logicalRowSignature(''), '')
    assert.equal(logicalRowSignature('a'), logicalRowSignature('a'))
    assert.notEqual(logicalRowSignature('a'), logicalRowSignature('b'))
  })

  test('超长文本边界：纯函数不截断，长度闸由 SSOT maxLength 提供', async () => {
    const { HIGHLIGHT_LIMITS, resolveHighlightOptions } = await loadLimits()
    const long = 'x'.repeat(5000)
    assert.deepEqual(readLogicalRow([long], 0, 1), { text: long, endRow: 1 })
    assert.equal(textToCells(long).totalCols, 5000)
    assert.equal(HIGHLIGHT_LIMITS.maxHighlightLength, 4096)
    assert.equal(resolveHighlightOptions().maxLength, 4096, 'SSOT 裁决口径未变')
  })
})

describe('keyword-compile: 颜色规范化（纯函数）', async () => {
  const { normalizeHexColor, compileKeywords, clearKeywordCache } = await loadCompile()

  test('normalizeHexColor: 真彩色统一大写，命名色原样保留', () => {
    assert.equal(normalizeHexColor('#00ff00'), '#00FF00')
    assert.equal(normalizeHexColor('#a1B2c3'), '#A1B2C3')
    assert.equal(normalizeHexColor('red'), 'red')
    assert.equal(normalizeHexColor('chartreuse'), 'chartreuse')
    assert.equal(normalizeHexColor(undefined), undefined)
  })

  test('normalizeHexColor 不改动 compileKeywords 的输出', () => {
    clearKeywordCache()
    const entries = compileKeywords([{ keyword: 'ERROR', color: '#00ff00' }])
    assert.equal(entries[0].color, '#00ff00', '编译产物颜色保持原样')
    assert.equal(entries[0].colorCode, '\u001b[38;2;0;255;0m')
  })
})

describe('keyword-limits: decoration 渲染预算常量（不改裁决口径）', async () => {
  const { HIGHLIGHT_LIMITS, resolveHighlightOptions } = await loadLimits()

  test('五项渲染预算取值固定且冻结', () => {
    assert.ok(Object.isFrozen(HIGHLIGHT_LIMITS))
    assert.equal(HIGHLIGHT_LIMITS.decoViewPadding, 8)
    assert.equal(HIGHLIGHT_LIMITS.decoTailRows, 16)
    assert.equal(HIGHLIGHT_LIMITS.decoPerRowCap, 64)
    assert.equal(HIGHLIGHT_LIMITS.decoFlushBudget, 256)
    assert.equal(HIGHLIGHT_LIMITS.decoMaxEntries, 300)
    // 既有口径不变
    assert.equal(HIGHLIGHT_LIMITS.coverageThreshold, 0.6)
    assert.equal(HIGHLIGHT_LIMITS.maxMatchesPerSegment, 512)
  })

  test('resolveHighlightOptions 透出预算，且允许测试覆盖', () => {
    const opts = resolveHighlightOptions()
    assert.equal(opts.decoViewPadding, 8)
    assert.equal(opts.decoPerRowCap, 64)
    assert.equal(opts.decoFlushBudget, 256)
    const overridden = resolveHighlightOptions({ decoFlushBudget: 4, decoMaxEntries: 7 })
    assert.equal(overridden.decoFlushBudget, 4)
    assert.equal(overridden.decoMaxEntries, 7)
  })
})
