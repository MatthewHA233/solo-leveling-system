// 协议志 · 协议：一份协议的两个界面。
//   呈现（默认）：这份协议本身，只读（../charter/CharterDocument）。
//   制定：改它的地方。名字、章程（../charter/CharterSection：来路、条文和它调用的监督规则、期限和循环）。
//   删除在两个界面的顶栏都有（以前只在制定里、还只是一颗没字的小键，主人找不到：「我们协议志不能删吗」）。
//   删掉是藏起来，历史局还在（protocol.rs protocols_delete）；正在进行的那一份先结束这一局才能删。
//   协议自己不再带名单：管哪些应用由条文调用的监督规则定。规则是全局的，入口就在制定里那条条文下面。

import { useEffect, useState } from 'react'
import { Trash2 } from 'lucide-react'
import { ti } from '../../../theme'
import Segmented from '../../ui/Segmented'
import Tooltip from '../../Tooltip'
import type { LockProtocol, LockProtocolPatch } from '../../../lib/protocol-api'
import CharterDocument from '../charter/CharterDocument'
import CharterSection from '../charter/CharterSection'
import { useCharter } from '../charter/use-charter'
import { useWatchLibrary } from '../rules/use-watch-library'
import type { ActivityPalette } from '../../../types'

type Mode = 'read' | 'edit'

export interface ProtocolEditorProps {
  readonly protocol: LockProtocol
  /** 活动标签：监督规则的名单里挑应用分类用 */
  readonly palette: ActivityPalette
  /** 一进来就在制定（刚新建的协议） */
  readonly startInEdit?: boolean
  /** 这一份正在进行（有一局开着）：先不让删 */
  readonly live?: boolean
  readonly onUpdate: (id: string, patch: LockProtocolPatch) => void
  readonly onRemove: (id: string) => Promise<void>
}

export default function ProtocolEditor({ protocol, palette, startInEdit = false, live = false, onUpdate, onRemove }: ProtocolEditorProps) {
  const [mode, setMode] = useState<Mode>(startInEdit ? 'edit' : 'read')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const charter = useCharter(protocol.id)
  const lib = useWatchLibrary()

  useEffect(() => { if (startInEdit) setMode('edit') }, [startInEdit])

  const modeSwitch = (
    <Segmented<Mode>
      value={mode}
      onChange={setMode}
      options={[
        { value: 'read', label: '呈现', led: ti.led, tip: '这份协议本身' },
        { value: 'edit', label: '制定', led: ti.led, tip: '改这份协议' },
      ]}
    />
  )

  const deleteControl = confirmDelete ? (
    <>
      <button type="button" className="ti-key ti-key-danger" style={{ height: 26, padding: '0 12px', fontSize: 12 }} onClick={() => onRemove(protocol.id)}>
        确认删除这份协议
      </button>
      <button type="button" className="ti-key" style={{ height: 26, padding: '0 12px', fontSize: 12 }} onClick={() => setConfirmDelete(false)}>
        不删
      </button>
    </>
  ) : (
    <Tooltip content={live ? '这一份正在进行：先结束这一局再删' : '删掉这份协议（历史局还留着）'} side="bottom">
      <button type="button" className="ti-key" disabled={live}
        style={{ height: 26, padding: '0 10px', fontSize: 12, gap: 5, opacity: live ? 0.45 : undefined }}
        onClick={() => setConfirmDelete(true)}>
        <Trash2 size={12} />删除
      </button>
    </Tooltip>
  )

  if (mode === 'read') {
    return (
      <div className="pd-doc">
        <div className="pd-bar">{modeSwitch}{deleteControl}</div>
        {charter.view
          ? <CharterDocument name={protocol.name} view={charter.view} rules={lib.rules} />
          : <div className="pl-hint" style={{ marginTop: 14 }}>{charter.error ?? '读取章程…'}</div>}
      </div>
    )
  }

  return (
    <div className="pd-doc pd-editing">
      <div className="pd-bar">
        {modeSwitch}
        {deleteControl}
      </div>
      {/* key 绑 id：切到另一份协议时输入框重新取初值 */}
      <input
        key={`name-${protocol.id}`}
        className="pd-title pd-title-input"
        defaultValue={protocol.name}
        aria-label="协议名"
        onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== protocol.name) onUpdate(protocol.id, { name: v }) }}
        onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
      />
      <CharterSection protocolId={protocol.id} data={charter} lib={lib} palette={palette} />
    </div>
  )
}
