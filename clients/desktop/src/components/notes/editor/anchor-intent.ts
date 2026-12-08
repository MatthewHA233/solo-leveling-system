// ══════════════════════════════════════════════
// 锚点意图（指向一个锚点的那一种）：原文里没有这个词、连近义的词也没有时，用它把一段话挂到锚点上。
//   主人定的呈现（2026-12-09，写在「锚点意图」这个锚点里）：
//   「可以选择在任意地方插入锚点意图，这个锚点意图会显示为一个紫色文本的锚点词，然后我们可以点击锚点意图后
//     进入画线模式，波浪线画一些句子，就会点亮一些句子，指向到锚点词」
//   正文里是两样东西，带着同一个 id：
//   · intent 行内件，多一个 anchorId：显示成紫色的锚点词（界面在 intent-chip.tsx）
//   · intentLine 文字样式，值 = 那个 intent 的 id：它画上波浪线的句子
//   画线模式：点一下紫色的词进去；这时在正文里选中一段字就画上波浪线，选中已经画过的就擦掉；再点那个词或按 Esc 出来。
//   后端存正文时把带 anchorId 的 intent 当成对那个锚点的一处引用（notes_index.rs push_atoms），波浪线只在前端认。
//   和批注用的那套（thought-marks.ts）是分开的：批注有自己的话、会成想法卡片；这种没有话，只是把句子指到锚点上。
// ══════════════════════════════════════════════

import { createStyleSpecFromTipTapMark } from '@blocknote/core'
import { Mark } from '@tiptap/core'
import { TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

export const INTENT_LINE_STYLE = 'intentLine'
const INTENT_NODE = 'intent'
/** 刚插进来、还没选锚点的意图，anchorId 先记成这个（空串留给批注的那一种） */
export const PICK_LATER = 'pick'

const intentLineMark = Mark.create({
  name: INTENT_LINE_STYLE,
  inclusive: false,
  addAttributes() {
    return {
      // 属性名必须叫 stringValue：BlockNote 把样式的值存在这个名字下
      stringValue: {
        default: undefined,
        keepOnSplit: true,
        parseHTML: (el: HTMLElement) => el.getAttribute('data-value'),
        renderHTML: (attrs: { stringValue?: string }) => (attrs.stringValue !== undefined ? { 'data-value': attrs.stringValue } : {}),
      },
    }
  },
  parseHTML() {
    return [{ tag: `span[data-style-type="${INTENT_LINE_STYLE}"]` }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', { ...HTMLAttributes, 'data-style-type': INTENT_LINE_STYLE, class: 'nt-intent-line' }, 0]
  },
})

export const intentLineStyleSpec = createStyleSpecFromTipTapMark(intentLineMark, 'string')

// ── 画线模式：同一时刻最多一个意图在画 ──

interface Drawing {
  readonly view: EditorView
  readonly id: string
  readonly stop: () => void
}
let drawing: Drawing | null = null
const listeners = new Set<() => void>()
const emit = () => { for (const l of listeners) l() }

export function subscribeDrawing(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** 现在在给哪个意图画线（没有是空串） */
export function drawingIntentId(): string {
  return drawing?.id ?? ''
}

/** 选中的这一段是不是已经整段画着这个意图的线 */
function fullyLined(view: EditorView, id: string, from: number, to: number): boolean {
  const type = view.state.schema.marks[INTENT_LINE_STYLE]
  if (!type) return false
  let all = true
  let any = false
  view.state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return
    any = true
    if (!node.marks.some((m) => m.type === type && m.attrs.stringValue === id)) all = false
  })
  return any && all
}

/** 松开鼠标时：选中了一段字就画上（已经画着的就擦掉），然后把选区收起来 */
function applyLine(view: EditorView, id: string): void {
  const { state } = view
  const type = state.schema.marks[INTENT_LINE_STYLE]
  const { from, to, empty } = state.selection
  if (!type || empty) return
  const tr = fullyLined(view, id, from, to)
    ? state.tr.removeMark(from, to, type)
    : state.tr.removeMark(from, to, type).addMark(from, to, type.create({ stringValue: id }))
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, to)))
}

export function stopDrawing(): void {
  const cur = drawing
  if (!cur) return
  drawing = null
  cur.stop()
  emit()
}

export function startDrawing(view: EditorView, id: string): void {
  stopDrawing()
  const onUp = () => window.setTimeout(() => { if (drawing?.id === id) applyLine(view, id) }, 0)
  const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') stopDrawing() }
  view.dom.addEventListener('mouseup', onUp)
  window.addEventListener('keydown', onKey, true)
  view.dom.classList.add('nt-drawing')
  drawing = {
    view,
    id,
    stop: () => {
      view.dom.removeEventListener('mouseup', onUp)
      window.removeEventListener('keydown', onKey, true)
      view.dom.classList.remove('nt-drawing')
    },
  }
  emit()
}

export function toggleDrawing(view: EditorView, id: string): void {
  if (drawing?.id === id) stopDrawing()
  else startDrawing(view, id)
}

