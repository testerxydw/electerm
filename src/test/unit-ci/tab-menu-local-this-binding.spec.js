/**
 * 护栏：**安装器方法不能被当"值"传出去**（会丢 this）。
 *
 * 因果（这是一次真实回归，不是假想）：
 * 批次 3 外提（`43863dc98`）把 `tab.jsx` 里的类字段箭头
 *
 *   handleColorCommit = (color) => { this.props.tab.color = color; … }   // 自动绑定
 *
 * 变成了原型方法
 *
 *   Tab.prototype.handleColorCommit = function (color) { this.props.tab.color = color }  // 不绑定
 *
 * 于是 `<ColorCard onCommit={this.handleColorCommit} />` 从"传一个已绑定的函数"
 * 变成了"把原型方法当值传出去"：ColorCard 调用它时 `this === undefined`
 * （ESM 严格模式），`this.props` 直接抛
 * `TypeError: Cannot read properties of undefined (reading 'props')`。
 * 症状是 QA 实机点出来的：右键页签 → 设置颜色 → 点色卡 → 颜色不生效、
 * "清除页签颜色"永不出现。
 *
 * 为什么这一类断言能挡住它：this 丢失**不会**在"方法存在/源码文本/单测"三层
 * 露出任何痕迹 —— 方法确实存在、`this.props.tab.color = …` 这行源码也一字未变，
 * 只有"它是怎么被**接线**的"变了。所以必须直接检查接线形态：
 * 安装器方法名只允许出现在 `this.<name>(…)` 这种**调用**位置，
 * 不允许出现在 `={this.<name>}` / `[this.<name>]` / `: this.<name>` 这类**取值**位置。
 *
 * 本仓没有 DOM 渲染设施（同 db-grid-scroll.spec.js 口径：抽真实源码做漂移守卫），
 * 所以这里是静态断言而不是点击测试。它能覆盖"接线形态"这一层，
 * 覆盖不到"运行时 this 到底是什么" —— 那一层靠 QA 的实机探针。
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const read = p => fs.readFileSync(path.join(REPO, p), 'utf8')

// 四个"安装器模式"文件：方法以 `X.prototype.name = function` 挂在宿主原型上，
// 都不是类字段箭头，因此都没有自动绑定的 this。
const INSTALLERS = [
  { file: 'src/client/components/tabs/tab-menu-local.jsx', host: 'Tab' },
  { file: 'src/client/store/tab-local.js', host: 'Store' },
  { file: 'src/client/store/common-local.js', host: 'Store' },
  { file: 'src/app/server/session-ssh/tunnel-runtime.js', host: 'TerminalSsh' }
]

/**
 * 剥掉注释。
 *
 * 必须剥：修复代码里会**引述**坏写法（`// 不要写成 onChange={this.foo}`），
 * 不剥的话护栏会被自己的说明文字绊倒，然后下一个人就把说明删了。
 * `//` 前一个字符是 `:` 时视为 URL（`http://`），不剥。
 *
 * @param {string} source 源码
 * @returns {string} 只剩代码的文本（行数保持不变）
 */
