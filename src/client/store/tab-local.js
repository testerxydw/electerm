/**
 * store/tab.js 的本地 tab 方法外提（P2 批次3，A 类）。
 *
 * 从 src/client/store/tab.js 外提的本地自有方法（上游基线 6f0ec43c 不存在）：
 * - 已关闭页签栈：closedTabsCap / closedTabsPrune / snapshotClosedTab /
 *   pushClosedTab（宿主 removeTabs 经 import 继续调用 pushClosedTab）；
 * - 批量关闭统一收尾 closeTabsBatch（宿主 closeTabsRight / closeOtherTabs 经
 *   import 继续调用；closeTabsLeft / closeAllTabs 随段迁入本文件）；
 * - 8 个 Store.prototype 本地方法：restoreOnline（offline 误报恢复）、
 *   closeTabsLeft、closeAllTabs、reopenClosedTab、splitTab、moveTabToPane、
 *   closePane、autoClosePaneIfEmpty，以 extendTabLocalApis(Store) 安装器挂载
 *   ——宿主在 installer 函数体末尾一行调用，挂载时机与外提前同一次 installer
 *   调用内完成。
 *
 * 形态约定：
 * - 方法体与外提前逐字一致（原宿主 installer 函数体内 2 空格 = 本文件
 *   extendTabLocalApis 函数体内 2 空格，零缩进差）；仅 2 处签名加 export
 *   前缀（pushClosedTab / closeTabsBatch），见快照 replacedLines。
 * - 段内零闭包依赖：全部依赖 = 本文件 import + window 全局，不反依赖
 *   store.js / tab.js（Store 参数注入）。
 * - B 类（对上游方法体的就地修改：delTab 守卫、reloadTab/_reloadState、
 *   removeTabs 资源释放、addTab batch 清洗、批选白名单、updateHistory 等）
 *   逐字留宿主，不迁本文件。
 */

import deepCopy from 'json-deep-copy'
import {
  splitConfig,
  splitLayoutMap,
  statusMap
} from '../common/constants'
import message from '../components/common/message'
import { refs } from '../components/common/ref'

const e = window.translate

// 已关闭页签栈：右键"重新打开已关闭的页签"从栈顶弹一条重开。
// 只存能重建连接的字段（同一份剪法用于 updateHistory 的去重），运行时字段
// （id/status/pane/batch/tabCount/state 等）在关那一刻就剪掉，重开时由
// addTab 补上新的 id/status。栈顶封顶，连关/批量关也不会膨胀。
const closedTabsCap = 20
const closedTabsPrune = [
  'id',
  'tabCount',
  'status',
  'pane',
  'batch',
  'isPinned',
  'sftpCreated',
  'sshSftpSplitView',
  'sshTunnelResults',
  'displayRaw',
  'autoReConnect',
  '_reloadState',
  'keepaliveEnabled'
]
function snapshotClosedTab (tab) {
  const copy = deepCopy(tab)
  closedTabsPrune.forEach(key => delete copy[key])
  return copy
}
export function pushClosedTab (tab) {
  if (!tab || !tab.host) {
    return
  }
  const { store } = window
  if (!store.closedTabs) {
    store.closedTabs = []
  }
  store.closedTabs.unshift(snapshotClosedTab(tab))
  if (store.closedTabs.length > closedTabsCap) {
    store.closedTabs.length = closedTabsCap
  }
}

// 批量关闭（关闭右侧 / 左侧 / 其他 / 全部）的统一收尾，和 delTab 单条关闭同一套：
//   1) 逐条过 txCloseGuards（未提交事务要人确认），某条取消就停止后续，已确认的照关；
//   2) 删除本身交给 removeTabs —— 它负责资源释放、压 closedTabs 栈、修正活动指针；
//   3) 按 batch 收空窗格（autoCloseEmptyPane 开关在那里面判）；
//   4) 广播态跟着收敛（关的是主控或目标时不能等 socket 自己断）。
// 以前这几条路径直接 splice，守卫、空窗格、指针修正三件事都没做。
export async function closeTabsBatch (store, targets) {
  const guards = store.txCloseGuards || {}
  const ids = []
  for (const tab of targets) {
    const guard = guards[tab.id]
    if (typeof guard === 'function') {
      const ok = await guard()
      if (!ok) {
        break
      }
      // 守卫弹窗期间这条可能已被别的路径关掉（重复触发/批量关闭）
      if (!store.tabs.some(t => t.id === tab.id)) {
        continue
      }
    }
    ids.push(tab.id)
  }
  if (!ids.length) {
    return
  }
  const idSet = new Set(ids)
  const batches = [...new Set(store.tabs.filter(t => idSet.has(t.id)).map(t => Number(t.batch)))]
  store.removeTabs(t => idSet.has(t.id))
  batches.forEach(batch => store.autoClosePaneIfEmpty(batch))
  ids.forEach(id => store.onBroadcastTabClosed?.(id))
}

