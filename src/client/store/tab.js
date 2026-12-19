/**
 * tabs related functions
 */

import { debounce, isEqual } from 'lodash-es'
import {
  splitConfig,
  statusMap,
  paneMap,
  maxHistory,
  isShellSessionTab
} from '../common/constants'
import { refs, sharedSshRequests } from '../components/common/ref'
import { clearSessionInfo } from '../common/session-bar-data'
import message from '../components/common/message'
import * as ls from '../common/safe-local-storage'
import deepCopy from 'json-deep-copy'
import generate from '../common/id-with-stamp'
import uid from '../common/uid'
import newTerm, { updateCount } from '../common/new-terminal.js'
import { action } from 'manate'
import { shouldCaptureTerminalReloadState } from '../components/terminal/ssh-reload-state.js'
import dangerousSessionFields from '../common/dangerous-session-fields'
import { distributeTabsEvenly } from '../common/distribute-tabs'
import { isNativeRdpTab } from '../components/rdp/native-rdp.js'
import { publishTabEvent } from '../common/widget-tab-events'
// P2 批次3：本地 tab 方法外提到 ./tab-local.js（安装器 + pushClosedTab/closeTabsBatch 复用）
// 本文件 installer 末尾一行 `extendTabLocalApis(Store)` 完成挂载；方法体在那边
import { closeTabsBatch, extendTabLocalApis, pushClosedTab } from './tab-local.js'
// 上游 #4899：响铃桌面通知（Electron 会给 tag 加 origin，限长 64 字符）
import { bellAttention, bellNotifyAllowed } from '../common/tab-bell'
import createTitle from '../common/create-title'

// 批量输入目标兜底：优先当前 tab（须为 shell 会话 tab），否则取第一个 shell
// tab；无 shell tab 返回空串（选中集允许为空，执行端遍历为 no-op）
function pickBatchInputFallbackId (tabs, activeTabId) {
  const active = tabs.find(t => t.id === activeTabId)
  if (active && isShellSessionTab(active)) {
    return activeTabId
  }
  return tabs.find(t => isShellSessionTab(t))?.id || ''
}

function captureSshSessionState (tab, config) {
  return shouldCaptureTerminalReloadState(tab, config)
    ? refs.get(`term-${tab.id}`)?.getReloadState?.()
    : undefined
}

// tab 被移除/替换后的统一资源释放：数据库连接（连接池 + SSH 隧道）、
// 顶栏会话数据、快速命令运行/录制状态、会话录制状态。
// 以前只有 removeTabs（经 delTab）会做这些，右键“关闭右侧/关闭其他”直接
// splice，数据库连接和 sessionInfoMap 条目就会一直挂着。
function releaseTabResources (tab) {
  const { store } = window
  if (tab.type === 'database') {
    window.pre.runGlobalAsync('closeDbTab', tab.id).catch(() => {})
  }
  clearSessionInfo(tab.id)
  store.stopQuickCommand(tab.id)
  if (store.recState && store.recState[tab.id]) {
    delete store.recState[tab.id]
  }
  // keep what was recorded in a closed tab, the user can still save it
  if (store.qmRecording?.tabId === tab.id) {
    store.stopQuickCommandRecording()
  }
}

