// tab 右键「重新打开已关闭的页签」与批量关闭的接线契约（源码正则）。
//
// 判定逻辑和关闭快照都在 tab.js：关 tab 的每条路径都把可重建连接的快照压栈，
// 右键"重新打开"从栈顶弹一条走 addTab 补新 id/status 重开。这里钉的是组件侧
// 和 store 侧不能悄悄退化：
// - 关闭都收口到 removeTabs（资源释放、压栈、活动指针修正都在里面），
//   四条批量关闭路径不再自己 splice，而是走 closeTabsBatch 这套统一收尾；
// - 批量关闭要过未提交事务守卫、要接 autoCloseEmptyPane、空窗格指针要置空；
// - 只压能重建连接的字段（id/status/pane/batch/tabCount 等运行时字段剪掉）；
// - 栈有封顶，连关/批量关不会无限膨胀；
// - 右键菜单在"关闭右侧"后挂"重新打开"，且只在栈非空时可点；
// - 重开走 addTab（补新 id/status/batch/tabCount 并置活动页签），不留旧状态；
// - 页签选色复用书签创建时那张色卡（components/common/color-card.jsx），
//   设过色后有"清除页签颜色"；卡片里的 hex 输入要跟住外部换色（书签那张卡不重挂）；
// - 菜单派发 this[key] 有兜底，没有同名方法的项不会抛未捕获异常；
// - 中英词条都在（来源是 locales-extra，上游语言包没有这些 key）。
//
// **批次 3 外提后断言指向**（P2 批次3 把 tab 菜单层与本地 store 方法拆成两个
// 新文件，契约断言面对的是"两个物理文件 = 一个逻辑单元"，同 init-state-source.js
// / ipc-source.js 的既有口径）。读哪个文件按语义分，不按"哪个文件里好找"分：
// - `MENU` = tab.jsx（宿主）+ tab-menu-local.jsx（本地菜单项构造 / 菜单 handler
//   安装器）：这两半共同构成"页签右键菜单"这个逻辑单元，所以菜单相关断言读
//   `MENU`=拼接文本。**唯一例外**是"宿主确实调用了安装器"这类接线断言 ——
//   那只在宿主的物理文件里成立，所以单独读 `MENU_HOST`。
// - `STORE` = tab.js（宿主）+ tab-local.js（本地 store 方法安装器 + 关闭收尾）：
//   同理。**B 类**（对上游方法体的就地修改：removeTabs 资源释放/压栈、
//   fixCurrentTabIds 指针修正、closeTabsRight/closeOtherTabs 的 batch 过滤）
//   逐字留在 tab.js，所以这几条只读 `STORE_HOST`；A 类（上游没有的本地能力）
//   读拼接文本。
// 这样拆的好处：外提挪了物理位置，断言不用改判据；而只要有人把方法从两个文件
// 里都删掉（或忘记调用安装器），拼接文本里就没了 → 断言照样红。
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8')

// 宿主物理文件（B 类 + 接线断言只在这里成立）
const STORE_HOST = read('src/client/store/tab.js')
const MENU_HOST = read('src/client/components/tabs/tab.jsx')
const TAB_LOCAL = read('src/client/store/tab-local.js')
const MENU_LOCAL = read('src/client/components/tabs/tab-menu-local.jsx')
// 逻辑单元（宿主 + 批次 3 外提文件）
const STORE = STORE_HOST + '\n' + TAB_LOCAL
const MENU = MENU_HOST + '\n' + MENU_LOCAL
// init-state 已拆两个物理文件（P1-7 外提），断言读拼接后的逻辑单元
const STATE = require('../../build/decouple/init-state-source.js').initStateSources()
const LOCALES = read('src/app/common/locales-extra.js')
const CARD = read('src/client/components/common/color-card.jsx')
const PICKER = read('src/client/components/bookmark-form/common/color-picker.jsx')
const PALETTE = read('src/client/common/rand-hex-color.js')
const HEX_INPUT = read('src/client/components/common/hex-input.jsx')
const TABS_STYL = read('src/client/components/tabs/tabs.styl')
const SYS_MENU_STYL = read('src/client/components/sys-menu/sys-menu.styl')

