// 锚点回溯里一天的「生长图」：这一天动过的那一小块树，按当天的先后一步步长出来。
//   树 = 领域 → … → 锚点 → 问题 → 更细的问题 / 锚点句。画的是「那时候的树」（主人：「最好有当时那个时期的树状图的样子」）：
//   这一天动过的那几个领域里，到这一天为止已经有的锚点、问题、句子都在（句子的字是那时候那一版的），颜色暗一档；
//   这一天新提的问题、新写的句子是绿的，一步步长上去；这一天改到新一版的句子，改的那一步起变成橙的。后来才有的东西不画。
//   还原不了的两处：块挂在哪个问题底下只知道现在的（以前挪过的按现在的画）；后来删掉的锚点不在。
//   一步 = 当天的一件事（问 / 写 / 改到第几版）。结点还没轮到就不在图上，轮到了才出现，所以看到的是树真的在长。
//   主人定的看法（2026-12-09）：「动画形式是鼠标滚轮的那种，底部是时间戳」「底部可以类似字幕」
//   「对于更新的地方，要滚动到居中，而且这个滚动过程有动画」，不要另外再列一张分散的明细。
//   所以：鼠标在图上滚轮 = 往前 / 往后走一步；走到这一天的头或尾再接着滚，就连到前一天的最后一步 / 后一天的第一步
//   （主人：「最开始和结束的时候，滚动可以连上前一天和后一天」；要比平常多滚一点才跳，免得一带就过去）；每走一步镜头滑到正轮到的那一格、让它居中；
//   图底下一行字幕说这一步是什么，再下面是一步一格的时间条。
//   镜头是自己一帧帧算的位移（transform），不靠 CSS 过渡：系统关了动画时照样会滑。
//   手机里（TOUCH_NOTES）没有滚轮：手指在图上往左 / 往上划 = 往后走（划得越长走得越多），往右 / 往下 = 往回走；
//   到头了再多划一截，连到前一天 / 后一天。时间条可以按住左右拖；底下多两颗键「上一步」「下一步」。

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { ChevronLeft, ChevronRight, CircleHelp, Pause, Play, RotateCcw } from 'lucide-react'
import type { AnchorEvent } from '../../lib/notes-api'
import { fetchOutline, type OutlineNode } from './anchor-outline'
import { ancestorsOf, pageTitle, type PageIndex } from './note-model'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR } from './note-visuals'
import { openNotePage } from './notes-store'
import { TOUCH_NOTES } from './touch-notes'

const STEP_MS = 900
/** 镜头滑到位用多久 */
const GLIDE_MS = 420
/** 滚轮攒够这么多才走一步（触控板一下会来很多小的） */
const WHEEL_STEP = 60
/** 两步之间至少隔这么久 */
const WHEEL_GAP_MS = 110
/** 到头以后要再攒这么多才跳到另一天 */
const WHEEL_LEAVE = 160
/** 刚走完一步、刚进这一天的这段时间里不跳 */
const LEAVE_QUIET_MS = 320
/** 手机：手指划这么远走一步 */
const SWIPE_STEP_PX = 48
/** 手机：手指挪出这么远才算在划（没挪出去是点了一下） */
const SWIPE_SLOP_PX = 10
/** 手机：到头以后再多划这么多步，松手就连到另一天 */
const SWIPE_LEAVE_STEPS = 2

interface Revision {
  readonly step: number
  readonly text: string
  readonly version: number
}

interface GNode {
  readonly key: string
  readonly kind: 'anchor' | 'topic' | 'sentence'
  readonly anchorId: string
  readonly blockId: string
  text: string
  category: string
  /** 这一天才有的（亮）；否则是本来就在的路标（暗） */
  fresh: boolean
  /** 第几步开始出现在图上 */
  appear: number
  gone: boolean
  revisions: Revision[]
  /** 这一天里哪几步写的就是它自己（那一步它亮、镜头对着它）。
   *  不能拿「第几步出现」当数：先写了句子、后来才在它上面补一个问题时，问题会跟着句子提前出现，轮到它自己那一步就没东西亮了 */
  hits: number[]
  kids: GNode[]
}

function pathTo(nodes: readonly OutlineNode[], id: string): OutlineNode[] | null {
  for (const n of nodes) {
    if (n.id === id) return [n]
    const inner = pathTo(n.kids, id)
    if (inner) return [n, ...inner]
  }
  return null
}

/** 早就在的：一开始就画着 */
const ALREADY = -1

