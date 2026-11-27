// 数据库引擎标识（圆柱 + 引擎色 + 徽标）契约守护
// 拦截：token 丢失/错位、isDbSession 守卫缺失（非 db 类型误渲染）、徽标让位规则回退
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const clientRoot = path.resolve(__dirname, '../../client')
const read = p => fs.readFileSync(path.join(clientRoot, p), 'utf8')

const tokensStyl = read('css/includes/tokens.styl')
const markJsx = read('common/db-engine-mark.jsx')
const tabJsx = read('components/tabs/tab.jsx')
const treeItemJsx = read('components/tree-list/tree-list-item.jsx')
const treeStyl = read('components/tree-list/tree-list.styl')
const tabsStyl = read('components/tabs/tabs.styl')

// 6 引擎枚举（与 bookmark-schemas.js dbType 枚举一致）
const engines = ['mysql', 'redis', 'postgres', 'tidb', 'oceanbase', 'sqlite', 'kingbase']

describe('db-engine: tokens 定义', () => {
  it(':root 七引擎 token 齐全（tidb/oceanbase 继承 mysql、kingbase 继承 postgres）', () => {
    for (const en of engines) {
      assert.match(tokensStyl, new RegExp('^ {2}--db-engine-' + en + ' ', 'm'),
        '缺少 --db-engine-' + en)
    }
    assert.match(tokensStyl, /^ {2}--db-engine-tidb var\(--db-engine-mysql\)$/m,
      'tidb 应引用 mysql 色（协议同源）')
    assert.match(tokensStyl, /^ {2}--db-engine-oceanbase var\(--db-engine-mysql\)$/m,
      'oceanbase 应引用 mysql 色（协议同源）')
    assert.match(tokensStyl, /^ {2}--db-engine-kingbase var\(--db-engine-postgres\)$/m,
      'kingbase 应引用 postgres 色（协议同源）')
  })

  it('深色提亮值 = 官方色 mix 30% white（防误改回原色导致对比度不足）', () => {
    // mysql #4479A1 / redis #DC382D / postgres #336791 的 30% 提亮近似
    assert.match(tokensStyl, /^ {2}--db-engine-mysql #7CA1BD$/m)
    assert.match(tokensStyl, /^ {2}--db-engine-redis #E7746C$/m)
    assert.match(tokensStyl, /^ {2}--db-engine-postgres #7095B2$/m)
    // sqlite 官方色 #003B57 太深，30% 只有 #4D7689（比相邻引擎暗一档），提到 45%
    assert.match(tokensStyl, /^ {2}--db-engine-sqlite #7393A3$/m)
  })

  it('.theme-light 覆盖为官方原色（浅色主题用原品牌色）', () => {
    assert.match(tokensStyl, /^ {2}--db-engine-mysql #4479A1$/m)
    assert.match(tokensStyl, /^ {2}--db-engine-redis #DC382D$/m)
    assert.match(tokensStyl, /^ {2}--db-engine-postgres #336791$/m)
    assert.match(tokensStyl, /^ {2}--db-engine-sqlite #003B57$/m)
  })

  it('反向：tokens 不得出现重复定义（css-tokens 规则一致）', () => {
    const names = tokensStyl.split('\n')
      .filter(l => /^--[a-z0-9-]+\s/.test(l))
      .map(l => (l.match(/^--(db-engine-[a-z]+)\s/) || [])[1])
      .filter(Boolean)
    const dup = names.filter((n, i) => names.indexOf(n) !== i)
    assert.deepEqual(dup, [])
  })
})

describe('db-engine: 组件与接线契约', () => {
  it('db-engine-mark.jsx：isDbSession 守卫 + 引擎色拼接 + 缺省回落 mysql', () => {
    assert.match(markJsx, /export function isDbSession \(item\)/)
    assert.match(markJsx, /item\.type === terminalDatabaseType/)
    assert.match(markJsx, /var\(--db-engine-' \+ \(dbType \|\| 'mysql'\)/,
      '引擎色必须拼 token 且缺省回落 mysql')
    // 反向：Mark/Badge 都不得硬编码具体引擎色
    assert.doesNotMatch(markJsx, /#[0-9a-fA-F]{6}/, '组件内不得有裸色值')
  })

  it('tab.jsx：圆柱带 isDbSession 守卫；tab 内禁止徽标（窄空间缩略失义，仅树保留）', () => {
    assert.match(tabJsx, /isDbSession\(tab\) && <DbEngineMark dbType=\{tab\.dbType\} \/>/)
    // 反向：tab.jsx 不得渲染 DbEngineBadge（树行尾徽标即可）
    assert.doesNotMatch(tabJsx, /DbEngineBadge/, 'tab 内不得出现徽标')
    assert.match(tabJsx, /isDbSession\(tab\)/, '圆柱必须带守卫')
  })

  it('tree-list-item.jsx：图标入标题行、徽标在行尾，均带守卫；areEqual 比对 dbType', () => {
    assert.match(treeItemJsx, /isDbSession\(item\) && <DbEngineMark dbType=\{item\.dbType\} \/>/)
    assert.match(treeItemJsx, /isDbSession\(item\) && <DbEngineBadge dbType=\{item\.dbType\} \/>/)
    assert.match(treeItemJsx, /prevProps\.item\.dbType === nextProps\.item\.dbType/,
      'memo 比较须含 dbType，否则改引擎后图标色不更新')
  })
})

describe('db-engine: 形态 styl 契约', () => {
  it('树徽标=描边形态 + hover/touch 让位隐藏', () => {
    assert.match(treeStyl, /\.db-engine-badge[\s\S]*?border 1px solid currentColor/)
    // hover 时操作按钮接管行尾，徽标必须隐藏（标准行/sidebar/add-menu、touch）
    assert.match(treeStyl, /\.tree-list-row:hover \.db-engine-badge\n(?:\.[^\n]+\n){3} {2}opacity 0/,
      'hover 让位隐藏规则缺失')
    assert.match(treeStyl, /\.tree-item-op-wrap:has\(\.ant-dropdown-open\) \.db-engine-badge\n(?:\.[^\n]+\n){2} {2}opacity 0/,
      '操作菜单展开时徽标须让位')
    assert.match(treeStyl, /\.is-touch-device \.tree-list-row \.db-engine-badge\s*\n\s*opacity 0/,
      'touch 设备徽标须让位')
  })

  it('tab 侧仅圆柱形态（无徽标样式残留）', () => {
    assert.match(tabsStyl, /\.db-engine-mark\s*\n\s*margin-right 3px/)
    // 反向：tabs.styl 不得有 .db-engine-badge 样式（徽标样式仅存 tree-list.styl）
    assert.doesNotMatch(tabsStyl, /\.db-engine-badge/, 'tabs.styl 不得残留徽标样式')
  })
})
