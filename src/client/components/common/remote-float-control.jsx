import React from 'react'
import {
  FullscreenExitOutlined,
  AppstoreOutlined,
  SwapOutlined,
  MoreOutlined
} from '@ant-design/icons'
import { Dropdown } from 'antd'
import './remote-float-control.styl'

const e = window.translate

/**
 * The `⋮` menu of a remote session - actions only.
 *
 * Display controls (resolution / screen picker, scale toggle) stay in the
 * control bar so they are visible without opening a popup; this menu is not a
 * settings page. See doc/分析-远程会话顶栏差异与统一-2026-10-30.md §5.
 */
export default function RemoteFloatControl (props) {
  const {
    isFullScreen,
    onSendCtrlAltDel,
    onFileTransfer,
    fixedPosition = true,
    showExitFullscreen = true,
    className = ''
  } = props

  if (fixedPosition && !isFullScreen) return null

  function onExitFullScreen () {
    window.store.toggleSessFullscreen(false)
  }

  const items = []

  if (showExitFullscreen && isFullScreen) {
    items.push({
      key: 'exit-fullscreen',
      label: e('togglefullscreen'),
      icon: <FullscreenExitOutlined />,
      onClick: onExitFullScreen
    })
  }

  if (onSendCtrlAltDel) {
    items.push({
      key: 'ctrl-alt-del',
      label: 'Send Ctrl+Alt+Del',
      icon: <AppstoreOutlined />,
      onClick: onSendCtrlAltDel
    })
  }

  if (onFileTransfer) {
    items.push({
      key: 'file-transfer',
      label: e('fileTransfers'),
      icon: <SwapOutlined />,
      onClick: onFileTransfer
    })
  }

  const containerClassName = (fixedPosition ? 'remote-float-control' : 'remote-float-control-inline') + (className ? ' ' + className : '')
  const buttonClassName = fixedPosition ? 'remote-float-btn' : 'remote-float-btn-inline'
  const iconClassName = fixedPosition ? 'font20' : ''

  return (
    <div className={containerClassName}>
      <Dropdown
        menu={{ items }}
        trigger={['click']}
      >
        <div className={buttonClassName}>
          <MoreOutlined className={iconClassName} />
        </div>
      </Dropdown>
    </div>
  )
}
