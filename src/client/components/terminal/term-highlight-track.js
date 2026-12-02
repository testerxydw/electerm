/**
 * 高亮轨热更新（P1-2 组 2，A 类外提）。
 *
 * 从 terminal.jsx 外提出来，判据：keyword/deco 轨的热更新 diff、切轨
 * pending 状态机、旧轨 update 分支与卸载收尾，在上游基线（6f0ec43c）里
 * 全部不存在，且只被 Term 的 componentDidUpdate / componentWillUnmount 消费。
 *
 * 形态约定：纯函数 + 实例参数（同 term-box-observer.js，不做 mixin）。
 * 实例态字段（highlightAddon / highlightPending / highlightSwitchTokenRef /
 * highlightOpts / termDimensionsDisposable）声明与首轨创建在
 * mixins/term-socket.js 与宿主，不动。
 * `switchHighlightAddon` import 随块迁入，宿主不再引用。
 */

import { isEqual } from 'lodash-es'
import { switchHighlightAddon } from './highlight-track-controller.js'

/**
 * componentDidUpdate 的高亮轨热更新：设置面板勾/取消预设 → config.keywords
 * 变了 → addon 热更新规则，免去关掉重开 tab 才能看到高亮的麻烦；Term 是
 * react.Component 不订阅 store，所以靠 componentDidUpdate diff 触发。
 * 同一个下拉还能切 deco/stream 轨（terminalDecorationHighlight），也要即时生效：
 * 先 dispose 旧轨（流式轨恢复 term.write），再 loadAddon 新轨；新轨直接拿最新
 * keywords，所以同一次 commit 里关键字也变了时不走下面的 update 旧轨分支。
 * @param {object} term Term 实例
 * @param {object} prevProps componentDidUpdate 的 prevProps
 * @returns {void}
 */
export function handleHighlightTrackUpdate (term, prevProps) {
  const prevKw = prevProps.config?.keywords || []
  const curKw = term.props.config?.keywords || []
  const prevDeco = prevProps.config?.terminalDecorationHighlight === true
  const curDeco = term.props.config?.terminalDecorationHighlight === true
  const trackChanged = prevDeco !== curDeco
  const pending = !!term.highlightPending
  if (trackChanged && term.term && (term.highlightAddon || pending)) {
    // 用显式的 pending 标志识别「切轨中」，而不是靠 highlightAddon 为 null：
    // lazy import 未回时用户再改配置（轨或关键字），这里必须重新发起一次切轨，
    // tokenRef 递增会让在途请求作废，最终收敛到 term.props.config 最新值。
    const current = term.highlightAddon
    term.highlightAddon = null
    term.highlightPending = true
    const switchKeywords = term.props.config?.keywords || []
    switchHighlightAddon({
      term: term.term,
      current,
      config: term.props.config,
      keywords: switchKeywords,
      opts: term.highlightOpts,
      tokenRef: term.highlightSwitchTokenRef,
      // 与 loadAddon 同一同步 tick 落轨：若放到 Promise.then 的微任务里，
      // 第二次配置变更可能插在「已 loadAddon、尚未登记新轨」之间造成叠包装。
      onReady: (addon, token) => {
        if (token !== term.highlightSwitchTokenRef.value || term.onClose) {
          return
        }
        // await 期间关键字也可能变了：新轨补一次 update，
        // 否则切轨发起时的 K1 快照会把 K2 永久覆盖掉。
        const latestKw = term.props.config?.keywords || []
        if (!isEqual(latestKw, switchKeywords)) {
          addon.update(latestKw)
        }
        term.highlightAddon = addon
        term.highlightPending = false
      }
    }).catch(error => {
      term.highlightPending = false
      console.error('highlight track switch failed', error)
    })
  } else if (!isEqual(prevKw, curKw) && term.highlightAddon && !pending) {
    term.highlightAddon.update(curKw)
  }
}

/**
 * componentWillUnmount 的高亮轨收尾：先作废在途切轨（异步 import 回来后
 * 不再 loadAddon），再卸载当前轨，并释放尺寸监听 disposable。
 * @param {object} term Term 实例
 * @returns {void}
 */
export function disposeHighlightTrack (term) {
  // 高亮轨：先作废在途切轨（异步 import 回来后不再 loadAddon），再卸载当前轨
  if (term.highlightSwitchTokenRef) {
    term.highlightSwitchTokenRef.value++
  }
  term.highlightPending = false
  if (term.highlightAddon) {
    term.highlightAddon.dispose?.()
    term.highlightAddon = null
  }
  term.termDimensionsDisposable?.dispose?.()
  term.termDimensionsDisposable = null
}
