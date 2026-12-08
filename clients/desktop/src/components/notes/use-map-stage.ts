// 领域树状图的画布：能拖着挪、滚轮滚、Ctrl + 滚轮缩放，连线画成曲线。
//   树本身还是普通的排版（一根树枝 = 结点 + 右边一列下级），这里只管两件事：
//   · 视口：整棵树放在一个带 transform 的舞台上。挪和缩放不走 React：位置记在 ref 里，
//     每一帧直接改舞台的 transform（树再大，挪的时候也不重画任何结点）。松手带一点惯性，
//     缩放、摆正、跟到选中的结点都是缓动过去的。
//   · 连线：排版变了才量一遍每个结点的位置，算出父 → 子的曲线交给 SVG 画

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'

interface StageView {
  x: number
  y: number
  k: number
}

export const MIN_ZOOM = 0.3
export const MAX_ZOOM = 1.6
const ZOOM_STEP = 1.18
const FIT_PADDING = 28
/** 「整棵放进来」最多缩到这么小，再放不下的靠拖（字太小就没法看了） */
export interface MapLink {
  readonly d: string
  readonly depth: number
}

const FIT_MIN_ZOOM = 0.8
/** 选中的结点离画布边至少留这么多 */
const REVEAL_MARGIN = 36
const EASE_MS = 180
/** 停下这么久以后算「不动了」 */
const SETTLE_MS = 140
/** 触控板捏合每一格滚动量换成多少缩放 */
const PINCH_RATE = 0.01
/** 滚轮一格的滚动量大于它就当成鼠标滚轮（一格一格的），用缓动；小于它是触控板，直接跟手 */
const WHEEL_NOTCH = 40
// 惯性：松手时的速度（像素 / 毫秒）每毫秒乘这个数衰减，慢到这个数以下就停
const FRICTION_PER_MS = 0.995
const MIN_SPEED = 0.02
const MIN_FLING_SPEED = 0.25
/** 算松手速度时只看最后这么久的移动 */
const VELOCITY_WINDOW_MS = 80

/** 缩放读数画在一小块画布上，不是文字结点：实测只要改页面上的字（哪怕就这几个数字），
 *  一帧就从 16 毫秒掉到 33～50 毫秒；在画布上画不碰页面的字，所以读数能跟着缩放实时变。 */
const READ_W = 44
const READ_H = 22
function drawZoomRead(host: HTMLElement | null, k: number): void {
  const el = host?.querySelector<HTMLCanvasElement>('canvas.dm-zoom-read')
  const ctx = el?.getContext('2d')
  if (!el || !ctx) return
  const label = `${Math.round(k * 100)}%`
  if (el.dataset.shown === label) return
  el.dataset.shown = label
  const dpr = window.devicePixelRatio || 1
  if (el.width !== Math.round(READ_W * dpr)) {
    el.width = Math.round(READ_W * dpr)
    el.height = Math.round(READ_H * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, READ_W, READ_H)
  ctx.font = '600 11.5px system-ui, "Segoe UI", "Microsoft YaHei", sans-serif'
  ctx.textAlign = 'center'
  ctx.textBaseline = 'middle'
  ctx.fillStyle = 'rgba(214, 208, 198, 0.78)'
  ctx.fillText(label, READ_W / 2, READ_H / 2 + 0.5)
}

const clampZoom = (k: number) => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, k))
const easeOut = (t: number) => 1 - (1 - t) ** 3

interface Stage {
  readonly canvasRef: RefObject<HTMLDivElement | null>
  readonly stageRef: RefObject<HTMLDivElement | null>
  /** 停下来以后的缩放（按钮能不能点用它；动的过程中不更新） */
  readonly zoom: number
  /** 父 → 子的曲线（SVG path 的 d），坐标是舞台自己的 */
  /** 上下级的连线。depth = 这根线连到第几层（根的下一层是 1），画的时候越靠近根越粗 */
  readonly links: readonly MapLink[]
  /** 一句 → 它产生的那个锚点 的曲线（两头都画在图上时才有） */
  readonly yieldLinks: readonly string[]
  readonly size: { readonly w: number; readonly h: number }
  readonly zoomBy: (factor: number) => void
  /** 整棵树缩到刚好放进画布（不放大过 1 倍） */
  readonly fit: () => void
  /** 把某个结点挪进看得见的地方 */
  readonly reveal: (nodeId: string) => void
  /** 画布背景上按下：开始拖着挪 */
  readonly onPanStart: (e: React.PointerEvent<HTMLDivElement>) => void
}

