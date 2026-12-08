// 通讯栏（Fairy 聊天）摆在哪：停靠在右边 / 浮成一个对话框 / 收起来。
//   停靠：原来的样子，占主窗口右边一栏。
//   悬浮：一个能拖着走、能拉大小的对话框，盖在所有界面上面（换到昼夜表、笔记、协议志它都在）。
//   收起：整栏不占地方，右下角留一颗小键，点了回到上一次的样子。
//   聊天栏本身一直挂着不卸，所以切换不会断开正在说的话。摆法和位置记在这台电脑上。

import { useCallback, useEffect, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { MessageSquare, PanelRight, PanelRightClose, PictureInPicture2 } from 'lucide-react'

export type ChatMode = 'dock' | 'float' | 'hidden'

interface FloatRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

interface Saved {
  readonly mode: ChatMode
  /** 收起之前是哪一种，再打开时回到它 */
  readonly shown: 'dock' | 'float'
  readonly rect: FloatRect
}

const KEY = 'slu.chatDock'
const MIN_W = 300
const MIN_H = 320
const EDGE = 8
const DEFAULT_RECT: FloatRect = { x: -1, y: -1, w: 380, h: 560 }

function load(): Saved {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Saved> | null
    if (raw && (raw.mode === 'dock' || raw.mode === 'float' || raw.mode === 'hidden')) {
      return { mode: raw.mode, shown: raw.shown === 'float' ? 'float' : 'dock', rect: { ...DEFAULT_RECT, ...raw.rect } }
    }
  } catch { /* 存的东西坏了就当没存过 */ }
  return { mode: 'dock', shown: 'dock', rect: DEFAULT_RECT }
}

/** 对话框不许跑出窗口；还没摆过位置的放在右下角 */
function fitRect(r: FloatRect): FloatRect {
  const vw = window.innerWidth
  const vh = window.innerHeight
  const w = Math.min(Math.max(r.w, MIN_W), vw - EDGE * 2)
  const h = Math.min(Math.max(r.h, MIN_H), vh - EDGE * 2)
  const x = r.x < 0 ? vw - w - 24 : Math.min(Math.max(r.x, EDGE), vw - w - EDGE)
  const y = r.y < 0 ? vh - h - 24 : Math.min(Math.max(r.y, EDGE), vh - h - EDGE)
  return { x, y, w, h }
}

export interface ChatDock {
  readonly mode: ChatMode
  readonly setMode: (mode: ChatMode) => void
  /** 收起 ↔ 上一次的样子 */
  readonly toggleHidden: () => void
  readonly rect: FloatRect
  readonly setRect: (rect: FloatRect) => void
  /** 聊天栏最外层的样式：dockWidth 是停靠时的宽度 */
  readonly outerStyle: (dockWidth: number) => CSSProperties
  /** 停靠时占了右边多宽（别的东西要让开它）；悬浮、收起时是 0 */
  readonly reserved: (dockWidth: number) => number
}

export function useChatDock(): ChatDock {
  const [saved, setSaved] = useState<Saved>(load)

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(saved)) } catch { /* 记不下来就这次有效 */ }
  }, [saved])

  // 窗口变小了：对话框跟着收回来
  useEffect(() => {
    if (saved.mode !== 'float') return
    const onResize = () => setSaved((s) => ({ ...s, rect: fitRect(s.rect) }))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [saved.mode])

  const setMode = useCallback((mode: ChatMode) => {
    setSaved((s) => ({ mode, shown: mode === 'hidden' ? s.shown : mode, rect: mode === 'float' ? fitRect(s.rect) : s.rect }))
  }, [])
  const toggleHidden = useCallback(() => {
    setSaved((s) => (s.mode === 'hidden'
      ? { ...s, mode: s.shown, rect: s.shown === 'float' ? fitRect(s.rect) : s.rect }
      : { ...s, mode: 'hidden' }))
  }, [])
  const setRect = useCallback((rect: FloatRect) => setSaved((s) => ({ ...s, rect: fitRect(rect) })), [])

  // Ctrl + J：收起 / 打开通讯栏
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'j') {
        e.preventDefault()
        toggleHidden()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [toggleHidden])

  const outerStyle = useCallback((dockWidth: number): CSSProperties => {
    if (saved.mode === 'hidden') return { display: 'none' }
    if (saved.mode === 'float') {
      const r = fitRect(saved.rect)
      return {
        position: 'fixed', left: r.x, top: r.y, width: r.w, height: r.h, zIndex: 900,
        filter: 'drop-shadow(0 18px 40px rgba(0, 0, 0, 0.65))',
      }
    }
    return { width: dockWidth, flexShrink: 0 }
  }, [saved.mode, saved.rect])

  const reserved = useCallback((dockWidth: number) => (saved.mode === 'dock' ? dockWidth : 0), [saved.mode])

  return { mode: saved.mode, setMode, toggleHidden, rect: saved.rect, setRect, outerStyle, reserved }
}