function stripComments (source) {
  const noBlock = source.replace(/\/\*[\s\S]*?\*\//g, block => block.replace(/[^\n]/g, ''))
  return noBlock
    .split('\n')
    .map(line => {
      const at = line.search(/(^|[^:])\/\//)
      return at === -1 ? line : line.slice(0, at + 1)
    })
    .join('\n')
}

/**
 * 从安装器文件里抽出它挂到原型上的方法名。
 * @param {string} source 安装器源码
 * @returns {string[]} 方法名（去重、排序）
 */
function installerMethodNames (source) {
  const names = new Set()
  for (const m of source.matchAll(/\.prototype\.(\w+) = function/g)) {
    names.add(m[1])
  }
  return [...names].sort()
}

/**
 * 找出"把安装器方法当值取用"的位置（丢 this 的接线形态）。
 *
 * 允许：`this.foo(…)`（调用，接收者在场）
 * 允许：`this.foo.bar`（取属性，与方法绑定无关）
 * 禁止：`={this.foo}`、`[this.foo]`、`: this.foo`、`, this.foo`、`(this.foo)`
 *        —— 这些都是把函数**本身**传出去，接收者丢失
 *
 * @param {string} source 已剥注释的源码
 * @param {string[]} names 安装器方法名
 * @returns {Array<{line: number, text: string}>} 命中位置
 */
function bareReferences (source, names) {
  const hits = []
  const lines = source.split('\n')
  for (let i = 0; i < lines.length; i++) {
    for (const name of names) {
      // 后面紧跟 `(` 的是调用（安全）；后面紧跟 `.` 或标识符字符的是另一个名字
      const re = new RegExp(`this\\.${name}(?![\\w.])(?!\\s*\\()`)
      if (re.test(lines[i])) {
        hits.push({ line: i + 1, text: lines[i].trim() })
      }
    }
  }
  return hits
}

/** 取一个原型方法的函数体（到下一个顶格 `\n  }\n` 为止）。 */
function prototypeBody (source, name) {
  const start = source.indexOf(`.prototype.${name} = function`)
  if (start < 0) return null
  const end = source.indexOf('\n  }\n', start)
  return end < 0 ? source.slice(start) : source.slice(start, end)
}

describe('安装器方法不许当值传出去（this 丢失护栏）', () => {
  const menuSource = read('src/client/components/tabs/tab-menu-local.jsx')
  const menuNames = installerMethodNames(menuSource)

  it('检查逻辑自身不是空转：认出坏形态、放过调用形态、剥掉注释里的坏样例', () => {
    // 空循环/恒真断言是最常见的"假绿"，先证明 bareReferences 真的会分辨
    assert.equal(bareReferences('onChange={this.foo}', ['foo']).length, 1, '取值形态必须被抓到')
    assert.equal(bareReferences('[this.foo]', ['foo']).length, 1)
    assert.equal(bareReferences('fn: this.foo,', ['foo']).length, 1)
    assert.equal(bareReferences('this.foo(1)', ['foo']).length, 0, '调用形态必须放行')
    assert.equal(bareReferences('this.foo.bar', ['foo']).length, 0, '取属性必须放行')
    assert.equal(bareReferences('this.foobar', ['foo']).length, 0, '名字前缀相同不算')
    assert.equal(bareReferences(stripComments('// onChange={this.foo}'), ['foo']).length, 0,
      '注释里引述坏写法不能算违规，否则护栏会被自己的说明文字绊倒')
    assert.equal(bareReferences(stripComments('/* onChange={this.foo} */'), ['foo']).length, 0)
    assert.equal(bareReferences(stripComments("const u = 'http://x/y' // tail"), ['foo']).length, 0,
      'URL 里的 // 不能被当注释起点（否则会把后面的代码整段吞掉）')
    assert.equal(installerMethodNames('X.prototype.alpha = function () {}').join(), 'alpha')
  })

  it('tab-menu-local.jsx 里没有任何安装器方法被当值取用', () => {
    const hits = bareReferences(stripComments(menuSource), menuNames)
    assert.deepEqual(
      hits.map(hit => `${hit.line}: ${hit.text}`),
      [],
      '安装器方法只允许以 `this.<name>(…)` 调用；把函数本身传出去会丢 this，' +
      '调用方拿到的是 undefined 的 this（批次 3 的 handleColorCommit 回归就是这样）'
    )
  })

  it('点名校验：选色的两个回调必须是箭头包一层（这是本次回归的原点）', () => {
    const code = stripComments(menuSource)
    for (const name of ['handleColorChange', 'handleColorCommit']) {
      assert.ok(menuNames.includes(name), `${name} 必须仍由安装器挂在原型上`)
      // 它确实是"不绑定 this"的原型方法 —— 所以必须包一层
      assert.match(menuSource, new RegExp(`prototype\\.${name} = function`),
        `${name} 是原型方法（无自动绑定），传值时必须包箭头`)
      assert.match(code, new RegExp(`on(?:Change|Commit)=\\{[a-z] => this\\.${name}\\([a-z]\\)\\}`),
        `${name} 必须以箭头包装形态接线（如 \`onChange={c => this.${name}(c)}\`）`)
      assert.doesNotMatch(code, new RegExp(`on(?:Change|Commit)=\\{this\\.${name}\\}`),
        `不许写回 \`={this.${name}}\`：那是把原型方法当值传出去`)
    }
  })

  it('四个安装器的方法名都被扫到（新增方法自动纳入，不用改断言）', () => {
    const all = new Set()
    for (const { file } of INSTALLERS) {
      installerMethodNames(read(file)).forEach(name => all.add(name))
    }
    const names = [...all].sort()
    // 数量只是"扫描确实有输入"的粗校验，不锁死具体值（方法会增减）
    assert.ok(names.length >= 20, `四个安装器的方法总数异常偏少：${names.length}`)
    for (const must of ['handleColorChange', 'handleColorCommit', 'restoreOnline', 'moveTabToPane']) {
      assert.ok(names.includes(must), `${must} 必须在被扫描的方法集里`)
    }
  })

  it('当成事件监听器传出去的安装器方法，函数体里不许用 this', () => {
    // 项目既有约定（上游 store/tab.js 的 setOffline 就是这样）：挂在
    // addEventListener 上的原型方法靠 `window.store` 取依赖，而不是 `this` ——
    // 因为监听器被调用时 this 是事件目标（window/element），不是 store。
    // `store.restoreOnline` 是本地新增的同类用法，body 用 window.store，安全。
    const hits = []
    for (const { file } of INSTALLERS) {
      const source = stripComments(read(file))
      const names = installerMethodNames(source)
      for (const name of names) {
        const body = prototypeBody(source, name)
        if (!body) continue
        if (!/\bthis\.\w/.test(body)) continue
        // 用了 this 的方法：只要它在别处以"裸引用"形式接线，就是隐患
        // （必须用剥过注释的 source，否则会被修复处"引述坏写法"的注释绊倒）
        const used = bareReferences(source, [name])
        if (used.length) hits.push(`${file}#${name}`)
      }
    }
    assert.deepEqual(hits, [], '既用 this、又被当值传出去的安装器方法必须改（包箭头或改用 window.store）')
  })

  it('restoreOnline 走的是 window.store 约定，不是 this（所以挂在 online 事件上是安全的）', () => {
    const source = read('src/client/store/tab-local.js')
    const body = prototypeBody(stripComments(source), 'restoreOnline')
    assert.ok(body, '找得到 restoreOnline')
    assert.doesNotMatch(body, /\bthis\.\w/, 'restoreOnline 若改用 this，挂在 addEventListener 上就会拿到 window')
    assert.match(body, /window\.store|const \{ store \} = window/,
      'restoreOnline 必须从 window.store 取依赖')
  })
})
