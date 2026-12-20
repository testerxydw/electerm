const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const ROOT = path.join(__dirname, '../../..')
const DB_DIR = path.join(ROOT, 'src/client/components/database')
const FOOTER = path.join(ROOT, 'src/client/components/footer/footer-entry-local.jsx')
const HIGHLIGHT = path.join(DB_DIR, 'db-highlight.jsx')
const DB_SESSION = path.join(DB_DIR, 'db-session.jsx')
// N11a：纯常量/纯函数搬到了 common/db-session-const.js，声明级断言跟过去
const DB_SESSION_CONST = path.join(ROOT, 'src/client/common/db-session-const.js')
// N11a 簇 C：pageSizeOf 的 clamp 已迁到 use-db-view.js（已接线）。
const USE_DB_VIEW = path.join(DB_DIR, 'use-db-view.js')
// N11a：DbGridTable 已迁出为独立组件，虚拟化开关随之迁走
const DB_GRID_TABLE = path.join(DB_DIR, 'db-grid-table.jsx')

// 性能/资源消耗守护单测（配套 doc/已完成/分析-性能热点与优化总案-2026-10-21.md）：
// 1) 算法预算：值预览高亮在大文本 × 多规则下的耗时上限（防病态回退）
// 2) 源码契约：已落地的性能修复锁死——每渲染重算/重建与 deepCopy getter 不得回归
const loadHighlightValue = async () => {
  const src = fs.readFileSync(HIGHLIGHT, 'utf8')
  const m = src.match(/export function highlightValue \([\s\S]*?\n\}/)
  assert.ok(m, 'highlightValue definition not found')
  let body = m[0].replace(/^export /, '')
  // 源码含 JSX：定向替换（失配 → '<' 留在源里 → vm 语法错误 → 响亮失败，防漂移）
  const jsx = body.match(/<span[\s\S]*?<\/span>/)
  assert.ok(jsx, 'span JSX block not found (implementation drifted?)')
  body = body.replace(
    jsx[0],
    "React.createElement('span', " +
    "{ key: h.start, className: 'db-kw', style: (themeConfig && themeConfig[h.color] ? { color: themeConfig[h.color] } : undefined) }, " +
    'text.slice(h.start, h.end))'
  )
  // V2 批次 0 起 highlightValue 复用 common/keyword-scan.js 的单遍扫描；批次 3 又加了
  // 行级覆盖率闸。三者都注入真实实现，否则沙箱里会 ReferenceError（历史遗留缺口）。
  const { buildScan, collectMatches, applyCoverageGate } =
    await import('../../client/common/keyword-scan.js')
  const { resolveHighlightOptions } =
    await import('../../client/common/keyword-limits.js')
  const sandbox = {
    buildScan,
    collectMatches,
    applyCoverageGate,
    resolveHighlightOptions,
    React: {
      createElement: (type, props, ...children) => ({ type, props, children })
    }
  }
  vm.runInNewContext(body, sandbox)
  return sandbox.highlightValue
}

const loadSrc = p => fs.readFileSync(p, 'utf8')

