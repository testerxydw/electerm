/**
 * 视觉尺寸契约：本地改过值的上游常量必须有测试锁定。
 *
 * 起因见 docs/fork-upstream-decouple-design.md §7（值篡改专项）：
 * 本地把上游已有的导出值改掉，git 不会报冲突、只会在运行时报 bug，
 * 而消费方（哪怕是上游从未改动过的文件）无从感知。
 *
 * 已确认的实际事故：treeEditorRowHeight 由上游 32 改为本地 34，
 * 消费方 tree-list-editor-overlay.jsx 本地从未改过，行高被静默拉高 2px。
 *
 * 本 spec 只读源码字符串，不 import 产品模块（索引/常量在运行时依赖 window）。
 * 样板：s2-tokens.spec.js（footerHeight 是唯一原本就做对的一处）。
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const CONSTANTS = path.join(ROOT, 'src/client/common/constants.js')
const TREE_LAYOUT = path.join(ROOT, 'src/client/components/tree-list/tree-list-layout.js')
const TREE_STYL = path.join(ROOT, 'src/client/components/tree-list/tree-list.styl')
const TREE_JSX = path.join(ROOT, 'src/client/components/tree-list/tree-list.jsx')
const OVERLAY = path.join(ROOT, 'src/client/components/tree-list/tree-list-editor-overlay.jsx')
const SIDEBAR_STYL = path.join(ROOT, 'src/client/components/sidebar/sidebar.styl')
const TOKENS_STYL = path.join(ROOT, 'src/client/css/includes/tokens.styl')
const STORE_JS = path.join(ROOT, 'src/client/store/store.js')

const load = p => fs.readFileSync(p, 'utf8')

// 仍使用上游原值 43px 作为 fallback 的位置。本地常量已改为 50，
// 这些 fallback 在 CSS 变量注入前生效，属于待统一项（widget 等独立窗口
// 是否需要 43 尚未确认，故不强制改值，只锁定"不得扩大"）。
const STALE_FALLBACK = [
  'src/client/components/footer/footer.styl',
  'src/client/components/quick-commands/qm.styl',
  'src/client/components/setting-panel/setting.styl',
  'src/client/components/setting-panel/setting-wrap.styl',
  'src/client/components/common/drawer.styl'
]

describe('treeRowHeight：虚拟滚动与 CSS 行高必须同源', () => {
  test('JS 常量 = 30（上游 26 的本地改值）', () => {
    assert.match(load(TREE_LAYOUT), /export const treeRowHeight = 30/)
  })

  test('tree-list.styl 的 line-height 与常量一致，且 26px 未复活', () => {
    const src = load(TREE_STYL)
    const hits = (src.match(/line-height 30px/g) || []).length
    assert.ok(hits >= 3, `line-height 30px 至少 3 处，实际 ${hits}`)
    assert.ok(
      !/line-height 26px/.test(src),
      'line-height 26px 是上游原值，回归即与 JS 常量错位（虚拟滚动按常量算位置、CSS 按行高渲染）'
    )
  })

  test('虚拟滚动确实按常量做算术（若改为 CSS 变量则本约束失效，需重审）', () => {
    const src = load(TREE_JSX)
    assert.ok(
      src.includes('rowIndex * treeRowHeight'),
      'tree-list.jsx 用 treeRowHeight 做位置算术 —— 正因如此它不能改成 CSS 变量'
    )
    assert.ok(src.includes('rowHeight={treeRowHeight}'), '行高以数值 prop 交给虚拟滚动器')
  })
})

describe('treeEditorRowHeight：已发生实际漂移的一条', () => {
  test('JS 常量 = 34（上游 32 的本地改值）', () => {
    assert.match(load(TREE_LAYOUT), /export const treeEditorRowHeight = 34/)
  })

  test('上游未改动的 overlay 仍以导入方式消费 —— 上游若改内联数值会在此变红', () => {
    const src = load(OVERLAY)
    assert.match(
      src,
      /import \{ treeEditorRowHeight \} from '\.\/tree-list-layout'/,
      'overlay 必须继续 import 常量，不得内联 32/34'
    )
    assert.ok(
      src.includes('height: treeEditorRowHeight'),
      'overlay 的编辑器高度仍取自常量'
    )
  })
})

describe('sidebarWidth：JS 常量与 CSS fallback 双侧镜像', () => {
  test('JS 常量 = 50（上游 43 的本地改值），CSS fallback 同步', () => {
    assert.match(load(CONSTANTS), /export const sidebarWidth = 50/)
    assert.match(
      load(SIDEBAR_STYL),
      /var\(--left-side-bar-width, 50px\)/,
      'sidebar.styl 的 fallback 必须与常量同值'
    )
  })

  test('CSS 变量由 JS 注入，链路为 constants → store → main.jsx', () => {
    const main = load(path.join(ROOT, 'src/client/components/main/main.jsx'))
    assert.ok(
      main.includes("'--left-side-bar-width': store.leftSideBarWidth + 'px'"),
      '变量由 main.jsx 从 store 注入，CSS 侧才有真值'
    )
  })
})

describe('antd 圆角 token：JS 与 CSS 设计 token 双侧镜像', () => {
  // 上游 store.js 的 token.borderRadius 是 3，本地改为 8 并注释"对齐设计规范"。
  // 这类改值影响全仓 antd 组件，且不会有任何编译期信号 —— 必须双侧锁定。
  test('CSS 侧 radius token 存在', () => {
    const src = load(TOKENS_STYL)
    assert.match(src, /--radius-xs 4px/)
    assert.match(src, /--radius-sm 8px/)
    assert.match(src, /--radius-lg 14px/)
  })

  test('JS token 与 CSS token 逐值相等（反向：任一侧单独调整会被拦）', () => {
    const js = load(STORE_JS)
    const styl = load(TOKENS_STYL)
    const cssVal = name => {
      const m = styl.match(new RegExp(`--radius-${name} (\\d+)px`))
      assert.ok(m, `tokens.styl 缺少 --radius-${name}`)
      return Number(m[1])
    }
    const jsVal = key => {
      const m = js.match(new RegExp(`${key}: (\\d+),`))
      assert.ok(m, `store.js 缺少 ${key}`)
      return Number(m[1])
    }
    assert.equal(jsVal('borderRadius'), cssVal('sm'), 'borderRadius 必须等于 --radius-sm')
    assert.equal(jsVal('borderRadiusSM'), cssVal('xs'), 'borderRadiusSM 必须等于 --radius-xs')
    assert.equal(jsVal('borderRadiusLG'), cssVal('lg'), 'borderRadiusLG 必须等于 --radius-lg')
  })

  test('反向：上游原值 3 不得复活', () => {
    assert.ok(
      !/borderRadius: 3,/.test(load(STORE_JS)),
      'borderRadius: 3 是上游原值，回归会让全仓圆角退回，且无编译期信号'
    )
  })
})

describe('待统一项：43px fallback 不得扩大', () => {
  test('仍使用 43px fallback 的文件恰好是已知的 5 处', () => {
    const stale = STALE_FALLBACK.filter(rel =>
      load(path.join(ROOT, rel)).includes('var(--left-side-bar-width, 43px)')
    )
    assert.deepEqual(
      stale,
      STALE_FALLBACK,
      '已知差异清单发生变化：新增 43px fallback 会让该处与 sidebarWidth=50 冲突 7px；' +
        '若确需统一为 50px，请同步更新本清单并确认 widget 等独立窗口的表现'
    )
  })

  test('除这 5 处外，src 内不得再出现该 fallback', () => {
    const offenders = []
    const walk = dir => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) {
          walk(p)
        } else if (e.name.endsWith('.styl')) {
          const rel = path.relative(ROOT, p)
          if (!STALE_FALLBACK.includes(rel) &&
            fs.readFileSync(p, 'utf8').includes('var(--left-side-bar-width, 43px)')) {
            offenders.push(rel)
          }
        }
      }
    }
    walk(path.join(ROOT, 'src'))
    assert.deepEqual(offenders, [], '43px fallback 扩散到新文件，必须改为 50px 或登记到 STALE_FALLBACK')
  })
})
