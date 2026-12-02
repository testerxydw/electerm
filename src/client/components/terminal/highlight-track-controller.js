/**
 * 关键字高亮「轨道」的构造与实时切换（纯逻辑，不引 React / store）。
 *
 * 为什么要独立成模块而不是塞进 term-socket.js 的 mixin：
 *  1. SRP：mixins/term-socket.js 的职责是会话生命周期（pty/ssh、重连、快照），
 *     高亮轨的构造/切换是另一个变更理由，单独成文件；
 *  2. 可测：term-socket.js 依赖 credential-provider.jsx，node:test 的原生 ESM
 *     加载器不认 .jsx 扩展名，无法直接 import；本模块零 JSX 依赖，切轨逻辑
 *     可被 unit-ci spec 直接求值（§5.2.7）。
 *
 * SSOT：双轨判定、构造参数、dispose→loadAddon 的切换顺序只在这一份里。
 * remoteInit（首次建轨）与 componentDidUpdate（运行中切轨）共用同一套逻辑。
 */
// P1-4 L3 行为 fork：高亮 addon 的本地实现整体在 ./highlight-addon-local.js
// （逐字复制自 fork 时的 highlight-addon.js，上游文件随后回归上游基线），
// 本地一切消费方统一从 -local 进。
import { KeywordHighlighterAddon } from './highlight-addon-local.js'
import { activeKeywords } from '../../common/keyword-groups.js'
import { resolveHighlightOptions } from '../../common/keyword-limits.js'

/**
 * 当前 config 是否走渲染期 decoration 轨。
 * 与设置面板 value={... === true ? 'deco' : 'stream'} 同口径：
 * 默认 stream（含旧 config 无此键），只有显式 true 才是 deco。
 * 依据与实测见 doc/highlight-testing-log.md（deco 持续/满缓冲成本显著更高）。
 * @param {object} config 终端 config
 * @returns {boolean}
 */
export const isDecorationTrack = (config) => config?.terminalDecorationHighlight === true

/**
 * 两轨共用的注入点（SSOT）：限制/预算从 keyword-limits 解析，主题色与主题 id
 * 的取函数显式注入。函数体在调用时才读 window.store，QA 可用假 store 换来源。
 * @returns {object} DecorationHighlightAddon 的 opts
 */
export function createHighlightOpts () {
  return {
    ...resolveHighlightOptions({}),
    getThemeColor: () => window.store && window.store.getThemeConfig
      ? window.store.getThemeConfig()
      : null,
    getThemeId: () => window.store && window.store._config
      ? window.store._config.theme
      : ''
  }
}

/**
 * 按 config 构造对应 addon（只构造，不 activate；activate 由 term.loadAddon 调）。
 * deco 用动态 import，与既有 createTerm 流程一致；stream 构造签名保持向后兼容。
 * 关键字跳过 off 规则，与 remoteInit 的 activeKeywords 口径一致。
 *
 * @param {object} config 终端 config
 * @param {Array} keywords config.keywords 原数组（内部过 activeKeywords）
 * @param {object} opts createHighlightOpts() 的结果，测试可注入
 * @returns {Promise<KeywordHighlighterAddon|DecorationHighlightAddon>}
 */
export async function createHighlightAddon (config, keywords, opts) {
  const active = activeKeywords(keywords)
  if (isDecorationTrack(config)) {
    try {
      const { DecorationHighlightAddon } = await import('./decoration-highlight-addon.js')
      return new DecorationHighlightAddon(active, opts)
    } catch (error) {
      // 动态 chunk 拉取失败时降级到流式轨，而不是让终端完全没有高亮。
      console.error('load decoration highlight addon failed, fallback to stream', error)
    }
  }
  return new KeywordHighlighterAddon(active)
}

/**
 * 切轨编排（无 React / store 依赖，纯函数式，便于单测）：
 * 先 dispose 旧轨（流式轨恢复 term.write、deco 退订并清装饰），
 * 再构造新轨并 term.loadAddon。顺序反了会让 write 包装叠加、事件订阅重复。
 *
 * tokenRef 防竞态：动态 import 是异步的，用户快速连点两次时，先到的请求
 * 在 await 回来后若发现 token 已被后来者顶掉，就丢弃刚建好的 addon，
 * 绝不覆盖新轨 / 往已卸载的 term 上 loadAddon。
 *
 * @param {object} input
 * @param {object} input.term xterm Terminal（提供 loadAddon）
 * @param {object|null} input.current 当前生效的 addon（会被 dispose）
 * @param {object} input.config 切换后的 config
 * @param {Array} input.keywords 切换后的生效关键字（取最新值，避免先 update 旧轨）
 * @param {object} input.opts createHighlightOpts() 的结果
 * @param {{value: number}} input.tokenRef 调用方持有的切轨序号（原地递增）
 * @param {function} [input.onReady] 成功落轨时的同步回调 (addon, token) => void。
 *   必须与 loadAddon 同一 tick 执行：若留给 Promise.then 的微任务，第二次配置
 *   变更可能插在「已 loadAddon、尚未登记新轨」之间，导致旧轨无人 dispose 而叠加。
 * @returns {Promise<{addon: object|null, switched: boolean, stale: boolean}>}
 */
export async function switchHighlightAddon ({ term, current, config, keywords, opts, tokenRef, onReady }) {
  const token = ++tokenRef.value
  // 关键顺序：旧轨先卸载干净，再加载新轨
  if (current) {
    current.dispose()
  }
  const next = await createHighlightAddon(config, keywords, opts)
  // 过期请求 / 终端已销毁：刚建的 addon 未被 activate，直接 dispose 即可。
  // 注意这里在 loadAddon 之前判 token：过期轨永远不会挂到 term 上，
  // 因此后来者不需要（也不应该）去 dispose 前一次的结果。
  if (token !== tokenRef.value || !term) {
    next.dispose()
    return { addon: null, switched: true, stale: true }
  }
  term.loadAddon(next)
  // 同步登记：token 判定 + loadAddon + onReady 在同一同步段内，原子完成。
  if (typeof onReady === 'function') {
    onReady(next, token)
  }
  return { addon: next, switched: true, stale: false }
}
