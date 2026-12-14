// 树状图里拖结点（按住结点头上的四个点，或者按住结点本身拖）：
//   主人要的是「类似 notion 的块一样丝滑」，并且嫌原来的落点判定不好（原来用浏览器自带的拖放，
//   鼠标必须正好压在目标那一小条上，上沿 / 下沿各只有几个像素）。所以这里全部自己来：
//   · 跟手：一份结点的影子贴着鼠标走，直接改它的 transform，不经过 React，一帧都不重排整张图；
//   · 落点：不要求压在结点上。找离鼠标最近的那个结点（同一行的优先），
//     鼠标在它右边、或者压在它中间 = 挂到它底下；偏上 = 排到它前面；偏下 = 排到它后面；
//   · 提示：目标结点上一道线（前 / 后）或一圈（里面），也是直接写在元素上的属性。
//   挪动超过几个像素才算拖，没挪就松手还是一次普通的点击（四个点照样出菜单）。Esc 取消。
//   手指（手机里）：一按就挪是在拖画布（use-map-stage.ts），所以要按住不动一会儿，结点才「拿起来」（影子出来、轻震一下），
//   之后手指挪到哪影子跟到哪；拿起来了没挪就松手 = 长按，出这个结点的菜单（onHold）。

import type { DropZone } from './note-model'

const START_DISTANCE = 5
/** 手指：按住这么久不动，结点才拿起来 */
const TOUCH_HOLD_MS = 420
/** 手指：拿起来之前挪出这么远，就不是要拖结点（是在拖画布） */
const TOUCH_SLOP = 8
/** 离鼠标竖着超过这么远的结点不算 */
const MAX_DY = 46
/** 横着超过这么远的不算 */
const MAX_DX = 280
/** 横向距离折算成竖向的比例：同一行的结点优先 */
const DX_WEIGHT = 0.3

interface Rect { readonly nid: string; readonly el: HTMLElement; readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }

export interface MapDragOptions {
  /** 整棵树所在的那一层 */
  readonly stage: HTMLElement
  /** 被拖的结点的 data-nid */
  readonly sourceNid: string
  /** 能不能落在这里 */
  readonly canDrop: (targetNid: string, zone: DropZone) => boolean
  readonly onDrop: (targetNid: string, zone: DropZone) => void
  /** 手指按住拿起来了、没挪就松手：长按（出这个结点的菜单） */
  readonly onHold?: () => void
}

const ZONES_TO_TRY: Readonly<Record<DropZone, readonly DropZone[]>> = {
  inside: ['inside', 'after', 'before'],
  before: ['before', 'inside'],
  after: ['after', 'inside'],
}

