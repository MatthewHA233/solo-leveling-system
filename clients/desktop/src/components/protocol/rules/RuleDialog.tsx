// 监督规则 · 改一条规则的弹窗：卡片上的「设置」键打开，里面就是 RulePanel。
//   改动随手存（和以前就地展开时一样），所以只有「关上」，没有「保存」。
//   关上之前先让正在输入的框失焦，框里没提交的字（名字、时刻、每隔几天）照常存下。
//   Esc 关；弹窗里的输入框自己用了 Esc（比如收起挑选面板）就不关。

import { useCallback, useEffect } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import type { ActivityPalette } from '../../../types'
import type { WatchRule } from '../../../lib/watch-rules-api'
import { tiSurface } from '../../../theme'
import RulePanel from './RulePanel'
import type { WatchLibrary } from './use-watch-library'

export default function RuleDialog({ rule, lib, palette, autoFocusName, onClose }: {
  rule: WatchRule
  lib: WatchLibrary
  palette: ActivityPalette
  autoFocusName: boolean
  onClose: () => void
}) {
  const close = useCallback(() => {
    const active = document.activeElement
    if (active instanceof HTMLElement) active.blur()
    onClose()
  }, [onClose])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) close()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [close])

  return createPortal(
    <div className="wr-dialog-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) close() }}>
      <div
        className="wr-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={`设置「${rule.name}」`}
        style={{ background: tiSurface.plate, boxShadow: tiSurface.plateShadow }}
      >
        <div className="wr-dialog-head">
          <span className="ti-diamond" aria-hidden />
          <span className="wr-dialog-title">监督规则</span>
          <button type="button" className="ti-key wr-dialog-close" aria-label="关上" onClick={close}><X size={14} /></button>
        </div>
        <div className="wr-dialog-body">
          <RulePanel key={rule.id} rule={rule} lib={lib} palette={palette} autoFocusName={autoFocusName} onClosed={onClose} />
        </div>
      </div>
    </div>,
    document.body,
  )
}
