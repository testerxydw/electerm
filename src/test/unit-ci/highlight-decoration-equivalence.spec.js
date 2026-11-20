const { describe, test } = require('node:test')
const assert = require('node:assert/strict')

// 终端关键字高亮「双轨等价」契约：
//   方案 A（流式改写，KeywordHighlighterAddon）：highlightChunk 在 term.write
//     包装层把命中染成 SGR 字节写回流；
//   方案 B（渲染期装饰，DecorationHighlightAddon / keyword-buffer-scan）：
//     对 xterm buffer 已解析行（纯文本）扫出命中，注册 decoration。
// 两条路线共用 keyword-compile / keyword-scan 的裁决 SSOT，本契约锁定：
// 对同一份无 SGR 语料，A 产出的着色 span（plain 坐标还原）与 B 产出的命中
// 集合必须逐项相等（start/end/colorCode/text），即「改写流」与「渲染期装饰」
// 用户可见的染色范围完全一致 —— decoration 迁移不改变高亮结果。
const loadAddon = async () => {
  const mod = await import('../../client/components/terminal/highlight-addon.js')
  return {
    ...mod,
    KeywordHighlighterAddon: class extends mod.KeywordHighlighterAddon {
      constructor (keywords, opts = {}) {
        super(keywords, { coverageGate: false, ...opts })
      }
    }
  }
}
const loadPresets = () => import('../../client/common/keyword-presets.js')
const loadGroups = () => import('../../client/common/keyword-groups.js')
const loadCompile = () => import('../../client/common/keyword-compile.js')
const loadScanMod = () => import('../../client/common/keyword-scan.js')
const loadBufferScan = () => import('../../client/common/keyword-buffer-scan.js')
const loadDecoAddon = () => import('../../client/components/terminal/decoration-highlight-addon.js')

// 与 highlight-equivalence.spec.js 同一批代表性语料（单行，无换行无 SGR）
const corpus = [
  'drwxr-xr-x 2 root root 4096 Oct  9 08:57 nginx.service',
  'Oct  9 08:57:36 host systemd[1]: nginx.service: Failed with result exit-code',
  'a1b2c3d4e5f6   web-0     Up 3 hours          0.0.0.0:8080->80/tcp',
  'tcp   LISTEN 0  4096  0.0.0.0:22   0.0.0.0:*   sshd',
  'ERROR 1146 (42S02): Table users does not exist',
  'root:x:0:0:root:/root:/bin/bash',
  '"GET /api/x HTTP/1.1" 500 1234 request_time=0.012',
  'nginx-7d9f8c6b5-x2k4p   0/1   CrashLoopBackOff   12 (30s ago)   5m',
  'sudo: permission denied for root@10.1.2.3',
  '2026-10-09T08:00:00Z request_time=0.012 upstream_response_time=0.008 status=404',
  'pid=1234  port 443  port 8080  cpu0  ata3  nvme0n1p2  550e8400-e29b-41d4-a716-446655440000',
  'the quick brown fox jumps over the lazy dog',
  'M  src/a.js\nA  src/b.js\n?? src/c.js'
]

// 宽字符语料：验证 cell 列宽换算（CJK/全角/假名占 2 列）下两路线仍等价
const cjkCorpus = [
  '错误: 无法连接到主机 10.1.2.3 端口 443',
  '2026-11-20T10:00:00 警告 磁盘使用率已达 98%',
  'パスワード認証に失敗しました root@10.1.2.3',
  '全角ＩＤ：ＡＢＣ－１２３ 正常終了'
]

