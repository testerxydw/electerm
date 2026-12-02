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
// 批次 6（A 类外提）：`renderRecordIcon` / `renderWrapIcon` 的实现已搬到 session-bar-local.jsx。
// 本 spec 因此**跨两个文件**读，归属决定读取目标：
//   - renderer 的**函数体**（active 态、图标选择、文案、暂停三态）→ barLocalJsx；
//   - **挂载点**（desktop return / extraIcons 里怎么调）→ controlJsx（宿主）。
// 搬到哪儿就从哪儿读；把这两者弄反会让断言要么红得莫名，要么（反向写法时）静默失效。
const barLocalJsx = read('components/session/session-bar-local.jsx')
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
    // 字面量跟随签名（不是放宽）：外提后入参变 `(ctx)`，`function renderRecordIcon ()`
    // 已不可能出现；判据仍是「这个 renderer 有定义」。读取目标同时也是断言的一部分：
    // 指向宿主会红 —— 宿主的定义已随函数搬到 session-bar-local.jsx。
    assert.match(barLocalJsx, /function renderRecordIcon \(ctx\)/,
      'renderRecordIcon 缺失')
    const seg = sliceFrom(barLocalJsx, 'function renderRecordIcon', 'function renderWrapIcon')
    assert.match(seg, /active: recording\b/, 'active 态必须绑定 recording prop')
    assert.match(seg, /onClick: toggleSessionRecord\b/, 'onClick 必须走 props 回调')
  })

  it('图标与右键菜单同款: 录制中 StopOutlined, 未录 PlayCircleFilled', () => {
    const seg = sliceFrom(barLocalJsx, 'function renderRecordIcon', 'function renderWrapIcon')
    assert.match(seg, /recording \? <StopOutlined\b/, '录制中应为 StopOutlined')
    assert.match(seg, /: <PlayCircleFilled\b/, '未录应为 PlayCircleFilled')
  })

  it('文案复用 locales 既有 key: record / stopRecord', () => {
    const seg = sliceFrom(barLocalJsx, 'function renderRecordIcon', 'function renderWrapIcon')
    assert.match(seg, /e\(recording \? 'stopRecord' : 'record'\)/)
  })

  it('桌面栏与移动端 extraIcons 均已挂载', () => {
    const desktop = sliceFrom(controlJsx, '// ---- desktop')
    // 字面量跟随调用形态（不是放宽）：挂载点改为传 barCtx，`{renderRecordIcon()}` 匹不到；
    // 判据仍是「desktop return 里挂载了录制图标」。
    assert.match(desktop, /\{renderRecordIcon\(barCtx\)\}/, '桌面栏未挂载')

    // 移动端不是直接渲染录制图标：它经 renderMoreMenu() → extraIcons 间接挂载。
    // 所以第一跳钉「移动端走 Popover 菜单」，第二跳才钉「菜单的 extraIcons 里有录制图标」。
    // 之前这里直接断言移动端段含 {renderRecordIcon()} —— 段内本来就没有这行，
    // 加上 `// ---- mobile ----` 标记缺失导致切片取空，红得完全看不出真因。
    const mobile = sliceFrom(controlJsx, '// ---- mobile', '// ---- desktop')
    assert.match(mobile, /\{renderMoreMenu\(\)\}/, '移动端未走 Popover 菜单')

    const extraIcons = sliceFrom(controlJsx, 'function renderMoreMenu', 'const settings =')
    assert.match(extraIcons, /\{renderRecordIcon\(barCtx\)\}/, '移动端 extraIcons 未挂载录制图标')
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