describe('perf guard: highlightValue budget (real source)', async () => {
  const highlightValue = await loadHighlightValue()
  // 30 条混合规则 × 100KB 文本：逼近值预览上限的真实规模
  const rules = [
    { re: /192[.]168[.][0-9]+[.][0-9]+/gi, color: 'red' },
    { re: /https?:\/\/[^\s"']+/gi, color: 'blue' },
    { re: /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi, color: 'green' },
    { re: /[A-Z]{3,}/g, color: 'yellow' }
  ]
  for (let i = 0; i < 26; i++) {
    rules.push({ re: new RegExp('kw' + i + '[a-z]*', 'gi'), color: 'red' })
  }
  const bigText = Array.from({ length: 500 }, (_, i) =>
    'line ' + i + ' ip=192.168.115.' + (i % 250) + ' url=https://example.com/path/' + i +
    ' id=3f2b8c1a-9d4e-4f5a-8b7c-1a2b3c4d5e6f KEYWORD kw' + (i % 26) + 'x\n'
  ).join('')

  test('100KB x 30 rules finishes within budget and respects maxHits cap', () => {
    // 预热（JIT），排除首次编译噪声
    highlightValue(bigText, rules, { red: '#f00' }, { maxLength: 100000, maxHits: 2000 })
    const t0 = process.hrtime.bigint()
    const out = highlightValue(bigText, rules, { red: '#f00' }, { maxLength: 100000, maxHits: 2000 })
    const ms = Number(process.hrtime.bigint() - t0) / 1e6
    assert.ok(ms < 500, 'highlight took ' + ms.toFixed(1) + 'ms, budget 500ms')
    const spans = Array.isArray(out) ? out.filter(p => p && p.type === 'span').length : 0
    assert.ok(spans > 0, 'must produce highlights')
    assert.ok(spans <= 2000, 'must respect maxHits cap')
  })

  test('default limits still protect table cells (4096 skip)', () => {
    const out = highlightValue(bigText, rules, { red: '#f00' })
    assert.equal(out, bigText, 'over-length text must skip highlight by default')
  })
})

describe('批次 B：config 快照缓存', () => {
  test('config getter 按版本复用快照，不再每次 deepCopy', () => {
    const src = loadSrc(path.join(ROOT, 'src/client/store/store.js'))
    const block = src.match(/get config \(\) \{[\s\S]*?\n\s{2}\}/)
    assert.ok(block, 'config getter not found')
    assert.ok(block[0].includes('_configVersion'), 'must read version to keep mobx subscription')
    assert.ok(block[0].includes('configSnapshots.get(store)'), 'cache lookup missing')
    assert.ok(block[0].includes('cached.version === version'), 'cache invalidation missing')
    assert.ok(!/return deepCopy\(window\.store\._config\)/.test(block[0]), 'unconditional deepCopy returned')
  })

  test('所有配置写入路径都递增版本', () => {
    const setting = loadSrc(path.join(ROOT, 'src/client/store/setting.js'))
    assert.ok(/setConfig[\s\S]*?_configVersion \+= 1/.test(setting), 'setConfig must bump version')
    const load = loadSrc(path.join(ROOT, 'src/client/store/load-data.js'))
    assert.ok(/store\._config = globs\.config[\s\S]{0,80}_configVersion \+= 1/.test(load), 'initApp must bump version')
    const aiConfigs = loadSrc(path.join(ROOT, 'src/client/store/ai-configs.js'))
    assert.ok(/store\._config = clean[\s\S]{0,80}_configVersion \+= 1/.test(aiConfigs), 'AI migration must bump version')
    // init-state 已拆两个物理文件（P1-7 外提），_configVersion 在 init-state-local.js
    const init = require('../../build/decouple/init-state-source.js').initStateSources()
    assert.ok(init.includes('_configVersion: 0'), 'initial version missing')
  })

  test('getUiThemeConfig 不再为找主题深拷贝配置/主题列表', () => {
    const src = loadSrc(path.join(ROOT, 'src/client/store/ui-theme.js'))
    assert.ok(!src.includes('getSidebarList('), 'must not deep-copy the whole theme list')
    // 上游 15563333f（浅色主题启动闪白修复）新增 et.startupTheme 首绘兜底分支，
    // 其中 `store.configLoaded` 是幂等读（不触发深拷贝/订阅风暴），放行；真正的
    // 配置读取仍走 getActiveTheme()（terminal-theme.js 读 store._config.theme）
    const probe = src.replace(/store\.configLoaded/g, '')
    assert.ok(!probe.includes('store.config'), 'must read _config directly')
    // 上游 5911c3502/547e7151f 重构后，ui-theme.js 走 getActiveTheme()（在
    // terminal-theme.js 里读 store._config.theme），本文件不再直接碰 _config；
    // 主题 id 读取挪进 getActiveTheme，快照式浅拷贝语义不变
    const themeSrc = loadSrc(path.join(ROOT, 'src/client/store/terminal-theme.js'))
    assert.ok(themeSrc.includes('store._config.theme'), 'theme id read missing (moved to getActiveTheme)')
    assert.ok(src.includes('getEffectiveTheme().uiThemeConfig'), 'must copy only the effective theme config')
    assert.ok(src.includes('store.themePreview || store.getActiveTheme()'), 'theme preview chain missing')
  })

  test('settingSidebarList 不重复深拷贝 initItem', () => {
    const src = loadSrc(path.join(ROOT, 'src/client/store/store.js'))
    assert.ok(!/deepCopy\(initItem\)/.test(src), 'initItem already comes from the copied list')
  })
})

describe('main.jsx 深拷贝治理', () => {
  const src = () => loadSrc(path.join(ROOT, 'src/client/components/main/main.jsx'))

  test('不再导入/调用 json-deep-copy', () => {
    const code = src()
    assert.ok(!code.includes("from 'json-deep-copy'"), 'deepCopy import must be removed')
    assert.ok(!code.includes('deepCopy('), 'no deepCopy calls expected')
  })

  test('传输列表/历史改浅拷贝，变更键只看控制字段', () => {
    const code = src()
    assert.ok(code.includes('fileTransfers.map(t => ({ ...t }))'), 'transfer snapshot missing')
    // copiedHistory 随上游 0f1761df9 退役：历史弹窗改 auto 直读 window.store，
    // main.jsx 不再做历史快照（见 main-local-boot-contract 同名登记）
    assert.ok(!code.includes('copiedHistory'), 'history snapshot retired by upstream 0f1761df9, must not return')
    assert.ok(!code.includes('JSON.stringify(copiedTransfer)'), 'full JSON signature must be removed')
    assert.ok(code.includes('t.inited ? 1 : 0'), 'control key missing inited/pausing fields')
    assert.ok(code.includes('t.typeFrom}:'), 'control key missing type fields')
    assert.ok(code.includes(".join('|')"), 'control key join missing')
  })

  test('upgradeInfo / resolutions / terminalInfoProps 不再深拷贝', () => {
    const code = src()
    assert.ok(code.includes('{ ...store.upgradeInfo }'), 'upgradeInfo shallow copy missing')
    assert.ok(code.includes('store.resolutions.slice()'), 'resolutions shallow copy missing')
    assert.ok(code.includes('{...store.terminalInfoProps}'), 'terminalInfoProps spread missing')
  })
})

describe('批次 E：tabs 溢出测量按需执行', () => {
  const src = () => loadSrc(path.join(ROOT, 'src/client/components/tabs/index.jsx'))

  test('同一标签行不重复挂载观察器，布局变化仍由 ResizeObserver 重测', () => {
    const code = src()
    assert.ok(code.includes('if (row === this.observedRow) return'), 'row dedupe missing')
    assert.ok(code.includes('this.resizeObserver = new ResizeObserver(this.updateOverflow)'), 'resize observer removed')
    assert.ok(code.includes('this.resizeObserver.observe(row)'), 'row is not observed')
  })

  test('溢出状态未变化时不触发 setState', () => {
    const code = src()
    const fn = code.match(/updateOverflow = \(\) => \{[\s\S]*?\n\s{2}\}/)
    assert.ok(fn, 'updateOverflow not found')
    assert.ok(fn[0].includes('if (overflow !== this.state.overflow)'), 'unchanged overflow must not render')
    assert.ok(fn[0].includes('this.setState({ overflow })'), 'changed overflow must render')
  })
})

describe('批次 F：db-session 算法簇抽取', () => {
  test('查找算法独立成 db-search.jsx，db-session 只导入引用', () => {
    const search = loadSrc(path.join(ROOT, 'src/client/components/database/db-search.jsx'))
    ;['hlText', 'hlNode', 'scanTextHits', 'cycleIndex'].forEach(name => {
      assert.ok(search.includes('export function ' + name + ' ('), name + ' not exported')
    })
    const session = loadSrc(path.join(ROOT, 'src/client/components/database/db-session.jsx'))
    // N11b-#24：hlText / hlNode 的唯一消费点（treeTitle）随 treeData 迁到
    // use-db-tree-data.jsx，owner 不再直接引用查找算法。契约不变的部分是
    // "谁引用谁负责导入 + 任何一侧都不许重定义"，所以这里按实际引用面判定。
    const OWNER_NAMES = ['hlText', 'hlNode', 'scanTextHits', 'cycleIndex']
    const ownerRefs = OWNER_NAMES.filter(n => new RegExp('\\b' + n + '\\s*\\(').test(session))
    if (ownerRefs.length) {
      assert.ok(session.includes("from './db-search'"), 'db-session must import the helper module')
    }
    ;OWNER_NAMES.forEach(name => {
      assert.ok(!session.includes('function ' + name + ' ('), name + ' must not be redefined')
    })
    // 迁移后的消费方同样要遵守：引用查找算法就必须从 db-search 导入
    const treeData = loadSrc(path.join(
      ROOT, 'src/client/components/database/use-db-tree-data.jsx'))
    assert.ok(treeData.includes("from './db-search'"), 'tree-data hook must import the helper module')
  })
})

describe('perf guard: source contracts (committed perf fixes stay fixed)', () => {
  test('value pane highlight is memoized (no per-render recompute)', () => {
    const src = loadSrc(path.join(DB_DIR, 'db-value-pane.jsx'))
    assert.ok(
      /const highlighted = useMemo\(/.test(src),
      'pane highlight must stay behind useMemo (per-render recompute caused heap churn)'
    )
  })

  test('value pane opts keep the lifted limits', async () => {
    const src = loadSrc(path.join(DB_DIR, 'db-value-pane.jsx'))
    assert.ok(src.includes('maxLength = HIGHLIGHT_LIMITS.maxPreviewLength'), 'preview maxLength must come from SSOT')
    assert.ok(src.includes('maxHits = HIGHLIGHT_LIMITS.maxHitsPerPreview'), 'preview maxHits must come from SSOT')
    const { HIGHLIGHT_LIMITS } = await import('../../client/common/keyword-limits.js')
    assert.equal(HIGHLIGHT_LIMITS.maxPreviewLength, 100000)
    assert.equal(HIGHLIGHT_LIMITS.maxHitsPerPreview, 2000)
  })

  test('redis string editing goes through setKey op (readonly enforced in main process)', () => {
    const rs = fs.readFileSync(path.join(ROOT, 'src/app/lib/db-client/redis.js'), 'utf8')
    const idx = fs.readFileSync(path.join(ROOT, 'src/app/lib/db-client/index.js'), 'utf8')
    assert.ok(/async function setKey \(conn[\s\S]*?checkWritable/.test(rs), 'setKey must checkWritable')
    assert.ok(/setKey: 'setKey'/.test(idx), 'OP_MAP.redis must register setKey')
  })

  test('useKeywordPatterns reads _config, not the deepCopy config getter', () => {
    const src = loadSrc(HIGHLIGHT)
    assert.ok(src.includes('store._config.keywords'), 'must read _config directly')
    assert.ok(!/store\.config\b/.test(src), 'store.config getter deep-copies per access - hot path must not use it')
  })

  test('themeConfig is memoized by theme id (no per-render rebuild)', () => {
    const src = loadSrc(DB_SESSION)
    assert.ok(
      /const themeConfig = useMemo\(/.test(src) && /store\._config\.theme/.test(src),
      'themeConfig must be cached by theme id (getThemeConfig deep-copies per call)'
    )
  })

  test('footer status area stays removed (kept AI and later units)', () => {
    const src = loadSrc(FOOTER)
    assert.ok(!src.includes('terminal-footer-status'), 'status area must not return')
    assert.ok(!src.includes('renderStatusInfo'), 'dead renderer must not return')
    assert.ok(src.includes('renderAIIcon()'), 'AI button must stay')
  })

  test('DbGridTable always enables row virtualization (DOM rows decoupled from pageSize, never regresses to full render)', () => {
    // N11a：DbGridTable 已迁出 db-grid-table.jsx，虚拟化开关随之迁走；
    // 高度未知时由 ESTIMATED_VH 顶上，virtual 恒为 true —— 任何测量时序下都不退回全量渲染
    const src = fs.readFileSync(DB_GRID_TABLE, 'utf8')
    assert.ok(/\n\s*virtual\s*$/m.test(src), 'row virtualization prop must stay always-on (DbGridTable)')
    assert.doesNotMatch(src, /virtual=\{\s*y\s*>\s*0\s*\}/, 'virtual must NOT be gated on y>0 (would regress to full render on first frame)')
  })

  test('dbPageSize config respected with default 20', () => {
    assert.ok(loadSrc(DB_SESSION).includes('dbPageSize'), 'page size config key missing')
    assert.ok(loadSrc(DB_SESSION_CONST).includes('DB_PAGE_SIZE_DEFAULT = 20'), 'default page size drifted')
  })

  test('dbPageSize capped at 200 so one page cannot explode render cost', () => {
    // 上限常量与网格取数夹取在 db-session-const.js，视角 pageSize 夹取仍在组件里
    const src = loadSrc(DB_SESSION) + loadSrc(DB_SESSION_CONST) + '\n' + loadSrc(USE_DB_VIEW)
    assert.ok(src.includes('DB_PAGE_SIZE_MAX = 200'), 'page size ceiling drifted')
    assert.ok(
      /return v >= 10 \? Math\.min\(v, DB_PAGE_SIZE_MAX\)/.test(src),
      'config page size must clamp to the ceiling'
    )
    assert.ok(
      /return Number\.isInteger\(n\) && n >= 10 \? Math\.min\(n, DB_PAGE_SIZE_MAX\)/.test(src),
      'persisted view pageSize must clamp to the ceiling too'
    )
    assert.ok(!/300, 500, 1000/.test(src), 'selector must not offer pages above the ceiling')
  })

  test('page size selector UI exists (mysql grid + redis bar)', () => {
    const src = loadSrc(DB_SESSION)
    assert.ok(src.includes('renderPageSizeSelect()'), 'page size selector must be rendered')
    assert.ok(src.includes('changePageSize'), 'selector change handler missing')
  })

  test('dbPageSize joins config sync whitelist', () => {
    const src = fs.readFileSync(path.join(ROOT, 'src/client/store/sync.js'), 'utf8')
    const m = src.match(/const configSyncKeys = \[[\s\S]*?\]/)
    assert.ok(m && m[0].includes('dbPageSize'), 'dbPageSize must sync with settings')
  })
})
