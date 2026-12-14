// ══════════════════════════════════════════════
// 手机上的长按 = 电脑上的右键
//   电脑端各处的右键菜单都是 React 的 onContextMenu（左栏的行、树状锚点域的卡片、树状图的空白处、锚点意图…）。
//   手机上手指按住不动约半秒，这里在手指下面的元素上发一个 contextmenu，那些菜单原样出来（贴底的面板），电脑端组件不用改。
//   · 系统自己因长按发的 contextmenu 一律拦掉（不然一次长按出两回菜单）；能打字的地方（正文、输入框）不管，
//     那里长按是系统的选字、复制粘贴。
//   · 长按出了菜单：这一下抬手不再算一次点击（不然刚出的菜单马上被当成「点外面」关掉，或者顺手点开了那一行）。
//   · 没有谁接这个长按、手指下面的键带着说明（data-tip）：把说明给 TipLayer 弹一下（shims/Tooltip.tsx），
//     和安卓长按图标键看说明一样。
//   · 树状图的结点（.dm-node）自己管长按：按住不动拿起来拖，不挪就松手出菜单（map-drag.ts），这里让开。
// ══════════════════════════════════════════════

/** 按住多久算长按 */
const HOLD_MS = 480
/** 手指挪出这么远就不算长按（是在滑） */
const SLOP_PX = 10
/** 自己管长按的地方 */
const OWN_HOLD = '.dm-node:not([data-root]), [data-own-hold]'

/** 说明文字要弹出来时发的事件（detail: { text }） */
export const TIP_EVENT = 'nm:tip'

/** 这里发的 contextmenu（main.tsx 里那条「不要浏览器自带菜单」的规则认它，不去 preventDefault，好知道有没有人接） */
export const synthetic = new WeakSet<Event>()

interface Pending {
  readonly x: number
  readonly y: number
  readonly target: Element
  readonly timer: number
}

let pending: Pending | null = null
/** 刚长按出过东西：这一下抬手吃掉 */
let consumed = false
/** 手指在屏幕上、或者刚抬起来不久：这段时间里系统发的 contextmenu 都是长按带出来的 */
let touchUntil = 0

function typing(el: Element): boolean {
  return el.closest('input, textarea, select') != null || (el instanceof HTMLElement && el.isContentEditable)
}

function cancel(): void {
  if (pending) window.clearTimeout(pending.timer)
  pending = null
}

function fire(): void {
  const p = pending
  pending = null
  if (!p || !p.target.isConnected) return
  const ev = new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, composed: true, view: window,
    clientX: p.x, clientY: p.y, screenX: p.x, screenY: p.y, button: 2, buttons: 0,
  })
  synthetic.add(ev)
  const handled = !p.target.dispatchEvent(ev)
  if (handled) {
    consumed = true
    navigator.vibrate?.(8)
    return
  }
  const tip = p.target.closest<HTMLElement>('[data-tip]')?.dataset.tip
  if (tip) {
    consumed = true
    window.dispatchEvent(new CustomEvent(TIP_EVENT, { detail: { text: tip } }))
  }
}

export function installLongPress(): void {
  window.addEventListener('touchstart', (e) => {
    touchUntil = Number.POSITIVE_INFINITY
    cancel()
    consumed = false
    if (e.touches.length !== 1) return
    const t = e.target
    if (!(t instanceof Element) || typing(t) || t.closest(OWN_HOLD)) return
    const touch = e.touches[0]
    pending = { x: touch.clientX, y: touch.clientY, target: t, timer: window.setTimeout(fire, HOLD_MS) }
  }, { capture: true, passive: true })

  window.addEventListener('touchmove', (e) => {
    if (!pending) return
    const touch = e.touches[0]
    if (!touch || Math.hypot(touch.clientX - pending.x, touch.clientY - pending.y) > SLOP_PX) cancel()
  }, { capture: true, passive: true })

  const end = (e: TouchEvent) => {
    cancel()
    if (e.touches.length === 0) touchUntil = performance.now() + 800
    if (!consumed) return
    consumed = false
    // 不再有这一下的 mousedown / click
    if (e.cancelable) e.preventDefault()
  }
  window.addEventListener('touchend', end, { capture: true, passive: false })
  window.addEventListener('touchcancel', end, { capture: true, passive: false })

  // 系统因长按发的 contextmenu：拦掉（这里已经发过自己的了）。能打字的地方放过去，那里是系统的选字
  window.addEventListener('contextmenu', (e) => {
    if (synthetic.has(e) || performance.now() > touchUntil) return
    const t = e.target
    if (t instanceof Element && typing(t)) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }, true)
}
