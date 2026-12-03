/**
 * 底栏快速命令带：常显在底栏中部空白区（批量输入框之后）
 *
 * - 左右箭头循环切换分组：全部 → 组1 → 组2 → … → 全部（tag 空串=全部）
 * - 点击分组名弹出分组菜单，直接点选任意分组（含"全部"）
 * - 当前分组持久化到 localStorage（quickCmdBarTagKey），无设置项
 * - 点击胶囊执行该快速命令项（runQuickCommandItem，与浮动框点击行为一致）
 * - 命令多时带内横向滚动（滚轮横滚），右缘渐隐提示可滚
 */

import { Component, createRef } from 'react'
import { quickCmdBarTagKey } from '../../common/constants'
import * as ls from '../../common/safe-local-storage'

const e = window.translate

// 纯函数：按分组标签过滤快速命令（tag 空串返回全量），便于单测
export function filterQuickCommands (list, tag) {
  if (!tag) {
    return list
  }
  return list.filter(q => (q.labels || []).includes(tag))
}

export default class QuickCmdStrip extends Component {
  constructor (props) {
    super(props)
    this.stripRef = createRef()
    this.switchRef = createRef()
    this.state = {
      tag: ls.getItem(quickCmdBarTagKey),
      menuOpen: false
    }
  }

  componentDidMount () {
    // React 的 onWheel 是 passive 监听，无法 preventDefault，
    // 改用原生监听把纵向滚轮转为命令带横向滚动
    this.stripRef.current?.addEventListener('wheel', this.handleWheel, {
      passive: false
    })
    // 点弹层外收起分组菜单
    document.addEventListener('mousedown', this.handleDocMouseDown)
  }

  componentWillUnmount () {
    this.stripRef.current?.removeEventListener('wheel', this.handleWheel)
    document.removeEventListener('mousedown', this.handleDocMouseDown)
  }

  handleWheel = (ev) => {
    ev.preventDefault()
    const node = this.stripRef.current
    if (node) {
      node.scrollLeft += ev.deltaY + ev.deltaX
    }
  }

  handleDocMouseDown = (ev) => {
    if (this.state.menuOpen && !this.switchRef.current?.contains(ev.target)) {
      this.closeMenu()
    }
  }

  closeMenu = () => {
    if (this.state.menuOpen) {
      this.setState({ menuOpen: false })
    }
  }

  cycleTag = (dir) => {
    const tags = ['', ...window.store.quickCommandTags]
    const idx = tags.indexOf(this.state.tag)
    const next = tags[(idx < 0 ? 0 : idx + dir + tags.length) % tags.length]
    this.selectTag(next)
  }

  selectTag = (tag) => {
    this.setState({ tag, menuOpen: false })
    ls.setItem(quickCmdBarTagKey, tag)
  }

  handleToggleMenu = () => {
    this.setState(s => ({ menuOpen: !s.menuOpen }))
  }

  renderArrow (dir) {
    const props = {
      className: 'qcs-arrow pointer',
      role: 'button',
      tabIndex: 0,
      onClick: () => this.cycleTag(dir),
      onKeyDown: ev => {
        if (ev.key === 'Enter' || ev.key === ' ') {
          ev.preventDefault()
          this.cycleTag(dir)
        }
      }
    }
    return (
      <span {...props}>
        {dir < 0 ? '‹' : '›'}
      </span>
    )
  }

  renderGroupSwitch (quickCommandTags) {
    const { tag, menuOpen } = this.state
    const items = ['', ...quickCommandTags]
    return (
      <span className='qcs-group-switch' ref={this.switchRef}>
        {this.renderArrow(-1)}
        <span
          className='qcs-tag pointer'
          role='button'
          tabIndex={0}
          aria-haspopup='menu'
          aria-expanded={menuOpen}
          title={tag || e('quickCommands')}
          onClick={this.handleToggleMenu}
          onKeyDown={ev => {
            if (ev.key === 'Enter' || ev.key === ' ') {
              ev.preventDefault()
              this.handleToggleMenu()
            }
          }}
        >
          {tag || e('quickCommands')}
        </span>
        {this.renderArrow(1)}
        {
          menuOpen
            ? (
              <div className='qcs-menu' role='menu'>
                {
                  items.map(t => (
                    <span
                      key={t || '__all__'}
                      role='menuitem'
                      tabIndex={0}
                      className={t === tag ? 'qcs-menu-item qcs-menu-item-on' : 'qcs-menu-item'}
                      title={t || e('quickCommands')}
                      onClick={() => this.selectTag(t)}
                      onKeyDown={ev => {
                        if (ev.key === 'Enter' || ev.key === ' ') {
                          ev.preventDefault()
                          this.selectTag(t)
                        }
                      }}
                    >
                      {t || e('quickCommands')}
                    </span>
                  ))
                }
              </div>
              )
            : null
        }
      </span>
    )
  }

  render () {
    const { quickCommands, quickCommandTags } = window.store
    const { tag } = this.state
    const list = filterQuickCommands(quickCommands, tag)
    return (
      <div className='quick-cmd-strip'>
        {
          quickCommandTags.length
            ? this.renderGroupSwitch(quickCommandTags)
            : null
        }
        <div className='qcs-cmds' ref={this.stripRef}>
          {
            list.length
              ? list.map(q => {
                const cmd = q.command || ''
                return (
                  <span
                    key={q.id}
                    className='qcs-cmd'
                    role='button'
                    tabIndex={0}
                    title={cmd}
                    onClick={() => window.store.runQuickCommandItem(q.id)}
                    onKeyDown={ev => {
                      if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault()
                        window.store.runQuickCommandItem(q.id)
                      }
                    }}
                  >
                    {q.name || cmd}
                  </span>
                )
              })
              : <span className='qcs-empty'>{e('notFoundContent')}</span>
          }
        </div>
      </div>
    )
  }
}