/**
 * 在光标处插一个指向某个锚点的意图，并直接进画线模式。anchorId 给 'pick' = 先放一个还没选锚点的（点它去选）。
 * 这里放不了字（比如选中的是图片）返回 null。
 */
export function insertAnchorIntent(view: EditorView, anchorId: string): string | null {
  const { state } = view
  const node = state.schema.nodes[INTENT_NODE]
  if (!node) return null
  const { to } = state.selection
  if (!state.doc.resolve(to).parent.inlineContent) return null
  const id = crypto.randomUUID()
  const tr = state.tr.insert(to, node.create({ id, anchorId }))
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, to + 1)).scrollIntoView())
  view.focus()
  if (anchorId && anchorId !== PICK_LATER) startDrawing(view, id)
  return id
}

function intentPos(view: EditorView, id: string): number {
  let at = -1
  view.state.doc.descendants((n, pos) => {
    if (at >= 0) return false
    if (n.type.name === INTENT_NODE && n.attrs.id === id) at = pos
    return true
  })
  return at
}

/** 给一个意图定 / 换它指向的锚点（换了锚点，挑过的那一句是旧锚点的，一起清掉） */
export function setIntentAnchor(view: EditorView, id: string, anchorId: string): void {
  const at = intentPos(view, id)
  if (at < 0) return
  const node = view.state.doc.nodeAt(at)
  if (!node) return
  const sentenceId = node.attrs.anchorId === anchorId ? node.attrs.sentenceId : ''
  view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { ...node.attrs, anchorId, sentenceId }))
}

/** 给一个意图挑一句它指向的锚点句（'' = 不挂句子）。后端把它记成点到那一句的引用（notes_index.rs push_atoms） */
export function setIntentSentence(view: EditorView, id: string, sentenceId: string): void {
  const at = intentPos(view, id)
  if (at < 0) return
  const node = view.state.doc.nodeAt(at)
  if (!node) return
  view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { ...node.attrs, sentenceId }))
}

/** 换这个意图画线用的笔法（波浪 / 连圈 / 锯齿 / 双划，见 intent-ink.tsx） */
export function setIntentInk(view: EditorView, id: string, ink: string): void {
  const at = intentPos(view, id)
  if (at < 0) return
  const node = view.state.doc.nodeAt(at)
  if (!node) return
  view.dispatch(view.state.tr.setNodeMarkup(at, undefined, { ...node.attrs, ink }))
}

/** 删掉一个意图：那个词，连同它画的所有波浪线 */
export function removeAnchorIntent(view: EditorView, id: string): void {
  if (drawing?.id === id) stopDrawing()
  const { state } = view
  const type = state.schema.marks[INTENT_LINE_STYLE]
  let tr = state.tr
  if (type) {
    state.doc.descendants((n, pos) => {
      if (n.isText && n.marks.some((m) => m.type === type && m.attrs.stringValue === id)) {
        tr = tr.removeMark(pos, pos + n.nodeSize, type)
      }
    })
  }
  const at = intentPos(view, id)
  if (at >= 0) tr = tr.delete(tr.mapping.map(at), tr.mapping.map(at + 1))
  view.dispatch(tr)
}

/** 这个意图画了几段 */
export function linedCount(view: EditorView, id: string): number {
  const type = view.state.schema.marks[INTENT_LINE_STYLE]
  if (!type) return 0
  let n = 0
  let prevEnd = -1
  view.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.marks.some((m) => m.type === type && m.attrs.stringValue === id)) return
    if (pos !== prevEnd) n += 1
    prevEnd = pos + node.nodeSize
  })
  return n
}

/** 这个意图画了线的原文，按先后接起来（不同块之间隔一个空格） */
export function linedText(view: EditorView, id: string): string {
  const type = view.state.schema.marks[INTENT_LINE_STYLE]
  if (!type) return ''
  let out = ''
  let prevEnd = -1
  view.state.doc.descendants((node, pos) => {
    if (!node.isText || !node.text || !node.marks.some((m) => m.type === type && m.attrs.stringValue === id)) return
    if (out && pos !== prevEnd) out += ' '
    out += node.text
    prevEnd = pos + node.nodeSize
  })
  return out.trim()
}

/**
 * 顶部栏那颗键、斜杠菜单用：在光标处放下一个锚点意图，并马上弹出「这段话说的是哪个锚点」让主人挑。
 * 挑完直接进画线模式（由那个词自己接手，见 intent-chip.tsx 的 AnchorIntentChip）。
 */
export function insertAnchorIntentAndPick(view: EditorView): string | null {
  const id = insertAnchorIntent(view, PICK_LATER)
  if (!id) return null
  // 等那个词画出来再点它（它点一下就是去挑锚点）
  window.setTimeout(() => {
    view.dom.querySelector<HTMLElement>(`.nt-anchor-intent[data-intent-id="${id}"]`)?.click()
  }, 60)
  return id
}
