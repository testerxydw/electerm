/**
 * 沙箱夹具的 bundler-only 资源桩（`.png` 一类）—— **自证 spec**。
 *
 * 为什么需要这条 spec：资源桩的作用是"让一整族测试从死变活"，而那种改动的
 * 失败形态恰好是**静默的** —— 桩没写进去、或写进去了但没被解析到，后果是
 * 后面那些 agent spec 继续以 `ERR_UNKNOWN_FILE_EXTENSION` 红着，看起来像
 * "又一个坏测试"，没人会去怀疑夹具。所以这里不靠"agent spec 绿了所以桩应该
 * 生效了"，而是**逐层证明**：
 *
 *   ① `rewriteSpecifiers` 的改写规则（含顺序反例：`./x.png` 不许变成 `./x.png.js`）
 *   ② 桩包真的落在沙箱的 `node_modules/` 下、且内容是 ESM 可求值的
 *   ③ **端到端**：在沙箱里真实 import `common/constants.js`，它的
 *      `logoPath1` 由 png 的默认导出拼出来 —— 拿到 `''` 才说明 png 真的
 *      解析到了桩，而不是"模块没加载所以没报错"
 *   ④ 反向护栏：仓库里的 `constants.js` 一个字没被改（桩只发生在沙箱副本里，
 *      基线不许动）
 */

const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const {
  buildAgentSandbox,
  rewriteSpecifiers,
  ASSET_STUB_SPECIFIER,
  ASSET_STUB_SOURCE
} = require('../fixtures/agent-esm-sandbox')

const ROOT = path.join(__dirname, '..', '..')
const CONSTANTS = path.join(ROOT, 'client/common/constants.js')

/**
 * 建一个沙箱、在给定 window 桩下 import 沙箱里的某个模块，然后清理。
 * @param {string} relInSandbox 沙箱内相对路径
 * @param {object} windowStub 求值前装到 global.window 的对象
 * @returns {Promise<object>} 模块命名空间
 */
async function importInSandbox (relInSandbox, windowStub) {
  const prev = global.window
  const sb = buildAgentSandbox()
  global.window = windowStub
  try {
    return await import(pathToFileURL(path.join(sb.dir, relInSandbox)).href)
  } finally {
    if (prev === undefined) {
      delete global.window
    } else {
      global.window = prev
    }
    sb.cleanup()
  }
}

describe('沙箱资源桩（bundler-only 资源）', () => {
  test('自证①：资源导入改指向桩，相对导入照旧补 .js', () => {
    const cases = [
      // bundler-only 资源：裸包名、相对路径、大写扩展名都要命中
      ["import a from '@electerm/electerm-resource/res/imgs/x.png'", "import a from 'ea-asset-stub'"],
      ["import a from './x.png'", "import a from 'ea-asset-stub'"],
      ["import a from '../a/b.JPG'", "import a from 'ea-asset-stub'"],
      ["export { default } from './logo.svg'", "export { default } from 'ea-asset-stub'"],
      // 非资源：相对导入照旧补 .js，裸包名一个字符都不动
      ["import a from './foo'", "import a from './foo.js'"],
      ["import a from './foo.js'", "import a from './foo.js'"],
      ["import a from 'nanoid'", "import a from 'nanoid'"],
      ["import a from '@scope/pkg/sub'", "import a from '@scope/pkg/sub'"]
    ]
    for (const [input, expected] of cases) {
      assert.equal(
        rewriteSpecifiers(input),
        expected,
        `改写规则不符：${input}`
      )
    }
  })

  test('自证①b：单趟判断 —— ./x.png 不许被补成 ./x.png.js', () => {
    // 分两趟（先补 .js、再判资源）的写法在这里必然翻车：`./x.png` 先变
    // `./x.png.js`，第二趟就认不出它是资源了。这条就是那个顺序的护栏。
    const out = rewriteSpecifiers("import a from './x.png'")
    assert.equal(out, "import a from 'ea-asset-stub'")
    assert.ok(!out.includes('.png.js'), `资源被当成 JS 补了扩展名：${out}`)
  })

  test('自证②：桩包写进了沙箱的 node_modules，且是 ESM 可求值的', () => {
    const sb = buildAgentSandbox()
    try {
      const pkgDir = path.join(sb.dir, 'node_modules', ASSET_STUB_SPECIFIER)
      const pkgJson = path.join(pkgDir, 'package.json')
      const indexPath = path.join(pkgDir, 'index.js')
      assert.ok(fs.existsSync(pkgJson), `桩的 package.json 不存在：${pkgJson}`)
      assert.ok(fs.existsSync(indexPath), `桩的 index.js 不存在：${indexPath}`)
      const meta = JSON.parse(fs.readFileSync(pkgJson, 'utf8'))
      assert.equal(meta.type, 'module', '没有 type: module，Node 会按 CJS 解析 `export default` 直接语法错')
      assert.equal(meta.main, 'index.js')
      assert.equal(meta.name, ASSET_STUB_SPECIFIER)
      assert.equal(fs.readFileSync(indexPath, 'utf8'), ASSET_STUB_SOURCE)
      // 诊断输出：真的把路径打出来，而不是"测试绿了就说明写对了"
      console.log(`      [fixture] asset stub => ${path.relative(ROOT, pkgDir)}  (export default '')`)
    } finally {
      sb.cleanup()
    }
  })

  test('自证③：端到端 —— 沙箱里 constants.js 拿到的是桩值，不是真路径', async () => {
    // constants.js:19 `logoPath1 = logoPath1Ref.replace(/^\//, '') + '?ver=' + packInfo.version`
    // logoPath1Ref 来自 png 的默认导出。桩是 `''`，所以结果必然是 `?ver=<版本>`：
    // 只要它带任何路径片段，就说明 png 没被换成桩（或者根本没被 import 到）。
    const mod = await importInSandbox('client/common/constants.js', {
      et: { packInfo: { version: '9.9.9' } },
      pre: { packInfo: {} },
      navigator: {},
      innerWidth: 1200
    })
    assert.equal(
      mod.logoPath1,
      '?ver=9.9.9',
      `constants.js 里的 png 默认导出不是桩值（拿到 ${JSON.stringify(mod.logoPath1)}）`
    )
    assert.equal(mod.logoPath2, '?ver=9.9.9')
    assert.equal(mod.logoPath3, '?ver=9.9.9')
  })

  test('自证④：仓库里的 constants.js 一个字没被改（桩只发生在沙箱副本）', () => {
    const src = fs.readFileSync(CONSTANTS, 'utf8')
    assert.match(
      src,
      /from '@electerm\/electerm-resource\/res\/imgs\/electerm-round-128x128\.png'/,
      '基线里的 png 导入被改写了 —— 桩必须只作用于沙箱副本'
    )
    assert.match(src, /from '@electerm\/electerm-resource\/res\/imgs\/electerm\.png'/)
    assert.ok(
      !src.includes(ASSET_STUB_SPECIFIER),
      `源码里出现了桩名 ${ASSET_STUB_SPECIFIER} —— 那说明有人把桩写回了产品代码`
    )
  })
})
