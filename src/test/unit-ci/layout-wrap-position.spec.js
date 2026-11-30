// layout-wrap 定位守卫：单格布局用 margin-left: -var(--sidebar-inset) 把标签栏
// 拉到窗口左缘，因此 .layout-wrap 自己必须绝对定位、且**绝不能裁剪**。
//
// 两次回归：
// 1) 上游合并（475850cd7）丢掉 .layout-wrap 的 position absolute，
//    首格 rect 变成 x=-50，第一个 tab 被窗口裁掉；
// 2) 修 1 时把 overflow hidden 并进 .layout-wrap/.layout-item 共用块，
//    .layout-wrap 从 x=侧栏宽 起按自身盒子裁剪，负 margin 拉出来的
//    0~侧栏宽 那段被剪，首个 tab 恰好缺“左栏那么宽”。
//
// 上游写法：position/background 归共用块，overflow hidden 只给 .layout-item。
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const stylPath = path.resolve(__dirname, '../../client/components/layout/layout.styl')
const styl = fs.readFileSync(stylPath, 'utf8')

// 取列 0 顶层规则块的声明体：头部必须顶格，声明行必须缩进。
// 头部里带 \n 表示多选择器共用同一声明体（如 ".layout-wrap\n.layout-item"）；
// 命中处前一行若仍是选择器（如共用块里的 ".layout-item"），说明这是别名行，跳过。
function blockOf (src, header) {
  const lines = src.split('\n')
  const want = header.split('\n')
  const isSelector = line => !!line && !line.startsWith(' ') && !line.startsWith('\t') &&
    !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('@') &&
    line.indexOf(':') < 0
  for (let i = 0; i <= lines.length - want.length; i++) {
    if (!want.every((w, k) => lines[i + k] === w)) continue
    // 命中处的上一行若也是顶格选择器，说明只是共用块里的别名行，不是独立规则
    if (i > 0 && isSelector(lines[i - 1])) continue
    const body = []
    let j = i + want.length
    while (j < lines.length && /^[ \t]/.test(lines[j])) body.push(lines[j++])
    if (body.length) return [...want, ...body].join('\n')
  }
  return null
}

const shared = blockOf(styl, '.layout-wrap\n.layout-item')
const item = blockOf(styl, '.layout-item')

describe('layout-wrap-position: 负 margin 依赖容器绝对定位且不被裁剪', () => {
  it('layout.styl 必须把 .layout-wrap 与 .layout-item 一起绝对定位', () => {
    assert.ok(shared, '未找到 .layout-wrap / .layout-item 共用的定位规则块')
    assert.match(shared, /position absolute/,
      '.layout-wrap 缺 position absolute（负 margin 会把首格推出窗口）')
    assert.match(shared, /background var\(--main\)/, '共用块缺 background')
  })

  it('.layout-wrap 不得带 overflow 裁剪（会剪掉首格负 margin 的溢出）', () => {
    assert.doesNotMatch(shared, /overflow(?:-x|-y)?\s+(?:hidden|auto|scroll)/,
      '共用块出现 overflow：单格首段会被 .layout-wrap 剪掉“左栏那么宽”')
  })

  it('.layout-item 必须自己 overflow hidden（裁剪归格子，不归容器）', () => {
    assert.ok(item, '未找到 .layout-item 独立规则块')
    assert.match(item, /overflow hidden/, '.layout-item 需要 overflow hidden 收住格子内容')
  })
})