function rootOf(id: string, index: PageIndex): string {
  return ancestorsOf(id, index.byId).find((p) => p.kind === 'anchor')?.id ?? id
}

/**
 * 拼出那时候的树。earlier = 这一天之前的事（从早到晚），events = 这一天的事（从早到晚），dayEnd = 这一天的最后一刻。
 * 只画这一天动过的那几个领域。
 */
function buildTree(
  events: readonly AnchorEvent[], earlier: readonly AnchorEvent[], dayEnd: string,
  index: PageIndex, outlines: ReadonlyMap<string, readonly OutlineNode[]>,
): GNode[] {
  const roots: GNode[] = []
  const ensure = (list: GNode[], key: string, make: () => GNode, step: number): GNode => {
    let node = list.find((n) => n.key === key)
    if (!node) {
      node = make()
      list.push(node)
    }
    node.appear = Math.min(node.appear, step)
    return node
  }
  const anchorLevel = (anchorId: string, fallbackTitle: string, step: number): GNode[] => {
    const page = index.byId.get(anchorId)
    const chain = page ? [...ancestorsOf(anchorId, index.byId).filter((p) => p.kind === 'anchor'), page] : []
    const anchors = chain.length > 0 ? chain.map((p) => ({ id: p.id, title: pageTitle(p) })) : [{ id: anchorId, title: pageTitle({ title: fallbackTitle }) }]
    let level = roots
    for (const a of anchors) {
      level = ensure(level, `a:${a.id}`, () => ({
        key: `a:${a.id}`, kind: 'anchor', anchorId: a.id, blockId: '', text: a.title, category: '',
        fresh: false, appear: Number.MAX_SAFE_INTEGER, gone: false, revisions: [], hits: [], kids: [],
      }), step).kids
    }
    return level
  }
  const place = (e: AnchorEvent, step: number) => {
    let level = anchorLevel(e.anchorId, e.anchorTitle, step)
    const path = pathTo(outlines.get(e.anchorId) ?? [], e.blockId)
    for (const p of (path ?? []).slice(0, -1)) {
      level = ensure(level, `b:${p.id}`, () => ({
        key: `b:${p.id}`, kind: p.kind === 'topic' ? 'topic' : 'sentence', anchorId: e.anchorId, blockId: p.id, text: p.text, category: p.category,
        fresh: false, appear: Number.MAX_SAFE_INTEGER, gone: false, revisions: [], hits: [], kids: [],
      }), step).kids
    }
    const self = ensure(level, `b:${e.blockId}`, () => ({
      key: `b:${e.blockId}`, kind: e.kind === 'topic' ? 'topic' : 'sentence', anchorId: e.anchorId, blockId: e.blockId, text: e.text, category: e.category,
      fresh: false, appear: Number.MAX_SAFE_INTEGER, gone: e.gone || path == null, revisions: [], hits: [], kids: [],
    }), step)
    if (step !== ALREADY) self.hits.push(step)
    if (step === ALREADY) {
      // 之前的事：只留下到那时为止最后的字
      self.text = e.text
      self.category = e.category || self.category
    } else if (e.kind === 'version') {
      self.revisions.push({ step, text: e.text, version: e.version })
    } else {
      self.fresh = true
      self.text = e.text
      self.category = e.category || self.category
    }
  }

  const touched = new Set(events.map((e) => rootOf(e.anchorId, index)))
  // 1. 那时候已经建好的锚点（这一天之前建的）
  for (const page of index.byId.values()) {
    if (page.kind !== 'anchor' || page.createdAt.slice(0, 10) >= dayEnd.slice(0, 10)) continue
    if (touched.has(rootOf(page.id, index))) anchorLevel(page.id, page.title, ALREADY)
  }
  // 2. 之前提的问题、写的句子
  for (const e of earlier) {
    if (touched.has(rootOf(e.anchorId, index))) place(e, ALREADY)
  }
  // 3. 这一天的
  events.forEach((e, step) => place(e, step))
  return roots
}

