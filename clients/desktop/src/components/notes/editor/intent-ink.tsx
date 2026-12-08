// ══════════════════════════════════════════════
// 锚点意图画的线，用手画的样子画出来（叠在正文上的一层 SVG，不占位置、不挡鼠标）
//   主人的话（2026-12-09）：「波浪线还是太淡了，而且我要的效果是，不仅仅颜色更深，还要更粗，还要给文本背景带点紫色，
//   最好类似那种手写体的画线方式，并非底部直接波浪线，波浪线也可以有很多种类吧。然后是要有箭头指向锚点」
//   所以：
//   · 句子底下一道手画的线：粗一些、深一些，起伏不匀、略带歪斜，每次画出来都一样（按意图 id 定随机数）；
//   · 线有几种（波浪 / 连圈 / 锯齿 / 双划），每个意图默认按 id 挑一种，右键那个紫色的词能换（存在 intent 的 ink 上）；
//   · 每一段画了线的话，从它的头或尾拉一支手画的箭头，指到那个紫色的锚点词上；
//   · 字的底色带一点紫（CSS 里 .nt-intent-line），鼠标停在词或句子上、或者正在给它画线时，整组一起亮起来。
//   正文里的数据还是原来那样（intentLine 样式 + intent 行内件，见 anchor-intent.ts），这里只是画。
// ══════════════════════════════════════════════

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { drawingIntentId, subscribeDrawing } from './anchor-intent'

export const INK_KINDS = ['wave', 'loop', 'zigzag', 'double'] as const
export type InkKind = (typeof INK_KINDS)[number]

export const INK_NAMES: Readonly<Record<InkKind, string>> = {
  wave: '波浪',
  loop: '连圈',
  zigzag: '锯齿',
  double: '双划',
}

