const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
// L3 fork（2026-12-02）：实现在 `keywords-form-local.jsx`，宿主 `keywords-form.jsx`
// 已还原成上游基线（死文件）。**本文件每一处谓词读的必须是实现文件（-local）**，
// 不是宿主 —— 宿主是死文件，读它等于测一个没人用的东西。
//
// 由此有一条必须遵守的写法规则：
//
//   **反向断言（`!includes(x)`）必须配对正向断言，否则指错文件时它只会静默通过。**
//
// 活教材就是下面的 "retired button labels are gone"：它指向宿主时是**绿的**，
// 因为基线那 141 行里本来也没有那三个退役标签。指错文件不会让它红，只会让它
// 失效 —— 没有人会注意到。配对的正向断言（"替代它的新标签必须存在"）才能戳破：
// 指错文件时正的先红。
//
// （`layout.jsx` 那次的 `!triggerResize` 是同一形态，但旁边 `resizeTrigger` 那条
// 是承重的，把它盖住了；运气不是设计，所以这里显式配对。）
const JSX = path.join(ROOT, 'src/client/components/setting-panel/keywords-form-local.jsx')
const LOCALES = path.join(ROOT, 'src/app/common/locales-extra.js')

// 关键字高亮"新增规则 / 新建分组"UI 接线契约（无 DOM 渲染设施，按
// db-grid-scroll.spec.js 口径：抽真实源码做漂移守卫）。
// 回归背景：
//  - 用户分组为空时整个用户区没有任何新增入口（只能靠导入）
//  - 具名分组没有新增按钮
//  - 用户区收起时点"新建分组"，组名输入框渲染在收起的 body 里不出现
//  - Input 的 enter 后紧跟 blur 会双触发 commit，必须用 ref 哨兵拦一次

const loadJsx = () => fs.readFileSync(JSX, 'utf8')
const loadLocales = () => fs.readFileSync(LOCALES, 'utf8')