/**
 * @param layoutKey 树的样子一变就变的值（结点、句子、折叠、改名），用来重量连线
 * @param resetKey  换了一棵树就变的值，用来重新摆正
 */
export function useMapStage(layoutKey: unknown, resetKey: unknown): Stage {
  const canvasRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const settle = useRef<number | null>(null)
  const view = useRef<StageView>({ x: FIT_PADDING, y: FIT_PADDING, k: 1 })
  const [zoom, setZoom] = useState(1)
  const [links, setLinks] = useState<readonly MapLink[]>([])
  const [yieldLinks, setYieldLinks] = useState<readonly string[]>([])
  const [size, setSize] = useState({ w: 0, h: 0 })
  // 正在跑的动画（缓动或惯性）：同一时刻只有一个，新的动作一来就停掉旧的
  const motion = useRef<number | null>(null)

  const stopMotion = useCallback(() => {
    if (motion.current != null) cancelAnimationFrame(motion.current)
    motion.current = null
  }, [])

  /** 把现在的位置画上去。直接写样式：一帧里写几次浏览器也只合成一次，不用自己再排队
   *（排过队：取消掉的那一帧没清记号，之后就再也不画，整张图拖不动） */
  const paint = useCallback(() => {
    const stage = stageRef.current
    const canvas = canvasRef.current
    const v = view.current
    if (stage) stage.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.k})`
    drawZoomRead(canvas, v.k)
    // 动的过程中一个字都不改：实测只要改一下页面上的字（哪怕是右下角那个缩放读数），
    // 一帧就从 16 毫秒掉到 33～50 毫秒，而只改 transform 是满帧的。读数等停下来再更新
    // 动的过程中：告诉样式「正在动」（整层按图片挪和缩，不重新排字；鼠标底下的结点也不算悬停）。
    // 停下 SETTLE_MS 以后再把字重新画清楚，并把缩放告诉 React。动的每一帧都不让 React 重画。
    if (canvas && canvas.dataset.moving !== '1') canvas.dataset.moving = '1'
    if (settle.current != null) window.clearTimeout(settle.current)
    settle.current = window.setTimeout(() => {
      settle.current = null
      if (canvasRef.current) delete canvasRef.current.dataset.moving
      setZoom(view.current.k)
    }, SETTLE_MS)
  }, [])

  const setViewNow = useCallback((next: StageView) => {
    view.current = next
    paint()
  }, [paint])

  /** 缓动到某个位置 */
  const glideTo = useCallback((target: StageView, ms = EASE_MS) => {
    stopMotion()
    const from = { ...view.current }
    const start = performance.now()
    const step = (now: number) => {
      // 这一帧的时间戳可能比开始那一刻还早一点（它是这一帧开头的时刻）：不夹住的话进度是负的，
      // 画面会先往反方向跳一下，连着滚的时候就是一抽一抽的
      const t = Math.min(1, Math.max(0, (now - start) / ms))
      const e = easeOut(t)
      setViewNow({ x: from.x + (target.x - from.x) * e, y: from.y + (target.y - from.y) * e, k: from.k + (target.k - from.k) * e })
      motion.current = t < 1 ? requestAnimationFrame(step) : null
    }
    motion.current = requestAnimationFrame(step)
  }, [setViewNow, stopMotion])

  // React 重画以后舞台元素可能是新的：把位置补上
  useLayoutEffect(() => {
    const stage = stageRef.current
    const v = view.current
    if (stage) stage.style.transform = `translate3d(${v.x}px, ${v.y}px, 0) scale(${v.k})`
  })

  useEffect(() => () => {
    stopMotion()
    if (settle.current != null) window.clearTimeout(settle.current)
    settle.current = null
  }, [stopMotion])

  /** 舞台里某个元素的框，换算成舞台自己的坐标（和缩放无关） */
  const boxOf = useCallback((el: Element, stageRect: DOMRect) => {
    const r = el.getBoundingClientRect()
    const k = view.current.k
    return { left: (r.left - stageRect.left) / k, right: (r.right - stageRect.left) / k, top: (r.top - stageRect.top) / k, bottom: (r.bottom - stageRect.top) / k }
  }, [])

  const measure = useCallback(() => {
    const stage = stageRef.current
    if (!stage) return
    const stageRect = stage.getBoundingClientRect()
    // 每个结点只量一次，连线都从这张表里取
    const boxes = new Map<string, ReturnType<typeof boxOf>>()
    for (const el of stage.querySelectorAll<HTMLElement>('[data-nid]')) boxes.set(el.dataset.nid ?? '', boxOf(el, stageRect))

    const out: MapLink[] = []
    for (const kid of stage.querySelectorAll<HTMLElement>('.dm-kid[data-from]')) {
      const a = boxes.get(kid.dataset.from ?? '')
      const to = kid.querySelector<HTMLElement>(':scope > .dm-branch > .dm-node')
      if (!a || !to) continue
      const b = to.dataset.nid ? boxes.get(to.dataset.nid) ?? boxOf(to, stageRect) : boxOf(to, stageRect)
      const x1 = a.right
      const y1 = (a.top + a.bottom) / 2
      const x2 = b.left
      const y2 = (b.top + b.bottom) / 2
      const bend = (x2 - x1) / 2
      let depth = 0
      for (let up: HTMLElement | null = kid; up && up !== stage; up = up.parentElement) if (up.classList.contains('dm-kids')) depth += 1
      out.push({ d: `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`, depth })
    }
    setLinks(out)

    // 「产生」的线：从那一句连到它产生的锚点。这不是上下级，所以走另一种线，可以往回、往上连
    const extra: string[] = []
    for (const src of stage.querySelectorAll<HTMLElement>('[data-yield-to]')) {
      const a = boxes.get(src.dataset.nid ?? '')
      if (!a) continue
      for (const id of (src.dataset.yieldTo ?? '').split(',').filter(Boolean)) {
        const b = boxes.get(id)
        if (!b) continue
        const x1 = a.right
        const y1 = (a.top + a.bottom) / 2
        const y2 = (b.top + b.bottom) / 2
        if (b.left > a.right + 20) {
          const bend = (b.left - x1) / 2
          extra.push(`M ${x1} ${y1} C ${x1 + bend} ${y1}, ${b.left - bend} ${y2}, ${b.left} ${y2}`)
        } else {
          // 目标在左边或正上正下：从右边绕一个弯，接到目标的右沿
          const reach = Math.max(x1, b.right) + 60 + Math.min(120, Math.abs(y2 - y1) / 4)
          extra.push(`M ${x1} ${y1} C ${reach} ${y1}, ${reach} ${y2}, ${b.right} ${y2}`)
        }
      }
    }
    setYieldLinks(extra)
    setSize({ w: stage.offsetWidth, h: stage.offsetHeight })
  }, [boxOf])

  useLayoutEffect(() => { measure() }, [measure, layoutKey])

  // 字体换了、窗口变了，结点的大小会跟着变
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const ro = new ResizeObserver(() => measure())
    ro.observe(stage)
    return () => ro.disconnect()
  }, [measure, resetKey])

  const fitTarget = useCallback((): StageView | null => {
    const canvas = canvasRef.current
    const stage = stageRef.current
    if (!canvas || !stage) return null
    const w = stage.offsetWidth
    const h = stage.offsetHeight
    if (w === 0 || h === 0) return null
    const k = Math.max(FIT_MIN_ZOOM, Math.min(1, (canvas.clientWidth - FIT_PADDING * 2) / w, (canvas.clientHeight - FIT_PADDING * 2) / h))
    return { x: FIT_PADDING, y: Math.max(FIT_PADDING, (canvas.clientHeight - h * k) / 2), k }
  }, [])

  const fit = useCallback(() => {
    const target = fitTarget()
    if (target) glideTo(target, EASE_MS * 1.4)
  }, [fitTarget, glideTo])

  // 换了一棵树：直接摆正，不用动画
  useLayoutEffect(() => {
    stopMotion()
    const target = fitTarget()
    if (target) setViewNow(target)
  }, [fitTarget, setViewNow, stopMotion, resetKey])

  /** 以画布上某一点为中心缩放到 k：那一点底下的东西不动 */
  const zoomedAt = (k: number, cx: number, cy: number): StageView => {
    const v = view.current
    const next = clampZoom(k)
    const ratio = next / v.k
    return { x: cx - (cx - v.x) * ratio, y: cy - (cy - v.y) * ratio, k: next }
  }

  const zoomBy = useCallback((factor: number) => {
    const canvas = canvasRef.current
    if (canvas) glideTo(zoomedAt(view.current.k * factor, canvas.clientWidth / 2, canvas.clientHeight / 2))
  }, [glideTo])

  // 滚轮：平常是挪，按着 Ctrl 是缩放（触控板捏合也是它）。要拦住页面自己的滚动，所以得挂成非被动的
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      if (e.ctrlKey || e.metaKey) {
        const r = canvas.getBoundingClientRect()
        const cx = e.clientX - r.left
        const cy = e.clientY - r.top
        if (Math.abs(e.deltaY) >= WHEEL_NOTCH) {
          glideTo(zoomedAt(view.current.k * (e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP), cx, cy), EASE_MS * 0.8)
        } else {
          stopMotion()
          setViewNow(zoomedAt(view.current.k * Math.exp(-e.deltaY * PINCH_RATE), cx, cy))
        }
        return
      }
      stopMotion()
      const v = view.current
      const dx = e.shiftKey ? e.deltaY : e.deltaX
      const dy = e.shiftKey ? 0 : e.deltaY
      setViewNow({ x: v.x - dx, y: v.y - dy, k: v.k })
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [glideTo, setViewNow, stopMotion, resetKey])

  const onPanStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    // 按在结点、按钮上的不算：那是选中、拖结点、点按钮
    if ((e.target as HTMLElement).closest('.dm-node, button, input')) return
    stopMotion()
    const canvas = e.currentTarget
    const start = { px: e.clientX, py: e.clientY, x: view.current.x, y: view.current.y }
    // 最近几次移动，松手时用来算速度
    let trail: { t: number; x: number; y: number }[] = [{ t: performance.now(), x: e.clientX, y: e.clientY }]
    // 抓不住指针（极少见）也照样能拖，只是拖出画布会断
    try { canvas.setPointerCapture(e.pointerId) } catch { /* 不要紧 */ }
    const onMove = (ev: PointerEvent) => {
      setViewNow({ x: start.x + ev.clientX - start.px, y: start.y + ev.clientY - start.py, k: view.current.k })
      const now = performance.now()
      trail = [...trail.filter((p) => now - p.t <= VELOCITY_WINDOW_MS), { t: now, x: ev.clientX, y: ev.clientY }]
    }
    const onUp = (ev: PointerEvent) => {
      try { canvas.releasePointerCapture(ev.pointerId) } catch { /* 没抓住过 */ }
      canvas.removeEventListener('pointermove', onMove)
      canvas.removeEventListener('pointerup', onUp)
      canvas.removeEventListener('pointercancel', onUp)
      // 松手带惯性：按最后一小段的速度接着滑，慢慢停
      const now = performance.now()
      const recent = trail.filter((p) => now - p.t <= VELOCITY_WINDOW_MS)
      const first = recent[0]
      const last = recent[recent.length - 1]
      if (!first || !last || last.t === first.t) return
      let vx = (last.x - first.x) / (last.t - first.t)
      let vy = (last.y - first.y) / (last.t - first.t)
      if (Math.hypot(vx, vy) < MIN_FLING_SPEED) return
      let prev = now
      const slide = (t: number) => {
        const dt = Math.max(0, t - prev)
        prev = t
        const decay = FRICTION_PER_MS ** dt
        vx *= decay
        vy *= decay
        const v = view.current
        setViewNow({ x: v.x + vx * dt, y: v.y + vy * dt, k: v.k })
        motion.current = Math.hypot(vx, vy) > MIN_SPEED ? requestAnimationFrame(slide) : null
      }
      motion.current = requestAnimationFrame(slide)
    }
    canvas.addEventListener('pointermove', onMove)
    canvas.addEventListener('pointerup', onUp)
    canvas.addEventListener('pointercancel', onUp)
  }, [setViewNow, stopMotion])

  const reveal = useCallback((nodeId: string) => {
    const canvas = canvasRef.current
    const el = stageRef.current?.querySelector(`[data-nid="${CSS.escape(nodeId)}"]`)
    if (!canvas || !el) return
    const c = canvas.getBoundingClientRect()
    const r = el.getBoundingClientRect()
    let dx = 0
    let dy = 0
    if (r.left < c.left + REVEAL_MARGIN) dx = c.left + REVEAL_MARGIN - r.left
    else if (r.right > c.right - REVEAL_MARGIN) dx = c.right - REVEAL_MARGIN - r.right
    if (r.top < c.top + REVEAL_MARGIN) dy = c.top + REVEAL_MARGIN - r.top
    else if (r.bottom > c.bottom - REVEAL_MARGIN) dy = c.bottom - REVEAL_MARGIN - r.bottom
    const v = view.current
    if (dx !== 0 || dy !== 0) glideTo({ x: v.x + dx, y: v.y + dy, k: v.k })
  }, [glideTo])

  return { canvasRef, stageRef, zoom, links, yieldLinks, size, zoomBy, fit, reveal, onPanStart }
}
