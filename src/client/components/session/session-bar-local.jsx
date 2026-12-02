/**
 * session-control.jsx 的顶栏 renderer 外提（P2 批次 6，A 类）。
 *
 * 从 src/client/components/session/session-control.jsx 外提的 5 个 renderer：
 * - renderConnInfo     连接信息（host + 状态点 + 状态胶囊）
 * - renderRecordIcon   录制三态开关（未录 Play / 录制中 Stop+Pause / 暂停中 Stop+Play）
 * - renderWrapIcon     自动换行开关
 * - renderBarActions   查找 / 全屏共享动作组件
 * - renderBarStatus    会话信息三段（ssh2 算法 / zsh 版本 / ↑↓ 速率）
 *
 * 形态约定（硬约束，不是风格建议）
 * ==============================
 * 这 5 个函数必须保持**「宿主 render 期间被直接调用的普通函数」**，绝不能改成
 * 独立的 React 组件。原因：宿主是 `auto(function SessionControl (props) {...})`，
 * manate 只追踪**那一个**组件的 render 期间读到的字段。现在它们是在
 * SessionControl 的 render 栈里被调用的，所以它们读的 `ctx.tab.status` /
 * `ctx.recording` / `ctx.recPaused` / `ctx.wrapDisabled` 全部记在 SessionControl
 * 头上 —— 值一变，会话栏就刷新。
 *
 * 一旦写成 `<RenderConnInfo tab={tab} />`，读字段就发生在**子组件自己的** render
 * 里，而 auto 没包它：`tab.status` 从 connecting 变 success 时 icon 不重渲，
 * 会话栏看起来"卡住"，且 ESLint / 编译器 / 全部单测都不报。所以
 * `session-bar-local.spec.js` 用"宿主里每一处提及都必须紧跟左括号"钉住这一点
 * —— 见 `src/test/unit-ci/session-bar-local.spec.js` 的文件头。
 *
 * 其余约定：
 * - 全部依赖 = 本文件 import + `window` 全局 + 入参 `ctx`，**不反依赖宿主**。
 * - 本文件**不自建状态、不回流**：没有任何 hook、没有 `auto()` 包装。需要状态的
 *   东西（`menuOpen` 之类）留在宿主 state，经 ctx 注入。
 * - 函数体 / JSX 与外提前逐字一致（零缩进差之外不改一字），只有两处形态变换：
 *   1) 无参签名 → `(ctx)`，供宿主注入；
 *   2) 原先从宿主闭包直接读的变量 → 从 `ctx` 解构。
 * - 上游基线（6f0ec43c）不存在本文件全部内容。
 */

import { Tooltip } from 'antd'
import classnames from 'classnames'
import {
  ColumnWidthOutlined,
  PlayCircleFilled,
  PauseCircleFilled,
  StopOutlined
} from '@ant-design/icons'
import { statusText, typeText } from '../status-bar/format'
import { statusMap } from '../../common/constants'
import SessionBarActions from '../common/session-bar-actions'
import SessionBarStatus from '../common/session-bar-status'

const e = window.translate

/**
 * 连接信息（host + 状态点 + 状态胶囊）——内容区顶部的"面包屑"（对齐草图 .crumb）。
 * @param {object} ctx 宿主注入的上下文
 * @param {object} ctx.tab 当前页签（读 host / status / type）
 * @returns {JSX.Element|null} 两者都为空时不占位
 */
export function renderConnInfo (ctx) {
  const { tab } = ctx
  const { host, status } = tab
  if (!host && !status) {
    return null
  }
  const ok = status === statusMap.success
  return (
    <div className='session-conn-info fleft'>
      <i
        className={classnames(
          'conn-dot',
          ok ? 'ok' : (status ? 'err' : '')
        )}
      />
      <b className='conn-host elli'>{host || e('local')}</b>
      {
        status
          ? (
            <span className={classnames('conn-badge', ok ? 'ok' : 'err')}>
              {statusText(status)}
            </span>
            )
          : null
      }
      {/* 连接类型徽标（对齐草图 .crumb 的 `SSH / zsh` 那一枚；远端 shell 需数据管线，暂只显示类型） */}
      {
        typeText(tab)
          ? <span className='conn-badge'>{typeText(tab)}</span>
          : null
      }
    </div>
  )
}