describe('keywords form: add rule / create group wiring (real source)', () => {
  test('kwAddGroup locale key exists in both en and zh blocks', () => {
    const keys = loadLocales().match(/kwAddGroup:/g) || []
    assert.equal(keys.length, 2, 'kwAddGroup must exist in en_US and zh_CN blocks')
  })

  test('create-group button handler expands the user section (collapse bug)', () => {
    const src = loadJsx()
    const btn = src.match(/className='kw-add-group'[\s\S]*?<\/Button>/)
    assert.ok(btn, 'kw-add-group button not found')
    assert.match(btn[0], /stopPropagation/, 'must not toggle the section head')
    assert.match(btn[0], /setOpenSec\(/, 'collapsed section must auto-expand on create-group click')
    assert.match(btn[0], /setAddingGroup\(true\)/)
    assert.match(btn[0], /addGroupRef\.current = true/, 'arm the enter/blur double-fire sentinel')
  })

  test('commitAddGroup: sentinel guard, duplicate check, creates rule in the group', () => {
    const fn = loadJsx().match(/const commitAddGroup = \(\) => \{[\s\S]*?\n {2}\}/)
    assert.ok(fn, 'commitAddGroup not found')
    const body = fn[0]
    assert.match(body, /if \(!addGroupRef\.current\) \{/, 'enter+blur double-fire must be guarded once')
    assert.match(body, /addGroupRef\.current = false/, 'sentinel must be consumed')
    assert.match(body, /kwGroupNameExists/, 'duplicate group name must be rejected')
    assert.match(body, /trim\(\)/, 'empty name aborts creation')
    assert.match(body, /addUserRule\(list, \{ group: name \}\)/, 'create = one empty rule in the new group')
  })

  test('group name input is rendered inside the section body when adding', () => {
    const src = loadJsx()
    const body = src.match(/openSec\.user\s*\?[\s\S]*?\n {12}: null/)
    assert.ok(body, 'user section body block not found')
    assert.match(body[0], /addingGroup/, 'name input is gated on addingGroup')
    assert.match(body[0], /kwGroupName/, 'input must show the group-name placeholder')
    assert.match(body[0], /commitAddGroup/, 'input commits via commitAddGroup')
  })

  test('addUser helper auto-expands section and target group', () => {
    const fn = loadJsx().match(/const addUser = \(group = ''\) => \{[\s\S]*?\n {2}\}/)
    assert.ok(fn, 'addUser helper not found')
    assert.match(fn[0], /setOpenSec\(/, 'empty-state add must open the user section')
    assert.match(fn[0], /setOpenGrp\(/, 'must expand the target group')
    assert.match(fn[0], /addUserRule\(list, \{ group \}\)/)
  })

  test('empty user section still offers an add-rule entry', () => {
    const src = loadJsx()
    const empty = src.match(/className='kw-empty'[\s\S]*?<\/div>/)
    assert.ok(empty, 'empty-state block not found')
    assert.match(empty[0], /kwNoRules/)
    assert.match(empty[0], /addUser\(''\)/, 'empty state must create a rule in the manual group')
  })

  test('named groups also render the add-rule button (not just the manual group)', () => {
    const rules = loadJsx().match(/<div className='kw-rules'>[\s\S]*?<\/div>\s*\)\s*:\s*null/)
    assert.ok(rules, 'kw-rules block in renderUserGroup not found')
    assert.match(rules[0], /addUser\(group\.name\)/, 'add button must target the current group')
    assert.ok(!/named\s*\?\s*null/.test(rules[0]), 'add button must not be gated on unnamed group only')
  })
})

describe('keywords form: local implementation is wired to the terminal settings consumer', () => {
  test('setting-terminal imports keywords-form-local, not the dead upstream host', () => {
    const consumer = fs.readFileSync(
      path.join(ROOT, 'src/client/components/setting-panel/setting-terminal.jsx'),
      'utf8'
    )
    assert.match(consumer, /import KeywordForm from '\.\/keywords-form-local'/,
      'terminal settings must mount the local grouped KeywordForm (the upstream host is a dead baseline)')
    assert.ok(!/import KeywordForm from '\.\/keywords-form'/.test(consumer),
      'must not mount host keywords-form.jsx; wiring was lost during an upstream merge before')
  })
})

// 工具条三勾选（语义档 / 结构档 / 应用全部）：档位各自独立按 tier 置位，
// 「应用全部」只从两份档位 + 用户规则派生，因此不再有独立的「全部取消」按钮。
// 密度治理原教训仍在：不能走 setPresetGroupOn —— 它会因 requires 把通用结构档一起点亮。
describe('keywords form: toolbar tier toggles (real source)', () => {
  test('locale keys for the three ticks exist in both en and zh', () => {
    const src = loadLocales()
    for (const key of [
      'kwSemanticTier', 'kwSemanticTierTip',
      'kwStructureTier', 'kwStructureTierTip',
      'kwApplyAll', 'kwApplyAllTip'
    ]) {
      const hits = src.match(new RegExp(key + ':', 'g')) || []
      assert.equal(hits.length, 2, `${key} must exist in both en_US and zh_CN blocks`)
    }
  })

  test('retired button labels are gone from source and locales', () => {
    // 反向：三个退役标签不许复活。
    // 注意这一段**单独立不住** —— 指向宿主时它照样绿（基线里也没有这些标签）。
    for (const [file, src] of [[JSX, loadJsx()], [LOCALES, loadLocales()]]) {
      for (const stale of ['kwApplySemantic', 'kwUnapplyAll', 'applySemanticTier']) {
        assert.ok(!src.includes(stale), `${stale} must not survive in ${file}`)
      }
    }

    // 正向配对：退役项的替代者必须真的在。
    // 没有这一段，上面三条在"指错文件"时只会静默通过（见文件头那条规则）。
    const jsx = loadJsx()
    const locales = loadLocales()
    for (const live of ['kwApplyAll', 'kwSemanticTier', 'kwStructureTier']) {
      assert.ok(jsx.includes(live), `替代标签 ${live} 必须出现在实现文件 ${JSX}`)
      assert.ok(locales.includes(live), `替代标签 ${live} 的词条必须在 locales 里`)
    }
    // applySemanticTier 退役后，档位置位走 setTierOn / applyAllRules（不许回到
    // "把一组 preset 整组点亮"那条会拖 requires 的老路）
    for (const live of ['setTierOn', 'applyAllRules']) {
      assert.ok(jsx.includes(live), `替代路径 ${live} 必须出现在实现文件 ${JSX}`)
    }
  })

  test('every toolbar tick is a three-state TriCheck with its own count', () => {
    const src = loadJsx()
    const toolbar = src.match(/<div className='kw-toolbar'>[\s\S]*?<\/span>\s*<\/div>/)
    assert.ok(toolbar, 'toolbar block not found')
    assert.equal((toolbar[0].match(/<TriCheck/g) || []).length, 3, 'three ticks: semantic / structure / apply-all')
    assert.ok(!/<Button/.test(toolbar[0]), 'no apply / unapply buttons left in the toolbar')
    for (const view of ['semanticView', 'structureView', 'allView']) {
      assert.ok(toolbar[0].includes(`checked={${view}.checked}`), `${view} must reflect state`)
      assert.ok(toolbar[0].includes(`indeterminate={${view}.indeterminate}`),
        `${view} must show the partial state (otherwise a half-applied tier reads as off)`)
      assert.ok(toolbar[0].includes(`{${view}.on}/{${view}.total}`), `${view} shows n/m`)
    }
    assert.equal((toolbar[0].match(/Tip'\)\}>/g) || []).length, 3, 'every tick needs a tooltip')
  })

  test('tier ticks go through setTierOn, apply-all through applyAllRules / setAllOff', () => {
    const src = loadJsx()
    const block = src.match(/const semanticView = [\s\S]*?const setApplyAll = [^\n]+/)
    assert.ok(block, 'toolbar tier handlers not found')
    assert.match(block[0], /tierView\(list, 'signal'\)/)
    assert.match(block[0], /tierView\(list, 'structure'\)/)
    assert.match(block[0], /applyAllView\(list\)/)
    assert.match(block[0], /setTierOn\(list, tier, on\)/, 'ticks must set the tier by rule, group-by-group would drag requires along')
    assert.match(block[0], /applyAllRules\(list\)/)
    assert.match(block[0], /setAllOff\(list\)/, 'un-ticking apply-all is the only all-off entry')
    assert.ok(!/setPresetGroupOn/.test(block[0]), 'toolbar must not expand requires')
    assert.match(src, /import \{[\s\S]*?applyAllRules,[\s\S]*?tierView,[\s\S]*?\} from '\.\.\/\.\.\/common\/keyword-groups'/)
  })
})
