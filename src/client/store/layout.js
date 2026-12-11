/**
 * split layout divider positions
 */
import {
  layoutSplitsLsKey,
  splitMap
} from '../common/constants'
import * as ls from '../common/safe-local-storage'
import {
  normalizeSplits,
  getDefaultSplits,
  moveSplit
} from '../components/layout/layout-splits.js'

export function loadLayoutSplits () {
  const saved = ls.getItemJSON(layoutSplitsLsKey, {})
  return Object.keys(splitMap).reduce((prev, layout) => ({
    ...prev,
    [layout]: normalizeSplits(layout, saved[layout])
  }), {})
}

export default Store => {
  // Fractions of the layout area, one entry per layout, so switching layouts
  // and restarting the app both keep the proportions the user dragged.
  Store.prototype.setLayoutSplit = function (index, fraction, total) {
    const { store } = window
    const { layout } = store
    const next = moveSplit(layout, store.layoutSplits[layout], index, fraction, total)
    store.layoutSplits = {
      ...store.layoutSplits,
      [layout]: next
    }
  }

  Store.prototype.nudgeLayoutSplit = function (index, delta, total) {
    const { store } = window
    const current = store.layoutSplits[store.layout][index]
    store.setLayoutSplit(index, current + delta, total)
  }

  Store.prototype.resetLayoutSplit = function (index, total) {
    const { store } = window
    const fraction = getDefaultSplits(store.layout)[index]
    store.setLayoutSplit(index, fraction, total)
  }

  // Called once when a drag/keyboard adjustment settles: writing on every
  // pointer move would hammer localStorage for the whole gesture.
  Store.prototype.saveLayoutSplits = function () {
    ls.setItemJSON(layoutSplitsLsKey, window.store.layoutSplits)
    // 上游 layout.js 在此调用 triggerResize()；本地 T4 已退役该机制（终端内容区
    // flex 铺满 + 字号缩放直接 fit，见 terminal-flex.spec T4-b/c），删掉以保持
    // 全仓零 triggerResize 的契约。
  }
}