/** 字符串 → 32 位种子 */
function hashOf(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** 每次给同一个种子都出同一串数，线才不会一刷新就抖 */
function randomFrom(seed: number): () => number {
  let a = seed || 1
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** 这个意图用哪种线：存过就用存的，没存按 id 挑 */
export function inkOf(id: string, stored: string | undefined): InkKind {
  if (stored && (INK_KINDS as readonly string[]).includes(stored)) return stored as InkKind
  return INK_KINDS[hashOf(id) % INK_KINDS.length]
}

const r1 = (n: number) => Math.round(n * 10) / 10

interface Box { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number }

// ── 几种线：都画在 [x0, x1] 这一段、基线 y 上 ──

/** 波浪：波长和起伏都不匀，基线微微歪 */
function wavePath(x0: number, x1: number, y: number, rnd: () => number): string {
  const amp = 2.1 + rnd() * 0.6
  const wl = 9 + rnd() * 3
  const tilt = (rnd() - 0.5) * 0.02
  const p1 = rnd() * 6
  const p2 = rnd() * 6
  let theta = rnd() * Math.PI
  const pts: string[] = []
  for (let x = x0; ; x += 1.5) {
    const at = Math.min(x, x1)
    const a = amp * (1 + 0.28 * Math.sin(at / 31 + p1))
    pts.push(`${r1(at)} ${r1(y + a * Math.sin(theta) + tilt * (at - x0))}`)
    if (at >= x1) break
    theta += (2 * Math.PI * 1.5) / (wl * (1 + 0.16 * Math.sin(at / 47 + p2)))
  }
  return `M${pts.join('L')}`
}

/** 连圈：像连着写的一串 e */
function loopPath(x0: number, x1: number, y: number, rnd: () => number): string {
  const adv = 1.25 + rnd() * 0.25
  const rad = 2.8 + rnd() * 0.5
  const p1 = rnd() * 6
  const pts: string[] = []
  const base = y + 1
  for (let th = 0; ; th += 0.22) {
    const r = rad * (1 + 0.18 * Math.sin(th / 5 + p1))
    const x = x0 + adv * th - r * Math.sin(th)
    if (x > x1 && th > Math.PI) break
    pts.push(`${r1(Math.min(x, x1 + 2))} ${r1(base - r * Math.cos(th) + r * 0.2)}`)
    if (th > 4000) break
  }
  return `M${pts.join('L')}`
}

/** 锯齿：尖一点、齿距不匀 */
function zigzagPath(x0: number, x1: number, y: number, rnd: () => number): string {
  const pts: string[] = []
  let x = x0
  let up = rnd() > 0.5
  pts.push(`${r1(x)} ${r1(y)}`)
  while (x < x1) {
    x = Math.min(x1, x + 3.6 + rnd() * 1.8)
    const h = 2.2 + rnd() * 0.9
    pts.push(`${r1(x)} ${r1(y + (up ? -h : h))}`)
    up = !up
  }
  return `M${pts.join('L')}`
}

/** 双划：两道微弯的线，第二道短一点、斜一点 */
function doublePath(x0: number, x1: number, y: number, rnd: () => number): string {
  const stroke = (from: number, to: number, base: number) => {
    const bow = (rnd() - 0.4) * 2.2
    const lift = (rnd() - 0.5) * 1.6
    const cx = (from + to) / 2 + (rnd() - 0.5) * (to - from) * 0.2
    return `M${r1(from)} ${r1(base)}Q${r1(cx)} ${r1(base + bow)} ${r1(to)} ${r1(base + lift)}`
  }
  const len = x1 - x0
  return `${stroke(x0 - 1, x1 + 1, y - 0.6)}${stroke(x0 + len * (0.02 + rnd() * 0.05), x1 - len * rnd() * 0.06, y + 2.6)}`
}

const INK_PATH: Readonly<Record<InkKind, (x0: number, x1: number, y: number, rnd: () => number) => string>> = {
  wave: wavePath,
  loop: loopPath,
  zigzag: zigzagPath,
  double: doublePath,
}

// ── 箭头：顺着下划线出去，拐一个弯，从下面（或上面）进到紫色的词里 ──
//   起点是下划线的头或尾，出去的方向接着下划线；终点在词的正下方（起点在词的上面几行时是正上方），
//   最后一截竖着进去，箭头朝着词。同一行、离得很近的不画（挨着就看得出来，画了反而乱）。

const NEAR_SAME_LINE = 40

function arrowPath(s: { x: number; y: number }, out: 1 | -1, chip: Box, rnd: () => number): { shaft: string; head: string } | null {
  const cx = (chip.left + chip.right) / 2 + (rnd() - 0.5) * Math.min(10, (chip.right - chip.left) * 0.3)
  const fromBelow = s.y >= chip.top - 2
  const e = { x: cx, y: fromBelow ? chip.bottom + 3 : chip.top - 3 }
  const dx = e.x - s.x
  const dy = e.y - s.y
  // 同一行、下划线的头 / 尾离词的边不远：不画
  const gap = s.x < chip.left ? chip.left - s.x : s.x > chip.right ? s.x - chip.right : 0
  if (Math.abs(dy) < 8 && gap < NEAR_SAME_LINE) return null
  const d = Math.max(12, Math.min(40, Math.abs(dy) * 0.5)) * (0.9 + rnd() * 0.25)
  const k = Math.min(60, Math.abs(dx) * 0.5 + 12) * (0.85 + rnd() * 0.3)
  const sameLine = Math.abs(dy) < 8
  const c1 = { x: s.x + out * k, y: s.y + (sameLine ? d : 0) }
  const c2 = { x: e.x + (rnd() - 0.5) * 3, y: e.y + (fromBelow ? d : -d) }
  const tl = Math.hypot(e.x - c2.x, e.y - c2.y) || 1
  const ux = (e.x - c2.x) / tl
  const uy = (e.y - c2.y) / tl
  const wing = (angle: number, len: number) => {
    const cos = Math.cos(angle)
    const sin = Math.sin(angle)
    return { x: e.x - (ux * cos - uy * sin) * len, y: e.y - (uy * cos + ux * sin) * len }
  }
  const w1 = wing(0.48 + rnd() * 0.12, 8 + rnd() * 1.5)
  const w2 = wing(-0.48 - rnd() * 0.12, 8 + rnd() * 1.5)
  return {
    shaft: `M${r1(s.x)} ${r1(s.y)}C${r1(c1.x)} ${r1(c1.y)} ${r1(c2.x)} ${r1(c2.y)} ${r1(e.x)} ${r1(e.y)}`,
    head: `M${r1(w1.x)} ${r1(w1.y)}L${r1(e.x)} ${r1(e.y)}L${r1(w2.x)} ${r1(w2.y)}`,
  }
}

// ── 量：正文里每个意图画了哪几段、紫色的词在哪 ──

interface Stroke { readonly key: string; readonly id: string; readonly d: string; readonly kind: 'line' | 'shaft' | 'head' }

/** 同一行、挨着的几块并成一块 */
function mergeLines(rects: readonly Box[]): Box[] {
  const sorted = [...rects].filter((r) => r.right - r.left > 0.5 && r.bottom - r.top > 0.5)
    .sort((a, b) => (Math.abs(a.top - b.top) < 3 ? a.left - b.left : a.top - b.top))
  const out: Box[] = []
  for (const r of sorted) {
    const last = out[out.length - 1]
    if (last && Math.abs(last.top - r.top) < 3 && r.left - last.right < 8) {
      out[out.length - 1] = { left: last.left, right: Math.max(last.right, r.right), top: Math.min(last.top, r.top), bottom: Math.max(last.bottom, r.bottom) }
    } else out.push(r)
  }
  return out
}

/** 两段画线之间只隔着空白（或什么都没有）= 同一段话 */
function joined(prev: HTMLElement, next: HTMLElement): boolean {
  if (prev.closest('.bn-block-content') !== next.closest('.bn-block-content')) return false
  const range = document.createRange()
  try {
    range.setStartAfter(prev)
    range.setEndBefore(next)
    return range.toString().trim() === ''
  } catch {
    return false
  } finally {
    range.detach()
  }
}

function measure(root: HTMLElement, origin: DOMRect): Stroke[] {
  const spans = [...root.querySelectorAll<HTMLElement>('.nt-intent-line[data-value]')]
  if (spans.length === 0) return []
  const chips = new Map<string, HTMLElement>()
  for (const el of root.querySelectorAll<HTMLElement>('.nt-anchor-intent[data-intent-id]')) {
    chips.set(el.dataset.intentId ?? '', el)
  }
  const rel = (r: DOMRect | Box): Box => ({ left: r.left - origin.left, right: r.right - origin.left, top: r.top - origin.top, bottom: r.bottom - origin.top })

  // 按意图分组，再切成一段一段的话
  const passages = new Map<string, HTMLElement[][]>()
  const lastOf = new Map<string, HTMLElement>()
  for (const el of spans) {
    const id = el.dataset.value ?? ''
    if (!id) continue
    const list = passages.get(id) ?? []
    const prev = lastOf.get(id)
    if (prev && joined(prev, el)) list[list.length - 1].push(el)
    else list.push([el])
    passages.set(id, list)
    lastOf.set(id, el)
  }

  const out: Stroke[] = []
  for (const [id, groups] of passages) {
    const chip = chips.get(id)
    const ink = inkOf(id, chip?.dataset.ink)
    // 紫色的词被折成两行时，取离这段话近的那一截
    const chipBoxes = chip ? [...chip.getClientRects()].map(rel) : []
    groups.forEach((group, gi) => {
      const lines = mergeLines(group.flatMap((el) => [...el.getClientRects()].map(rel)))
      if (lines.length === 0) return
      lines.forEach((line, li) => {
        const rnd = randomFrom(hashOf(`${id}:${gi}:${li}`))
        out.push({ key: `${id}:${gi}:${li}`, id, kind: 'line', d: INK_PATH[ink](line.left - 1, line.right + 1, line.bottom + 1.5, rnd) })
      })
      if (!chip || chipBoxes.length === 0) return
      // 紫色的词在这段话前面：箭头从这段话的开头往回出发；在后面：从结尾往后出发
      const chipFirst = (chip.compareDocumentPosition(group[0]) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0
      const first = lines[0]
      const last = lines[lines.length - 1]
      const start = chipFirst ? { x: first.left - 1, y: first.bottom + 1.5 } : { x: last.right + 1, y: last.bottom + 1.5 }
      const chipBox = chipFirst ? chipBoxes[chipBoxes.length - 1] : chipBoxes[0]
      const arrow = arrowPath(start, chipFirst ? -1 : 1, chipBox, randomFrom(hashOf(`${id}:${gi}:arrow`)))
      if (!arrow) return
      out.push({ key: `${id}:${gi}:shaft`, id, kind: 'shaft', d: arrow.shaft })
      out.push({ key: `${id}:${gi}:head`, id, kind: 'head', d: arrow.head })
    })
  }
  return out
}

const sameStrokes = (a: readonly Stroke[], b: readonly Stroke[]) =>
  a.length === b.length && a.every((s, i) => s.key === b[i].key && s.d === b[i].d)

/** 放在编辑器外面那一层 div 的第一个孩子：自己高度为 0，只当坐标原点 */
export function IntentInk() {
  const anchorRef = useRef<HTMLDivElement>(null)
  const [strokes, setStrokes] = useState<readonly Stroke[]>([])
  const [hot, setHot] = useState('')
  const drawing = useSyncExternalStore(subscribeDrawing, drawingIntentId)

  useLayoutEffect(() => {
    const anchor = anchorRef.current
    const root = anchor?.parentElement
    if (!anchor || !root) return
    let frame = 0
    const run = () => {
      frame = 0
      const next = measure(root, anchor.getBoundingClientRect())
      setStrokes((cur) => (sameStrokes(cur, next) ? cur : next))
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(run) }
    run()
    const mo = new MutationObserver(schedule)
    mo.observe(root, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['data-value', 'data-intent-id', 'data-ink', 'class'] })
    const ro = new ResizeObserver(schedule)
    ro.observe(root)
    window.addEventListener('resize', schedule)
    document.fonts?.addEventListener?.('loadingdone', schedule)
    return () => {
      if (frame) cancelAnimationFrame(frame)
      mo.disconnect()
      ro.disconnect()
      window.removeEventListener('resize', schedule)
      document.fonts?.removeEventListener?.('loadingdone', schedule)
    }
  }, [])

  // 鼠标停在紫色的词或它画的句子上：这一组亮起来
  useEffect(() => {
    const root = anchorRef.current?.parentElement
    if (!root) return
    const onOver = (e: MouseEvent) => {
      const t = e.target instanceof Element ? e.target : null
      const id = t?.closest<HTMLElement>('.nt-anchor-intent[data-intent-id]')?.dataset.intentId
        ?? t?.closest<HTMLElement>('.nt-intent-line[data-value]')?.dataset.value
        ?? ''
      setHot(id)
    }
    const onLeave = () => setHot('')
    root.addEventListener('mouseover', onOver)
    root.addEventListener('mouseleave', onLeave)
    return () => {
      root.removeEventListener('mouseover', onOver)
      root.removeEventListener('mouseleave', onLeave)
    }
  }, [])

  const lit = new Set([hot, drawing].filter(Boolean))
  return (
    <div ref={anchorRef} className="nt-ink-origin" aria-hidden>
      {lit.size > 0 && (
        <style>{[...lit].map((id) => `.nt-intent-line[data-value="${CSS.escape(id)}"] { background: rgba(150, 115, 235, 0.3); }`).join('\n')}</style>
      )}
      {strokes.length > 0 && (
        <svg className="nt-ink-layer">
          {strokes.map((s) => (
            <path key={s.key} d={s.d} className={`nt-ink-${s.kind}`} data-lit={lit.has(s.id) ? '1' : undefined} />
          ))}
        </svg>
      )}
    </div>
  )
}
