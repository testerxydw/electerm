/**
 * 本地 fork 功能（恢复自 fb747667e，宿主 setting-terminal.jsx 在上游 435a8b044
 * 「Redesign General and Terminal settings」重写时丢失该行）：
 * 「会话日志」设置组里的完整输出归档行 —— 展示 lossless_output 归档占用
 * （文件数 · 总大小），提供打开归档目录与按保留天数清理两个动作。
 *
 * 后端能力（ipc-local-ops.js）一直在：losslessArchiveInfo / cleanLosslessArchive /
 * openLosslessArchiveDir，都是只递裸参数、路径由主进程拼的封装。
 * 本组件不持有任何配置：行渲染契约（render: () => <组件/>）由宿主接线提供，
 * 清理弹窗走 common/modal（§5.3 弹层键盘纪律由 modal.jsx 统一兜底）。
 */

import { useEffect, useState } from 'react'
import { Button, InputNumber } from 'antd'
import message from '../common/message'
import Modal from '../common/modal'
import { formatBytes } from '../remote-monitor/monitor-model'

const e = window.translate

export default function ArchiveConfigLocal () {
  const [info, setInfo] = useState(null)

  async function loadInfo () {
    try {
      const next = await window.pre.runGlobalAsync('losslessArchiveInfo')
      setInfo(next || {})
    } catch (err) {
      // 统计失败不打断设置页；清理入口仍可点
      setInfo({})
    }
  }

  useEffect(() => {
    loadInfo()
  }, [])

  async function clean (days) {
    const res = await window.pre.runGlobalAsync('cleanLosslessArchive', {
      days: Number(days) || 0
    }).catch(err => {
      message.error(err.message)
      return null
    })
    if (!res) return
    if (!res.removed) {
      message.warning(e('cleanArchiveEmpty'))
    } else {
      message.success(
        e('cleanArchiveDone')
          .replace('{count}', res.removed)
          .replace('{size}', formatBytes(res.freedBytes))
      )
    }
    await loadInfo()
  }

  function handleCleanArchive () {
    const keepDaysDefault = (info && info.keepDaysDefault) || 30
    let days = keepDaysDefault
    Modal.confirm({
      title: e('cleanArchiveTitle'),
      content: (
        <div className='archive-clean-confirm'>
          <div className='mg1b'>{e('cleanArchiveKeepDays')}</div>
          <InputNumber
            min={0}
            max={3650}
            defaultValue={keepDaysDefault}
            onChange={v => { days = v }}
          />
        </div>
      ),
      okText: e('confirm'),
      cancelText: e('cancel'),
      onOk: () => clean(days)
    })
  }

  function handleOpenArchiveDir () {
    window.pre.runGlobalAsync('openLosslessArchiveDir')
      .catch(window.store.onError)
  }

  const count = info ? (info.count || 0) : 0
  const bytes = info ? (info.bytes || 0) : 0
  return (
    <div>
      <span className='mg2r'>
        {e('losslessArchiveUsage')
          .replace('{count}', count)
          .replace('{size}', formatBytes(bytes))}
      </span>
      <Button
        size='small'
        type='text'
        onClick={handleOpenArchiveDir}
      >
        {e('openArchiveDir')}
      </Button>
      <Button
        size='small'
        type='text'
        onClick={handleCleanArchive}
      >
        {e('cleanArchive')}
      </Button>
    </div>
  )
}