/** 拖着走 / 拉大小：按下以后跟着指针改对话框的位置或尺寸 */
function startDrag(e: React.PointerEvent<HTMLElement>, dock: ChatDock, kind: 'move' | 'size'): void {
  if (e.button !== 0) return
  e.preventDefault()
  const el = e.currentTarget
  const from = fitRect(dock.rect)
  const sx = e.clientX
  const sy = e.clientY
  try { el.setPointerCapture(e.pointerId) } catch { /* 抓不住也能拖 */ }
  const onMove = (ev: PointerEvent) => {
    const dx = ev.clientX - sx
    const dy = ev.clientY - sy
    dock.setRect(kind === 'move' ? { ...from, x: from.x + dx, y: from.y + dy } : { ...from, w: from.w + dx, h: from.h + dy })
  }
  const onUp = (ev: PointerEvent) => {
    try { el.releasePointerCapture(ev.pointerId) } catch { /* 没抓住过 */ }
    el.removeEventListener('pointermove', onMove)
    el.removeEventListener('pointerup', onUp)
    el.removeEventListener('pointercancel', onUp)
  }
  el.addEventListener('pointermove', onMove)
  el.addEventListener('pointerup', onUp)
  el.addEventListener('pointercancel', onUp)
}

/**
 * 放在聊天栏里面的一小组东西：右上角的摆法键；悬浮时顶上一条能拖的把手、右下角一个拉大小的角；
 * 收起时右下角那颗小键（画在 body 上，因为这时聊天栏本身是不显示的）。
 */
export function ChatDockControls({ dock }: { readonly dock: ChatDock }) {
  if (dock.mode === 'hidden') {
    return createPortal(
      <button type="button" className="chat-launcher" onClick={dock.toggleHidden} aria-label="打开通讯栏" data-tip="打开通讯栏（Ctrl+J）">
        <MessageSquare size={15} />
      </button>,
      document.body,
    )
  }
  return <ShownControls dock={dock} />
}

/** 和聊天栏右上角那颗朗读键同一排、同一个样子（.ti-key，30 见方）。
 *  那一排在 ChatPanel 里（[data-chassis-tower]），这里把两颗键送进去排在它前面；找不到那一排时退回到自己浮在右上角 */
function ShownControls({ dock }: { readonly dock: ChatDock }) {
  const floating = dock.mode === 'float'
  const [row, setRow] = useState<Element | null>(null)
  useEffect(() => {
    const find = () => setRow(document.querySelector('.right-panel-hud [data-chassis-tower]'))
    find()
    // 聊天栏里换了视图（设置 / 聊天）那一排会重建：过一会儿再找一次
    const timer = window.setInterval(find, 1500)
    return () => window.clearInterval(timer)
  }, [])
  const keys = (
    <>
      <button type="button" className="ti-key chat-dock-key" onClick={() => dock.setMode(floating ? 'dock' : 'float')}
        aria-label={floating ? '停靠回右边' : '浮成一个对话框'} data-tip={floating ? '停靠回右边' : '浮成一个对话框'}>
        {floating ? <PanelRight size={15} /> : <PictureInPicture2 size={15} />}
      </button>
      <button type="button" className="ti-key chat-dock-key" onClick={dock.toggleHidden} aria-label="收起通讯栏" data-tip="收起（Ctrl+J）">
        <PanelRightClose size={15} />
      </button>
    </>
  )
  return (
    <>
      {floating && <div className="chat-drag" onPointerDown={(e) => startDrag(e, dock, 'move')} aria-hidden />}
      {row && row.isConnected ? createPortal(keys, row) : <div className="chat-dock-keys">{keys}</div>}
      {floating && <div className="chat-resize" onPointerDown={(e) => startDrag(e, dock, 'size')} aria-hidden />}
    </>
  )
}