/**
 * T5-4d/T5-4f: 录制开关上顶栏 (与 keepalive/broadcast 同形态)。状态源 store.recState
 * (父级 session.jsx render 读取后传 recording/recPaused prop, manate 追踪在父级);
 * 三态: 未录制 Play 开始 / 录制中 Stop 停止+Pause 暂停 / 暂停中 Stop 停止+Play 继续,
 * 图标只做快捷控制, 不打开终端日志页。
 * @param {object} ctx 宿主注入的上下文
 * @param {boolean} ctx.recording 是否正在录制
 * @param {boolean} ctx.recPaused 是否已暂停
 * @param {Function} ctx.toggleSessionRecord 开始/停止（store 单一入口）
 * @param {Function} ctx.toggleSessionRecordPause 暂停/继续（store 单一入口）
 * @returns {JSX.Element} 主开关 + 条件出现的暂停/继续
 */
export function renderRecordIcon (ctx) {
  const {
    recording,
    recPaused,
    toggleSessionRecord,
    toggleSessionRecordPause
  } = ctx
  const title = e(recording ? 'stopRecord' : 'record')
  const iconProps = {
    className: classnames('sess-icon pointer session-record-toggle', {
      active: recording
    }),
    onClick: toggleSessionRecord
  }
  const pauseTitle = window.capitalizeFirstLetter(e(recPaused ? 'resume' : 'pause'))
  return (
    <>
      <Tooltip title={title}>
        {recording ? <StopOutlined {...iconProps} /> : <PlayCircleFilled {...iconProps} />}
      </Tooltip>
      {
        recording
          ? (
            <Tooltip title={pauseTitle}>
              {
                recPaused
                  ? (
                    <PlayCircleFilled
                      className='sess-icon pointer session-record-pause'
                      onClick={toggleSessionRecordPause}
                    />
                    )
                  : (
                    <PauseCircleFilled
                      className='sess-icon pointer session-record-pause'
                      onClick={toggleSessionRecordPause}
                    />
                    )
              }
            </Tooltip>
            )
          : null
      }
    </>
  )
}

/**
 * 自动换行开关。
 * @param {object} ctx 宿主注入的上下文
 * @param {boolean} ctx.wrapDisabled 当前是否已关闭自动换行
 * @param {Function} ctx.toggleWrap 切换回调（走 props，不直连 store）
 * @returns {JSX.Element} 单个图标按钮
 */
export function renderWrapIcon (ctx) {
  const { wrapDisabled, toggleWrap } = ctx
  const title = e(wrapDisabled ? 'enableWrap' : 'disableWrap')
  const iconProps = {
    className: classnames('sess-icon pointer wrap-toggle-icon', {
      active: wrapDisabled
    }),
    onClick: toggleWrap
  }
  return (
    <Tooltip title={title}>
      <ColumnWidthOutlined {...iconProps} />
    </Tooltip>
  )
}

/**
 * S1：查找/全屏改走共享动作组件（三页同位置同口径）。
 * @param {object} ctx 宿主注入的上下文
 * @param {boolean} ctx.searchOpen 查找条是否展开（驱动图标激活态）
 * @param {Function} ctx.onOpenSearch 切换查找条
 * @param {Function} ctx.onFullscreen 切换全屏
 * @returns {JSX.Element} 共享动作组件
 */
export function renderBarActions (ctx) {
  const { searchOpen, onOpenSearch, onFullscreen } = ctx
  return (
    <SessionBarActions
      searchOpen={searchOpen}
      onToggleSearch={onOpenSearch}
      onFullscreen={onFullscreen}
    />
  )
}

/**
 * T5-2d：会话信息三段（ssh2 算法 / zsh 版本 / ↑↓ 速率），公共组件一行调用。
 * @param {object} ctx 宿主注入的上下文
 * @param {object} ctx.tab 当前页签
 * @returns {JSX.Element} 公共信息段组件
 */
export function renderBarStatus (ctx) {
  return (
    <SessionBarStatus tab={ctx.tab} />
  )
}