/** 在 pointerdown 里调。只认鼠标左键和手指 */
export function beginMapDrag(e: { readonly button: number; readonly clientX: number; readonly clientY: number; readonly pointerId: number; readonly pointerType?: string }, opts: MapDragOptions): void {
  if (e.button !== 0) return
  const sx = e.clientX
  const sy = e.clientY
  const touch = e.pointerType === 'touch'
  let started = false
  /** 手指：按住够久、影子已经出来了 */
  let held = false
  let holdTimer: number | null = null
  /** 拿起来以后手指挪开过（挪过就是拖，没挪过松手是长按） */
  let moved = !touch
  let ghost: HTMLElement | null = null
  let rects: Rect[] = []
  let sourceBranch: HTMLElement | null = null
  let marked: { el: HTMLElement; nid: string; zone: DropZone } | null = null
  let grabX = 0
  let grabY = 0

  const mark = (next: { el: HTMLElement; nid: string; zone: DropZone } | null) => {
    if (marked && (!next || marked.el !== next.el || marked.zone !== next.zone)) marked.el.removeAttribute('data-drop')
    if (next && (!marked || marked.el !== next.el || marked.zone !== next.zone)) next.el.setAttribute('data-drop', next.zone)
    marked = next
  }

  const start = () => {
    const source = [...opts.stage.querySelectorAll<HTMLElement>('.dm-node[data-nid]')].find((el) => el.dataset.nid === opts.sourceNid)
    if (!source) return false
    sourceBranch = source.closest<HTMLElement>('.dm-branch')
    // 候选：图上所有结点，被拖的那一枝（它自己和它底下的）除外
    rects = [...opts.stage.querySelectorAll<HTMLElement>('.dm-node[data-nid]')]
      .filter((el) => !(sourceBranch?.contains(el)))
      .map((el) => {
        const r = el.getBoundingClientRect()
        return { nid: el.dataset.nid ?? '', el, left: r.left, right: r.right, top: r.top, bottom: r.bottom }
      })
    const box = source.getBoundingClientRect()
    const k = source.offsetWidth > 0 ? box.width / source.offsetWidth : 1
    grabX = sx - box.left
    grabY = sy - box.top
    ghost = source.cloneNode(true) as HTMLElement
    ghost.removeAttribute('data-nid')
    ghost.removeAttribute('data-selected')
    ghost.classList.add('dm-ghost')
    ghost.querySelectorAll('.dm-grip, .dm-fold, .dm-yields').forEach((x) => x.remove())
    ghost.style.width = `${source.offsetWidth}px`
    ghost.dataset.k = String(k)
    document.body.appendChild(ghost)
    sourceBranch?.setAttribute('data-dragging', '1')
    document.body.classList.add('dm-dragging')
    return true
  }

  const pick = (x: number, y: number) => {
    let best: Rect | null = null
    let bestScore = Infinity
    for (const r of rects) {
      const dy = y < r.top ? r.top - y : y > r.bottom ? y - r.bottom : 0
      const dx = x < r.left ? r.left - x : x > r.right ? x - r.right : 0
      if (dy > MAX_DY || dx > MAX_DX) continue
      const score = dy + dx * DX_WEIGHT
      if (score < bestScore) { bestScore = score; best = r }
    }
    if (!best) return null
    const h = best.bottom - best.top
    const inRow = y >= best.top && y <= best.bottom
    const rel = (y - best.top) / Math.max(1, h)
    const want: DropZone = inRow && (x > best.right - 4 || (x >= best.left && rel > 0.3 && rel < 0.7))
      ? 'inside'
      : y < (best.top + best.bottom) / 2 ? 'before' : 'after'
    for (const zone of ZONES_TO_TRY[want]) {
      if (opts.canDrop(best.nid, zone)) return { el: best.el, nid: best.nid, zone }
    }
    return null
  }

  const cleanup = () => {
    if (holdTimer != null) window.clearTimeout(holdTimer)
    holdTimer = null
    window.removeEventListener('pointermove', onMove, true)
    window.removeEventListener('pointerup', onUp, true)
    window.removeEventListener('pointercancel', onCancel, true)
    window.removeEventListener('keydown', onKey, true)
    ghost?.remove()
    ghost = null
    sourceBranch?.removeAttribute('data-dragging')
    document.body.classList.remove('dm-dragging')
    mark(null)
  }

  function onMove(ev: PointerEvent) {
    if (ev.pointerId !== e.pointerId) {
      // 手指：又按下一根（捏合缩放），不拖了
      if (touch && !started) cleanup()
      return
    }
    if (touch && !held) {
      // 没拿起来就挪了：是在拖画布，这次不管了
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) >= TOUCH_SLOP) cleanup()
      return
    }
    if (!started) {
      if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < START_DISTANCE) return
      if (!start()) { cleanup(); return }
      started = true
    }
    ev.preventDefault()
    if (Math.hypot(ev.clientX - sx, ev.clientY - sy) >= TOUCH_SLOP) moved = true
    if (ghost) ghost.style.transform = `translate3d(${ev.clientX - grabX}px, ${ev.clientY - grabY}px, 0) scale(${ghost.dataset.k})`
    mark(pick(ev.clientX, ev.clientY))
  }

  function onUp(ev: PointerEvent) {
    if (ev.pointerId !== e.pointerId) return
    const hit = marked ? { nid: marked.nid, zone: marked.zone } : null
    const wasDrag = started
    const wasHold = held && !moved
    cleanup()
    if (!wasDrag) return
    // 拖完松手会跟着来一次 click：吃掉它，不然会被当成点了一下（选中、出菜单）。手指的 click 来得晚一点，多等一会儿
    const eat = (ce: MouseEvent) => { ce.stopPropagation(); ce.preventDefault() }
    window.addEventListener('click', eat, { capture: true, once: true })
    window.setTimeout(() => window.removeEventListener('click', eat, true), touch ? 400 : 0)
    if (wasHold) { opts.onHold?.(); return }
    if (hit) opts.onDrop(hit.nid, hit.zone)
  }

  function onCancel() { cleanup() }
  function onKey(ev: KeyboardEvent) { if (ev.key === 'Escape') { ev.stopPropagation(); cleanup() } }

  window.addEventListener('pointermove', onMove, true)
  window.addEventListener('pointerup', onUp, true)
  window.addEventListener('pointercancel', onCancel, true)
  window.addEventListener('keydown', onKey, true)
  if (touch) {
    holdTimer = window.setTimeout(() => {
      holdTimer = null
      if (!start()) { cleanup(); return }
      held = true
      started = true
      navigator.vibrate?.(10)
      // 影子先盖在结点原来的位置上（和电脑上一样跟着手指走，只是这时手指还没挪）
      if (ghost) ghost.style.transform = `translate3d(${sx - grabX}px, ${sy - grabY}px, 0) scale(${ghost.dataset.k})`
    }, TOUCH_HOLD_MS)
  }
}
