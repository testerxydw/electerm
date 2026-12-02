/**
 * tab.jsx 的本地菜单层外提（P2 批次3，A 类）。
 *
 * 从 src/client/components/tabs/tab.jsx 外提的菜单相关本地代码：
 * - 10 个菜单 handler / 色卡方法（closeTabsLeft、closeAllTabs、splitHorizontal、
 *   splitVertical、setColor、handleColorChange、handleColorCommit、clearTabColor、
 *   renderColorCard、reopenClosedTab），以 extendTabMenuLocalApis(Tab) 安装器
 *   挂到 Tab 原型——宿主在 class Tab 定义后一行调用，方法可达性与外提前的
 *   class field 完全一致（onContextMenu 的 this[key] 派发照常命中）。
 * - renderContext 里的本地菜单项（分屏、迁移窗格、关闭左侧/全部、重开已关
 *   页签、选色/清除选色）构造，收敛到 insertTabMenuLocalItems(x, ctx)：宿主
 *   在上游 items 数组 filter(Boolean) 之后一行调用，插入位置按上游相邻项
 *   （newTab / cloneToNextLayout / splitVertical / handleReloadTab）定位，
 *   最终顺序与外提前逐项一致。
 * - 条件项（index > 0 门、栈非空门、tab.color 门）保留原来的 falsy 过滤
 *   语义：函数末尾统一 filter(Boolean) 原地收口。
 *
 * 形态约定：
 * - 全部依赖 = 本文件 import + window 全局 + 入参，不反依赖 tab.jsx。
 * - 方法体/JSX 与外提前逐字一致（零缩进差），仅两类签名形态变换：
 *   1) class field 箭头签名 → Tab.prototype.* = function（this 语义不变）；
 *   2) this.getShortcut / this.colorSwatchEl 这两处组件实例引用改为 ctx
 *      传参（宿主调用途 ctx 注入），见快照 replacedLines。
 * - 上游基线（6f0ec43c）不存在本文件全部内容。
 */

import { Popover } from 'antd'
import { BgColorsOutlined } from '@ant-design/icons'
import { ColorCard } from '../common/color-card.jsx'
import iconsMap from '../sys-menu/icons-map.jsx'
import { splitConfig } from '../../common/constants'

const e = window.translate

// 没设过色时徽标用的默认色，也是色卡打开时的初始值
export const defaultTabColor = '#0088cc'

/**
 * 把 tab.jsx 的本地菜单 handler / 色卡方法挂到 Tab 原型。
 * @param {class} Tab 宿主组件类（src/client/components/tabs/tab.jsx）
 * @returns {void}
 */
export function extendTabMenuLocalApis (Tab) {
  Tab.prototype.splitHorizontal = function () {
    window.store.splitTab('h')
  }

  Tab.prototype.splitVertical = function () {
    window.store.splitTab('v')
  }

  Tab.prototype.closeTabsLeft = function () {
    window.store.closeTabsLeft(this.props.tab.id)
  }

  Tab.prototype.closeAllTabs = function () {
    window.store.closeAllTabs(this.props.tab.id)
  }

  // 色卡就是书签创建时用的那一张（components/common/color-card.jsx）。
  // 菜单项只负责把卡片弹出来：点色点 / random / 提交 hex 算"选定"（顺手收起），
  // 右上角拖动取色器算"选色中"（卡片留着，让用户连着调）。
  // 落点是行尾那颗色块（.tab-context-color-swatch）：菜单一收它自己也被卸载，
  // 所以点击这一刻把"色块相对页签"的偏移量下来存进 state —— 弹层定位按
  // offsetParent 链量坐标，锚点必须留在页签的绝对定位体系里（改成 fixed 会让
  // 卡片被甩到 -19178,-10778 那种鬼地方，实机抓到过）。
  Tab.prototype.setColor = function () {
    const swatch = this.colorSwatchEl
    const tabEl = this.tabRef.current
    const s = swatch && swatch.getBoundingClientRect()
    const t = tabEl && tabEl.getBoundingClientRect()
    this.setState({
      colorCardOpen: true,
      colorAnchor: s && t && s.width
        ? { left: Math.round(s.right - t.left) + 6, top: Math.round(s.top - t.top) }
        : null
    })
  }

  Tab.prototype.handleColorChange = function (color) {
    this.props.tab.color = color
  }

  Tab.prototype.handleColorCommit = function (color) {
    this.props.tab.color = color
    this.setState({ colorCardOpen: false })
  }

  // 撤色 = 删掉字段，徽标回到渲染时那份默认色（tab.color 的 destructure 默认值）
  Tab.prototype.clearTabColor = function () {
    delete this.props.tab.color
  }

  // 色卡挂在页签自己身上而不是菜单项里：菜单一点就关，卡片得活下来。
  // 锚点平时是页签左下角一个 0×0、点不到的占位（tabs.styl 的 .tab-color-anchor）；
  // 从菜单那一行打开时（setColor 量到了色块相对页签的偏移）把它挪到色块右缘，
  // 卡片就弹在行旁边，而不是弹回页签底下。
  Tab.prototype.renderColorCard = function () {
    const { tab } = this.props
    const { colorAnchor } = this.state
    const anchorStyle = colorAnchor
      ? { left: colorAnchor.left + 'px', top: colorAnchor.top + 'px', bottom: 'auto' }
      : null
    return (
      <Popover
        open={this.state.colorCardOpen}
        onOpenChange={(open) => {
          if (!open) {
            this.setState({ colorCardOpen: false, colorAnchor: null })
          }
        }}
        trigger='click'
        placement={colorAnchor ? 'rightTop' : 'bottomLeft'}
        // 每次打开都重新挂一张卡：hex 输入自己存了草稿，留着的话下次打开显示的还是上回那个色
        destroyTooltipOnHide
        content={
          <ColorCard
            value={tab.color || defaultTabColor}
            // ⚠️ 必须包一层箭头：`handleColorChange`/`handleColorCommit` 是
            // `Tab.prototype.* = function`（外提后不再是类字段箭头），**不会**
            // 自动绑定 this。直接写 `onChange={this.handleColorChange}` 是把
            // 原型方法当值传出去，ColorCard 调用时 this === undefined（严格模式），
            // 于是 `this.props` 抛 "Cannot read properties of undefined"。
            // 这是批次 3 外提（43863dc98）引入的真回归，QA 实机点出来的；
            // 契约 spec（tab-menu-local-this-binding.spec.js）会挡住再写回去。
            onChange={c => this.handleColorChange(c)}
            onCommit={c => this.handleColorCommit(c)}
          />
        }
      >
        <span className='tab-color-anchor' style={anchorStyle} />
      </Popover>
    )
  }

  Tab.prototype.reopenClosedTab = function () {
    window.store.reopenClosedTab()
  }
}

