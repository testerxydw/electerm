/**
 * tree list for bookmarks
 */

import React from 'react'
import { Component } from 'manate/react/class-components'
import { LoadingOutlined } from '@ant-design/icons'
import { Button } from 'antd'
import { uniq, filter, pick } from 'lodash-es'
import {
  maxBookmarkGroupTitleLength,
  defaultBookmarkGroupId,
  settingMap,
  treeSortLsKey
} from '../../common/constants'
import { getItemJSON, setItemJSON } from '../../common/safe-local-storage'
import findParentBySel from '../../common/find-parent'
import { groupDropRules, resolveTreeDrop, applyTreeDrop } from './tree-list-drop.js'
import copy from 'json-deep-copy'
import NewButtonsGroup from './bookmark-toolbar'
import findBookmarkGroupId from '../../common/find-bookmark-group-id'
import getInitItem from '../../common/init-setting-item'
import uid from '../../common/uid'
import { action } from 'manate'
import './tree-list.styl'
import TreeListRow from './tree-list-row'
import TreeListEditorOverlay from './tree-list-editor-overlay.jsx'
import TreeSearch from './tree-search'
import VirtualTreeList from './virtual-tree-list'
import { buildVisibleTreeRows, getRowKey } from './tree-list-rows'
import { getRandomDefaultColor } from '../../common/rand-hex-color.js'
import {
  treeEditorRowHeight,
  treeGroupPaddingPx,
  treeIndentPx,
  treeRowHeight
} from './tree-list-layout'

const e = window.translate
const treeDragType = 'application/x-electerm-tree-item'

export default class ItemListTree extends Component {
  constructor (props) {
    super(props)
    this.state = {
      ready: false,
      keyword: '',
      parentId: '',
      showNewBookmarkGroupForm: false,
      bookmarkGroupTitle: '',
      bookmarkGroupColor: '',
      bookmarkGroupIcon: '',
      categoryTitle: '',
      categoryColor: '',
      categoryIcon: '',
      categoryId: '',
      selectedRowKey: '',
      // 多选书签 id (ctrl/shift 点击), 批量拖拽/批量移动到分组共用
      selectedIds: [],
      sort: getItemJSON(treeSortLsKey, null)
    }
    this.listRef = React.createRef()
  }

  onSubmit = false

  onSubmitEdit = false

  componentDidMount () {
    this.timer = setTimeout(() => {
      this.setState({
        ready: true
      })
    }, 0)
  }

  componentWillUnmount () {
    clearTimeout(this.timer)
  }

  scrollTreeToTop = () => {
    const listWrap = this.listRef.current
    if (listWrap) {
      listWrap.scrollTop = 0
    }
  }

  onCancelMoveItem = () => {
    this.setState({
      openMoveModal: false,
      moveItem: null,
      moveItemIsGroup: false
    })
  }

  onExpandKey = group => {
    const {
      expandedKeys
    } = window.store
    expandedKeys.push(group.id)
    this.onExpand()
  }

  onUnExpandKey = group => {
    const {
      expandedKeys
    } = window.store
    const index = expandedKeys.findIndex(
      d => d === group.id
    )
    if (index < 0) {
      return
    }
    expandedKeys.splice(index, 1)
    this.onExpand(expandedKeys)
  }

  handleChange = keyword => {
    this.setState({
      keyword: keyword.trim(),
      selectedRowKey: '',
      selectedIds: []
    })
  }

  handleSortChange = sort => {
    setItemJSON(treeSortLsKey, sort)
    this.setState({ sort })
  }

  // arrow keys / enter while the search box has focus: only the matching rows
  // are in play
  handleKeyDown = (e) => {
    const { keyword } = this.state
    if (!keyword) return
    this.handleRowKeyDown(e, true)
  }

  // the same keys once the list itself has focus (a click anywhere in it gives
  // it focus), now over every visible row, categories included
  handleListKeyDown = (e) => {
    // the inline category/group editor is rendered inside the list, typing in it
    // must never be read as navigation
    const { tagName, isContentEditable } = e.target
    if (
      tagName === 'INPUT' ||
      tagName === 'TEXTAREA' ||
      tagName === 'SELECT' ||
      tagName === 'BUTTON' ||
      isContentEditable
    ) {
      return
    }
    if (e.key === 'Escape' && this.state.selectedIds.length) {
      e.preventDefault()
      this.setState({
        selectedIds: []
      })
      return
    }
    this.handleRowKeyDown(e, false)
  }

