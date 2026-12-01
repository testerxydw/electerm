/**
 * 护栏：unit-ci 入口必须同时读懂两种 reporter 的汇总计数行。
 *
 * 为什么单独一个 spec：2026-12-01 之前 tapCount 只认 TAP 的 `^# fail (\d+)$`，
 * 而本仓 node 24 的默认 reporter 是 spec，打的是 `ℹ fail 33` / `ℹ cancelled 11`。
 * 结果三个计数恒为 0，`[test-unit-ci]` 摘要永远写 `fail=0 cancelled=0`，
 * 只剩退出码还在起作用 —— 而「必须看 cancelled」这条纪律正是为
 * 「suite hook 挂掉时 fail 仍是 0」立的，计数读不到等于纪律作废。
 *
 * 这类失效的特点是**静默**：源码里明明有 `cancelled` 的判定分支，
 * 测试也全绿，只是这个分支永远不进。所以这里钉行为，不钉源码文本 ——
 * 下次 node 换 reporter 格式时，应该是这个 spec 红，而不是线上静默变绿。
 */

const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

const RUNNER = path.join(__dirname, '../../../src/build/bin/test-unit-ci.js')
// 入口自带 `require.main === module` 守卫，require 进来只拿纯函数，不会跑测试
const { tapCount, evaluateTestOutput, stripAnsi } = require(RUNNER)

// node 24 实测输出（截自一次 800 条用例的真实运行，含 33 fail / 11 cancelled）。
// 样本保持原样：不为了好读而改数字，否则「真实格式」这个前提就丢了。
const NODE24_SPEC_SUMMARY = [
  'ℹ tests 800',
  'ℹ suites 167',
  'ℹ pass 756',
  'ℹ fail 33',
  'ℹ cancelled 11',
  'ℹ skipped 0',
  'ℹ todo 0',
  'ℹ duration_ms 7914.118777'
].join('\n')

const TAP_SUMMARY = [
  '# tests 10',
  '# pass 8',
  '# fail 3',
  '# cancelled 2'
].join('\n')

describe('tapCount: TAP 格式（旧版 node / --test-reporter=tap）', () => {
  it('读得到 # fail / # cancelled', () => {
    assert.equal(tapCount(TAP_SUMMARY, 'fail'), 3)
    assert.equal(tapCount(TAP_SUMMARY, 'cancelled'), 2)
    assert.equal(tapCount(TAP_SUMMARY, 'tests'), 10)
    assert.equal(tapCount(TAP_SUMMARY, 'pass'), 8)
  })

  it('行不存在时返回 0 而不是抛错', () => {
    assert.equal(tapCount(TAP_SUMMARY, 'todo'), 0)
    assert.equal(tapCount('', 'fail'), 0)
    assert.equal(tapCount(null, 'fail'), 0)
  })
})

describe('tapCount: node 22+ spec reporter 格式（本仓 node 24 默认）', () => {
  it('读得到 ℹ fail / ℹ cancelled —— 这是本次修复的核心', () => {
    assert.equal(tapCount(NODE24_SPEC_SUMMARY, 'fail'), 33)
    assert.equal(tapCount(NODE24_SPEC_SUMMARY, 'cancelled'), 11)
    assert.equal(tapCount(NODE24_SPEC_SUMMARY, 'tests'), 800)
    assert.equal(tapCount(NODE24_SPEC_SUMMARY, 'pass'), 756)
  })

  it('`ℹ duration_ms` 这类小数 / 非计数行不误读', () => {
    assert.equal(tapCount(NODE24_SPEC_SUMMARY, 'duration_ms'), 0)
    assert.equal(tapCount(NODE24_SPEC_SUMMARY, 'todo'), 0)
  })
})

describe('tapCount: 容错形态（缩进 / 行尾空白 / 混排 / 假行）', () => {
  it('行首缩进（子测试层级）仍算汇总行', () => {
    assert.equal(tapCount('  ℹ fail 4', 'fail'), 4)
    assert.equal(tapCount('\t\t# cancelled 1', 'cancelled'), 1)
  })

  it('行尾多余空格 / 制表符不影响解析', () => {
    assert.equal(tapCount('ℹ fail 7   ', 'fail'), 7)
    assert.equal(tapCount('# fail 7\t', 'fail'), 7)
  })

  it('两种格式混排时各自独立生效', () => {
    const mixed = ['# fail 2', 'ℹ cancelled 5', '# cancelled 1', 'ℹ fail 9'].join('\n')
    assert.equal(tapCount(mixed, 'fail'), 2, '同名多次出现取第一次（保持原有语义）')
    assert.equal(tapCount(mixed, 'cancelled'), 5)
  })

  it('不在行首的假计数不算：# fail 3 出现在用例标题里', () => {
    const tricky = [
      '    not ok 1 - 某用例 # fail 3',
      '  # Subtest: 断言摘要读数 # cancelled 9',
      'ok 2 - 另一个用例'
    ].join('\n')
    assert.equal(tapCount(tricky, 'fail'), 0)
    assert.equal(tapCount(tricky, 'cancelled'), 0)
  })

  it('计数名必须整词匹配：failures / failing 不算 fail', () => {
    assert.equal(tapCount('ℹ failures 3', 'fail'), 0)
    assert.equal(tapCount('ℹ fail 3', 'fail'), 3)
  })
})

describe('stripAnsi: TTY 上色不打断行首锚定', () => {
  it('去掉 CSI 颜色码后原样还原，且 tapCount 自己也会去色', () => {
    const colored = '\u001B[36mℹ\u001B[39m \u001B[31mfail\u001B[39m 33'
    assert.equal(stripAnsi(colored), 'ℹ fail 33')
    // 不去色的话行首是 `\u001B[36m`，`^[ \t]*ℹ` 直接失配 → 计数静默归零
    assert.equal(tapCount(colored, 'fail'), 33, 'tapCount 必须自带去色')
  })
})

describe('evaluateTestOutput: 端到端判定（退出码之外的第二道闸）', () => {
  it('node 24 spec 输出带 fail / cancelled → 非全绿，且计数如实透出', () => {
    const verdict = evaluateTestOutput([
      '✖ 某条挂掉的用例',
      NODE24_SPEC_SUMMARY
    ].join('\n'))
    assert.equal(verdict.fail, 33)
    assert.equal(verdict.cancelled, 11)
    assert.equal(verdict.hookFailed, false)
    assert.equal(verdict.green, false)
  })

  it('只有 cancelled（fail 0）也判非全绿 —— suite hook 挂掉的典型形态', () => {
    const verdict = evaluateTestOutput([
      '# tests 4',
      '# pass 0',
      '# fail 0',
      '# cancelled 4',
      "      failureType: 'hookFailed'"
    ].join('\n'))
    assert.equal(verdict.fail, 0)
    assert.equal(verdict.cancelled, 4)
    assert.equal(verdict.hookFailed, true)
    assert.equal(verdict.green, false, 'cancelled 不进 fail 计数，必须单独拦住')
  })

  it('全绿输出（两种 reporter 各一份）→ green', () => {
    for (const summary of [
      ['# tests 3', '# pass 3', '# fail 0', '# cancelled 0', '# todo 0'].join('\n'),
      ['ℹ tests 3', 'ℹ pass 3', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ todo 0'].join('\n')
    ]) {
      const verdict = evaluateTestOutput(summary)
      assert.equal(verdict.fail, 0)
      assert.equal(verdict.cancelled, 0)
      assert.equal(verdict.green, true, `应判全绿: ${summary.replace(/\n/g, ' | ')}`)
    }
  })
})
