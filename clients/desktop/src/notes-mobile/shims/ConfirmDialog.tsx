// 确认框的手机样子：白底圆角卡片、右下两颗扁平的键，照手机端 clients/mobile/src/components/ConfirmDialog.tsx
// （顶替 components/ConfirmDialog.tsx，参数和它一样；样子在 ../mobile-theme.css 的 .nm-dialog）
import { useEffect, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

interface Props {
  open: boolean
  title: string
  titleColor?: string
  question: string
  details?: ReactNode[]
  confirmLabel?: string
  confirmColor?: string
  cancelLabel?: string
  danger?: boolean
  hideCancel?: boolean
  onConfirm: () => void
  onCancel: () => void
}

export default function ConfirmDialog({
  open, title, question, details = [],
  confirmLabel = '确认', cancelLabel = '取消',
  danger = false, hideCancel = false,
  onConfirm, onCancel,
}: Props) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel()
      else if (e.key === 'Enter') onConfirm()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onConfirm, onCancel])

  if (!open) return null
  return createPortal(
    <div className="nm-dialog-mask" onClick={onCancel}>
      <div className="nm-dialog" onClick={(e) => e.stopPropagation()}>
        <div className="nm-dialog-title">{title}</div>
        <div className="nm-dialog-question">{question}</div>
        {details.length > 0 && (
          <div className="nm-dialog-details">
            {details.map((d, i) => <div key={i}>{d}</div>)}
          </div>
        )}
        <div className="nm-dialog-keys">
          {!hideCancel && (
            <button type="button" className="confirm-btn nm-dialog-cancel" onClick={onCancel}>{cancelLabel}</button>
          )}
          <button type="button" className="confirm-btn nm-dialog-ok" data-danger={danger ? '1' : undefined} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </div>,
    document.body,
  )
}
