// ══════════════════════════════════════════════
// Tooltip — 全局自定义悬浮提示
// 替代浏览器原生 title；外观 = 一枚小钛片（深色描边 + 上沿受光），不发光、不描橙边
// ══════════════════════════════════════════════

import { useState, useRef, useEffect, type ReactNode, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { theme } from '../theme'

// 钛片上下两端的颜色：尾巴要接得上（朝下的尾巴接底色、朝上的尾巴接顶色）
const PLATE_TOP = '#2E2B28'
const PLATE_BOTTOM = '#211F1C'
const PLATE_EDGE = '#080807'

interface Props {
  readonly content: ReactNode
  readonly children: ReactNode
  /** 显示延迟 ms，默认 400 */
  readonly delay?: number
  /** 优先位置，空间不足会自动翻转 */
  readonly side?: 'top' | 'bottom'
  /** 包装层 display，默认 inline-flex（不破坏原布局） */
  readonly display?: CSSProperties['display']
  /** 包装层附加样式 */
  readonly wrapStyle?: CSSProperties
  /** 禁用 tooltip（保留 children 行为） */
  readonly disabled?: boolean
}

export default function Tooltip({
  content, children, delay = 180, side = 'top',
  display = 'inline-flex', wrapStyle, disabled,
}: Props) {
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const timerRef = useRef<number | null>(null)
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState<TipPos | null>(null)

  const show = () => {
    if (disabled || !content) return
    timerRef.current = window.setTimeout(() => {
      const el = wrapRef.current
      if (!el) return
      setPos(placeTip(el.getBoundingClientRect(), side))
      setOpen(true)
    }, delay)
  }

  const hide = () => {
    if (timerRef.current) { window.clearTimeout(timerRef.current); timerRef.current = null }
    setOpen(false)
  }

  useEffect(() => () => { if (timerRef.current) window.clearTimeout(timerRef.current) }, [])

  return (
    <>
      <span
        ref={wrapRef}
        onMouseEnter={show}
        onMouseLeave={hide}
        onMouseDown={hide}
        style={{ display, ...wrapStyle }}
      >
        {children}
      </span>
      {open && pos && createPortal(<TooltipPlate pos={pos}>{content}</TooltipPlate>, document.body)}
    </>
  )
}

interface TipPos { readonly x: number; readonly y: number; readonly placement: 'top' | 'bottom'; readonly shiftX: number }

/** 带换行的说明最宽多少 */
const WRAP_MAX_WIDTH = 300

/** 贴着 r 这一块摆：优先 side，上面放不下就翻到下面；左右贴边时钛片挪回来、尾巴仍指着它 */
function placeTip(r: DOMRect, side: 'top' | 'bottom'): TipPos {
  const placement = side === 'top' && r.top > 44 ? 'top' : 'bottom'
  const cx = r.left + r.width / 2
  const y = placement === 'top' ? r.top - 6 : r.bottom + 6
  const vw = window.innerWidth
  const half = Math.min(160, cx, vw - cx)
  const margin = 6
  const x = Math.max(margin + half, Math.min(vw - margin - half, cx))
  return { x, y, placement, shiftX: cx - x }
}

function TooltipPlate({ pos, wrap = false, children }: { readonly pos: TipPos; readonly wrap?: boolean; readonly children: ReactNode }) {
  return (
        <div
          role="tooltip"
          style={{
            position: 'fixed',
            left: pos.x,
            top: pos.y,
            ['--tt-from' as any]: pos.placement === 'top' ? '-92%' : '8%',
            ['--tt-to'   as any]: pos.placement === 'top' ? '-100%' : '0%',
            transform: pos.placement === 'top' ? 'translate(-50%, -100%)' : 'translate(-50%, 0)',
            background: `linear-gradient(180deg, ${PLATE_TOP}, ${PLATE_BOTTOM})`,
            color: theme.textPrimary,
            fontSize: 11.5,
            fontWeight: 600,
            fontFamily: theme.fontBody,
            letterSpacing: 0.2,
            lineHeight: 1.45,
            padding: '5px 10px',
            borderRadius: 5,
            pointerEvents: 'none',
            whiteSpace: wrap ? 'normal' : 'nowrap',
            maxWidth: wrap ? WRAP_MAX_WIDTH : undefined,
            width: wrap ? 'max-content' : undefined,
            zIndex: 99999,
            boxShadow: `0 0 0 1px ${PLATE_EDGE}, inset 0 1px 0 rgba(255,255,255,0.15), 0 6px 16px rgba(0,0,0,0.6)`,
            animation: 'tooltip-fade 0.12s ease-out',
          }}
        >
          {children}
          {/* 尾巴：边框层 */}
          <span style={{
            position: 'absolute',
            left: `calc(50% + ${pos.shiftX}px)`,
            transform: 'translateX(-50%)',
            width: 0, height: 0,
            borderStyle: 'solid',
            ...(pos.placement === 'top'
              ? { top: 'calc(100% + 1px)', borderWidth: '5px 5px 0 5px', borderColor: `${PLATE_EDGE} transparent transparent transparent` }
              : { bottom: 'calc(100% + 1px)', borderWidth: '0 5px 5px 5px', borderColor: `transparent transparent ${PLATE_EDGE} transparent` }),
          }} />
          {/* 尾巴：填充层（盖在边框层上 1px） */}
          <span style={{
            position: 'absolute',
            left: `calc(50% + ${pos.shiftX}px)`,
            transform: 'translateX(-50%)',
            width: 0, height: 0,
            borderStyle: 'solid',
            ...(pos.placement === 'top'
              ? { top: '100%', borderWidth: '5px 5px 0 5px', borderColor: `${PLATE_BOTTOM} transparent transparent transparent` }
              : { bottom: '100%', borderWidth: '0 5px 5px 5px', borderColor: `transparent transparent ${PLATE_TOP} transparent` }),
          }} />
        </div>
  )
}

const TIP_DELAY_MS = 180

/**
 * 全局的一层：任何带 data-tip="…" 的元素，鼠标停上去就出同一枚钛片。
 * 给「一大片小格子」「不方便在外面再包一层」的地方用（包一层会改布局，几百个格子各挂一个组件也不值）。
 * 整个界面挂一个就够。
 */
export function TipLayer() {
  const [tip, setTip] = useState<{ readonly text: string; readonly pos: TipPos } | null>(null)
  useEffect(() => {
    let timer: number | null = null
    let current: Element | null = null
    const clear = () => {
      if (timer != null) { window.clearTimeout(timer); timer = null }
      current = null
      setTip(null)
    }
    const onOver = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target.closest('[data-tip]') : null
      if (el === current) return
      clear()
      const text = el?.getAttribute('data-tip') ?? ''
      if (!el || !text) return
      current = el
      timer = window.setTimeout(() => {
        if (!el.isConnected) return
        setTip({ text, pos: placeTip(el.getBoundingClientRect(), 'top') })
      }, TIP_DELAY_MS)
    }
    document.addEventListener('mouseover', onOver)
    document.addEventListener('mousedown', clear)
    document.addEventListener('scroll', clear, true)
    window.addEventListener('blur', clear)
    return () => {
      clear()
      document.removeEventListener('mouseover', onOver)
      document.removeEventListener('mousedown', clear)
      document.removeEventListener('scroll', clear, true)
      window.removeEventListener('blur', clear)
    }
  }, [])
  if (!tip) return null
  return createPortal(<TooltipPlate pos={tip.pos} wrap>{tip.text}</TooltipPlate>, document.body)
}
