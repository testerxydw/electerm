/**
 * bookmark import/upload logic
 */

import { importBookmarksById } from '../../common/import-bookmarks-by-id.js'
import copy from 'json-deep-copy'
import { uniq, isPlainObject } from 'lodash-es'
import { action } from 'manate'
import uid from '../../common/uid'
import time from '../../common/time'
import { fixBookmarks } from '../../common/db-fix'
import { findDuplicateBookmarks } from '../../common/bookmark-dedup'
import { runImportTask } from '../../common/import-task'
import { parseNcx } from '../../common/navicat-ncx'
import { parseDbeaverDataSources } from '../../common/dbeaver-config'
import message from '../common/message'
import { collectUncategorizedBookmarks } from '../../common/bookmark-uncategorized'
import parseBookmarkImport from '../../common/parse-bookmark-import'

const e = window.translate

function fixBookmarksId (bookmarks) {
  return bookmarks.map(item => {
    if (!isPlainObject(item)) {
      return null
    }
    if (!item.id) {
      item.id = uid()
    }
    return item
  }).filter(Boolean)
}

// Merge category memberships while retaining titles the user already assigned.
function mergeGroups (byId, groups) {
  for (const group of groups) {
    const previous = byId.get(group.id)
    if (!previous) {
      byId.set(group.id, group)
      continue
    }
    byId.set(group.id, {
      ...previous,
      title: previous.title || group.title,
      bookmarkIds: uniq([...(previous.bookmarkIds || []), ...(group.bookmarkIds || [])]),
      bookmarkGroupIds: uniq([...(previous.bookmarkGroupIds || []), ...(group.bookmarkGroupIds || [])])
    })
  }
}

export const bookmarkUpload = action(async (file, { overwrite = false } = {}) => {
  const { store } = window

  // a bare array (the bookmarks export), a `{ bookmarks, bookmarkGroups }`
  // object (the full data export), or a single bookmark object; only the
  // wrapper carries categories, and the sweep at the end of the import puts
  // every category-less bookmark in `uncategory-bookmarks-<stamp>`
  let parsed
  try {
    const txt = file.fileContent !== undefined
      ? file.fileContent
      : await window.fs.readFile(file.filePath)

    // 本地：Navicat .ncx 导出文件解析成 database bookmark 数组，
    // 之后复用下方 JSON 数组导入流程（自动建 imported_ 分组）
    const isNcxFile = /\.ncx$/i.test(file.filePath || file.fileName || file.name || '')
    let content
    if (isNcxFile) {
      content = await parseNcx(txt)
    } else {
      content = JSON.parse(txt)
      // N12b: DBeaver data-sources.json 与 electerm 自身导出同为 .json，
      // 按形状分流（connections 对象映射且无 bookmarks 键）；
      // electerm 导出**永远优先**走原路径，不会被误判
      const dbeaver = parseDbeaverDataSources(content)
      if (dbeaver !== null) {
        content = dbeaver
      }
    }
    // 本地：裸数组导入自动建 imported_ 分组（保留本地 UX，不走上游的
    // uncategory 兜底分组），无色书签取分组颜色保持列表色点一致
    if (Array.isArray(content)) {
      const bookmarks1 = fixBookmarksId(content)
      content = {
        bookmarks: bookmarks1,
        bookmarkGroups: [{
          id: uid(),
          title: 'imported_' + time(),
          color: '#0088cc',
          bookmarkGroupIds: [],
          bookmarkIds: bookmarks1.map(b => b.id)
        }]
      }
      // 与 UI 创建行为一致 (getColorFromCategory): 无色书签取所属分组颜色,
      // 否则列表里没有色点、与既有书签视觉不一致
      bookmarks1.forEach(b => {
        if (!b.color) {
          b.color = content.bookmarkGroups[0].color
        }
      })
    }
    parsed = parseBookmarkImport(content)
  } catch (err) {
    // a file that is not bookmarks at all used to import nothing and say
    // nothing; report it instead of leaving the user wondering
    store.onError(err)
    return { ok: false, error: err }
  }

  const imported = []
  const importedGroups = new Map()
  // 本地判重（非覆盖导入时）：id 相同只是"同一份数据再导一次"，交给
  // importBookmarksById 按 id 处理；同名同连接才是侧栏堆重复的来源
  // （换台机器导出，id 就全变了）。覆盖导入尊重替换语义，不做判重。
  let skipped = 0

  const task = await runImportTask({
    title: e('import'),
    batch: 200,
    stopWatchers: ['bookmarks', 'bookmarkGroups'],
    steps: [
      {
        label: e('bookmarks'),
        items: parsed.bookmarks,
        process: chunk => imported.push(...fixBookmarks(fixBookmarksId(chunk)))
      },
      {
        label: e('bookmarkCategory'),
        items: parsed.bookmarkGroups,
        process: chunk => mergeGroups(importedGroups, chunk)
      },
      {
        label: e('bookmarks'),
        run: action(() => {
          // Other windows and MCP can edit bookmarks between batches; compare
          // against the live store instead of a pre-import snapshot, and the
          // pool grows with kept items so in-file duplicates are caught too.
          let incoming = imported
          if (!overwrite) {
            const pool = [...store.bookmarks]
            const kept = []
            for (const bookmark of incoming) {
              if (findDuplicateBookmarks(bookmark, pool).length) {
                skipped++
                continue
              }
              pool.push(bookmark)
              kept.push(bookmark)
            }
            incoming = kept
          }
          // 本次导入真正落地的书签 id：判重全跳过的分组不该落地
          // （合法的无书签空组不受影响）
          const importedIds = new Set(incoming.map(b => b.id))
          const keptGroups = [...importedGroups.values()].filter(bg => {
            const ids = bg.bookmarkIds || []
            return !ids.length || ids.some(id => importedIds.has(id))
          })
          const bookmarks = importBookmarksById(store.bookmarks, incoming, overwrite)
          const byId = new Map(copy(store.bookmarkGroups).map(group => [group.id, group]))
          mergeGroups(byId, keptGroups)
          const bookmarkGroups = [...byId.values()]
          collectUncategorizedBookmarks(bookmarks, bookmarkGroups)
          store.fixBookmarkGroups({ bookmarks, bookmarkGroups })
          store.setItems('bookmarks', bookmarks)
          store.setItems('bookmarkGroups', bookmarkGroups)
        })
      }
    ]
  })

  // 一句汇总，不搞"每条一次弹窗"：导几百条时被问几百次和没提示一样难受
  if (skipped) {
    message.warning(skipped + ' ' + e('bookmarkDuplicatesSkipped'))
  }

  // callers that show the outcome (a widget offering bookmarks) need to know
  // whether anything was imported: a cancelled task and "another import is
  // already running" both end here without an exception
  return {
    ok: !task.cancelled && !task.error,
    cancelled: !!task.cancelled,
    error: task.error || null
  }
})

export async function beforeBookmarkUpload (file) {
  await bookmarkUpload(file)
  // antd Upload takes `false` as "do not send the file anywhere"; the import
  // itself already ran above
  return false
}
