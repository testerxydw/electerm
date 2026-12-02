// #4216 最小化恢复后终端留白：可见性/焦点通道必须接上 fit+refresh 那条既有链
// （P1-2 外提：接线收敛为宿主 componentDidMount/componentWillUnmount 各一行，
// 监听对的挂/摘随组 1 收进 term-box-observer.js 的 observeTermBox/unobserveTermBox）
const { describe, test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '../../..')
const TERMINAL = path.join(ROOT, 'src/client/components/terminal/terminal.jsx')
const TERM_BOX_OBSERVER = path.join(ROOT, 'src/client/components/terminal/term-box-observer.js')

const load = p => fs.readFileSync(p, 'utf8')

describe('#4216 恢复可见后强制重绘', () => {
  test('挂载注册 visibilitychange + focus，卸载必须成对摘掉', () => {
    const src = load(TERMINAL)
    const obs = load(TERM_BOX_OBSERVER)
    // 宿主只留一行接线，挂/摘配对收进模块（引用同一 term.onWindowBack）
    assert.ok(src.includes('observeTermBox(this)'), 'componentDidMount 一行接线')
    assert.ok(src.includes('unobserveTermBox(this)'), 'componentWillUnmount 一行接线')
    assert.ok(
      obs.includes("document.addEventListener('visibilitychange', term.onWindowBack)"),
      '可见性监听'
    )
    assert.ok(obs.includes("window.addEventListener('focus', term.onWindowBack)"), '焦点监听')
    assert.ok(
      obs.includes("document.removeEventListener('visibilitychange', term.onWindowBack)"),
      '摘可见性监听'
    )
    assert.ok(obs.includes("window.removeEventListener('focus', term.onWindowBack)"), '摘焦点监听')
  })

  test('处理函数只在真正回到前台时重绘，且走 fitAndRefresh（反向：绕过守卫直接 fit）', () => {
    const obs = load(TERM_BOX_OBSERVER)
    const m = obs.match(/export function onWindowBack \(term\) \{[\s\S]*?\n\}/)
    assert.ok(m, 'onWindowBack 存在')
    assert.match(m[0], /document\.visibilityState !== 'visible'/, '隐藏态不处理')
    assert.ok(m[0].includes('term.onClose'), '卸载后不再重绘')
    assert.ok(m[0].includes('requestAnimationFrame'), '等恢复后的布局帧')
    assert.ok(m[0].includes('term.fitAndRefresh()'), '走带可见性守卫的 fitAndRefresh')
    assert.ok(!obs.includes('fitAddon.fit()'), '不得绕过守卫直接 fit')
  })
})
