const { describe, test, beforeEach, afterEach } = require('node:test')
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
//
// v2 调度改造后的契约口径（T04）：
//   - onWriteParsed / onScroll 只置脏标记，真正 _flush 在下一帧；本文件用假 rAF
//     显式 pump 一帧，不再假设「回调返回即注册完」。
//   - mock registerMarker 按 xterm 语义 line = baseY + cursorY + offset 计算，
//     addon 侧 offset = row - (baseY + cursorY)；旧口径 row - cursorY 会错锚。
const loadAddon = async () => {
  const mod = await import('../../client/components/terminal/highlight-addon-local.js')
  return {
    ...mod,
    KeywordHighlighterAddon: class extends mod.KeywordHighlighterAddon {
      constructor (keywords, opts = {}) {
        super(keywords, { coverageGate: false, ...opts })
      }
    }
  }
}
const loadPresets = () => import('../../client/common/keyword-presets-local.js')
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
// 语料不含 SGR，输出中的 SGR 皆来自命中染色（colorCode + text + 恢复序列）。
// 恢复序列：默认实现是 ES[0m；A7 保真修复后是 ES[39m（本语料应用没设前景色，
// 所以不会有「重放应用 fg」的形态，两种都接受）。
function extractHits (out) {
  const hits = []
  // 逐字符扫描：SGR 可能是「色码」也可能是「恢复序列」，相邻命中之间没有恢复序列
  // （下一个色码直接覆盖），所以不能用「色码 … 恢复」的惰性正则。
  // eslint-disable-next-line no-control-regex
  const sgr = /\u001b\[([0-9;]*)m/y
  let i = 0
  let plainIdx = 0
  let cur = null
  while (i < out.length) {
    sgr.lastIndex = i
    const m = sgr.exec(out)
    if (m) {
      const params = m[1]
      if (params === '0' || params === '39') {
        if (cur) {
          hits.push(cur)
          cur = null
        }
      } else {
        // 相邻命中：上一段到此结束；应用自带的 SGR 不在本语料里（语料无 SGR）
        if (cur) hits.push(cur)
        cur = { start: plainIdx, end: plainIdx, text: '', colorCode: m[0] }
      }
      i = sgr.lastIndex
      continue
    }
    if (cur) {
      cur.text += out[i]
      cur.end++
    }
    plainIdx++
    i++
  }
  if (cur) hits.push(cur)
  return hits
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

// 假 rAF：把 addon 的 _schedule 回调收进队列，pump() 才真正跑一帧。
// 每次 Flush 内部若预算耗尽会再排一帧，pump 每次只消费当前批次（新排的留到下次）。
function installFakeRaf () {
  const queue = new Map()
  let seq = 0
  let rafCalls = 0
  const prevRaf = globalThis.requestAnimationFrame
  const prevCancel = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = fn => {
    const id = ++seq
    queue.set(id, fn)
    rafCalls++
    return id
  }
  globalThis.cancelAnimationFrame = id => { queue.delete(id) }
  return {
    pump () {
      const batch = Array.from(queue.values())
      queue.clear()
      for (const fn of batch) fn()
      return batch.length
    },
    pending: () => queue.size,
    rafCalls: () => rafCalls,
    restore () {
      if (prevRaf === undefined) delete globalThis.requestAnimationFrame
      else globalThis.requestAnimationFrame = prevRaf
      if (prevCancel === undefined) delete globalThis.cancelAnimationFrame
      else globalThis.cancelAnimationFrame = prevCancel
    }
  }
}

// DecorationHighlightAddon 行为契约（mock xterm 形状）
describe('DecorationHighlightAddon registers decorations on parsed rows', () => {
  let raf
  beforeEach(() => { raf = installFakeRaf() })
  afterEach(() => { raf.restore() })

  const mkLine = (text, isWrapped = false) => ({
    isWrapped,
    translateToString: () => text
  })

  // opts: { cursorY, baseY, viewportY, rows, length }；
  // registerMarker 严格按 xterm 语义 line = baseY + cursorY + offset 建锚，
  // 这样 v2 的 offset = row - (baseY + cursorY) 去重/淘汰索引才自洽。
  const mkTerm = (lines, opts = {}) => {
    const cursorY = opts.cursorY || 0
    const baseY = opts.baseY || 0
    const viewportY = opts.viewportY || 0
    const rows = opts.rows || 24
    const state = { decos: [], parsedFns: [], scrollFns: [] }
    const active = {
      type: 'normal',
      length: Number.isFinite(opts.length) ? opts.length : lines.length,
      baseY,
      cursorY,
      viewportY,
      getLine: y => lines[y] || null
    }
    const term = {
      rows,
      buffer: { active },
      registerMarker: (offset) => {
        const marker = {
          offset,
          line: baseY + cursorY + offset,
          disposed: false,
          dispose () { this.disposed = true }
        }
        state.markers = state.markers || []
        state.markers.push(marker)
        return marker
      },
      registerDecoration: (decoOpts) => {
        const deco = { opts: decoOpts, disposed: false, dispose () { this.disposed = true } }
        state.decos.push(deco)
        return deco
      },
      onWriteParsed: (fn) => {
        state.parsedFns.push(fn)
        return {
          dispose () {
            const i = state.parsedFns.indexOf(fn)
            if (i >= 0) state.parsedFns.splice(i, 1)
          }
        }
      },
      onScroll: (fn) => {
        state.scrollFns.push(fn)
        return {
          dispose () {
            const i = state.scrollFns.indexOf(fn)
            if (i >= 0) state.scrollFns.splice(i, 1)
          }
        }
      },
      write () {}
    }
    return { term, state, active }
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
    state.parsedFns[0]() // 置脏标记；真注册要等下一帧
    assert.equal(state.decos.length, 0, '回调同步阶段尚未注册（rAF 合帧）')
    raf.pump()
    // 'ERROR'（col 0, 宽 5, 主题命名色 red）+ '10.1.2.3'（col 9, 宽 8, 真彩色）
    assert.equal(state.decos.length, 2)
    const [decoErr, decoIp] = state.decos.map(d => d.opts)
    assert.equal(decoErr.x, 0)
    assert.equal(decoErr.width, 5)
    assert.equal(decoErr.foregroundColor, '#cd3131', '命名色经 themeConfig 取真值')
    assert.equal(decoErr.layer, 'top')
    assert.equal(decoIp.x, 9)
    assert.equal(decoIp.width, 8)
    assert.equal(decoIp.foregroundColor, '#00FF00', '真彩色经 normalizeHexColor 规范成 #RRGGBB')
    // 同行命中共享一个 marker：offset = row - (baseY + cursorY) = 0 - 0 = 0
    assert.deepEqual(state.markers.map(m => m.offset), [0])
    assert.deepEqual(state.markers.map(m => m.line), [0])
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
    ], { cursorY: 1 })
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    // ERROR 命中在逻辑行首；10.1.2.3 跨折行仍按合并文本命中，锚在逻辑行首 row 0
    assert.equal(state.decos.length, 2)
    const ip = state.decos.map(d => d.opts).find(o => o.width === 8)
    assert.ok(ip, '跨折行 IP 命中')
    assert.equal(ip.x, 9, 'IP 在逻辑行的 cell 列（"ERROR at " 之后）')
    // offset = row - (baseY + cursorY) = 0 - (0 + 1) = -1
    assert.deepEqual(state.markers.map(m => m.offset), [-1], '共享一个 marker，相对光标行 1 锚 row 0')
    assert.deepEqual(state.markers.map(m => m.line), [0])
    addon.dispose()
  })

  test('update() rebuilds decorations after keyword change', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const { term, state } = mkTerm([mkLine('ERROR at 10.1.2.3')], 0)
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    assert.equal(state.decos.length, 2)
    addon.update([{ name: 'only-err', keyword: 'ERROR', color: 'red' }])
    raf.pump() // update() 内部也走 _schedule()，仍需 pump 一帧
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
    raf.pump()
    state.parsedFns[0]() // 同一批行再次 parsed（例如追加 write 未增行）
    raf.pump()
    assert.equal(state.decos.length, 2, '键控去重，不重复注册')
    addon.dispose()
  })

  // ==== v2 三个新增语义锁（§9.2）====

  test('marker offset includes baseY (baseY=37,cursorY=2,row=30 -> -9)', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    // 42 行缓冲；用户上滚到 baseY=37，关键字在绝对行 30（窗口 [23,42) 内）。
    const lines = Array.from({ length: 42 }, () => mkLine(''))
    lines[30] = mkLine('ERROR here')
    const { term, state } = mkTerm(lines, { baseY: 37, cursorY: 2, viewportY: 37 })
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    assert.equal(state.decos.length, 1, '窗口内关键字行被注册')
    // 旧口径 offset = row - cursorY = 28；新口径必须 = 30 - (37+2) = -9
    assert.deepEqual(state.markers.map(m => m.offset), [-9], 'offset 含 baseY')
    assert.deepEqual(state.markers.map(m => m.line), [30], 'marker 锚到绝对行 30')
    assert.equal(state.decos[0].opts.marker.line, 30, 'decoration 共享该 marker')
    // 上滚事件也应能触发扫描（订阅存在，真渲染时在滚动后补扫）
    assert.equal(state.scrollFns.length, 1, 'onScroll 已订阅')
    addon.dispose()
  })

  test('constant buffer.length with rotated new content still registers', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const lines = Array.from({ length: 10 }, (_, i) => mkLine(i === 5 ? 'nothing to see' : `line ${i}`))
    const { term, state, active } = mkTerm(lines, { cursorY: 5, viewportY: 0 })
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    assert.equal(state.decos.length, 0, '第一轮无关键字')
    const lenBefore = active.length
    // scrollback 写满：长度不变，只是行内容滚动出新关键字（N1 的停摆场景）
    lines[5] = mkLine('ERROR in rotated row')
    state.parsedFns[0]()
    raf.pump()
    assert.equal(active.length, lenBefore, 'buffer.length 恒定（环缓冲已写满）')
    assert.equal(state.decos.length, 1, '长度没变但新行内容仍被扫描注册')
    addon.dispose()
  })

  test('same-signature re-flush reuses marker with zero new registerDecoration', async () => {
    const { DecorationHighlightAddon } = await loadDecoAddon()
    const { term, state } = mkTerm([mkLine('ERROR at 10.1.2.3')], 0)
    const addon = new DecorationHighlightAddon(RULES, { getThemeColor: () => ({ red: '#cd3131' }) })
    addon.activate(term)
    state.parsedFns[0]()
    raf.pump()
    assert.equal(state.decos.length, 2)
    const marker = [...addon.entries.keys()][0]
    const gen1 = addon.generation
    // 内容未变，再连续 flush 两次
    for (let i = 0; i < 2; i++) {
      state.parsedFns[0]()
      raf.pump()
    }
    assert.equal(state.decos.length, 2, '零新增 registerDecoration')
    assert.equal([...addon.entries.keys()][0], marker, 'marker 对象复用')
    assert.ok(addon.generation > gen1, '确实又跑了两帧 flush')
    addon.dispose()
  })
})