// 从流式输出里还原着色 span → plain 坐标命中。
// 语料不含 SGR，输出中的 SGR 皆来自命中染色（colorCode + text + reset）。
function extractHits (out) {
  const hits = []
  // colorCode 可能是多段 SGR（如 256 色 \x1b[38;5;254m），允分号
  const re = /\u001b\[([0-9;]*)m([\s\S]*?)\u001b\[0m/g
  let m
  let plainIdx = 0
  let lastEnd = 0
  while ((m = re.exec(out)) !== null) {
    plainIdx += out.slice(lastEnd, m.index).length
    lastEnd = re.lastIndex
    hits.push({
      start: plainIdx,
      end: plainIdx + m[2].length,
      text: m[2],
      colorCode: '\u001b[' + m[1] + 'm'
    })
    plainIdx += m[2].length
  }
  return hits
}

async function buildAddon (rules, addonLoader) {
  const { KeywordHighlighterAddon } = await addonLoader()
  return new KeywordHighlighterAddon(rules)
}

describe('decoration track is hit-equivalent to the streaming track', () => {
  test('preset rule sets produce the same hit set on both tracks', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const { keywordPresets } = await loadPresets()
    const { activeKeywords } = await loadGroups()
    const { clearKeywordCache } = await loadCompile()
    clearKeywordCache()
    const rules = activeKeywords(keywordPresets.reduce((acc, p) => acc.concat(p.keywords), []))
    const addon = new KeywordHighlighterAddon(rules)
    const { buildScan } = await loadScanMod()
    const { scanLogicalLine } = await loadBufferScan()
    const scan = buildScan(addon.compiledPatterns)
    for (const line of corpus) {
      const aHits = extractHits(addon.highlightChunk(line))
      const bHits = scanLogicalLine(line, addon.compiledPatterns, scan, {
        maxHits: addon.maxMatchesPerSegment,
        coverageGate: false
      }).map(h => ({
        start: h.startUtf16,
        end: h.endUtf16,
        text: h.text,
        colorCode: h.colorCode
      }))
      assert.deepEqual(aHits, bHits, `语料: ${line}`)
    }
  })

  test('wide-character lines stay equivalent in utf16 coordinates', async () => {
    const { KeywordHighlighterAddon } = await loadAddon()
    const { keywordPresets } = await loadPresets()
    const { activeKeywords } = await loadGroups()
    const { clearKeywordCache } = await loadCompile()
    clearKeywordCache()
    const rules = activeKeywords(keywordPresets.reduce((acc, p) => acc.concat(p.keywords), []))
    const addon = new KeywordHighlighterAddon(rules)
    const { buildScan } = await loadScanMod()
    const { scanLogicalLine } = await loadBufferScan()
    const scan = buildScan(addon.compiledPatterns)
    for (const line of cjkCorpus) {
      const aHits = extractHits(addon.highlightChunk(line))
      const bHits = scanLogicalLine(line, addon.compiledPatterns, scan, {
        maxHits: addon.maxMatchesPerSegment,
        coverageGate: false
      }).map(h => ({
        start: h.startUtf16,
        end: h.endUtf16,
        text: h.text,
        colorCode: h.colorCode
      }))
      assert.deepEqual(aHits, bHits, `语料: ${line}`)
    }
  })

  test('textToCells maps utf16 indices to xterm cell columns', async () => {
    const { textToCells } = await loadBufferScan()
    // ASCII 1:1
    let r = textToCells('ab cd')
    assert.deepEqual(r.colOf, [0, 1, 2, 3, 4])
    assert.equal(r.totalCols, 5)
    // CJK 宽 2（BMP 单码元）：'ab中国cd' → a0 b1 中2 国4 c6 d7
    r = textToCells('ab中国cd')
    assert.deepEqual(r.colOf, [0, 1, 2, 4, 6, 7])
    assert.equal(r.totalCols, 8)
    // emoji（U+1F30D 在常用段）宽 2，代理对两码元同列
    r = textToCells('a🌍b')
    assert.deepEqual(r.colOf, [0, 1, 1, 3])
    assert.equal(r.totalCols, 4)
    // 假名宽 2（BMP 单码元）
    r = textToCells('パス')
    assert.deepEqual(r.colOf, [0, 2])
    assert.equal(r.totalCols, 4)
    // 全角数字宽 2（BMP 单码元）
    r = textToCells('Ａ１')
    assert.deepEqual(r.colOf, [0, 2])
    assert.equal(r.totalCols, 4)
  })
})

// DecorationHighlightAddon 行为契约（mock xterm 形状）
describe('DecorationHighlightAddon registers decorations on parsed rows', () => {
  const mkLine = (text, isWrapped = false) => ({
    isWrapped,
    translateToString: () => text
  })

  const mkTerm = (lines, cursorY = 0) => {
    const state = { decos: [], parsedFns: [], disposedAll: false }
    const term = {
      buffer: {
        active: {
          length: lines.length,
          cursorY,
          getLine: y => lines[y] || null
        }
      },
      registerMarker: (offset) => {
        const marker = { offset, disposed: false, dispose () { this.disposed = true } }
        state.markers = state.markers || []
        state.markers.push(marker)
        return marker
      },
      registerDecoration: (opts) => {
        const deco = { opts, disposed: false, dispose () { this.disposed = true } }
        state.decos.push(deco)
        return deco
      },
      onWriteParsed: (fn) => {
        state.parsedFns.push(fn)
        return { dispose () {} }
      },
      write () {}
    }
    return { term, state }
  }

  const RULES = [
    { name: 'err', keyword: 'ERROR', color: 'red' },
    { name: 'ip', keyword: '10\\.1\\.2\\.3', color: '#00ff00' }
  ]

  test('activate does not wrap term.write (stream stays untouched)', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const { term } = mkTerm([mkLine('ERROR at 10.1.2.3')])
    const originalWrite = term.write
    const addon = new DecorationHighlightAddon(RULES)
    addon.activate(term)
    assert.equal(term.write, originalWrite, '不包装 write：字节流只进解析器一次')
    addon.dispose()
  })

  test('onWriteParsed registers one decoration per hit with cell coords', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const { term, state } = mkTerm([mkLine('ERROR at 10.1.2.3')], 0)
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    assert.equal(state.parsedFns.length, 1)
    state.parsedFns[0]() // 模拟 xterm 解析完成
    // 'ERROR'（col 0, 宽 5, 主题命名色 red）+ '10.1.2.3'（col 9, 宽 8, 真彩色）
    assert.equal(state.decos.length, 2)
    const [decoErr, decoIp] = state.decos.map(d => d.opts)
    assert.equal(decoErr.x, 0)
    assert.equal(decoErr.width, 5)
    assert.equal(decoErr.foregroundColor, '#cd3131', '命名色经 themeConfig 取真值')
    assert.equal(decoErr.layer, 'top')
    assert.equal(decoIp.x, 9)
    assert.equal(decoIp.width, 8)
    assert.equal(decoIp.foregroundColor, '#00ff00', '真彩色直接使用')
    // 同行命中共享一个 marker：offset = row - cursorY = 0
    assert.deepEqual(state.markers.map(m => m.offset), [0])
    addon.dispose()
    assert.equal(state.decos.every(d => d.disposed), true, 'dispose 清装饰')
    assert.equal(state.markers.every(m => m.disposed), true, 'dispose 清 marker')
  })

  test('wrapped physical lines merge into one logical row before scanning', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    // 原文 'ERROR at 10.1.2.3 tail' 折在第 14 列：'ERROR at 10.1.' + '2.3 tail'
    const { term, state } = mkTerm([
      mkLine('ERROR at 10.1.'),
      mkLine('2.3 tail', true) // isWrapped
    ], 1)
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    // ERROR 命中在逻辑行首；10.1.2.3 跨折行仍按合并文本命中，锚在逻辑行首 row 0
    assert.equal(state.decos.length, 2)
    const ip = state.decos.map(d => d.opts).find(o => o.width === 8)
    assert.ok(ip, '跨折行 IP 命中')
    assert.equal(ip.x, 9, 'IP 在逻辑行的 cell 列（"ERROR at " 之后）')
    assert.deepEqual(state.markers.map(m => m.offset), [0 - 1], '共享一个 marker, 相对光标行 1 锚 row 0')
    addon.dispose()
  })

  test('update() rebuilds decorations after keyword change', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const { term, state } = mkTerm([mkLine('ERROR at 10.1.2.3')], 0)
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    assert.equal(state.decos.length, 2)
    addon.update([{ name: 'only-err', keyword: 'ERROR', color: 'red' }])
    const alive = state.decos.filter(d => !d.disposed)
    assert.equal(alive.length, 1, '换规则后旧装饰已清, 只保留新命中')
    assert.equal(alive[0].opts.x, 0)
    assert.equal(alive[0].opts.width, 5)
    addon.dispose()
  })

  test('rows already decorated are not re-registered on repeated parses', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const { term, state } = mkTerm([mkLine('ERROR at 10.1.2.3')], 0)
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    state.parsedFns[0]() // 同一批行再次 parsed（例如追加 write 未增行）
    assert.equal(state.decos.length, 2, '键控去重，不重复注册')
    addon.dispose()
  })
})
