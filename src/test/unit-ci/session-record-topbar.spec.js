// T5-4d 录制开关上顶栏契约守护
// 拦截：按钮被移除、manate 追踪链断裂(recording prop 不再来自父级 recState)、
//       回调改直连 store(绕过 session.jsx 追踪点)、图标/文案与右键菜单不一致
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const clientRoot = path.resolve(__dirname, '../../client')
const read = p => fs.readFileSync(path.join(clientRoot, p), 'utf8')

const controlJsx = read('components/session/session-control.jsx')
const sessionJsx = read('components/session/session.jsx')

/**
 * 按标记切片，起点先断言命中。
 *
 * `indexOf` 找不到返回 -1，而 `slice(-1, n)` 不报错、静默返回空串 —— 之后
 * 断言失败会把矛头指向产品代码（2026-12-01 就是这样：`// ---- mobile ----`
 * 标记缺失 → 移动端切片取空 → 报「extraIcons 未挂载」，其实产品一行没少）。
 * 凡是 indexOf 的结果当 slice 起点用，都必须先 >= 0。
 * @param {string} src 文本
 * @param {string} from 起点标记
 * @param {string} [to] 终点标记；省略则切到末尾
 * @returns {string} 切片
 */
function sliceFrom (src, from, to) {
  const start = src.indexOf(from)
  assert.ok(start >= 0, `找不到切片起点：${from}`)
  if (to === undefined) {
    return src.slice(start)
  }
  const end = src.indexOf(to, start)
  assert.ok(end > start, `找不到切片终点：${to}`)
  return src.slice(start, end)
}

describe('session-record-topbar: session-control.jsx 契约', () => {
  it('renderRecordIcon 存在, active 态绑定 recording prop', () => {
    assert.match(controlJsx, /function renderRecordIcon \(\)/,
      'renderRecordIcon 缺失')
    const seg = sliceFrom(controlJsx, 'function renderRecordIcon', 'function renderWrapIcon')
    assert.match(seg, /active: recording/, 'active 态必须绑定 recording prop')
    assert.match(seg, /onClick: toggleSessionRecord/, 'onClick 必须走 props 回调')
  })

  it('图标与右键菜单同款: 录制中 StopOutlined, 未录 PlayCircleFilled', () => {
    const seg = sliceFrom(controlJsx, 'function renderRecordIcon', 'function renderWrapIcon')
    assert.match(seg, /recording \? <StopOutlined/, '录制中应为 StopOutlined')
    assert.match(seg, /: <PlayCircleFilled/, '未录应为 PlayCircleFilled')
  })

  it('文案复用 locales 既有 key: record / stopRecord', () => {
    const seg = sliceFrom(controlJsx, 'function renderRecordIcon', 'function renderWrapIcon')
    assert.match(seg, /e\(recording \? 'stopRecord' : 'record'\)/)
  })

  it('桌面栏与移动端 extraIcons 均已挂载', () => {
    const desktop = sliceFrom(controlJsx, '// ---- desktop')
    assert.match(desktop, /\{renderRecordIcon\(\)\}/, '桌面栏未挂载')

    // 移动端不是直接渲染录制图标：它经 renderMoreMenu() → extraIcons 间接挂载。
    // 所以第一跳钉「移动端走 Popover 菜单」，第二跳才钉「菜单的 extraIcons 里有录制图标」。
    // 之前这里直接断言移动端段含 {renderRecordIcon()} —— 段内本来就没有这行，
    // 加上 `// ---- mobile ----` 标记缺失导致切片取空，红得完全看不出真因。
    const mobile = sliceFrom(controlJsx, '// ---- mobile', '// ---- desktop')
    assert.match(mobile, /\{renderMoreMenu\(\)\}/, '移动端未走 Popover 菜单')

    const extraIcons = sliceFrom(controlJsx, 'function renderMoreMenu', 'const settings =')
    assert.match(extraIcons, /\{renderRecordIcon\(\)\}/, '移动端 extraIcons 未挂载录制图标')
    assert.match(extraIcons, /isActive && isMobile &&/, 'extraIcons 必须受 isActive 与 isMobile 双重条件约束')
  })
})

describe('session-record-topbar: session.jsx 追踪链契约', () => {
  it('recording prop 来自父级 render 读 recState (manate 追踪点)', () => {
    // T5-4c 已确立的模式: 函数组件自身读 store 不触发 re-render,
    // 必须由 session.jsx render 读取后以 prop 下传
    assert.match(sessionJsx, /recording=\{!!rec\}/,
      'recording prop 必须来自 render 里的 rec 变量')
    assert.match(sessionJsx, /const rec = window\.store\.recState\[this\.props\.tab\.id\]/,
      '父级 render 未读 recState, 顶栏按钮开/停后将不刷新')
  })

  it('回调走 store.toggleSessionRecord (与右键菜单/浮层同一入口)', () => {
    assert.match(sessionJsx, /toggleSessionRecord=\{\(\) => window\.store\.toggleSessionRecord\(this\.props\.tab\.id\)\}/)
  })
})
