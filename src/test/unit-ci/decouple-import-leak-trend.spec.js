/**
 * `Import_leak` 的趋势对照口径：多打一个数，但不放松门禁。
 *
 * 背景（2026-12-02，L3 整文件 fork 落地之后）
 * ==========================================
 * `Import_leak` 的口径是"**新增文件** import 了本地已改的上游文件"。整文件 fork
 * 会一次性做两件事：
 *   ① 把本地实现 `cp` 成 `foo-local.js` —— 它是新增文件，照原样 import 同一批
 *      本地已改模块，每条边记一次 leak；
 *   ② 把宿主 `foo.js` 还原成上游原文 —— 宿主退出「本地已改」集合，它自己不再
 *      import 任何本地东西，原来那些边不再被计。
 * 所以 fork **必然**抬高这个数，抬多少只取决于被 fork 的文件原来 import 了几个
 * 本地模块，跟"解耦做得好不好"无关。一轮 4 个 fork 就把它从 57 抬到 72，
 * 门禁天花板被永久抬高 15 —— 下次再涨 15，没人会注意到。
 *
 * 为什么不直接把 `-local.*` 从门禁口径里剔掉
 * ========================================
 * 那等于给"以后有人把新文件命名成 `foo-local.js` 来躲门禁"留了一道后门：
 * 门禁看不见它，而"解耦"这件事的本质恰恰是**新增文件不许依赖已改的上游模块**。
 * 所以门禁口径一个字不改，另打一个 `importLeakProductCountExcludingLocal`
 * 只做趋势观察 —— 以后判断"这次的增量是 fork 造成的，还是真的新增了跨边界依赖"
 * 有数据，而不是靠推理。
 *
 * 本 spec 锁四件事（都是"只加输出、不动判定"这件事的护栏）
 * ====================================================
 *   1. `isLocalImplPath` 只认 `-local.<ext>` 结尾，不误伤 `foo-localagent.js`
 *      这种近似名，也不把 `foo-local.jsx.bak` 当成实现文件；
 *   2. 新键**不在** `GATE_KEYS` 里 —— 它因此不会被 `--update-baseline` 写进
 *      `baseline.json`，真基线不会被这次改动碰一个字；
 *   3. 门禁比较仍然只读 `importLeakProductCount`，失败信息里不出现新键名；
 *   4. 新键确实被算出来并进了报告与人读输出（否则"加了趋势"只是句空话）。
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const REPO = path.resolve(__dirname, '../../..')
const GUARD_REL = 'src/build/bin/decouple-guard.js'
const read = p => fs.readFileSync(path.join(REPO, p), 'utf8')

const GUARD = path.join(REPO, GUARD_REL)
// 入口自带 `require.main === module` 守卫，require 进来只拿函数，不跑门禁
const { isLocalImplPath, GATE_KEYS } = require(GUARD)

const KEY = 'importLeakProductCountExcludingLocal'

describe('Import_leak 趋势口径：-local.* 的识别', () => {
  it('`-local.<ext>` 结尾的才是本地实现', () => {
    for (const rel of [
      'src/client/components/session/session-bar-local.jsx',
      'src/client/components/setting/keywords-form-local.jsx',
      'src/client/store/tab-local.js'
    ]) {
      assert.equal(isLocalImplPath(rel), true, `${rel} 应当被识别为本地实现`)
    }
  })

  it('近似名不算（否则趋势数会悄悄变好看）', () => {
    for (const rel of [
      'src/client/components/x/foo-localagent.js', // 没有 `-local.`，只有 `-local`
      'src/client/components/x/local.js', // 反过来
      'src/client/components/x/foo-local.jsx.bak', // 结尾不是 `.<ext>`
      'src/client/components/x/foo-local.', // 没有扩展名
      'src/client/components/x/foo.js'
    ]) {
      assert.equal(isLocalImplPath(rel), false, `${rel} 不该被当成本地实现`)
    }
  })

  it('null / undefined / 空串不抛错也不算命中', () => {
    assert.equal(isLocalImplPath(null), false)
    assert.equal(isLocalImplPath(undefined), false)
    assert.equal(isLocalImplPath(''), false)
  })
})

describe('趋势口径只做观察：不写基线、不参与门禁判定', () => {
  const source = read(GUARD_REL)

  it('新键不在 GATE_KEYS 里 —— 因此 --update-baseline 不会把它写进基线', () => {
    assert.equal(
      GATE_KEYS.includes(KEY),
      false,
      `${KEY} 一旦进了 GATE_KEYS，--update-baseline 就会把它写进 baseline.json：` +
      '那等于给趋势数设了一个会随每次写入漂移的"基线"，' +
      '而它本来只是观察值。要写基线请先想清楚它该不该被门禁管。'
    )
  })

  it('真仓库基线的 gate 键仍然只有原来那些（这次改动没碰 baseline.json）', () => {
    const baseline = JSON.parse(read('src/build/decouple/baseline.json'))
    assert.deepEqual(
      Object.keys(baseline.gate).sort(),
      GATE_KEYS.slice().sort(),
      'baseline.gate 的键必须与 GATE_KEYS 完全一致：' +
      '多出来的键说明有人往基线里写了不受管的指标'
    )
    assert.equal(baseline.gate[KEY], undefined, '基线里不该有趋势键')
  })

  it('门禁比较只读 importLeakProductCount，失败文案里不出现新键名', () => {
    // 门禁比较那一段：`g.importLeakProductCount > bg.importLeakProductCount`
    assert.match(
      source,
      /g\.importLeakProductCount > bg\.importLeakProductCount\b/,
      '门禁必须仍在比现口径（含 -local）的那个数'
    )
    // 失败信息（fails.push 的那一句）不许提到趋势键
    const gateCompare = source.slice(
      source.indexOf('if (typeof bg.importLeakProductCount === \'number\''),
      source.indexOf('if (typeof bg.importLeakProductCount === \'number\'') + 600
    )
    assert.ok(gateCompare.includes('Import_leak'), '前提：这一段确实是 Import_leak 的判定')
    assert.equal(
      gateCompare.includes('ExcludingLocal'),
      false,
      '门禁判定那一句不许引用趋势键 —— 引用就等于让观察值参与判定'
    )
  })

  it('新键确实被算出来、进了报告、也进了人读输出', () => {
    // 算法：从现口径的产品集合里 filter 掉 -local 发起方（不是另起一套扫描）
    assert.match(
      source,
      /const leakProductExcludingLocal = leakProduct\.filter\(l => !isLocalImplPath\(l\.from\)\)/,
      '趋势口径必须是从现口径集合里过滤出来的，不能另扫一遍（两套扫描迟早对不上）'
    )
    assert.match(
      source,
      new RegExp(`${KEY}: leakProductExcludingLocal\\.length\\b`),
      '报告里必须带这个键，否则 --json 拿不到趋势数'
    )
    // 注意：不能只写 /Import_leak_wo_local/ —— 那个串在本文件头注释里也出现过，
    // 于是"把输出行改坏"时断言照样绿（实测踩到过）。这里连**模板字面量 + 变量**
    // 一起钉住，保证真的在打这个数，而不是注释里提了一嘴。
    assert.match(
      source,
      /`\s*Import_leak_wo_local \$\{g\.importLeakProductCountExcludingLocal\}/,
      '人读报告里必须真的打印趋势数（且打的必须是这个键），否则没人会看到趋势'
    )
  })
})
