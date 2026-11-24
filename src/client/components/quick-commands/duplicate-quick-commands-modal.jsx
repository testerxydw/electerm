import { useState } from 'react'
import { Button, Checkbox, Empty, Modal, Tag, Tooltip } from 'antd'
import { settingMap } from '../../common/constants'
import { describeQuickCommand, groupDuplicateQuickCommands } from '../../common/quick-command-dedup'

const e = window.translate

export default function DuplicateQuickCommandsModal ({ open, quickCommands, onClose }) {
  const [picks, setPicks] = useState({})
  const groups = groupDuplicateQuickCommands(quickCommands)
  const willDelete = (item, index) => {
    return !!item.id && (item.id in picks ? picks[item.id] : index > 0)
  }
  const selectedItems = groups.reduce((acc, g) => acc.concat(
    g.items.filter((it, i) => willDelete(it, i))
  ), [])
  const selected = selectedItems.map(it => it.id)
  const total = groups.reduce((n, g) => n + g.items.length, 0)

  const handleDelete = () => {
    if (!selected.length) {
      return
    }
    const { store } = window
    selectedItems.forEach(it => store.onDelItem(it, settingMap.quickCommands))
    store.delItems(selected, settingMap.quickCommands)
    setPicks({})
    onClose()
  }

  const handleEdit = item => {
    if (!item.id) {
      return
    }
    onClose()
    window.store.editQuickCommandItem(item.id)
  }

  const footer = (
    <div className='dup-modal-foot'>
      <span className='dup-modal-foot-tip'>
        {e('dupQuickCommandKeepTip')}
      </span>
      <span>
        <Button onClick={onClose}>{e('close')}</Button>
        <Button
          type='primary'
          danger
          disabled={!selected.length}
          onClick={handleDelete}
          className='mg1l dup-modal-del'
        >
          {e('deleteSelected')} ({selected.length})
        </Button>
      </span>
    </div>
  )

  return (
    <Modal
      open={open}
      title={`${e('dupQuickCommands')} (${total})`}
      width={720}
      onCancel={onClose}
      footer={footer}
      className='dup-quick-commands-modal'
    >
      {
        groups.length
          ? groups.map(g => (
            <div className='dup-group' key={g.key}>
              <div className='dup-group-head'>
                <span className='dup-group-title'>{g.title}</span>
                <Tag>{g.items.length}</Tag>
              </div>
              {
                g.items.map((it, i) => {
                  const del = willDelete(it, i)
                  return (
                    <div
                      className={'dup-row' + (del ? ' dup-row-del' : '')}
                      key={it.id || g.key + '#' + i}
                      data-qm-id={it.id || ''}
                    >
                      <Checkbox
                        checked={del}
                        disabled={!it.id}
                        onChange={ev => setPicks({ ...picks, [it.id]: ev.target.checked })}
                      />
                      <span className='dup-row-name'>{it.name}</span>
                      <span className='dup-row-meta'>{describeQuickCommand(it)}</span>
                      {
                        it.labels && it.labels.length
                          ? <span className='dup-row-group'>{it.labels.join(', ')}</span>
                          : null
                      }
                      <Tooltip title={e('dupQuickCommandEditTip')}>
                        <Button
                          size='small'
                          type='link'
                          className='dup-row-edit'
                          disabled={!it.id}
                          onClick={() => handleEdit(it)}
                        >
                          {e('edit')}
                        </Button>
                      </Tooltip>
                    </div>
                  )
                })
              }
            </div>
          ))
          : <Empty description={e('noDuplicateQuickCommands')} />
      }
    </Modal>
  )
}