describe('P2 批次3 外提接线：安装器必须被宿主调用，且方法只允许一份', () => {
  // 这一组是 2026-12-02 收口时补的：批次 3 的外提当时只做了一半 ——
  // 方法体复制进了 tab-local.js，但宿主 tab.js 里的同名方法没删、且
  // `extendTabLocalApis(Store)` 从未被调用。后果不是"没重构干净"，是运行时破损：
  //   - store.restoreOnline 为 undefined → main.jsx 的 online 监听拿到空回调，
  //     网络恢复后误标"连接失败"的会话不再复位；
  //   - store.closeTabsLeft / closeAllTabs 为 undefined → 右键「关闭左侧/关闭全部」
  //     抛 TypeError。
  // 静态契约之前全绿，因为断言只查"文本里有没有这个方法体"，不查"有没有挂上"。
  // 所以这里补两条：① 宿主确实调用安装器；② 每个外提方法在逻辑单元里恰好定义一次。

  test('store 侧：installer 末尾调用 extendTabLocalApis(Store)', () => {
    assert.match(TAB_LOCAL, /export function extendTabLocalApis \(Store\) \{/, 'tab-local.js 没有安装器')
    assert.match(STORE_HOST, /import \{ closeTabsBatch, extendTabLocalApis, pushClosedTab \} from '\.\/tab-local\.js'/, 'tab.js 没 import 安装器')
    assert.match(STORE_HOST, /\n {2}extendTabLocalApis\(Store\)\n\}/, 'tab.js 的 installer 末尾没有调用 extendTabLocalApis(Store)')
  })

  test('store 侧：8 个外提方法在逻辑单元里各只有一份定义（外提后宿主必须删干净）', () => {
    for (const name of [
      'restoreOnline', 'closeTabsLeft', 'closeAllTabs', 'reopenClosedTab',
      'splitTab', 'moveTabToPane', 'closePane', 'autoClosePaneIfEmpty'
    ]) {
      const n = prototypeCount(name)
      assert.equal(n, 1, `${name} 在 tab.js + tab-local.js 里定义了 ${n} 次（应恰好 1 次：要么宿主没删，要么外提漏了）`)
      assert.match(TAB_LOCAL, new RegExp(`Store\\.prototype\\.${name} = function`), `${name} 应装在 tab-local.js 的安装器里`)
    }
  })

  test('store 侧：外提走宿主不再用的 import 已清（splitLayoutMap / 已空的 e 别名）', () => {
    // splitLayoutMap 唯一用处是 splitTab（已迁走）；留着就是死 import，且下次上游改
    // 该常量时没人知道本地已经没有消费方
    assert.doesNotMatch(STORE_HOST, /splitLayoutMap/, 'tab.js 还留着已无用的 splitLayoutMap import')
    assert.doesNotMatch(STORE_HOST, /const e = window\.translate/, 'tab.js 还留着只在 splitTab 里用过的 e 别名')
  })

  test('组件侧：Tab 原型安装器被调用，且菜单 handler 不再散在宿主里', () => {
    assert.match(MENU_LOCAL, /export function extendTabMenuLocalApis \(Tab\) \{/, 'tab-menu-local.jsx 没有安装器')
    assert.match(MENU_HOST, /extendTabMenuLocalApis\(Tab\)\n\nexport default shortcutDescExtend\(Tab\)/, 'tab.jsx 没在导出前调用菜单安装器')
    assert.match(MENU_HOST, /insertTabMenuLocalItems\(x, \{/, 'tab.jsx 没接线本地菜单项构造')
    // 宿主不许再留这些本地 handler / 菜单项（留一份 = 与 tab-menu-local.jsx 双真相）
    for (const token of [
      'closeTabsLeft = () =>',
      'closeAllTabs = () =>',
      'splitHorizontal = () =>',
      'splitVertical = () =>',
      'setColor = () =>',
      'renderColorCard = () =>',
      "key: 'reopenClosedTab'",
      "key: 'setColor'",
      "key: 'clearTabColor'"
    ]) {
      assert.ok(!MENU_HOST.includes(token), `tab.jsx 还留着已外提的本地菜单代码：${token}`)
    }
  })

  test('组件侧：默认色只有一份真源（tab-menu-local 导出，宿主 import 使用）', () => {
    assert.match(MENU_LOCAL, /export const defaultTabColor = '#0088cc'/, '默认色没在 tab-menu-local.jsx 里声明')
    assert.match(MENU_HOST, /import \{[^}]*defaultTabColor[^}]*\} from '\.\/tab-menu-local\.jsx'/, 'tab.jsx 没 import 默认色')
    assert.equal((MENU_HOST.match(/'#0088cc'/g) || []).length, 0, 'tab.jsx 里又写死了一份默认色字面量')
  })
})

describe('P-8a 接线：三条关闭路径都压栈，右键弹栈重开', () => {
  test('init-state 有 closedTabs 栈', () => {
    assert.match(STATE, /closedTabs:\s*\[\]/, '没有已关闭页签栈')
  })

  test('快照只剪运行时字段，保留可重建连接的字段', () => {
    assert.match(STORE, /const closedTabsPrune = \[/, '没有剪字段清单')
    for (const f of ['id', 'status', 'pane', 'batch', 'tabCount']) {
      assert.ok(closedTabsPruneHas(STORE, f), `快照没剪 ${f}`)
    }
    assert.ok(closedTabsPruneHas(STORE, '_reloadState'), '快照没剪重连状态')
    assert.ok(closedTabsPruneHas(STORE, 'isPinned'), '快照没剪置顶标记')
  })

  test('栈有封顶，连关/批量关不膨胀', () => {
    assert.match(STORE, /const closedTabsCap = /, '没有封顶常量')
    assert.match(STORE, /\.length = closedTabsCap/, '没有超出截断')
  })

  test('批量关闭都走统一收尾，压栈由 removeTabs 负责', () => {
    assert.match(STORE, /async function closeTabsBatch/, '没有批量关闭的统一收尾')
    const body = closeTabsBatchBody()
    assert.match(body, /store\.removeTabs\(/, '批量关闭没把删除交给 removeTabs')
    assert.match(STORE, /pushClosedTab\(tab\)/, 'removeTabs 里没有压栈')
  })

  test('removeTabs 走统一压栈（delTab 与批量关都收口在这里）', () => {
    // removeTabs 是 B 类（上游方法体就地改写：资源释放 + 压栈）→ 只在宿主 tab.js
    const body = STORE_HOST.slice(STORE_HOST.indexOf('Store.prototype.removeTabs'), STORE_HOST.indexOf('Store.prototype.fixCurrentTabIds'))
    assert.match(body, /pushClosedTab\(tab\)/, 'removeTabs 内没压栈')
    assert.ok(body.match(/pushClosedTab\(tab\)/g)?.length >= 1, 'removeTabs 至少一处压栈')
  })

  test('只有带连接可重建的 tab 才压栈', () => {
    assert.match(STORE, /if \(!tab \|\| !tab\.host\)/, '空/无 host 的快照没被拦下')
  })

  test('重开走 addTab（补新 id/status，不留旧状态）', () => {
    assert.match(STORE, /Store\.prototype\.reopenClosedTab = function \(\)/, '没有重开入口')
    assert.match(STORE, /store\.addTab\(stack\.shift\(\)\)/, '重开没走 addTab')
  })

  test('右键菜单在"关闭右侧"后挂"重新打开"，栈空时不可点', () => {
    assert.match(MENU, /reopenClosedTab/, '菜单里没有"重新打开"项')
    assert.match(MENU, /\(window\.store\.closedTabs \|\| \[\]\)\.length > 0/, '没有"栈非空才可点"的门')
    assert.match(MENU, /window\.store\.reopenClosedTab\(\)/, '菜单 handler 没接到 store')
  })

  test('两条词条中英文都在（来源标题）', () => {
    const count = (key) => (LOCALES.match(new RegExp(key + '\\s*:', 'g')) || []).length
    assert.equal(count('reopenClosedTab'), 2, 'reopenClosedTab 应中英各一条')
  })
})

function closedTabsPruneHas (src, field) {
  const start = src.indexOf('const closedTabsPrune = [')
  const end = src.indexOf(']', start)
  return src.slice(start, end).includes(`'${field}'`)
}

// closeTabsBatch 是 A 类（上游没有的本地收尾）→ 只在 tab-local.js 里。
// 取到 extendTabLocalApis 之前，避免把同文件后面的方法体也算进这一段。
function closeTabsBatchBody () {
  const start = TAB_LOCAL.indexOf('export async function closeTabsBatch')
  const end = TAB_LOCAL.indexOf('export function extendTabLocalApis', start)
  return TAB_LOCAL.slice(start, end)
}

// 在逻辑单元（宿主 + 外提文件）里取某个 Store.prototype 方法体；
// A 类（tab-local.js）与 B 类（tab.js）都能取到，谁都不许有第二份（见契约⑤）
function prototypeBody (name) {
  const start = STORE.indexOf(`Store.prototype.${name} = function`)
  const end = STORE.indexOf('Store.prototype.', start + 1)
  return STORE.slice(start, end < 0 ? STORE.length : end)
}

// 某个方法定义在逻辑单元里出现几次（1 = 正常；0 = 被删了；2 = 外提后宿主没删干净）
function prototypeCount (name) {
  return (STORE.match(new RegExp(`Store\\.prototype\\.${name} = function`, 'g')) || []).length
}

describe('P-8 收口：批量关闭复用 delTab 的收尾，色卡复用创建时那一张', () => {
  test('四条批量关闭路径都在，只按 batch 过滤且都走统一收尾', () => {
    // 按 A/B 分类读对应物理文件：B 类（closeTabsRight / closeOtherTabs）是上游
    // 方法体就地改写，留宿主；A 类（closeTabsLeft / closeAllTabs）是上游没有的
    // 本地能力，批次 3 外提到 tab-local.js
    const cases = [
      ['closeTabsRight', STORE_HOST],
      ['closeOtherTabs', STORE_HOST],
      ['closeTabsLeft', TAB_LOCAL],
      ['closeAllTabs', TAB_LOCAL]
    ]
    for (const [name, src] of cases) {
      const start = src.indexOf(`Store.prototype.${name} = function`)
      assert.ok(start > -1, `缺 ${name}（应出现在 ${src === STORE_HOST ? 'store/tab.js' : 'store/tab-local.js'}）`)
      const rest = src.slice(start + 1)
      const next = rest.indexOf('Store.prototype.')
      const body = next < 0 ? rest : rest.slice(0, next)
      assert.match(body, /batch === targetBatch|batch === currentBatch/, `${name} 应按 batch 过滤，不越窗格`)
      assert.match(body, /closeTabsBatch\(/, `${name} 没走统一收尾`)
      assert.doesNotMatch(body, /tabs\.splice/, `${name} 还在自己 splice，收尾会漏`)
    }
  })

  test('closeTabsLeft 在非首 tab 才出现（index > 0 门）', () => {
    assert.match(MENU, /index > 0 && \{/, 'closeTabsLeft 应按 index>0 门控')
    assert.match(MENU, /key: 'closeTabsLeft'/, '菜单缺 closeTabsLeft')
    assert.match(MENU, /key: 'closeAllTabs'/, '菜单缺 closeAllTabs')
    assert.match(MENU, /store\.closeTabsLeft/, 'closeTabsLeft 没接 store')
    assert.match(MENU, /store\.closeAllTabs/, 'closeAllTabs 没接 store')
  })

  test('缺口②：统一收尾逐条过 txCloseGuards，某条取消就停止后续', () => {
    const body = closeTabsBatchBody()
    assert.match(body, /store\.txCloseGuards/, '批量关闭没读事务守卫')
    assert.match(body, /if \(!ok\) \{/, '守卫返回值没判')
    assert.match(body, /break/, '取消后没停止后续')
    assert.match(body, /store\.tabs\.some\(t => t\.id === tab\.id\)/, '守卫弹窗期间被别的路径关掉的条没复查')
  })

  test('缺口③：关完按 batch 收空窗格，并收敛广播态', () => {
    const body = closeTabsBatchBody()
    assert.match(body, /autoClosePaneIfEmpty/, '批量关闭没接 autoCloseEmptyPane')
    assert.match(body, /onBroadcastTabClosed/, '批量关闭没收敛广播态')
  })

  test('缺口④：空窗格的活动指针置空，不留悬空 id', () => {
    // fixCurrentTabIds 是 B 类 → 只在宿主 tab.js
    const body = prototypeBody('fixCurrentTabIds')
    assert.ok(STORE_HOST.includes('Store.prototype.fixCurrentTabIds = function'), 'fixCurrentTabIds 不在宿主 tab.js')
    assert.match(body, /liveBatches/, '没有按窗格统计剩余页签')
    assert.match(body, /store\['activeTabId' \+ batch\] = ''/, '空窗格指针没置空')
  })

  test('缺口⑤：菜单派发有 this[key] 兜底，没有同名方法不再抛 TypeError', () => {
    assert.match(MENU, /const handler = this\[key\]/, 'onContextMenu 没取 handler')
    assert.match(MENU, /typeof handler !== 'function'/, 'onContextMenu 没兜底')
    assert.match(MENU, /handler\.call\(this\)/, 'onContextMenu 没走兜底调用')
  })

  test('色卡复用创建时那一张：菜单项只负责弹出，卡片本体在 components/common', () => {
    // 批次 3 外提：色卡 import / 菜单项 / 弹出方法都在 tab-menu-local.jsx。
    // 签名按外提后的规范形态锁（class field 箭头 → 原型方法，见该文件头注释），
    // 同时锁"宿主确实调用了安装器"——只锁方法体不锁接线的话，安装器忘调 = 全绿但运行时没有这个方法。
    assert.match(MENU, /import \{ ColorCard \} from '\.\.\/common\/color-card\.jsx'/, '页签没用公共色卡')
    assert.match(MENU, /key: 'setColor'/, '菜单缺 setColor')
    assert.match(MENU, /Tab\.prototype\.setColor = function \(\) \{/, 'setColor 没有对应方法')
    assert.match(MENU_HOST, /extendTabMenuLocalApis\(Tab\)/, 'tab.jsx 没调用菜单安装器（方法不会挂到原型）')
    assert.match(MENU, /renderColorCard/, '色卡没挂到页签上')
    assert.match(MENU, /tab-color-anchor/, '色卡锚点没留')
    // 拖动取色器不再塞在菜单项里（菜单一点就关，卡片必须活在菜单之外）
    assert.doesNotMatch(MENU, /ColorPicker/, '页签侧（tab.jsx / tab-menu-local.jsx）还在直接用 antd ColorPicker')
    // 行尾色块是卡片的落点（setColor 量它的矩形），样式只在 tabs.styl 定义一次；
    // 上一版在 sys-menu.styl 里还有一份同名旧定义（那时候色块真是内嵌取色器），已删
    assert.match(TABS_STYL, /\.tab-context-color-swatch/, '菜单行尾色块没样式，锚点量不到矩形')
    assert.doesNotMatch(SYS_MENU_STYL, /\.tab-context-color-item/, 'sys-menu.styl 里不该再有一份同名定义')
    assert.match(CARD, /export function ColorCard/, '公共色卡没导出')
    assert.match(CARD, /defaultColors/, '色卡没用公共色值表')
    assert.match(PICKER, /import \{ ColorCard \} from '\.\.\/\.\.\/common\/color-card\.jsx'/, '书签表单没用同一张色卡')
  })

  test('缺口①：设过色才有"清除页签颜色"，清除是删字段', () => {
    assert.match(MENU, /tab\.color && \{/, '清除项没按已设色门控')
    assert.match(MENU, /key: 'clearTabColor'/, '菜单缺 clearTabColor')
    assert.match(MENU, /delete this\.props\.tab\.color/, '清除没删字段（删字段才回到默认色）')
  })

  test('hex 输入跟着外部换色刷新草稿（书签那张卡不销毁重挂，不能显示上一个色）', () => {
    assert.match(HEX_INPUT, /useEffect\(/, 'HexInput 不再同步外部 value')
    // 只在"value 真的变过"时覆盖：否则用户打到一半会被自己没提交的输入顶回去
    assert.match(HEX_INPUT, /if \(nv !== seen\)/, 'HexInput 无条件覆盖草稿')
    assert.match(HEX_INPUT, /const \[seen, setSeen\]/, 'HexInput 没有记住上次见过的 value')
  })

  test('色卡 24 色、不重复，random 仍在', () => {
    const hexes = (PALETTE.match(/'#[0-9a-f]{6}'/g) || [])
    assert.equal(hexes.length, 24, `色卡应是 24 色，实际 ${hexes.length}`)
    assert.equal(new Set(hexes).size, 24, '色卡有重复色值')
    assert.match(CARD, /\[\.\.\.defaultColors, 'random'\]/, '色卡少了 random')
  })

  test('词条中英各一条', () => {
    for (const key of ['closeTabLeft', 'closeAllTabs', 'setTabColor', 'clearTabColor']) {
      const count = (LOCALES.match(new RegExp(key + '\\s*:', 'g')) || []).length
      assert.equal(count, 2, `${key} 应中英各一条，实际 ${count}`)
    }
  })
})
