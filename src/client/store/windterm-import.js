/**
 * WindTerm 导入的 store 扩展：只在这里写 store（P0/T03 + T08）。
 * 用 runImportTask 分批、暂停 watcher；取消/异常时恢复快照并 reseed()，
 * 避免“半导入 + watcher 把全表当 removed”的事故（AGENTS.md §6-3）。
 */
import deepCopy from 'json-deep-copy'
import { action } from 'manate'
import { runImportTask } from '../common/import-task'
import { pickPlanItem } from '../common/windterm-plan'

const watched = ['bookmarks', 'bookmarkGroups', 'quickCommands']

export default Store => {
  Store.prototype.applyWindtermPlan = async function (plan) {
    const store = window.store
    const selected = {
      bookmarks: (plan.bookmarks || []).filter(item => item._checked !== false),
      groups: (plan.groups || []).filter(item => item._checked !== false),
      quickCommands: (plan.quickCommands || []).filter(item => item._checked !== false)
    }
    const snapshot = Object.fromEntries(
      watched.map(name => [name, deepCopy(store.getItems(name)) || []])
    )
    const rollback = () => {
      watched.forEach(name => {
        const items = store.getItems(name)
        items.splice(0, items.length, ...snapshot[name])
        const reseed = window[`watch${name}`] && window[`watch${name}`].reseed
        if (typeof reseed === 'function') {
          reseed()
        }
      })
    }
    const task = await runImportTask({
      title: 'WindTerm',
      batch: 200,
      stopWatchers: watched,
      steps: [
        {
          label: 'bookmarks',
          items: selected.bookmarks,
          process (chunk) {
            // 判重已在 buildWindtermPlan 完成，force 避免二次判重把来源幂等项当成冲突
            action(() => {
              store.addBookmarks(chunk.map(pickPlanItem), { force: true })
            })()
          }
        },
        {
          label: 'bookmarkGroups',
          items: selected.groups,
          process (chunk) {
            action(() => {
              store.addItems(chunk.map(pickPlanItem), 'bookmarkGroups')
            })()
          }
        },
        {
          label: 'quickCommands',
          items: selected.quickCommands,
          process (chunk) {
            action(() => {
              store.addItems(chunk.map(pickPlanItem), 'quickCommands')
            })()
          }
        }
      ],
      onAbort: rollback
    })
    return {
      ...task,
      added: {
        bookmarks: selected.bookmarks.length,
        bookmarkGroups: selected.groups.length,
        quickCommands: selected.quickCommands.length
      },
      skipped: (plan.skipped || []).length,
      totals: plan.totals || {}
    }
  }
}