export default Store => {
  Store.prototype.nextTabCount = function () {
    return updateCount()
  }

  Store.prototype.getTabs = function () {
    return window.store.tabs
  }

  // 会话 socket 是否仍活着（WS OPEN 且组件未卸载）
  function isSessionAlive (tab) {
    const ref = refs.get(`term-${tab.id}`)
    return !!(ref && ref.socket && ref.socket.readyState === 1 && !ref.onClose)
  }

  Store.prototype.setOffline = function () {
    const { store } = window
    store.tabs.forEach(tab => {
      if (!tab.host || tab.status === statusMap.error) {
        return
      }
      // 浏览器 offline 事件存在误报（网卡抖动/网络饱和时的连通性探测失败），
      // 而 ssh/pty 会话走本地子进程不受其影响 —— 仅对 socket 已死的会话标记
      // 连接失败，活着的会话保持原状态
      if (!isSessionAlive(tab)) {
        tab.status = statusMap.error
        publishTabEvent('tabStatusChange', tab)
      }
    })
  }

  Store.prototype.updateTabsStatus = function () {
    const { store } = window
    const tabIdSet = new Set(
      store.fileTransfers.map(d => d.tabId)
    )
    store.tabs.forEach(tab => {
      const t = tabIdSet.has(tab.id)
      if (Boolean(tab.isTransporting) !== t) {
        tab.isTransporting = t
      }
    })
  }

  Store.prototype.setTabs = function (list) {
    window.store.tabs = list
  }

  // 关闭前的异步守卫：数据库 tab 未提交事务时要先确认（守卫由 db-session 注册）。
  // 调用方不必 await —— 移除动作在守卫通过后才执行，未 await 的调用只是不等结果
  Store.prototype.delTab = async function (id) {
    const { store } = window
    const tab = store.tabs.find(t => t.id === id)
    if (!tab) {
      return
    }
    const guards = store.txCloseGuards || {}
    if (typeof guards[id] === 'function') {
      const ok = await guards[id]()
      if (!ok) {
        return
      }
      // 守卫弹窗期间 tab 可能已被别的路径关掉（重复触发/批量关闭）
      if (!store.tabs.some(t => t.id === id)) {
        return
      }
    }
    const batch = Number(tab.batch)
    const res = store.removeTabs({ id })
    store.autoClosePaneIfEmpty(batch)
    // G1 广播：关掉主控/目标时同步收敛广播态（关目标不用等 socket 断开）
    store.onBroadcastTabClosed?.(id)
    return res
  }

  Store.prototype.closeTabsRight = function (id) {
    const { store } = window
    const { tabs } = store
    const targetIndex = tabs.findIndex(t => t.id === id)
    if (targetIndex < 0) {
      return
    }
    const targetBatch = tabs[targetIndex].batch
    return closeTabsBatch(store, tabs.filter((t, i) => i > targetIndex && t.batch === targetBatch))
  }

  Store.prototype.reloadTab = function (tabId = window.store.activeTabId) {
    const { store } = window
    const { tabs } = store
    const index = tabs.findIndex(t => t.id === tabId)

    // If tab not found, do nothing
    if (index === -1) {
      return
    }

    const oldTab = tabs[index]
    const oldBatch = oldTab.batch

    // Reload state is captured only for a shell terminal refresh/reconnect
    // (ssh, local, telnet, serial). Closing a tab goes through removeTabs
    // and never reaches this code path.
    const reloadState = captureSshSessionState(oldTab, store.config)

    // Create copy of old tab with new ID
    const newTab = {
      ...oldTab,
      tabCount: store.nextTabCount(),
      id: generate(), // Need to create new ID
      status: isNativeRdpTab(oldTab) ? statusMap.default : statusMap.processing
    }
    delete newTab._reloadState
    // Keepalive is per-session runtime state (the toolbar heartbeat icon /
    // MCP set_electerm_terminal_keepalive), not a connection property: a
    // reloaded session starts with a fresh terminal that is not sending
    // keepalives, so the flag must not be carried over.
    delete newTab.keepaliveEnabled
    delete newTab.sshTunnelResults
    // the reloaded shell has not emitted an OSC title yet; don't show the old one
    delete newTab.oscTitle
    if (reloadState) {
      newTab._reloadState = reloadState
    }

    // Add new tab at next index
    tabs.splice(index + 1, 0, newTab)
    store.updateHistory(newTab)

    // Remove old tab
    tabs.splice(index, 1)
    // 重连会把 tab 换成新 id，旧 id 上的连接/会话数据同样要收掉
    releaseTabResources(oldTab)

    // Update active tab id synchronously (same as addTab) so the new tab's
    // container is already visible (display:block) by the time its Terminal
    // mounts. Deferring this via setTimeout(0) left the container hidden at
    // mount time, causing the initial fit()/createTerm() to use xterm's
    // default 80x24 size instead of the real fitted size - which then got
    // baked into the remote pty and only partially corrected later, leaving
    // full-screen apps like tmux/vim rendering at the wrong size.
    if (store.activeTabId === tabId) {
      store.activeTabId = newTab.id
    }

    // Update batch current tab ID if needed
    const batchProp = `activeTabId${oldBatch}`
    if (store[batchProp] === tabId) {
      store[batchProp] = newTab.id
    }

    publishTabEvent('tabOpen', newTab)
    return newTab
  }

  Store.prototype.reloadAllTabs = function () {
    const { store } = window
    const { tabs } = store
    // Reload all tabs with a small delay between each to avoid conflicts
    tabs.forEach((tab, index) => {
      setTimeout(() => {
        store.reloadTab(tab.id)
      }, index * 100) // 100ms delay between each reload
    })
  }

  Store.prototype.duplicateTab = function (tabId, reuseConnection = false) {
    const { store } = window
    const { tabs } = store

    // Find the target tab and its index
    const targetIndex = tabs.findIndex(t => t.id === tabId)
    if (targetIndex === -1) {
      return
    }

    const sourceTab = tabs[targetIndex]
    const source = reuseConnection && refs.get(`term-${tabId}`)?.sshShareToken
    if (reuseConnection && !source) return
    const sessionState = !reuseConnection && captureSshSessionState(sourceTab, store.config)
    const duplicatedTab = {
      ...deepCopy(sourceTab),
      id: generate(),
      tabCount: store.nextTabCount(),
      status: isNativeRdpTab(sourceTab) ? statusMap.default : statusMap.processing,
      isTransporting: undefined
    }
    delete duplicatedTab._reloadState
    // see reloadTab: keepalive is per-session runtime state, never inherited
    delete duplicatedTab.keepaliveEnabled
    delete duplicatedTab.sshTunnelResults
    delete duplicatedTab.oscTitle
    if (sessionState) {
      duplicatedTab._reloadState = sessionState
    }

    // Insert the duplicated tab after the source tab
    tabs.splice(targetIndex + 1, 0, duplicatedTab)
    if (reuseConnection) sharedSshRequests.set(tabs[targetIndex + 1], { pid: tabId, token: source })
    store.updateHistory(duplicatedTab)

    // Set the duplicated tab as current
    store.activeTabId = duplicatedTab.id
    store[`activeTabId${sourceTab.batch}`] = duplicatedTab.id
    publishTabEvent('tabOpen', duplicatedTab)
  }

  // only toggles the flag: the tabs bar renders pinned tabs first,
  // store.tabs order itself is never changed by pinning
  Store.prototype.pinTab = function (tabId, isPinned = true) {
    const { store } = window
    const tab = store.tabs.find(t => t.id === tabId)
    if (!tab || Boolean(tab.isPinned) === isPinned) {
      return
    }
    tab.isPinned = isPinned
  }

  Store.prototype.closeOtherTabs = function (id) {
    const { store } = window
    const { tabs } = store
    const targetIndex = tabs.findIndex(t => t.id === id)
    if (targetIndex < 0) {
      return
    }
    const currentBatch = tabs[targetIndex].batch
    return closeTabsBatch(store, tabs.filter(t => t.batch === currentBatch && t.id !== id))
  }

  Store.prototype.removeTabs = function (condition) {
    const { tabs } = window.store
    const removedIds = []

    if (typeof condition === 'function') {
      for (let i = tabs.length - 1; i >= 0; i--) {
        const tab = tabs[i]
        if (condition(tab, i)) {
          releaseTabResources(tab)
          pushClosedTab(tab)
          removedIds.push(tab.id)
          tabs.splice(i, 1)
        }
      }
    } else {
      const keys = Object.keys(condition)
      if (keys.length === 1) {
        const key = keys[0]
        const value = condition[key]
        for (let i = tabs.length - 1; i >= 0; i--) {
          const tab = tabs[i]
          if (tab[key] === value) {
            releaseTabResources(tab)
            pushClosedTab(tab)
            removedIds.push(tab.id)
            tabs.splice(i, 1)
          }
        }
      } else {
        for (let i = tabs.length - 1; i >= 0; i--) {
          let match = true
          const tab = tabs[i]
          for (const key in condition) {
            if (tab[key] !== condition[key]) {
              match = false
              break
            }
          }
          if (match) {
            releaseTabResources(tab)
            pushClosedTab(tab)
            removedIds.push(tab.id)
            tabs.splice(i, 1)
          }
        }
      }
    }

    if (removedIds.length) {
      window.store.fixCurrentTabIds(tabs, removedIds)
    }
  }

  Store.prototype.fixCurrentTabIds = function (remainingTabs, removedIds) {
    const store = window.store
    const removedSet = new Set(removedIds)
    const batchFirstTabs = {}
    const currentIdNeedFix = removedSet.has(store.activeTabId)
    const copiedTabs = remainingTabs.map(t => ({
      id: t.id,
      batch: t.batch,
      tabCount: t.tabCount
    })).sort((a, b) => b.tabCount - a.tabCount)
    // Get first valid tab for each batch
    for (const tab of copiedTabs) {
      if (!batchFirstTabs[tab.batch]) {
        batchFirstTabs[tab.batch] = tab.id
      }
    }

    // If current tab was removed, we need to set a new one
    if (currentIdNeedFix) {
      // Try to find current batch's first tab
      const currentTab = remainingTabs.find(t => t.id === store.activeTabId)
      const currentBatch = currentTab ? currentTab.batch : store.currentLayoutBatch
      const newCurrentId = batchFirstTabs[currentBatch] || batchFirstTabs[0] || ''

      if (newCurrentId) {
        store.activeTabId = newCurrentId
        // Also update the batch-specific current tab id
        store[`activeTabId${currentBatch}`] = newCurrentId
      } else {
        // No tabs left in any batch
        store.activeTabId = ''
      }
    }

    // Fix batch-specific current tab IDs
    for (const batch in batchFirstTabs) {
      const batchTabId = `activeTabId${batch}`
      const currentBatchId = store[batchTabId]

      // If the batch's current tab was removed or doesn't exist
      if (removedSet.has(currentBatchId) || !currentBatchId) {
        store[batchTabId] = batchFirstTabs[batch]
      }
    }

    // 空窗格的指针不能留着指已关页签：layout.jsx 把 store['activeTabId' + i] 直接
    // 喂给 currentBatchTabId，悬空指针会让会话层以为那个窗格还有一条活动页签
    const liveBatches = new Set(remainingTabs.map(t => Number(t.batch)))
    const paneCount = (splitConfig[store.layout] && splitConfig[store.layout].children) || 1
    for (let batch = 0; batch < paneCount; batch++) {
      if (!liveBatches.has(batch)) {
        store['activeTabId' + batch] = ''
      }
    }
    store.focus()
  }

  Store.prototype.initFirstTab = function (batch) {
    const { store } = window
    if (batch !== undefined) {
      store.addTab(undefined, undefined, batch)
      return
    }
    const { layout } = store
    const batchCount = splitConfig[layout].children || 1
    for (let i = 0; i < batchCount; i++) {
      store.addTab(undefined, undefined, i)
    }
  }

  Store.prototype.updateTab = function (id, update) {
    const { store } = window
    const { tabs } = store

    // Find the target tab
    const targetIndex = tabs.findIndex(t => t.id === id)
    if (targetIndex === -1) {
      return
    }
    // Directly update the tab properties
    const tab = tabs[targetIndex]
    const previousStatus = tab.status
    Object.assign(tab, update)
    if (tab.status !== previousStatus) {
      publishTabEvent('tabStatusChange', tab)
    }
  }

  Store.prototype.clickTab = function (id, batch) {
    const { store } = window

    // Update current batch
    store.currentLayoutBatch = batch

    // Update current tab id
    store.activeTabId = id

    // Update batch-specific current tab id
    store[`activeTabId${batch}`] = id
  }

  Store.prototype.addTab = function (newTab, index, batch) {
    const isFreshTab = newTab === undefined
    if (isFreshTab) {
      newTab = newTerm()
    }
    if (
      (!newTab.type || newTab.type === 'local') &&
      !newTab.host &&
      !window.store.hasNodePty
    ) {
      if (window.et.isWebApp || window.et.hideLocalTerminal) {
        return
      }
      return message.warning(
        'local terminal is not supported, due to node-pty not working in this build'
      )
    }
    const { store } = window
    const { tabs } = store
    newTab.tabCount = store.nextTabCount()
    // Sanitize batch: MCP/AI callers may pass a missing, string, or
    // out-of-range batch which would crash Sessions (sizes[batch]
    // undefined). Clamp to a valid pane index for the current layout.
    let batchNum = batch ?? newTab.batch ?? window.openTabBatch ?? window.store.currentLayoutBatch
    batchNum = Number(batchNum)
    const maxBatch = (splitConfig[store.layout] && splitConfig[store.layout].children) || 1
    if (!Number.isInteger(batchNum) || batchNum < 0 || batchNum >= maxBatch) {
      batchNum = Number(window.store.currentLayoutBatch) || 0
      if (!Number.isInteger(batchNum) || batchNum < 0 || batchNum >= maxBatch) {
        batchNum = 0
      }
    }
    newTab.batch = batchNum
    // Keepalive is per-session runtime state set by the toolbar heartbeat
    // icon / MCP set_electerm_terminal_keepalive on an already-open tab.
    // Every path that creates a tab (history replay, bookmark open, MCP
    // open_tab, clone-to-layout) funnels through here, so strip it once:
    // a brand-new tab must not render as keepalive-on while its terminal
    // is not actually sending keepalives.
    delete newTab.keepaliveEnabled
    delete newTab.sshTunnelResults
    // oscTitle/autoTitle are internal title state, not creation input: strip
    // them so external callers can't bypass the OSC gate (autoTitle: fresh only)
    delete newTab.oscTitle
    if (!isFreshTab) {
      delete newTab.autoTitle
    }
    if (!newTab.id) {
      newTab.id = generate()
    }
    if (!newTab.status) {
      newTab.status = statusMap.processing
    }
    if (!newTab.pane) {
      newTab.pane = paneMap.terminal
    }
    if (typeof index === 'number' && index >= 0 && index <= tabs.length) {
      tabs.splice(index, 0, newTab)
    } else {
      tabs.push(newTab)
    }
    store[`activeTabId${batchNum}`] = newTab.id
    store.activeTabId = newTab.id
    store.currentLayoutBatch = batchNum
    store.updateHistory(newTab)
    publishTabEvent('tabOpen', newTab)
    return newTab.id
  }

  Store.prototype.ipcOpenTab = function (parsed) {
    const safeTab = Object.fromEntries(
      Object.entries(parsed).filter(([key]) => !dangerousSessionFields.includes(key))
    )
    return window.store.addTab(safeTab)
  }

  Store.prototype.clickNextTab = debounce(function () {
    window.store.clickBioTab(1)
  }, 100)

  Store.prototype.clickPrevTab = debounce(function () {
    window.store.clickBioTab(-1)
  }, 100)

  Store.prototype.clickBioTab = function (diff) {
    const { store } = window
    const { tabs, activeTabId } = store

    // Find the current tab index and its batch
    const currentIndex = tabs.findIndex(t => t.id === activeTabId)

    if (currentIndex === -1) {
      return // Current tab not found, do nothing
    }

    const currentBatch = tabs[currentIndex].batch

    // Function to find the next valid tab index
    const findNextTabIndex = (startIndex, direction) => {
      let nextIndex = startIndex
      do {
        nextIndex = (nextIndex + direction + tabs.length) % tabs.length
        if (tabs[nextIndex].batch === currentBatch) {
          return nextIndex
        }
      } while (nextIndex !== startIndex)
      return -1 // No other tabs in the same batch
    }

    // Find the next tab index
    const nextIndex = findNextTabIndex(currentIndex, diff)

    // If a valid next tab is found, update the activeTabId
    if (nextIndex !== -1 && nextIndex !== currentIndex) {
      store.activeTabId = tabs[nextIndex].id
      store[`activeTabId${currentBatch}`] = tabs[nextIndex].id
    }
  }

  Store.prototype.cloneToNextLayout = function (tab = window.store.currentTab) {
    if (!tab) {
      return
    }
    const { store } = window
    const defaultStatus = statusMap.processing
    const { layout, currentLayoutBatch } = store
    const ntb = deepCopy(tab)
    const sessionState = captureSshSessionState(tab, store.config)
    Object.assign(ntb, {
      id: generate(),
      status: defaultStatus,
      isTransporting: undefined,
      pane: paneMap.terminal
    })
    delete ntb._reloadState
    if (sessionState) {
      ntb._reloadState = sessionState
    }
    let maxBatch = splitConfig[layout].children
    if (maxBatch < 2) {
      maxBatch = 2
    }
    ntb.batch = (currentLayoutBatch + 1) % maxBatch
    if (layout === 'c1') {
      store.setLayout('c2', false)
    }
    const newId = store.addTab(ntb)
    // a clone is an internal copy: restore the auto-placeholder flag addTab stripped
    if (tab.autoTitle) {
      store.updateTab(newId, { autoTitle: true })
    }
  }

  // Spread tabs over the panes of a layout with more panes.
  // Only used when leaving the single layout: once more than one pane is on
  // screen the arrangement is the user's, and is left alone.
  Store.prototype.distributeTabs = function (newCount) {
    const { store } = window
    const { tabs } = store
    if (tabs.length < 2) {
      return
    }
    // contiguous chunks keep the tab order: [A B C D E] -> [A B] [C D] [E]
    const batches = distributeTabsEvenly(tabs.length, newCount)
    tabs.forEach((t, i) => {
      t.batch = batches[i]
    })
  }

  // make sure every pane has a valid active tab
  Store.prototype.fixActiveTabIds = function (count) {
    const { store } = window
    for (let b = 0; b < count; b++) {
      const inBatch = store.tabs.filter(t => t.batch === b)
      const key = `activeTabId${b}`
      if (!inBatch.some(t => t.id === store[key])) {
        store[key] = inBatch.length ? inBatch[0].id : ''
      }
    }
    const active = store.tabs.find(t => t.id === store.activeTabId)
    if (active) {
      store[`activeTabId${active.batch}`] = active.id
      store.currentLayoutBatch = active.batch
    }
  }

  Store.prototype.setLayout = function (layout, redistribute = true) {
    const { store } = window
    const prevLayout = store.layout
    const { activeTabId } = store

    // If layout hasn't changed, do nothing
    if (prevLayout === layout) {
      return store.focus()
    }

    // Update layout related properties
    store.prevLayout = prevLayout
    ls.setItem('layout', layout)
    store.layout = layout

    // Get the number of batches in new and previous layouts
    const newBatchCount = splitConfig[layout].children
    const prevBatchCount = prevLayout ? splitConfig[prevLayout].children : 0

    // If new layout has fewer batches, we need to adjust tabs
    if (newBatchCount < prevBatchCount) {
      const nb = newBatchCount - 1
      // Directly modify tabs that exceed the new batch count
      for (let i = 0; i < store.tabs.length; i++) {
        const tab = store.tabs[i]
        if (tab.batch >= newBatchCount) {
          store.tabs[i].batch = nb
          if (tab.id === activeTabId) {
            store[`activeTabId${nb}`] = activeTabId
          }
        }
      }

      // Adjust currentLayoutBatch if needed
      if (store.currentLayoutBatch >= newBatchCount) {
        store.currentLayoutBatch = newBatchCount - 1
      }
    } else if (
      redistribute &&
      store.config.autoDistributeTabsWhenLayoutChange &&
      prevBatchCount === 1 &&
      newBatchCount > 1
    ) {
      // leaving the single layout: hand the tabs out evenly
      store.distributeTabs(newBatchCount)
      store.fixActiveTabIds(newBatchCount)
    }
    store.focus()
  }

  Store.prototype.changeActiveTabId = function (id) {
    const { store } = window
    const { tabs } = store
    const tab = tabs.find(t => t.id === id)
    if (!tab) {
      return
    }
    store.activeTabId = id
    store[`activeTabId${tab.batch}`] = id
    store.focus()
  }

  Store.prototype.updateHistory = function (tab) {
    if (
      !tab.type &&
      !tab.host
    ) {
      return
    }
    // a tab opened by a custom widget carries credentials that widget produced
    // (a password manager, for instance); they must not be copied into the
    // connection history, which is synced
    if (typeof tab.from === 'string' && tab.from.startsWith('widget:')) {
      return
    }
    const { store } = window
    if (store.config.disableConnectionHistory) {
      return
    }
    const tabPropertiesExcludes = [
      'id',
      'from',
      'srcId',
      'status',
      'pane',
      'batch',
      'tabCount',
      'sftpCreated',
      'sshSftpSplitView',
      'sshTunnelResults',
      'displayRaw',
      'autoReConnect',
      '_reloadState',
      'isPinned',
      'oscTitle',
      'autoTitle'
    ]
    const { history } = store
    const index = history.filter(d => d.id && d.tab).findIndex(d => {
      for (const key in tab) {
        if (tabPropertiesExcludes.includes(key)) {
          continue
        }
        if (!isEqual(d.tab[key], tab[key])) {
          return false
        }
      }
      return true
    })
    if (index === -1) {
      const copiedTab = deepCopy(tab)
      tabPropertiesExcludes.forEach(d => {
        delete copiedTab[d]
      })
      return history.unshift({
        tab: copiedTab,
        time: Date.now(),
        count: 1,
        id: uid()
      })
    }
    const match = history[index]
    match.count = (match.count || 0) + 1
    match.time = Date.now()
    action(function () {
      const [m] = history.splice(index, 1)
      history.unshift(m)
      if (history.length > maxHistory) {
        history.pop()
      }
    })()
  }

  Store.prototype.updateBatchInputSelectedTabIds = function () {
    const { store } = window
    if (!store._batchInputSelectedTabIds.has(store.activeTabId)) {
      // 当前 tab 非 shell 会话（database/vnc 等，无终端实例）时保持原选中集，
      // 不得把无终端实例的 tab 设为批量输入目标
      if (isShellSessionTab(store.currentTab)) {
        store._batchInputSelectedTabIds = new Set([store.activeTabId])
      }
    }
  }

  Store.prototype.onSelectBatchInputSelectedTabId = action(function (id) {
    const { store } = window
    const { _batchInputSelectedTabIds } = store
    if (_batchInputSelectedTabIds.has(id)) {
      _batchInputSelectedTabIds.delete(id)
    } else {
      _batchInputSelectedTabIds.add(id)
    }
    if (_batchInputSelectedTabIds.size === 0) {
      const fallbackId = pickBatchInputFallbackId(store.tabs, store.activeTabId)
      if (fallbackId) {
        _batchInputSelectedTabIds.add(fallbackId)
      }
    }
  })

  Store.prototype.filterBatchInputSelectedTabIds = action(function () {
    const { store } = window
    const { _batchInputSelectedTabIds, tabs } = store
    // 只保留存在且支持批量输入的 tab（白名单口径见 constants.js
    // isShellSessionTab），database/rdp 等无终端实例的 tab 不得留在选中集
    const validTabIds = new Set(
      tabs.filter(isShellSessionTab).map(tab => tab.id)
    )

    // Filter out invalid tab IDs
    for (const id of _batchInputSelectedTabIds) {
      if (!validTabIds.has(id)) {
        _batchInputSelectedTabIds.delete(id)
      }
    }

    // If no valid tabs are selected, add the fallback shell tab
    if (_batchInputSelectedTabIds.size === 0) {
      const fallbackId = pickBatchInputFallbackId(tabs, store.activeTabId)
      if (fallbackId) {
        _batchInputSelectedTabIds.add(fallbackId)
      }
    }
  })

  Store.prototype.selectAllBatchInputTabs = function () {
    const { store } = window
    const { tabs } = store
    // 全选同样只圈 shell 会话 tab（database/rdp 等无终端实例，选了发不出去）
    store._batchInputSelectedTabIds = new Set(
      tabs.filter(isShellSessionTab).map(tab => tab.id)
    )
  }

  Store.prototype.selectNoneBatchInputTabs = action(function () {
    const { store } = window
    store._batchInputSelectedTabIds.clear()
    // Ensure at least the active tab is selected
    store._batchInputSelectedTabIds.add(store.activeTabId)
  })

  // The header can remount during a layout change. Keep its lock and the
  // four-second activity signal read by MCP with the live session instead.
  Store.prototype.notifyTabOnData = function (tabId) {
    const { tabActivity, tabs } = window.store
    const current = tabActivity.get(tabId)
    if (current?.type === 'password' || !tabs.some(t => t.id === tabId)) return
    clearTimeout(current?.timer)
    const timer = setTimeout(() => tabActivity.delete(tabId), 4000)
    tabActivity.set(tabId, { type: 'feed', timer })
  }

  // The terminal in a tab rang the bell (BEL). Shows a bell icon on the tab
  // when it is not shown and, if the terminalBell setting asks for it, a
  // desktop notification when electerm is not focused; clicking the
  // notification brings the window back on that tab.
  Store.prototype.notifyTabBell = function (tabId) {
    const { store } = window
    const tab = store.tabs.find(t => t.id === tabId)
    if (!tab) {
      return
    }
    const { mark, desktop } = bellAttention({
      mode: store._config.terminalBell,
      visible: store[`activeTabId${tab.batch}`] === tabId,
      windowFocused: document.hasFocus()
    })
    if (mark) {
      store.ringingTabIds.add(tabId)
    }
    if (desktop && window.Notification?.permission === 'granted' && bellNotifyAllowed(tabId)) {
      showBellNotification(tab)
    }
  }

  Store.prototype.notifyTabPasswordPrompt = function (tabId) {
    const { tabActivity, tabs } = window.store
    if (!tabs.some(t => t.id === tabId)) return
    clearTimeout(tabActivity.get(tabId)?.timer)
    tabActivity.set(tabId, { type: 'password' })
  }

  Store.prototype.clearTabPasswordPrompt = function (tabId) {
    const { tabActivity } = window.store
    if (tabActivity.get(tabId)?.type === 'password') tabActivity.delete(tabId)
  }

  Store.prototype.remoteList = function (tabId) {
    const sftp = refs.get('sftp-' + tabId)
    if (sftp) {
      sftp.remoteListDebounce()
    }
  }

  Store.prototype.localList = function (tabId) {
    const sftp = refs.get('sftp-' + tabId)
    if (sftp) {
      sftp.localListDebounce()
    }
  }

  // P2 批次3 A 类外提：本地 Store 方法（restoreOnline / closeTabsLeft /
  // closeAllTabs / reopenClosedTab / splitTab / moveTabToPane / closePane /
  // autoClosePaneIfEmpty）装在 ./tab-local.js 的 extendTabLocalApis 里。
  // 必须是本 installer 的最后一行：挂载时机与外提前同一次 installer 调用内
  // 完成，宿主之外的调用方（main.jsx 的 online 监听、右键菜单 handler）拿到
  // 的 store 实例上这些方法必须已经存在。
  extendTabLocalApis(Store)
}

// Electron prepends the origin to the tag. Windows rejects the resulting
// toast ID above 64 characters. Tab numbers are unique within one window.
const bellTagPrefix = 'bell-' + uid() + '-'

// createTitle masks the host when hideIP is on.
function showBellNotification (tab) {
  try {
    const notice = new window.Notification('electerm', {
      body: '\u{1F514} ' + createTitle(tab),
      // One notification per tab on screen: a newer bell replaces the older.
      tag: bellTagPrefix + tab.tabCount
    })
    notice.onclick = () => {
      // The web app has no such IPC function: ignore the failure there.
      Promise.resolve(window.pre?.runGlobalAsync?.('focusWindow')).catch(() => {})
      window.focus()
      const current = window.store.tabs.find(t => t.id === tab.id)
      if (current) {
        window.store.clickTab(current.id, current.batch)
      }
    }
  } catch {
    // Some mobile browsers expose Notification but reject its constructor.
  }
}
