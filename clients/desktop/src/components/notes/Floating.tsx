// ══════════════════════════════════════════════
// 笔记里的浮层底座：挂到 body、贴着锚点摆、出屏就翻 / 夹回来；点外面或按 Esc 关。
//   锚点传元素时，点锚点本身不算「点外面」（不然按钮的开关会先关再开）。
//   top-start = 摆在锚点上面（锚点浮窗，学 wolai）；上面放不下、下面更宽敞才翻到下面。
//   fit = 高度按放得下的地方压（里面自己滚），不出屏。
// ══════════════════════════════════════════════

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

export type FloatingAnchor = HTMLElement | DOMRect

export interface FloatingProps {
  readonly anchor: FloatingAnchor
  readonly onClose: () => void
  readonly placement?: 'bottom-start' | 'bottom-end' | 'right-start' | 'top-start'
  readonly width?: number
  /** 高度压到屏幕里放得下（配合里面自己滚） */
  readonly fit?: boolean
  readonly className?: string
  readonly children: ReactNode
}

const GAP = 6
const EDGE = 8

export default function Floating({ anchor, onClose, placement = 'bottom-start', width, fit = false, className, children }: FloatingProps) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; room?: number } | null>(null)
  const closeRef = useRef(onClose)
  useLayoutEffect(() => { closeRef.current = onClose })

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const rect = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : anchor
    const w = el.offsetWidth
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left = placement === 'bottom-end' ? rect.right - w : placement === 'right-start' ? rect.right + GAP : rect.left
    left = Math.min(Math.max(EDGE, left), vw - w - EDGE)
    if (placement === 'top-start') {
      // 上面优先：上面放得下（或者至少比下面宽敞）就放上面，高度压到那一边放得下
      const above = rect.top - GAP - EDGE
      const below = vh - rect.bottom - GAP - EDGE
      const up = above >= Math.min(h, 320) || above >= below
      const room = Math.max(120, up ? above : below)
      const height = fit ? Math.min(h, room) : h
      const top = up ? rect.top - GAP - height : rect.bottom + GAP
      setPos({ left, top: Math.max(EDGE, top), room: fit ? room : undefined })
      return
    }
    let top = placement === 'right-start' ? rect.top : rect.bottom + GAP
    if (top + h > vh - EDGE) {
      top = placement === 'right-start' ? vh - h - EDGE : rect.top - h - GAP
    }
    top = Math.max(EDGE, top)
    setPos({ left, top, room: fit ? vh - top - EDGE : undefined })
  }, [anchor, placement, fit])

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (ref.current?.contains(target)) return
      if (anchor instanceof HTMLElement && anchor.contains(target)) return
      // 从这一层里再弹出来的浮层（比它晚挂上去的）里点的，不算点外面：浮窗里的菜单、挑句子的列表
      const other = target instanceof Element ? target.closest('.nt-float, [data-floating-ui-portal]') : null
      if (other && ref.current && other !== ref.current
        && (ref.current.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) return
      closeRef.current()
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      closeRef.current()
    }
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('keydown', onKey, true)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [anchor])

  return createPortal(
    <div
      ref={ref}
      className={`nt-float ${className ?? ''}`}
      style={{
        position: 'fixed',
        left: pos?.left ?? -9999,
        top: pos?.top ?? -9999,
        width,
        maxHeight: pos?.room,
        // 第一帧还没量好位置：先透明着（不用 visibility:hidden——那样里面的输入框拿不到焦点）
        opacity: pos ? 1 : 0,
        pointerEvents: pos ? undefined : 'none',
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {children}
    </div>,
    document.body,
  )
}