/**
 * 把本地菜单项插进宿主 renderContext 构造的上游 items 数组（原地修改）。
 *
 * 插入位置按上游相邻项定位（不写死下标，上游菜单增删项时不至于错位）：
 * - 关闭左侧 / 关闭全部 / 重开已关页签 → 「新建页签」(newTab) 之前，
 *   即紧跟「关闭右侧」之后；
 * - 分屏（水平/垂直）+ 迁移到其他窗格 → 「克隆到下一布局」(cloneToNextLayout)
 *   之前，即紧跟「复制页签」之后；
 * - 选色 / 清除选色 → 「重新加载」(handleReloadTab) 之前，即紧跟「置顶」之后。
 *
 * @param {Array} x 宿主 renderContext 里 filter(Boolean) 后的 items 数组（原地修改）
 * @param {object} ctx 宿主注入的上下文：tab（当前 tab）、index（页签序号）、
 *   getShortcut（快捷键文案）、onSwatchRef（行尾色块 ref 回调，挂在组件实例上）
 * @returns {Array} 同一个数组（false 条件项已原地过滤）
 */
export function insertTabMenuLocalItems (x, ctx) {
  const { tab, index } = ctx
  const { getShortcut } = ctx
  const keyIndex = key => x.findIndex(item => item && item.key === key)
  const splitHShortcut = getShortcut('app_splitHorizontal')
  const splitVShortcut = getShortcut('app_splitVertical')

  // 关闭同 batch 中当前 tab 左侧的所有页签 / 关闭同 batch 全部 / 重开已关页签
  let at = keyIndex('newTab')
  if (at > -1) {
    x.splice(at, 0,
      index > 0 && {
        key: 'closeTabsLeft',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('closeTabLeft')
      },
      {
        key: 'closeAllTabs',
        icon: <iconsMap.CloseCircleOutlined />,
        label: e('closeAllTabs')
      },
      (window.store.closedTabs || []).length > 0 && {
        key: 'reopenClosedTab',
        icon: <iconsMap.HistoryOutlined />,
        label: e('reopenClosedTab')
      }
    )
  }

  // 分屏 + 多 pane 迁移
  at = keyIndex('cloneToNextLayout')
  if (at > -1) {
    x.splice(at, 0,
      {
        key: 'splitHorizontal',
        icon: <iconsMap.SwapOutlined />,
        label: e('splitHorizontal'),
        extra: splitHShortcut
      },
      {
        key: 'splitVertical',
        icon: <iconsMap.BorderHorizontalOutlined />,
        label: e('splitVertical'),
        extra: splitVShortcut
      }
    )
    // 多 pane 时: 迁移当前 tab 到其他 pane (编号按布局位置, 从 1 开始: 左→右, 上→下)
    const paneCount = splitConfig[window.store.layout]?.children || 1
    let insertAt = x.findIndex(item => item.key === 'splitVertical')
    if (insertAt > -1 && paneCount > 1) {
      insertAt += 1
      for (let b = 0; b < paneCount; b++) {
        if (b === tab.batch) {
          continue
        }
        x.splice(insertAt++, 0, {
          key: `moveToPane-${b}`,
          icon: <iconsMap.SendOutlined />,
          label: `${e('moveToPane')} ${b + 1}`
        })
      }
    }
  }

  // 选色 / 清除选色（设过色才有"清除"）
  at = keyIndex('handleReloadTab')
  if (at > -1) {
    x.splice(at, 0,
      {
        key: 'setColor',
        icon: <BgColorsOutlined />,
        // 行尾那颗色块 = 当前生效色（没设过就是徽标那份默认色），也是色卡的弹出锚点
        label: (
          <span className='tab-context-color-item'>
            {e('setTabColor')}
            <span
              className='tab-context-color-swatch'
              ref={ctx.onSwatchRef}
              style={{ background: tab.color || defaultTabColor }}
            />
          </span>
        )
      },
      tab.color && {
        key: 'clearTabColor',
        icon: <BgColorsOutlined />,
        label: e('clearTabColor')
      }
    )
  }

  // 本函数插入的条件项可能为 false（index > 0 门 / 栈非空门 / tab.color 门），
  // 与外提前上游数组字面量上的 filter(Boolean) 同一语义，原地收口
  const filtered = x.filter(Boolean)
  x.length = 0
  x.push(...filtered)
  return x
}
