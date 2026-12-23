// CSS 契约测试 4：圆角/阴影只允许 token（美化设计规范 §6.10 / §3.3）
// 防止 12 种圆角 / 22 种阴影的写法再次发散
// 白名单 = 非设计语义的保留项：几何正圆/零值/功能指示条/状态光晕
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const clientRoot = path.resolve(__dirname, '../../client')

function walkStyl (dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name)
    const st = fs.statSync(p)
    if (st.isDirectory()) {
      walkStyl(p, out)
    } else if (name.endsWith('.styl')) {
      out.push(p)
    }
  }
  return out
}

const files = walkStyl(clientRoot)

// 上游原样文件（本轮合并 9fdfa9c51/v6.6.6 引入或重写，diff=0 = 上游原文）：
// token 化是本地设计规范，不回写上游宿主（§12 B 类逐字保留），
// 本地实现的美化在各自的 -local 或本地自有文件里做。
const UPSTREAM_VERBATIM = new Set([
  'components/sidebar/transfer.styl',
  'components/theme/terminal-theme-list.styl',
  'components/theme/theme-form.styl',
  // 2026-12-19 上游 ff55b9f15 合并：1092e1136 新增 split-preview 图标（分屏方向
  // 预览），3px/1px 为上游原文几何，token 化不回写上游宿主（§12 B 类逐字保留）
  'components/session/session-control.styl',
  // 2026-12-21 上游 1cf8de8c8 窗口合并：fd571ab27 把 .agent-tool-pre 拆出独立
  // 文件（3px 圆角上游原文），d83a7d157 重写树拖放（.dnd-inside 2px 指示环上游
  // 原文）。token 化是本地设计规范，不回写上游宿主（§12 B 类逐字保留）
  'components/ai/agent-tool-pre.styl',
  'components/tree-list/tree-list.styl',
  // 2026-12-22 上游 8eaafcd3f 触摸拖拽：新增文件，5px 圆角 + 裸 rgba 阴影为
  // 上游原文，token 化不回写上游宿主（§12 B 类逐字保留）
  'components/main/touch-drag.styl'
])

// border-radius 允许形式：
//   var(--radius*)（含多值组合 var(--radius) var(--radius) 0 0）
//   0 / none / 100% / 百分比形变（60% 40% 30% 70% / ...）
const RADIUS_OK = /^border-radius\s+(var\(--radius[a-z-]*\)|0|none|100%|[0-9.%/\s]+%)($|\s)/

// box-shadow 允许形式（单值或多值逗号组合，逐个检查）：
//   var(--shadow-1/2/3)、var(--accent-glow)、none
//   功能指示条：inset 0 ±2px 0 0 var(--primary)（dnd/激活条）
//   左侧色条：inset 2px 0 0 0 var(--primary)（列表 hover/选中/激活）
//   焦点环：inset 0 0 0 1px var(--primary)（remote-monitor 上游写法）
//   状态光晕：0 0 0 0 / 0 0 8px 2px var(--primary)（bookmark-form）
//   描边环组合：0 0 0 1px var(--border), var(--shadow-2)（浮层容器）
//   状态色条组合：inset 3px 0 0 0 var(--status), var(--shadow-2)（消息/通知芯片）
//   吸顶补隙：0 16px 0 var(--main-light)（db-redis-info Tab 栏吸顶时等高填补
//   antd nav margin-bottom 的漏缝，与 Modal contentBg 同源、视觉不可见，纯功能非装饰）
const SHADOW_ATOM = [
  /^var\(--shadow-[123]\)$/,
  /^var\(--accent-glow\)$/,
  /^none$/,
  /^inset 0 -?2px 0 0 var\(--primary\)$/,
  /^inset 2px 0 0 0 var\(--primary\)$/,
  // 设置页左侧选中条（upstream ee8f16af 的 settings-page，3px 加粗版同一功能语义）
  /^inset 3px 0 0 0 var\(--primary\)$/,
  /^inset 0 0 0 1px var\(--primary\)$/,
  /^0 0 0 0 var\(--primary\)$/,
  /^0 0 8px 2px var\(--primary\)$/,
  /^0 0 0 1px var\(--border\)$/,
  /^0 0 0 2px var\(--active-bg\)$/,
  /^inset 3px 0 0 0 var\(--(success|error|warn|info)\)$/,
  /^inset 0 1px 0 0 var\(--border\)$/,
  /^inset 1px 0 0 0 var\(--border\)$/,
  /^0 16px 0 var\(--main-light\)$/
]

// token 基 color-mix 光晕（如 0 0 6px color-mix(in srgb, var(--success) 60%, transparent)）：
// 色值来自 var(--token)，无裸 hex/rgba，允许整体出现。color-mix 内含逗号，
// 必须在 split(',') 之前整值判定。
const COLOR_MIX_TOKEN =
  /unquote\('color-mix\(in srgb, var\(--[a-z-]+\) \d+%, transparent\)'\)/

function shadowOk (value) {
  if (COLOR_MIX_TOKEN.test(value)) {
    const rest = value.replace(COLOR_MIX_TOKEN, '')
    return !/(#[0-9a-fA-F]{3,8}|rgba?\()/i.test(rest)
  }
  return value.split(',').every(part => {
    const v = part.trim()
      // 组合形式里 token 本身含逗号（var(--accent-glow) 展开? 不会——var 引用是原子的）
      .replace(/--shadow-2\s*$/, '--shadow-2')
    return SHADOW_ATOM.some(re => re.test(v)) || /^var\(--/.test(v)
  })
}

describe('css-radius-shadow: 圆角与阴影只允许 token', () => {
  it('border-radius 不得出现 px 字面量（保留 0/none/100%/百分比几何）', () => {
    const bad = []
    for (const f of files) {
      const rel = path.relative(clientRoot, f)
      if (UPSTREAM_VERBATIM.has(rel)) continue
      fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (line.trim().startsWith('//')) return
        const t = line.trim()
        if (!t.startsWith('border-radius')) return
        if (!RADIUS_OK.test(t)) bad.push(`${rel}:${i + 1}: ${t}`)
      })
    }
    assert.deepEqual(bad, [], `以下 border-radius 不在允许形式内:\n${bad.join('\n')}`)
  })

  it('box-shadow 不得出现裸 rgba/px（仅 token + 功能白名单）', () => {
    const bad = []
    for (const f of files) {
      const rel = path.relative(clientRoot, f)
      if (UPSTREAM_VERBATIM.has(rel)) continue
      fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        const t = line.trim()
        if (t.startsWith('//')) return
        if (t.startsWith('transition')) return // transition 里的 box-shadow 字样
        if (t.startsWith('-webkit-box-shadow')) {
          if (t !== '-webkit-box-shadow none') bad.push(`${rel}:${i + 1}: ${t}`)
          return
        }
        if (!t.startsWith('box-shadow')) return
        const value = t.replace(/^box-shadow\s+/, '')
        if (!shadowOk(value)) bad.push(`${rel}:${i + 1}: ${t}`)
      })
    }
    assert.deepEqual(bad, [], `以下 box-shadow 不在允许形式内:\n${bad.join('\n')}`)
  })
})