/**
 * 把 tab.js 的本地 Store 方法挂到 Store 原型（宿主 installer 末尾一行调用）。
 * @param {class} Store 宿主 Store 类（src/client/store/store.js）
 * @returns {void}
 */
export function extendTabLocalApis (Store) {
  // offline 误报恢复：网络回来后，socket 仍活着却被误标"连接失败"的会话复位
  Store.prototype.restoreOnline = function () {
    const { store } = window
    store.tabs.forEach(tab => {
      if (tab.host && tab.status === statusMap.error && isSessionAlive(tab)) {
        tab.status = statusMap.success
      }
    })
  }

  // 关闭同 batch 中当前 tab 左侧的所有页签（closeTabsRight 的对称）。
  // 不越 batch（分屏后各 pane 自己管）。
  Store.prototype.closeTabsLeft = function (id) {
    const { store } = window
    const { tabs } = store
    const targetIndex = tabs.findIndex(t => t.id === id)
    if (targetIndex < 0) {
      return
    }
    const targetBatch = tabs[targetIndex].batch
    return closeTabsBatch(store, tabs.filter((t, i) => i < targetIndex && t.batch === targetBatch))
  }

  // 关闭同 batch 的所有页签（包括自己）——closeOtherTabs 是"除我之外的其他"，
  // 本方法是"整个 pane 全部清掉"。
  Store.prototype.closeAllTabs = function (id) {
    const { store } = window
    const targetTab = store.tabs.find(t => t.id === id)
    if (!targetTab) {
      return
    }
    const targetBatch = targetTab.batch
    return closeTabsBatch(store, store.tabs.filter(t => t.batch === targetBatch))
  }

  // 重新打开最近关掉的页签：从 closedTabs 栈顶弹一条快照，addTab 会补上新的
  // id/status/batch/tabCount 并置为活动页签。快照只含可重建连接的字段（见
  // snapshotClosedTab），重开就是一次全新连接，不留上次的运行时状态。
  Store.prototype.reopenClosedTab = function () {
    const { store } = window
    const stack = store.closedTabs
    if (!stack || !stack.length) {
      return
    }
    store.addTab(stack.shift())
  }

  // 拆分会话: 当前 tab 迁移到新 pane (同一个会话, 终端历史保留), 其余 tab 留在原 pane
  // direction: 'h'=水平分栏(左右), 'v'=垂直分行(上下)
  Store.prototype.splitTab = function (direction = 'h') {
    const { store } = window
    const tab = store.currentTab
    if (!tab) {
      return
    }
    const curLayout = store.layout
    const targetLayout = splitLayoutMap[curLayout]?.[direction]
    if (!targetLayout || targetLayout === curLayout) {
      return message.warning(e('cannotSplitFurther'))
    }
    const newBatch = splitConfig[targetLayout].children - 1
    // 切 layout, 禁止 distributeTabs 自动重分配, 我们自己放
    store.setLayout(targetLayout, false)
    // 只改 batch, tab 本体不动: 同一个 id/term 实例, 滚动历史跟着走
    tab.batch = newBatch
    store[`activeTabId${newBatch}`] = tab.id
    store.activeTabId = tab.id
    store.currentLayoutBatch = newBatch
    // 原 pane 失去 active tab, 修正各 pane 的 activeTabId
    store.fixActiveTabIds(splitConfig[targetLayout].children)
  }

  // 迁移 tab 到指定 pane (targetBatch 从 0 开始), 同 layout 内跨 pane 移动, 终端历史保留
  Store.prototype.moveTabToPane = function (tabId, targetBatch) {
    const { store } = window
    const tab = store.tabs.find(t => t.id === tabId)
    if (!tab || tab.batch === targetBatch) {
      return
    }
    const fromBatch = Number(tab.batch)
    tab.batch = targetBatch
    store[`activeTabId${targetBatch}`] = tab.id
    store.activeTabId = tab.id
    store.currentLayoutBatch = targetBatch
    // 原 pane 失去 active tab, 修正各 pane 的 activeTabId
    store.fixActiveTabIds(splitConfig[store.layout].children)
    // 原 pane 被搬空则自动收起（配置开关）
    store.autoClosePaneIfEmpty(fromBatch)
  }

  // 关闭一个「空窗格」：剩余窗格按序紧凑重排，并降级到与之匹配的布局。
  // 布局是固定枚举（common/constants.js 的 splitConfig），没有"缺角"形态，
  // 所以关掉任意一格后只能线性化重排（见 doc/已完成/设计-分屏空窗格关闭方案-2026-10-14.md）
  Store.prototype.closePane = function (batchIndex) {
    const { store } = window
    const { tabs, layout } = store
    const total = (splitConfig[layout] && splitConfig[layout].children) || 1
    if (total <= 1) {
      return
    }
    // 防御：只允许关闭空窗格
    if (tabs.some(t => Number(t.batch) === batchIndex)) {
      return
    }
    // 1) 收集仍有 tab 的窗格（按序），把它们紧凑重排到 0..k-1。
    //    必须在 setLayout 之前完成：setLayout 会把越界 batch 收拢到最后一格，
    //    先调用会破坏这里的相对顺序
    const keep = []
    for (let b = 0; b < total; b++) {
      if (b !== batchIndex && tabs.some(t => Number(t.batch) === b)) {
        keep.push(b)
      }
    }
    keep.forEach((oldBatch, j) => {
      tabs.forEach(t => {
        if (Number(t.batch) === oldBatch) {
          t.batch = j
        }
      })
    })
    // 2) 目标布局 = 剩余窗格数 + 原布局方向（r 开头为上下，其余为左右）
    const k = keep.length
    const rowFirst = String(layout || '').startsWith('r')
    const targetMap = rowFirst
      ? { 1: 'c1', 2: 'r2', 3: 'r3' }
      : { 1: 'c1', 2: 'c2', 3: 'c3' }
    const target = targetMap[k] || (k >= 4 ? 'c2x2' : 'c1')
    // 3) 清掉高位窗格的 activeTabId，再按重排后的 batch 重新指派
    for (let i = 0; i < 3; i++) {
      store[`activeTabId${i}`] = ''
    }
    tabs.forEach(t => {
      const b = Number(t.batch)
      if (!store[`activeTabId${b}`]) {
        store[`activeTabId${b}`] = t.id
      }
    })
    store.currentLayoutBatch = Math.min(store.currentLayoutBatch, Math.max(0, k - 1))
    store.setLayout(target, false)
  }

  // 自动收起空窗格（配置开关 autoCloseEmptyPane，默认关）。
  // 窗格**失去最后一个 tab** 后调用（关闭、右键迁移、拖拽到别的窗格都算）：
  // 该窗格确实空了就收起它（等价于点「关闭此窗格」）；
  // 若全部 tab 都没了，则直接回到单窗格（多格只剩空占位没有意义）。
  // ⚠️ 拆分会话（splitTab）不要调用：它刻意把 tab 迁到新窗格、原窗格留空
  Store.prototype.autoClosePaneIfEmpty = function (batch) {
    const { store } = window
    if (
      !store.config.autoCloseEmptyPane ||
      batch === undefined ||
      batch === null
    ) {
      return
    }
    const total = (splitConfig[store.layout] && splitConfig[store.layout].children) || 1
    if (total <= 1 || store.tabs.some(t => Number(t.batch) === batch)) {
      return
    }
    if (store.tabs.length) {
      store.closePane(batch)
    } else {
      store.setLayout('c1', false)
    }
  }
}

// isSessionAlive 与宿主 installer 内的同名实现同一口径（socket OPEN 且组件未
// 卸载），refs 是共享叶子模块（components/common/ref），直接 import 不构成
// 反依赖（tab.js 不在本文件 import 集里，无环）。
function isSessionAlive (tab) {
  const ref = refs.get(`term-${tab.id}`)
  return !!(ref && ref.socket && ref.socket.readyState === 1 && !ref.onClose)
}
