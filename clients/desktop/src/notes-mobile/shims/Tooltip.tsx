// 手机里没有悬停（顶替 components/Tooltip.tsx，导出和它一样）：
//   说明文字不在停上去时出，改成长按那个键时弹一下（长按在 long-press.ts 里认，和安卓长按图标键看说明一样）。
//   Tooltip 包着的东西原样摆出来，说明是一句话的就挂到 data-tip 上，长按照样看得到。
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { TIP_EVENT } from '../long-press'

interface Props {
  readonly content: ReactNode
  readonly children: ReactNode
  readonly delay?: number
  readonly side?: 'top' | 'bottom'
  readonly display?: CSSProperties['display']
  readonly wrapStyle?: CSSProperties
  readonly disabled?: boolean
}

export default function Tooltip({ content, children, display = 'inline-flex', wrapStyle, disabled }: Props) {
  const tip = !disabled && typeof content === 'string' ? content : undefined
  return <span style={{ display, ...wrapStyle }} data-tip={tip}>{children}</span>
}

/** 弹出来的说明停多久 */
const TIP_MS = 1800

/** 长按一个带说明的键：底下弹一条说明，过一会儿自己收 */
export function TipLayer() {
  const [text, setText] = useState<string | null>(null)
  const timer = useRef<number | null>(null)
  useEffect(() => {
    const onTip = (e: Event) => {
      const next = (e as CustomEvent<{ text?: string }>).detail?.text
      if (!next) return
      setText(next)
      if (timer.current != null) window.clearTimeout(timer.current)
      timer.current = window.setTimeout(() => setText(null), TIP_MS)
    }
    window.addEventListener(TIP_EVENT, onTip)
    return () => {
      window.removeEventListener(TIP_EVENT, onTip)
      if (timer.current != null) window.clearTimeout(timer.current)
    }
  }, [])
  if (!text) return null
  return <div className="nm-tip" role="status">{text}</div>
}