  handleRowKeyDown = (e, matchesOnly) => {
    // Typing will filter the tree on change. Don't scan the previous query too.
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(e.key)) return
    const { rows, matchedRowKeys } = this.getVisibleTreeData()
    const rowKeys = matchesOnly ? matchedRowKeys : rows.map(row => row.key)
    if (!rowKeys.length) {
      return
    }

    const { selectedRowKey } = this.state
    const currentIndex = rowKeys.indexOf(selectedRowKey)

    if (e.key === 'ArrowDown') {
      e.preventDefault()
      const nextIndex = (currentIndex + 1) % rowKeys.length
      const rowKey = rowKeys[nextIndex]
      this.setState({ selectedRowKey: rowKey })
      this.scrollRowIntoView(rows, rowKey)
      return
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault()
      const nextIndex = currentIndex <= 0 ? rowKeys.length - 1 : currentIndex - 1
      const rowKey = rowKeys[nextIndex]
      this.setState({ selectedRowKey: rowKey })
      this.scrollRowIntoView(rows, rowKey)
      return
    }

    if (e.key === 'Enter') {
      e.preventDefault()
      // nothing selected yet: enter acts on the first row
      const rowKey = currentIndex >= 0
        ? rowKeys[currentIndex]
        : rowKeys[0]
      this.activateRow(
        rows.find(item => item.key === rowKey)
      )
    }
  }

  // enter on a category toggles it, exactly like a click on the row does; enter
  // on a bookmark opens it
  activateRow = row => {
    if (!row) {
      return
    }
    if (row.isGroup) {
      const func = this.props.expandedKeys.includes(row.item.id)
        ? this.onUnExpandKey
        : this.onExpandKey
      func({ id: row.item.id })
      return
    }
    if (row.item.id) {
      // Enter is a deliberate activation, so it opens the bookmark even when
      // doubleClickToOpenBookmark makes a single click only mark the row. The
      // settings bookmarks tab passes no onDoubleClickItem, so there Enter
      // still selects for editing, exactly like a click.
      this.selectBookmarkById(row.item.id, this.props.onDoubleClickItem)
    }
  }

  scrollRowIntoView = (rows, rowKey) => {
    const listWrap = this.listRef.current
    if (!listWrap) {
      return
    }
    const rowIndex = rows.findIndex(row => row.key === rowKey)
    if (rowIndex < 0) {
      return
    }
    const rowTop = rowIndex * treeRowHeight
    const rowBottom = rowTop + treeRowHeight
    const viewportTop = listWrap.scrollTop
    const viewportBottom = viewportTop + listWrap.clientHeight

    if (rowTop < viewportTop) {
      listWrap.scrollTop = rowTop
    } else if (rowBottom > viewportBottom) {
      listWrap.scrollTop = rowBottom - listWrap.clientHeight
    }
  }

  getVisibleTreeData = () => {
    const sort = this.state.sort
    return buildVisibleTreeRows({
      bookmarkGroups: this.props.bookmarkGroups,
      bookmarkGroupTree: this.props.bookmarkGroupTree,
      bookmarksMap: this.props.bookmarksMap,
      expandedKeys: this.props.expandedKeys,
      keyword: this.state.keyword,
      sortTitle: sort?.field === 'title' ? sort.dir : null,
      sortHost: sort?.field === 'host' ? sort.dir : null
    })
  }

  handleCancelNew = () => {
    this.setState({
      showNewBookmarkGroupForm: false,
      bookmarkGroupTitle: '',
      bookmarkGroupColor: '',
      bookmarkGroupIcon: ''
    })
  }

  handleCancelNewSub = () => {
    this.setState({
      bookmarkGroupSubParentId: ''
    })
  }

  handleCancelEdit = () => {
    this.setState({
      categoryId: '',
      categoryTitle: '',
      categoryColor: '',
      categoryIcon: ''
    })
  }

  handleChangeEdit = e => {
    let { value } = e.target
    if (value.length > maxBookmarkGroupTitleLength) {
      value = value.slice(0, maxBookmarkGroupTitleLength)
    }
    this.setState({
      categoryTitle: value
    })
  }

  handleSubmitEdit = () => {
    const {
      categoryTitle,
      categoryColor,
      categoryIcon,
      categoryId
    } = this.state
    if (!categoryTitle) {
      return
    }
    const { bookmarkGroups } = window.store
    const obj = bookmarkGroups.find(
      bg => bg.id === categoryId
    )
    if (!obj) {
      return this.handleCancelEdit()
    }
    obj.title = categoryTitle
    if (categoryColor) {
      obj.color = categoryColor
    }
    // unlike the colour, the icon has to be removable: the picker's default
    // button sets it back to an empty value
    if (categoryIcon) {
      obj.icon = categoryIcon
    } else {
      delete obj.icon
    }
    this.setState({
      categoryId: ''
    })
  }

  onClick = () => {

  }

  openMoveModal = (e, item, isGroup) => {
    e.stopPropagation()
    const { selectedIds } = this.state
    // 行操作只在"该行本身在多选集合中"时才升级为批量移动
    const batchIds = !isGroup &&
      selectedIds.length > 1 &&
      selectedIds.includes(item.id)
      ? selectedIds
      : []
    window.store.storeAssign({
      openMoveModal: true,
      moveItem: item,
      moveItemIsGroup: isGroup,
      moveItemIds: batchIds
    })
  }

  handleChangeBookmarkGroupTitle = e => {
    let { value } = e.target
    if (value.length > maxBookmarkGroupTitleLength) {
      value = value.slice(0, maxBookmarkGroupTitleLength)
    }
    this.setState({
      bookmarkGroupTitle: value
    })
  }

  handleChangeBookmarkGroupColor = color => {
    this.setState({
      bookmarkGroupColor: color
    })
  }

  handleChangeBookmarkGroupIcon = icon => {
    this.setState({
      bookmarkGroupIcon: icon
    })
  }

  handleChangeCategoryColor = color => {
    this.setState({
      categoryColor: color
    })
  }

  handleChangeCategoryIcon = icon => {
    this.setState({
      categoryIcon: icon
    })
  }

  handleNewBookmark = () => {
    this.props.onClickItem(getInitItem([], settingMap.bookmarks))
  }

  handleSubmit = () => {
    if (this.onSubmit) {
      return
    }
    if (this.state.parentId) {
      return this.handleSubmitSub()
    }
    this.onSubmit = true
    this.setState({
      showNewBookmarkGroupForm: false
    }, () => {
      this.onSubmit = false
      const newGroup = {
        id: uid(),
        title: this.state.bookmarkGroupTitle,
        bookmarkIds: []
      }
      if (this.state.bookmarkGroupColor) {
        newGroup.color = this.state.bookmarkGroupColor
      }
      if (this.state.bookmarkGroupIcon) {
        newGroup.icon = this.state.bookmarkGroupIcon
      }
      window.store.addBookmarkGroup(newGroup)
    })
  }

  handleSubmitSub = () => {
    if (this.onSubmit) {
      return
    }
    this.onSubmit = true
    this.parentId = this.state.parentId
    this.setState({
      showNewBookmarkGroupForm: false,
      parentId: ''
    }, this.afterSubmitSub)
  }

  afterSubmitSub = action(() => {
    const id = this.parentId
    this.onSubmit = false
    const { bookmarkGroups } = window.store
    const newCat = {
      id: uid(),
      title: this.state.bookmarkGroupTitle,
      level: 2,
      bookmarkIds: []
    }
    if (this.state.bookmarkGroupColor) {
      newCat.color = this.state.bookmarkGroupColor
    }
    if (this.state.bookmarkGroupIcon) {
      newCat.icon = this.state.bookmarkGroupIcon
    }
    bookmarkGroups.unshift(newCat)
    const cat = bookmarkGroups.find(
      d => d.id === id
    )
    if (!cat) {
      return
    }
    cat.bookmarkGroupIds = [
      ...(cat.bookmarkGroupIds || []),
      newCat.id
    ]
  })

  handleNewBookmarkGroup = () => {
    this.setState({
      showNewBookmarkGroupForm: true,
      bookmarkGroupTitle: '',
      bookmarkGroupColor: getRandomDefaultColor(),
      bookmarkGroupIcon: '',
      parentId: ''
    }, this.scrollTreeToTop)
  }

  del = (item, e) => {
    e.stopPropagation()
    const { store } = window
    if (item.bookmarkIds) {
      return store.delBookmarkGroup(item)
    }
    const { selectedIds } = this.state
    // 行操作在"该行本身在多选集合中"时升级为批量删除 (仅书签)
    if (selectedIds.length > 1 && selectedIds.includes(item.id)) {
      const { bookmarks } = this.props
      bookmarks
        .filter(b => selectedIds.includes(b.id))
        .forEach(b => store.onDelItem(b, this.props.type))
      store.delItems(selectedIds, this.props.type)
      this.setState({
        selectedIds: [],
        selectedRowKey: ''
      })
      return
    }
    store.onDelItem(item, this.props.type)
    store.delItem(item, this.props.type)
  }

  closeNewGroupForm = () => {
    this.setState({
      showNewBookmarkGroupForm: false,
      parentId: ''
    })
  }

  onExpand = () => {
    this.closeNewGroupForm()
  }

  onSelect = (
    e
  ) => {
    const id = e.currentTarget.getAttribute('data-item-id')
    const isGroup = e.currentTarget.getAttribute('data-is-group') === 'true'
    const rowKey = getRowKey(id, isGroup)
    // 多选只作用于书签行: 组行保持单击展开/收起行为
    if (!isGroup) {
      const {
        ctrlKey,
        metaKey,
        shiftKey
      } = e.nativeEvent
      if (ctrlKey || metaKey || shiftKey) {
        this.handleMultiSelect(id, rowKey, { ctrlKey, metaKey, shiftKey })
        return
      }
      // shift 区间选择的锚点
      this.multiSelectAnchor = id
      if (this.state.selectedIds.length) {
        this.setState({
          selectedIds: []
        })
      }
    }
    // let the arrow keys carry on from the row that was just clicked
    this.setState({
      selectedRowKey: rowKey
    })
    const { store } = window
    if (isGroup) {
      store.storeAssign({
        currentBookmarkGroupId: id
      })
      const func = this.props.expandedKeys.includes(id)
        ? this.onUnExpandKey
        : this.onExpandKey
      func({ id })
    } else {
      this.selectBookmarkById(id)
    }
  }

  // ctrl/shift 多选: ctrl 切换, shift 从锚点行到当前行的可见书签区间全选
  handleMultiSelect = (id, rowKey, { ctrlKey, metaKey, shiftKey }) => {
    const anchor = this.multiSelectAnchor
    if (shiftKey && anchor && anchor !== id) {
      const { rows } = this.getVisibleTreeData()
      const ids = rows
        .filter(r => !r.isGroup && r.item.id)
        .map(r => r.item.id)
      if (ids.includes(anchor) && ids.includes(id)) {
        const i1 = ids.indexOf(anchor)
        const i2 = ids.indexOf(id)
        const [s, t] = i1 <= i2 ? [i1, i2] : [i2, i1]
        // 并入既有选中 (不替换), 支持多段不连续区间:
        // 新锚点用 ctrl+点击设置, shift 连续扩展同一段
        this.setState(old => ({
          selectedRowKey: rowKey,
          selectedIds: uniq([...old.selectedIds, ...ids.slice(s, t + 1)])
        }))
        return
      }
    }
    // ctrl/meta 切换; shift 无有效锚点时退化为切换
    this.multiSelectAnchor = id
    this.setState(old => {
      const has = old.selectedIds.includes(id)
      return {
        selectedRowKey: rowKey,
        selectedIds: has
          ? old.selectedIds.filter(x => x !== id)
          : [...old.selectedIds, id]
      }
    })
  }

  // `act` overrides what a selection does; only the Enter path passes it, so a
  // click keeps whatever meaning the consumer gave onClickItem.
  selectBookmarkById = (id, act) => {
    const { store } = window
    store.storeAssign({
      currentBookmarkGroupId: findBookmarkGroupId(store.bookmarkGroups, id)
    })
    const { bookmarks } = this.props
    const bookmark = bookmarks.find(
      d => d.id === id
    )
    if (bookmark) {
      (act || this.props.onClickItem)(bookmark)
    }
  }

  handleDoubleClick = (e) => {
    // only the static list (the sidebar) passes this, so the bookmark edit page
    // keeps its single click to select behaviour
    const { onDoubleClickItem, bookmarks } = this.props
    if (!onDoubleClickItem) {
      return
    }
    const item = findParentBySel(e.target, '.tree-item')
    // a group toggles on a single click, so a double click would just toggle it
    // twice and land back where it started
    if (!item || item.getAttribute('data-is-group') === 'true') {
      return
    }
    const bookmark = bookmarks.find(
      d => d.id === item.getAttribute('data-item-id')
    )
    if (bookmark) {
      onDoubleClickItem(bookmark)
    }
  }

  renderSearch = () => {
    return (
      <div className='pd1y'>
        <TreeSearch
          onSearch={this.handleChange}
          keyword={this.state.keyword}
          autoFocus={this.props.autoFocus}
          onKeyDown={this.handleKeyDown}
          sort={this.state.sort}
          onSortChange={this.handleSortChange}
        />
      </div>
    )
  }

  editItem = (e, item, isGroup) => {
    e.stopPropagation()
    if (isGroup) {
      this.setState({
        categoryTitle: '' + item.title,
        categoryColor: item.color || '',
        categoryIcon: item.icon || '',
        categoryId: item.id,
        bookmarkGroupSubParentId: ''
      })
    } else {
      window.store.openBookmarkEdit(item)
    }
  }

  addSubCat = (e, item) => {
    this.setState(old => {
      return {
        showNewBookmarkGroupForm: true,
        parentId: item.id,
        bookmarkGroupTitle: '',
        bookmarkGroupColor: getRandomDefaultColor(),
        bookmarkGroupIcon: ''
      }
    })
    window.store.expandedKeys.push(item.id)
  }

  openAll = (item) => {
    window.store.openAllBookmarkInCategory(item, this.props.panel)
  }

  onDragStart = (e, source) => {
    // The browser protects getData() during dragover, so keep the source
    // available to this tree while it previews the drop.
    this.dragItem = source
    this.dropRules = source.isGroup ? groupDropRules(window.store.bookmarkGroupTree, source.id) : null
    e.dataTransfer.setData(treeDragType, this.dragItem.id)
    e.dataTransfer.effectAllowed = 'move'
    // 本地批量拖拽（fe24f3ecb）：拖的是多选集合中的一员时整批一起走（仅书签）。
    // 上游 drop 管线只认单 id；批集挂在 idsDragged，onDrop 里走本地批量分支。
    const { selectedIds } = this.state
    if (!source.isGroup && selectedIds.length > 1 && selectedIds.includes(source.id)) {
      e.dataTransfer.setData('idsDragged', selectedIds.join('@'))
    }
  }

  getDrop = (e, target) => {
    if (!this.dragItem || !e.dataTransfer.types.includes(treeDragType)) {
      return null
    }
    // A sync or import may have changed the graph since dragstart.
    if (e.type === 'drop' && this.dragItem.isGroup) {
      this.dropRules = groupDropRules(window.store.bookmarkGroupTree, this.dragItem.id)
    }
    const { top, height } = e.currentTarget.getBoundingClientRect()
    return resolveTreeDrop(
      this.dragItem,
      target,
      (e.clientY - top) / height,
      defaultBookmarkGroupId,
      this.dropRules
    )
  }

  clearDropIndicator = () => {
    this.dropTarget?.classList.remove('dnd-before', 'dnd-after', 'dnd-inside')
    this.dropTarget = null
  }

  onDragOver = (e, target) => {
    const drop = this.getDrop(e, target)
    this.clearDropIndicator()
    if (!this.dragItem) return
    e.preventDefault()
    e.dataTransfer.dropEffect = drop ? 'move' : 'none'
    if (!drop) return
    this.dropTarget = e.currentTarget
    this.dropTarget.classList.add('dnd-' + drop.position)
  }

  onDragEnter = this.onDragOver

  onDragLeave = e => {
    if (this.dropTarget === e.currentTarget && !e.currentTarget.contains(e.relatedTarget)) {
      this.clearDropIndicator()
    }
  }

  handleDragEnd = () => {
    this.clearDropIndicator()
    this.dragItem = null
    this.dropRules = null
  }

  onDrop = action((e, target) => {
    e.preventDefault()
    // 本地批量拖拽（fe24f3ecb）先行分支：批集挂在 idsDragged，单条管线
    // （上游三落点）只认 dragItem 一个 id。批量只支持书签（组批量无此需求）。
    const multiIds = e.dataTransfer.getData('idsDragged')
      ? e.dataTransfer.getData('idsDragged').split('@').filter(Boolean)
      : null
    if (multiIds && multiIds.length > 1) {
      this.handleMultiDrop(e, target, multiIds)
      return
    }
    const drop = this.getDrop(e, target)
    this.handleDragEnd()
    if (!drop || !applyTreeDrop(window.store.bookmarkGroups, drop)) return
    // A manual bookmark order takes precedence over the toolbar sort.
    if (!drop.source.isGroup) this.handleSortChange(null)
  })

  // 本地批量拖拽落点（fe24f3ecb）：整批移到目标组 / 目标行前后，顺序保持多选
  // 顺序。复用上游 getDrop 的落点解析（before/after/inside），批量应用时对每组
  // 的 bookmarkIds 做 in-place splice（manate 只响应 in-place 数组变更）。
  handleMultiDrop = (e, target, multiIds) => {
    const drop = this.getDrop(e, target)
    this.handleDragEnd()
    const { bookmarkGroups } = window.store
    if (multiIds.includes(target.id)) {
      return
    }
    // 落点归一：组目标=inside，行目标=before/after；根级组间顺序不在批量范围
    const parentId = target.isGroup ? target.id : (drop ? drop.parentId : target.ownerId)
    if (parentId == null) {
      return
    }
    const parentDrop = bookmarkGroups.find(item => item.id === parentId)
    if (!parentDrop) {
      return
    }
    // manate 只响应 in-place 数组变更, 移除/插入都用 splice
    bookmarkGroups.forEach(bg => {
      const arr = bg.bookmarkIds || []
      for (let i = arr.length - 1; i >= 0; i--) {
        if (multiIds.includes(arr[i])) {
          arr.splice(i, 1)
        }
      }
    })
    const dropArr = parentDrop.bookmarkIds || []
    if (target.isGroup) {
      multiIds.forEach(bid => {
        if (!dropArr.includes(bid)) {
          dropArr.push(bid)
        }
      })
    } else {
      let index = dropArr.indexOf(target.id)
      if (index < 0) {
        index = 0
      }
      const insertIndex = drop && drop.position === 'after' ? index + 1 : index
      dropArr.splice(
        insertIndex,
        0,
        ...multiIds.filter(bid => !dropArr.includes(bid))
      )
    }
    // 手动排序覆盖激活中的排序, 同单条拖拽
    setItemJSON(treeSortLsKey, null)
    this.setState({
      sort: null,
      selectedIds: []
    })
  }

  duplicateItem = (e, item) => {
    e.stopPropagation()
    const { addBookmark } = window.store
    const { bookmarkGroups } = this.props

    const newbookmark = copy(item)
    newbookmark.id = uid()
    const bookmarkWithSameTitle = this.findBookmarkByTitle(this.props.bookmarks, item)
    let deplicateIndex
    if (bookmarkWithSameTitle.length === 1) {
      deplicateIndex = 1
    } else {
      deplicateIndex = bookmarkWithSameTitle.length
    }
    newbookmark.title = item.title + '(' + deplicateIndex + ')'
    const categoryId = findBookmarkGroupId(bookmarkGroups, item.id)
    window.store.storeAssign({
      currentBookmarkGroupId: categoryId
    })
    // 复制的语义就是"同一条连接再来一份"，所以 force；名字已经带 (N) 不会撞车。
    // 走 addBookmark 而不是 addItem：以后再加写入口也不会绕过判重这一层。
    addBookmark(newbookmark, { force: true })
    // update bookmark groups
    this.updateBookmarkGroups(
      newbookmark,
      categoryId
    )
    this.props.onClickItem(newbookmark)
  }

  updateBookmarkGroups = (bookmark, categoryId) => {
    const {
      bookmarkGroups
    } = window.store
    let index = bookmarkGroups.findIndex(
      bg => bg.id === categoryId
    )
    if (index < 0) {
      index = bookmarkGroups.findIndex(
        bg => bg.id === defaultBookmarkGroupId
      )
    }
    const bid = bookmark.id
    const bg = bookmarkGroups[index]
    if (!bg.bookmarkIds.includes(bid)) {
      bg.bookmarkIds.unshift(bid)
    }
    bg.bookmarkIds = uniq(bg.bookmarkIds)
    bookmarkGroups.forEach((bg, i) => {
      if (i === index) {
        return
      }
      bg.bookmarkIds = bg.bookmarkIds.filter(
        g => g !== bid
      )
    })
  }

  findBookmarkByTitle = (bookmarks, oldBookmark) => {
    return filter(bookmarks, bookmark => {
      return (bookmark.title || '').includes(oldBookmark.title) && bookmark.host === oldBookmark.host && bookmark.port === oldBookmark.port
    })
  }

  renderVirtualRow = (row, editor) => {
    const { keyword } = this.state
    const { expandedKeys } = this.props
    return (
      <TreeListRow
        row={row}
        keyword={keyword}
        expanded={Boolean(keyword) || expandedKeys.includes(row.item.id)}
        activeItemId={this.props.activeItemId}
        selectedRowKey={this.state.selectedRowKey}
        multiSelected={this.state.selectedIds.includes(row.item.id)}
        staticList={this.props.staticList}
        leftSidePanelWidth={this.props.leftSidePanelWidth}
        // T5-5b 会话树状态点: 该书签存在打开中的 tab (srcId 派生) 时行首亮绿点
        hasActiveSession={
          this.activeBookmarkIds
            ? this.activeBookmarkIds.has(row.item.id)
            : false
        }
        {...pick(
          this,
          [
            'del',
            'openAll',
            'openMoveModal',
            'editItem',
            'addSubCat',
            'onSelect',
            'duplicateItem',
            'onDragStart',
            'onDrop',
            'onDragEnter',
            'onDragLeave',
            'onDragOver'
          ]
        )}
        handleExpand={this.onExpandKey}
        handleUnExpand={this.onUnExpandKey}
        isHidden={editor?.hideRowKey === row.key}
      />
    )
  }

  getEditorOverlayState = (rows) => {
    const {
      categoryColor,
      categoryIcon,
      categoryId,
      categoryTitle,
      bookmarkGroupColor,
      bookmarkGroupIcon,
      bookmarkGroupTitle,
      parentId,
      showNewBookmarkGroupForm
    } = this.state

    if (categoryId) {
      const rowIndex = rows.findIndex(row => row.isGroup && row.item.id === categoryId)
      if (rowIndex < 0) {
        return null
      }
      const row = rows[rowIndex]
      return {
        top: rowIndex * treeRowHeight,
        // same capped offset as the row it edits (tree-list-layout.js)
        left: treeGroupPaddingPx(row.depth),
        title: categoryTitle,
        color: categoryColor,
        icon: categoryIcon,
        handleTitleChange: this.handleChangeEdit,
        handleColorChange: this.handleChangeCategoryColor,
        handleIconChange: this.handleChangeCategoryIcon,
        handleSubmit: this.handleSubmitEdit,
        handleCancel: this.handleCancelEdit,
        selectall: true,
        hideRowKey: row.key
      }
    }

    if (!showNewBookmarkGroupForm) {
      return null
    }

    if (!parentId) {
      return {
        top: 0,
        left: 0,
        title: bookmarkGroupTitle,
        color: bookmarkGroupColor,
        icon: bookmarkGroupIcon,
        handleTitleChange: this.handleChangeBookmarkGroupTitle,
        handleColorChange: this.handleChangeBookmarkGroupColor,
        handleIconChange: this.handleChangeBookmarkGroupIcon,
        handleSubmit: this.handleSubmit,
        handleCancel: this.handleCancelNew,
        insertionGap: {
          index: 0,
          height: treeEditorRowHeight
        }
      }
    }

    const parentIndex = rows.findIndex(row => row.isGroup && row.item.id === parentId)
    if (parentIndex < 0) {
      return null
    }
    const parentRow = rows[parentIndex]
    return {
      top: (parentIndex + 1) * treeRowHeight,
      left: treeIndentPx(parentRow.depth),
      title: bookmarkGroupTitle,
      color: bookmarkGroupColor,
      icon: bookmarkGroupIcon,
      handleTitleChange: this.handleChangeBookmarkGroupTitle,
      handleColorChange: this.handleChangeBookmarkGroupColor,
      handleIconChange: this.handleChangeBookmarkGroupIcon,
      handleSubmit: this.handleSubmit,
      handleCancel: this.handleCancelNew,
      insertionGap: {
        index: parentIndex + 1,
        height: treeEditorRowHeight
      }
    }
  }

  renderVirtualTreeContent = (rows, editor) => {
    return (
      <VirtualTreeList
        items={rows}
        rowHeight={treeRowHeight}
        containerRef={this.listRef}
        insertionGap={editor?.insertionGap}
        renderItem={row => this.renderVirtualRow(row, editor)}
      />
    )
  }

  renderEditorOverlay = (editor) => {
    return <TreeListEditorOverlay editor={editor} />
  }

  handleExport = () => {
    document.querySelector('.download-bookmark-icon')?.click()
  }

  handleSshConfigs = () => {
    window.store.showSshConfigModal = true
  }

  renderNewButtons = () => {
    return (
      <NewButtonsGroup
        onNewBookmark={this.handleNewBookmark}
        onNewBookmarkGroup={this.handleNewBookmarkGroup}
        onExport={this.handleExport}
        onSshConfigs={this.handleSshConfigs}
        bookmarkGroups={this.props.bookmarkGroups}
        bookmarks={this.props.bookmarks}
      />
    )
  }

  // T5-5a: 从文件导入书签, 复用 toolbar 的隐藏上传入口 (与 handleExport 同模式)
  handleImportFromFile = () => {
    document.querySelector('.upload-bookmark-icon')?.click()
  }

  // T5-5a: 书签树空态。type=search 搜索无结果(轻提示); type=new 无任何书签(引导新建/导入)。
  // header(搜索框/工具条)保持渲染, 空态只替换树区; 设置页(staticList)只显示文案
  renderEmpty = type => {
    const { staticList } = this.props
    return (
      <div className='tree-empty'>
        {type === 'search'
          ? (
            <svg className='tree-empty-icon' width='38' height='38' viewBox='0 0 40 40' fill='none'>
              <circle cx='17' cy='17' r='10' stroke='var(--border-strong)' strokeWidth='2' />
              <line x1='25' y1='25' x2='34' y2='34' stroke='var(--border-strong)' strokeWidth='2' strokeLinecap='round' />
              <line x1='13' y1='17' x2='21' y2='17' stroke='var(--text-dark)' strokeWidth='2' strokeLinecap='round' />
            </svg>
            )
          : (
            <svg className='tree-empty-icon' width='76' height='56' viewBox='0 0 76 56' fill='none'>
              <rect x='1.5' y='1.5' width='73' height='53' rx='7' stroke='var(--border-strong)' strokeWidth='1.5' />
              <line x1='1.5' y1='13' x2='74.5' y2='13' stroke='var(--border-strong)' strokeWidth='1.5' />
              <circle cx='9' cy='7.5' r='2' fill='var(--border-strong)' />
              <circle cx='15.5' cy='7.5' r='2' fill='var(--border-strong)' />
              <circle cx='22' cy='7.5' r='2' fill='var(--border-strong)' />
              <path d='M12 24 l6 5 -6 5' stroke='var(--primary)' strokeWidth='2' strokeLinecap='round' strokeLinejoin='round' />
              <line x1='23' y1='34' x2='40' y2='34' stroke='var(--primary)' strokeWidth='2' strokeLinecap='round' />
            </svg>
            )}
        <div className='tree-empty-title'>{e('notFoundContent')}</div>
        {
          type === 'new' && !staticList && (
            <div className='tree-empty-btns'>
              <Button type='primary' size='small' onClick={this.handleNewBookmark}>
                {`${e('new')} ${e('bookmarks')}`}
              </Button>
              <Button size='small' onClick={this.handleImportFromFile}>
                {e('importFromFile')}
              </Button>
            </div>
          )
        }
      </div>
    )
  }

  render () {
    const { ready } = this.state
    if (!ready || this.props.initLoadingData) {
      return (
        <div className='pd3 aligncenter'>
          <LoadingOutlined />
        </div>
      )
    }
    const {
      type,
      staticList,
      listStyle = {}
    } = this.props
    const { rows } = this.getVisibleTreeData()
    const editor = this.getEditorOverlayState(rows)
    const { keyword } = this.state
    // T5-5b 会话树状态点数据源: 打开中的 tab 的书签 id 集合 (tab.srcId 派生);
    // 设置页列表(staticList)无会话语义, 不计算。render 内读取 window.store.tabs,
    // manate 追踪 tab 增删自动刷新状态点
    this.activeBookmarkIds = staticList
      ? null
      : new Set(window.store.tabs.filter(t => t.srcId).map(t => t.srcId))
    // T5-5a 空态判定: 搜索无结果 or 无任何书签; 空态只替换树区, header 保持可用
    const emptyType = keyword && !rows.length
      ? 'search'
      : (!keyword && !(this.props.bookmarks || []).length ? 'new' : null)
    return (
      <div className={`tree-list item-type-${type}`}>
        <div className='tree-list-header'>
          {
            staticList
              ? null
              : this.renderNewButtons()
          }
          {
            this.renderSearch()
          }
        </div>
        <div
          className='item-list-wrap'
          style={listStyle}
          ref={this.listRef}
          tabIndex={0}
          onKeyDown={this.handleListKeyDown}
          onDragEnd={this.handleDragEnd}
          onDoubleClick={this.handleDoubleClick}
        >
          {
            emptyType
              ? this.renderEmpty(emptyType)
              : this.renderVirtualTreeContent(rows, editor)
          }
          {
            emptyType
              ? null
              : this.renderEditorOverlay(editor)
          }
        </div>
      </div>
    )
  }
}