function Branch({ node, cur, onOpen }: { readonly node: GNode; readonly cur: number; readonly onOpen: (n: GNode) => void }) {
  if (node.appear > cur) return null
  const shownKids = node.kids.filter((k) => k.appear <= cur)
  const revision = [...node.revisions].reverse().find((r) => r.step <= cur)
  const justNow = node.hits.includes(cur)
  const category = asSentenceCategory(node.category)
  return (
    <div className="sm-branch">
      <button
        type="button"
        className="sm-card tl-node"
        data-kind={node.kind === 'anchor' ? 'anchor' : node.kind}
        data-kids={shownKids.length > 0 ? '1' : undefined}
        data-day={revision ? 'revised' : node.fresh ? 'added' : 'old'}
        data-now={justNow ? '1' : undefined}
        data-gone={node.gone ? '1' : undefined}
        style={node.kind === 'sentence' ? { ['--cat' as string]: SENTENCE_CATEGORY_COLOR[category] } : undefined}
        onClick={() => onOpen(node)}
      >
        {node.kind === 'topic' && <CircleHelp size={13} className="sm-card-mark" />}
        {node.kind === 'sentence' && <span className="mc-dot tl-node-dot" />}
        <span className="sm-card-text">{revision ? revision.text : node.text}</span>
        {revision && <span className="tl-node-ver">第 {revision.version} 版</span>}
      </button>
      {shownKids.length > 0 && (
        <div className="sm-kids">
          {shownKids.map((k) => <Branch key={k.key} node={k} cur={cur} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  )
}

export default function DayGrowth(props: {
  /** 哪一天（2026-12-09） */
  readonly day: string
  /** 这一天的事，最近的在前 */
  readonly events: readonly AnchorEvent[]
  /** 这一天之前所有的事，最近的在前：用来摆出那时候已经有的树 */
  readonly earlier: readonly AnchorEvent[]
  readonly index: PageIndex
  /** 进来时停在这一天的第一步还是最后一步 */
  readonly enter: 'first' | 'last'
  /** 滚过了这一天的头（-1）或尾（1）；返回有没有那一天可去 */
  readonly onLeave: (dir: 1 | -1) => boolean
}) {
  const { enter, onLeave } = props
  const { day, events, earlier, index } = props
  const ordered = useMemo(() => [...events].reverse(), [events])
  const before = useMemo(() => {
    const touched = new Set(events.map((e) => rootOf(e.anchorId, index)))
    return [...earlier].reverse().filter((e) => touched.has(rootOf(e.anchorId, index)))
  }, [earlier, events, index])
  const last = ordered.length - 1
  const [outlines, setOutlines] = useState<ReadonlyMap<string, readonly OutlineNode[]> | null>(null)
  const [cur, setCur] = useState(enter === 'first' ? 0 : last)
  const [playing, setPlaying] = useState(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const rootsRef = useRef<HTMLDivElement | null>(null)
  const camera = useRef({ x: 0, y: 0, raf: 0, placed: false })
  const live = useRef({ cur, last })
  // 图的大小变了（窗口、分栏）就重新对一次正中
  const [stageSize, setStageSize] = useState('')
  live.current = { cur, last }

  const anchorKey = useMemo(() => [...new Set([...ordered, ...before].map((e) => e.anchorId))].sort().join('|'), [ordered, before])
  useEffect(() => {
    let alive = true
    const ids = anchorKey ? anchorKey.split('|') : []
    Promise.all(ids.map(async (id) => [id, await fetchOutline(id).catch(() => [])] as const))
      .then((pairs) => { if (alive) setOutlines(new Map(pairs)) })
    return () => { alive = false }
  }, [anchorKey])

  const tree = useMemo(() => (outlines ? buildTree(ordered, before, `${day} 23:59:59`, index, outlines) : []), [ordered, before, day, index, outlines])

  useEffect(() => {
    if (!playing) return
    if (cur >= last) { setPlaying(false); return }
    const timer = window.setTimeout(() => setCur((c) => Math.min(last, c + 1)), STEP_MS)
    return () => window.clearTimeout(timer)
  }, [playing, cur, last])

  // 这一天又多了一件事：停在最新的那一步
  const seenLast = useRef(last)
  useEffect(() => {
    if (seenLast.current === last) return
    seenLast.current = last
    if (!playing) setCur(last)
  }, [last]) // eslint-disable-line react-hooks/exhaustive-deps
  const leave = useRef(onLeave)
  leave.current = onLeave

  // 滚轮 = 走一步。走到头了不拦，让整页接着滚
  const ready = outlines != null
  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    let acc = 0
    let lastAt = performance.now()
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return
      const dir = e.deltaY > 0 ? 1 : -1
      const { cur: at, last: end } = live.current
      e.preventDefault()
      acc = Math.sign(acc) === dir ? acc + e.deltaY : e.deltaY
      const now = performance.now()
      if ((dir > 0 && at >= end) || (dir < 0 && at <= 0)) {
        // 到头了：再多滚一点，连到另一天
        if (Math.abs(acc) >= WHEEL_LEAVE && now - lastAt > LEAVE_QUIET_MS) {
          acc = 0
          lastAt = now
          leave.current(dir > 0 ? 1 : -1)
        }
        return
      }
      if (Math.abs(acc) < WHEEL_STEP || now - lastAt < WHEEL_GAP_MS) return
      acc = 0
      lastAt = now
      setPlaying(false)
      setCur((c) => Math.max(0, Math.min(end, c + dir)))
    }
    stage.addEventListener('wheel', onWheel, { passive: false })
    return () => stage.removeEventListener('wheel', onWheel)
  }, [ready])

  // 手机：手指划 = 走（见文件头）。按的是图上的结点也照样能划；没挪就松手是点了那个结点
  useEffect(() => {
    const stage = stageRef.current
    if (!stage || !TOUCH_NOTES) return
    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || !e.isPrimary) return
      const sx = e.clientX
      const sy = e.clientY
      const from = live.current.cur
      let axis: 'x' | 'y' | null = null
      let overshoot = 0
      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return
        const dx = ev.clientX - sx
        const dy = ev.clientY - sy
        if (!axis) {
          if (Math.hypot(dx, dy) < SWIPE_SLOP_PX) return
          axis = Math.abs(dx) >= Math.abs(dy) ? 'x' : 'y'
        }
        // 往左、往上划是往后走
        const steps = Math.trunc(-(axis === 'x' ? dx : dy) / SWIPE_STEP_PX)
        const end = live.current.last
        const want = from + steps
        const next = Math.max(0, Math.min(end, want))
        overshoot = want - next
        setPlaying(false)
        setCur(next)
      }
      const onUp = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        if (!axis) return
        // 划过了：这一下不再算点了结点
        const eat = (ce: MouseEvent) => { ce.stopPropagation(); ce.preventDefault() }
        window.addEventListener('click', eat, true)
        window.setTimeout(() => window.removeEventListener('click', eat, true), 350)
        if (ev.type === 'pointerup' && Math.abs(overshoot) >= SWIPE_LEAVE_STEPS) leave.current(overshoot > 0 ? 1 : -1)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    }
    stage.addEventListener('pointerdown', onDown)
    return () => stage.removeEventListener('pointerdown', onDown)
  }, [ready])

  useEffect(() => {
    const stage = stageRef.current
    if (!stage) return
    const watch = new ResizeObserver(() => setStageSize(`${stage.clientWidth}x${stage.clientHeight}`))
    watch.observe(stage)
    return () => watch.disconnect()
  }, [ready])

  // 每走一步：镜头滑到正轮到的那一格，让它在图的正中
  useLayoutEffect(() => {
    const stage = stageRef.current
    const roots = rootsRef.current
    if (!stage || !roots) return
    const cam = camera.current
    // 一步里可能连着冒出好几格（新锚点 + 它底下的问题）：对准最里面的那一格，也就是这一步真正写的
    const lit = roots.querySelectorAll<HTMLElement>('.tl-node[data-now="1"]')
    const node = lit[lit.length - 1]
    if (!node) return
    const stageRect = stage.getBoundingClientRect()
    const rect = node.getBoundingClientRect()
    // 结点现在离正中差多少，镜头就再挪多少。
    //   手机屏幕窄，放正中只看得到它左边一列：改成靠右放（右边留一点），左边多露出几层上级
    const focusX = TOUCH_NOTES
      ? Math.max(stageRect.left + stageRect.width / 2, stageRect.right - 16 - rect.width / 2)
      : stageRect.left + stageRect.width / 2
    const toX = cam.x + focusX - (rect.left + rect.width / 2)
    const toY = cam.y + (stageRect.top + stageRect.height / 2) - (rect.top + rect.height / 2)
    const put = (x: number, y: number) => {
      cam.x = x
      cam.y = y
      roots.style.transform = `translate3d(${x}px, ${y}px, 0)`
    }
    cancelAnimationFrame(cam.raf)
    if (!cam.placed) { cam.placed = true; put(toX, toY); return }
    const fromX = cam.x
    const fromY = cam.y
    const t0 = performance.now()
    const tick = (now: number) => {
      const t = Math.max(0, Math.min(1, (now - t0) / GLIDE_MS))
      const k = 1 - (1 - t) ** 3
      put(fromX + (toX - fromX) * k, fromY + (toY - fromY) * k)
      if (t < 1) cam.raf = requestAnimationFrame(tick)
    }
    cam.raf = requestAnimationFrame(tick)
  }, [cur, tree, stageSize])
  useEffect(() => () => cancelAnimationFrame(camera.current.raf), [])

  /** 手机：按住时间条左右拖，拖到哪一格看哪一步 */
  const scrub = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!TOUCH_NOTES || e.pointerType !== 'touch') return
    const bar = e.currentTarget
    const seek = (x: number) => {
      const r = bar.getBoundingClientRect()
      const i = Math.floor(((x - r.left) / Math.max(1, r.width)) * (last + 1))
      setPlaying(false)
      setCur(Math.max(0, Math.min(last, i)))
    }
    seek(e.clientX)
    const onMove = (ev: PointerEvent) => { if (ev.pointerId === e.pointerId) seek(ev.clientX) }
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== e.pointerId) return
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }
  /** 手机：上一步 / 下一步的键。到头了再按，连到前一天 / 后一天 */
  const stepBy = (dir: 1 | -1) => {
    setPlaying(false)
    if ((dir > 0 && cur >= last) || (dir < 0 && cur <= 0)) { leave.current(dir); return }
    setCur((c) => Math.max(0, Math.min(last, c + dir)))
  }

  if (!outlines) return <div className="tl-grow-loading">正在还原那时候的树…</div>
  const now = ordered[Math.min(cur, last)]
  const replay = () => { setCur(0); setPlaying(true) }
  const what = now ? (now.kind === 'topic' ? '问' : now.kind === 'version' ? `改到第 ${now.version} 版` : '写') : ''
  return (
    <div className="tl-grow">
      <div className="tl-stage" ref={stageRef}>
        <div className="tl-grow-roots" ref={rootsRef}>
          {tree.map((n) => (
            <Branch key={n.key} node={n} cur={cur}
              onOpen={(node) => openNotePage(node.anchorId, node.kind === 'anchor' || node.gone ? undefined : node.blockId)} />
          ))}
        </div>
      </div>
      {/* 字幕：这一步是什么 */}
      {now && (
        <button key={cur} type="button" className="tl-caption" data-kind={now.kind}
          onClick={() => openNotePage(now.anchorId, now.gone ? undefined : now.blockId)}>
          <span className="tl-caption-what">{what}</span>
          <span className="tl-caption-text">{now.text}</span>
          <span className="tl-caption-anchor">{pageTitle({ title: now.anchorTitle })}</span>
        </button>
      )}
      <div className="tl-grow-bar">
        <button type="button" className="ti-key tl-grow-key" aria-label={playing ? '停' : cur >= last ? '重放' : '接着放'}
          data-tip={playing ? '停在这一步' : cur >= last ? '从头放一遍这一天' : '接着放'}
          onClick={() => { if (playing) setPlaying(false); else if (cur >= last) replay(); else setPlaying(true) }}>
          {playing ? <Pause size={13} /> : cur >= last ? <RotateCcw size={13} /> : <Play size={13} />}
        </button>
        <span className="tl-grow-clock">{now ? now.at.slice(11, 16) : ''}</span>
        {/* 一步一格：点哪一格就看那一步时树长成什么样 */}
        <div className="tl-steps" role="slider" aria-valuemin={1} aria-valuemax={last + 1} aria-valuenow={cur + 1} aria-label="这一天的第几步"
          onPointerDown={TOUCH_NOTES ? scrub : undefined}>
          {ordered.map((e, i) => (
            <button key={i} type="button" className="tl-step" data-done={i <= cur ? '1' : undefined} data-now={i === cur ? '1' : undefined}
              data-kind={e.kind} data-tip={e.at.slice(11, 16)} aria-label={`第 ${i + 1} 步`} onClick={() => { setPlaying(false); setCur(i) }} />
          ))}
        </div>
        <span className="tl-grow-count">{Math.min(cur, last) + 1} / {last + 1}</span>
        {TOUCH_NOTES && (
          <>
            <button type="button" className="ti-key tl-grow-key" aria-label="上一步" data-tip={cur <= 0 ? '到前一天' : '上一步'}
              onClick={() => stepBy(-1)}><ChevronLeft size={16} /></button>
            <button type="button" className="ti-key tl-grow-key" aria-label="下一步" data-tip={cur >= last ? '到后一天' : '下一步'}
              onClick={() => stepBy(1)}><ChevronRight size={16} /></button>
          </>
        )}
      </div>
    </div>
  )
}
