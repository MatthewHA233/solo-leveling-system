// ══════════════════════════════════════════════
// 锚点意图（批注 / 想法卡片）在正文里的三样东西，都带着同一个 id：
//   · intent       行内的一枚小图标（note-schema.tsx 里的行内件，界面在 intent-chip.tsx）。它是这条意图的把手：
//                  可以拖到字里行间任何地方，点开是一排动作（选文段、写批注、设为锚点句、删掉）
//   · thought      你写的那段话：紧跟在图标后面，小一号、压低半行的紫字，不打括号
//                  （老的批注没有图标、带一对括号，照样认）
//   · thoughtHl…   它照亮的原文。一条批注可以照亮好几片（不用挨着，可以在不同的段落里，写完还能再加再减），
//                  几条批注照亮的字可以交叠。
//   后端每次存正文时按 id 把它们收成一张想法卡片（src-tauri/src/notes_index.rs，样式名两边要一致）。
//
//   交叠怎么存：一种样式在同一段字上只能记一个 id，所以涂色分成几「层」（THOUGHT_HL_STYLES），
//   每层是一种样式、也是一种画法（底色 / 实线 / 虚线 / 另一种底色）。一条批注的所有片段在同一层；
//   互相交叠的批注自动分到不同的层，不交叠的都在第一层。层由这里算，不用人挑。
//
//   批注的话是「粘」的：光标在它末尾接着打，打出来的还是批注；按回车或 Esc 写完，之后打的是普通字。
//   涂色不粘：在涂着的字边上打字，打出来的是普通字。
//   批注里夹着 # 引用时：引用本身不带样式，光标贴着它会被当成在批注外面，
//   所以插件里有一步，发现光标两边（跳过引用）是同一条批注，就让接下来打的字仍然算批注。
// ══════════════════════════════════════════════

import { createExtension, createStyleSpecFromTipTapMark } from '@blocknote/core'
import { Mark } from '@tiptap/core'
import type { Mark as PMMark, MarkType, Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'

export const THOUGHT_STYLE = 'thought'
/** 涂色的几层，顺序就是分层的先后；后端 notes_index.rs 的 STYLE_THOUGHT_HLS 要和它一致 */
export const THOUGHT_HL_STYLES = ['thoughtHl', 'thoughtHl2', 'thoughtHl3', 'thoughtHl4'] as const

/** 意图图标那个行内件的名字（note-schema.tsx 里注册） */
export const INTENT_NODE = 'intent'

function idMark(name: string, className: string, inclusive = false) {
  return Mark.create({
    name,
    inclusive,
    addAttributes() {
      return {
        // 属性名必须叫 stringValue：BlockNote 把样式的值存在这个名字下
        stringValue: {
          default: undefined,
          keepOnSplit: true,
          parseHTML: (el: HTMLElement) => el.getAttribute('data-value'),
          renderHTML: (attrs: { stringValue?: string }) =>
            (attrs.stringValue !== undefined ? { 'data-value': attrs.stringValue } : {}),
        },
      }
    },
    parseHTML() {
      return [{ tag: `span[data-style-type="${name}"]` }]
    },
    renderHTML({ HTMLAttributes }) {
      return ['span', { ...HTMLAttributes, 'data-style-type': name, class: className }, 0]
    },
  })
}

export const thoughtStyleSpec = createStyleSpecFromTipTapMark(idMark(THOUGHT_STYLE, 'nt-thought', true), 'string')
/** 涂色各层的样式，按 THOUGHT_HL_STYLES 的顺序；第 n 层的 class 是 nt-thought-hl nt-thought-hl-n */
export const thoughtHlStyleSpecs = THOUGHT_HL_STYLES.map((name, i) =>
  createStyleSpecFromTipTapMark(idMark(name, `nt-thought-hl nt-thought-hl-${i + 1}`), 'string'))

/**
 * 原文里被设成锚点句的那一片字（值 = 那句锚点句的块 id）。句子本身存在锚点页里（第一版就是这片原文），
 * 这里的记号只管「原文里哪一片是它」；连到哪个锚点由紧跟在后面的 # 引用说明。
 */
export const SENTENCE_HL_STYLE = 'sentenceHl'
export const sentenceHlStyleSpec = createStyleSpecFromTipTapMark(idMark(SENTENCE_HL_STYLE, 'nt-sentence-hl'), 'string')

// ── 读记号 ──

function markId(marks: readonly PMMark[], type: MarkType | undefined): string {
  if (!type) return ''
  const found = marks.find((m) => m.type === type)
  const value: unknown = found?.attrs.stringValue
  return typeof value === 'string' ? value : ''
}

function hlTypes(state: EditorState): MarkType[] {
  return THOUGHT_HL_STYLES.map((name) => state.schema.marks[name]).filter((t): t is MarkType => t != null)
}

/** 这段字被哪几条批注照亮着 */
function hlIds(marks: readonly PMMark[], types: readonly MarkType[]): string[] {
  return types.map((t) => markId(marks, t)).filter((id) => id !== '')
}

interface Range { readonly from: number; readonly to: number }

/** 一条批注照亮的所有片段，和它现在在第几层（一片都没有是 -1） */
function hlOf(doc: PMNode, id: string, types: readonly MarkType[]): { ranges: Range[]; layer: number } {
  const ranges: Range[] = []
  let layer = -1
  doc.descendants((node, pos) => {
    if (!node.isInline) return
    const at = types.findIndex((t) => markId(node.marks, t) === id)
    if (at < 0) return
    layer = at
    const last = ranges[ranges.length - 1]
    if (last && last.to === pos) ranges[ranges.length - 1] = { from: last.from, to: pos + node.nodeSize }
    else ranges.push({ from: pos, to: pos + node.nodeSize })
  })
  return { ranges, layer }
}

/** 这些范围里还有哪些别的批注照亮着字 */
function othersIn(doc: PMNode, ranges: readonly Range[], types: readonly MarkType[], selfId: string): Set<string> {
  const out = new Set<string>()
  for (const r of ranges) {
    doc.nodesBetween(r.from, r.to, (node) => {
      if (!node.isInline) return
      for (const id of hlIds(node.marks, types)) if (id !== selfId) out.add(id)
    })
  }
  return out
}

/**
 * 这条批注（加上打算新涂的那一片）该放在第几层：和它有交叠的批注占着的层都不能用，取剩下的第一层。
 * 层都被占满了返回 -1。
 */
function pickLayer(doc: PMNode, id: string, extra: Range | null, types: readonly MarkType[]): number {
  const own = hlOf(doc, id, types)
  const neighbors = othersIn(doc, extra ? [...own.ranges, extra] : own.ranges, types, id)
  const taken = new Set<number>()
  neighbors.forEach((n) => taken.add(hlOf(doc, n, types).layer))
  // 能留在原来那层就不动
  if (own.layer >= 0 && !taken.has(own.layer)) return own.layer
  return types.findIndex((_, i) => !taken.has(i))
}

/** 从父节点的第 index 个子节点起往一个方向找最近的一段文字，返回它带的批注 id（中间的 # 引用这类行内小件跳过去） */
function nearestTextThought(parent: PMNode, index: number, step: 1 | -1, type: MarkType): string {
  for (let i = index; i >= 0 && i < parent.childCount; i += step) {
    const child = parent.child(i)
    if (child.isText) return markId(child.marks, type)
    if (!child.isInline || !child.isAtom) return ''
  }
  return ''
}

/** 光标两边（跳过引用）是同一条批注时，这条批注的 id；否则 '' */
function thoughtAroundCursor(state: EditorState): string {
  const type = state.schema.marks[THOUGHT_STYLE]
  const { selection } = state
  if (!type || !selection.empty) return ''
  const $pos = selection.$from
  if (!$pos.parent.inlineContent) return ''
  // 光标落在一段文字中间：那段文字自己说了算
  if ($pos.textOffset > 0) return markId($pos.parent.child($pos.index()).marks, type)
  const left = nearestTextThought($pos.parent, $pos.index() - 1, -1, type)
  if (!left) return ''
  return left === nearestTextThought($pos.parent, $pos.index(), 1, type) ? left : ''
}

/** 光标在哪条批注的「话」里，或者选中的整片都是哪条批注的话；不是就返回 '' */
export function thoughtWordsAtSelection(state: EditorState): string {
  const thought = state.schema.marks[THOUGHT_STYLE]
  const { $from, empty, from, to } = state.selection
  if (empty) {
    const around = thoughtAroundCursor(state)
    if (around) return around
    return markId([...$from.marks(), ...($from.nodeAfter?.marks ?? [])], thought)
  }
  // 选区：整片都是同一条批注的话才算（选中的原文里只是夹着别人的话，不算）
  let found: string | null = null
  state.doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return
    const id = markId(node.marks, thought)
    found = found === null || found === id ? id : ''
  })
  return found ?? ''
}

/** 光标 / 选区碰到的、照亮着这里的批注（可能好几条，交叠时） */
export function thoughtsLightingSelection(state: EditorState): string[] {
  const types = hlTypes(state)
  const { $from, empty, from, to } = state.selection
  if (empty) return hlIds([...$from.marks(), ...($from.nodeAfter?.marks ?? [])], types)
  return [...othersIn(state.doc, [{ from, to }], types, '')]
}

/** 光标在不在某条批注的话里（往批注里插 # 引用时后面不补空格，免得把批注切开） */
export function cursorInThought(state: EditorState): boolean {
  return thoughtAroundCursor(state) !== ''
}

// ── 插件：记住刚碰过的那条批注、把它照亮的片段一起加亮、批注里夹着引用时接着算批注 ──

interface ThoughtPluginState {
  /** 刚碰过的那条批注（光标进过它的话或它照亮的字）；「并入上一条」指的就是它 */
  readonly last: string
  /** 正在给哪条意图选文段：这时每拖选一片字就加给它（拖选已经亮着的一片是去掉）；没在选是 '' */
  readonly picking: string
  readonly deco: DecorationSet
}

type ThoughtMeta = { readonly pick: string } | 'stop' | 'forget'

const thoughtKey = new PluginKey<ThoughtPluginState>('nt-thought')

/** 这一步是「批注写完了」：之后打的字不再算批注 */
const leaveKey = new PluginKey('nt-thought-leave')

function touchedNow(state: EditorState): string {
  if (!state.selection.empty) return ''
  return thoughtWordsAtSelection(state) || thoughtsLightingSelection(state)[0] || ''
}

function decorate(state: EditorState, id: string): DecorationSet {
  if (!id) return DecorationSet.empty
  const thought = state.schema.marks[THOUGHT_STYLE]
  const types = hlTypes(state)
  const decos: Decoration[] = []
  state.doc.descendants((node, pos) => {
    if (!node.isInline) return
    if (hlIds(node.marks, types).includes(id)) decos.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'nt-thought-hl-on' }))
    else if (markId(node.marks, thought) === id) decos.push(Decoration.inline(pos, pos + node.nodeSize, { class: 'nt-thought-on' }))
    else if (node.type.name === INTENT_NODE && node.attrs.id === id) decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'nt-intent-on' }))
  })
  // 这条批注已经不在这一页上了（被删了）：什么都不亮
  return decos.length > 0 ? DecorationSet.create(state.doc, decos) : DecorationSet.empty
}

function keepThoughtAcrossRefs(trs: readonly Transaction[], _old: EditorState, state: EditorState): Transaction | null {
  const type = state.schema.marks[THOUGHT_STYLE]
  if (!type || trs.some((tr) => tr.getMeta(leaveKey))) return null
  const id = thoughtAroundCursor(state)
  if (!id) return null
  const current = state.storedMarks ?? state.selection.$from.marks()
  if (type.isInSet(current)) return null
  return state.tr.setStoredMarks([...current, type.create({ stringValue: id })])
}

/** 交给编辑器的扩展（useCreateBlockNote 的 extensions） */
export const ThoughtExtension = createExtension(() => ({
  key: 'nt-thought',
  prosemirrorPlugins: [
    new Plugin<ThoughtPluginState>({
      key: thoughtKey,
      state: {
        init: () => ({ last: '', picking: '', deco: DecorationSet.empty }),
        apply(tr, prev, _old, next) {
          const meta = tr.getMeta(thoughtKey) as ThoughtMeta | undefined
          const picking = meta === 'stop' || meta === 'forget' ? '' : typeof meta === 'object' ? meta.pick : prev.picking
          // 选文段的时候，亮着的一直是正在选的那一条
          const last = picking || (meta === 'forget' ? '' : touchedNow(next) || prev.last)
          if (last === prev.last && picking === prev.picking && !tr.docChanged) return prev
          return { last, picking, deco: decorate(next, last) }
        },
      },
      props: {
        decorations: (state) => thoughtKey.getState(state)?.deco,
        handleKeyDown(view, event) {
          const st = thoughtKey.getState(view.state)
          const typing = view.state.selection.empty && thoughtWordsAtSelection(view.state) !== ''
          // 回车：批注写完了，之后打的字是普通字（不换行）
          if (event.key === 'Enter' && typing && !event.shiftKey && !event.isComposing) {
            view.dispatch(view.state.tr.setStoredMarks([]).setMeta(leaveKey, true))
            return true
          }
          if (event.key !== 'Escape') return false
          // Esc：先结束选文段；再是写完批注；最后放下刚碰过的那条（不再加亮）
          if (st?.picking) { view.dispatch(view.state.tr.setMeta(thoughtKey, 'stop')); return true }
          if (typing) view.dispatch(view.state.tr.setStoredMarks([]).setMeta(leaveKey, true))
          else if (st?.last) view.dispatch(view.state.tr.setMeta(thoughtKey, 'forget'))
          return false
        },
        handleDOMEvents: {
          // 选文段的时候：鼠标松开时选中了一片字，就把它加给那条意图（已经亮着的就去掉）
          mouseup(view) {
            window.setTimeout(() => {
              const id = thoughtKey.getState(view.state)?.picking
              if (id && !view.state.selection.empty) toggleSelectionForThought(view, id)
            }, 0)
            return false
          },
        },
      },
      appendTransaction: keepThoughtAcrossRefs,
    }),
  ],
}))

/** 刚碰过的那条批注，而且它还在这一页上；没有是 '' */
export function lastThought(state: EditorState): string {
  const st = thoughtKey.getState(state)
  return st && st.last && st.deco !== DecorationSet.empty ? st.last : ''
}

/** 一条批注的话的开头几个字（给「并入上一条」的提示用） */
export function thoughtPreview(state: EditorState, id: string, max = 12): string {
  const thought = state.schema.marks[THOUGHT_STYLE]
  let text = ''
  state.doc.descendants((node) => {
    if (text.length < max + 2 && node.isText && markId(node.marks, thought) === id) text += node.text ?? ''
  })
  const bare = text.replace(/^（/, '').replace(/）$/, '').trim()
  return bare.length > max ? `${bare.slice(0, max)}…` : bare
}

// ── 动作 ──

/** 选区里放不放得下新的一层涂色（交叠的批注太多，层用完了就不行） */
export function canLightSelection(state: EditorState, id: string): boolean {
  const { from, to, empty } = state.selection
  if (empty) return true
  return pickLayer(state.doc, id, { from, to }, hlTypes(state)) >= 0
}

/** 把 id 这条批注的涂色（连同新的一片）放到它该在的层上 */
function lightRange(state: EditorState, tr: Transaction, id: string, extra: Range): Transaction | null {
  const types = hlTypes(state)
  const layer = pickLayer(state.doc, id, extra, types)
  if (layer < 0) return null
  const own = hlOf(state.doc, id, types)
  let next = tr
  if (own.layer >= 0 && own.layer !== layer) {
    // 和别的批注交叠了、原来那层被占着：这条批注整条换到新的一层
    for (const r of own.ranges) {
      next = next.removeMark(r.from, r.to, types[own.layer].create({ stringValue: id }))
        .addMark(r.from, r.to, types[layer].create({ stringValue: id }))
    }
  }
  // 新的一片里夹着的批注的话（别人的或自己的）不算原文，跳过去不涂
  const thought = state.schema.marks[THOUGHT_STYLE]
  const mark = types[layer].create({ stringValue: id })
  state.doc.nodesBetween(extra.from, extra.to, (node, pos) => {
    if (!node.isInline || markId(node.marks, thought)) return
    const from = Math.max(pos, extra.from)
    const to = Math.min(pos + node.nodeSize, extra.to)
    if (from < to) next = next.addMark(from, to, mark)
  })
  return next
}

/** 意图图标在文档里的位置；这一页上没有它返回 -1 */
function intentPos(doc: PMNode, id: string): number {
  let at = -1
  doc.descendants((node, pos) => {
    if (at < 0 && node.type.name === INTENT_NODE && node.attrs.id === id) at = pos
  })
  return at
}

/** 一条批注在正文里占的那一段：从图标起，到紧跟着它的话的末尾（话里夹着的 # 引用也算在内） */
function wholeThoughtRange(state: EditorState, id: string): Range | null {
  const thought = state.schema.marks[THOUGHT_STYLE]
  const at = intentPos(state.doc, id)
  if (at < 0 || !thought) return null
  const $at = state.doc.resolve(at)
  const parent = $at.parent
  let to = at + 1
  let pos = $at.start()
  let pendingRefs = 0
  let reached = false
  let done = false
  parent.forEach((child) => {
    const here = pos
    pos += child.nodeSize
    if (done) return
    if (here === at) { reached = true; return }
    if (!reached) return
    if (child.isText && markId(child.marks, thought) === id) { to = here + child.nodeSize; pendingRefs = 0; return }
    // 话里夹着的行内小件（# 引用）：后面还接着这条批注的话才算在内
    if (!child.isText && child.isInline && child.isAtom) { pendingRefs += 1; return }
    done = true
  })
  return pendingRefs >= 0 ? { from: at, to } : null
}

/**
 * 按住意图的图标开始拖：拖走的是整条批注（图标连同紧跟着的话），不是只拖图标。
 * 图标的拖拽事件由它自己接（intent-chip.tsx），这里把要拖的那一片交给编辑器；落下由编辑器照常处理。
 */
export function beginThoughtDrag(view: EditorView, id: string, dataTransfer: DataTransfer): boolean {
  const range = wholeThoughtRange(view.state, id)
  if (!range) return false
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)))
  const slice = view.state.selection.content()
  dataTransfer.clearData()
  dataTransfer.setData('text/plain', view.state.doc.textBetween(range.from, range.to, ' '))
  dataTransfer.effectAllowed = 'copyMove'
  // 落下时编辑器会把这一片插到新位置，并把原来选中的那一片删掉
  view.dragging = { slice, move: true }
  return true
}

/**
 * 插一条锚点意图：在光标处（有选区就在选区末尾）放下它的图标，光标落在图标后面，接着打的字就是批注。
 * 返回新意图的 id；这里放不了字（比如选中的是图片）返回 null。
 */
export function insertThought(view: EditorView): string | null {
  const { state } = view
  const thought = state.schema.marks[THOUGHT_STYLE]
  const intent = state.schema.nodes[INTENT_NODE]
  if (!thought || !intent || hlTypes(state).length === 0) return null
  const { to } = state.selection
  if (!state.doc.resolve(to).parent.inlineContent) return null

  // 不再把选中的原文涂上：批注对着哪里说的，看它所在的那一段就够了（想法卡片上带着那一段原文）
  const id = crypto.randomUUID()
  let tr = state.tr.insert(to, intent.create({ id }))
  tr = tr.setSelection(TextSelection.create(tr.doc, to + 1)).setStoredMarks([thought.create({ stringValue: id })])
  view.dispatch(tr.scrollIntoView())
  view.focus()
  return id
}

/** 把光标放到这条意图的话的末尾（还没写就放在图标后面），接着打的字是它的批注 */
export function focusThoughtWords(view: EditorView, id: string): void {
  const { state } = view
  const thought = state.schema.marks[THOUGHT_STYLE]
  if (!thought) return
  let end = -1
  state.doc.descendants((node, pos) => {
    if (node.isText && markId(node.marks, thought) === id) end = pos + node.nodeSize
  })
  if (end < 0) {
    const at = intentPos(state.doc, id)
    if (at < 0) return
    end = at + 1
  }
  view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, end)).setStoredMarks([thought.create({ stringValue: id })]))
  view.focus()
}

/** 开始 / 结束给一条意图选文段 */
export function startPicking(view: EditorView, id: string): void {
  view.dispatch(view.state.tr.setMeta(thoughtKey, { pick: id }))
  view.focus()
}

export function stopPicking(view: EditorView): void {
  view.dispatch(view.state.tr.setMeta(thoughtKey, 'stop'))
}

/** 正在给哪条意图选文段；没在选是 '' */
export function pickingThought(state: EditorState): string {
  return thoughtKey.getState(state)?.picking ?? ''
}

/** 选文段时拖选了一片：整片都已经被这条意图照亮着就去掉，否则加上；然后把选区收起来 */
function toggleSelectionForThought(view: EditorView, id: string): void {
  const { state } = view
  const { from, to } = state.selection
  const types = hlTypes(state)
  const thought = state.schema.marks[THOUGHT_STYLE]
  let allLit = true
  state.doc.nodesBetween(from, to, (node) => {
    if (node.isText && !markId(node.marks, thought) && !hlIds(node.marks, types).includes(id)) allLit = false
  })
  let tr: Transaction | null = state.tr
  if (allLit) for (const type of types) tr = tr.removeMark(from, to, type.create({ stringValue: id }))
  else tr = lightRange(state, tr, id, { from, to })
  if (!tr) return
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, to)))
}

/** 一条意图照亮的每一片：位置和字（设为锚点句时用） */
export function litPieces(state: EditorState, id: string): { from: number; to: number; text: string }[] {
  return hlOf(state.doc, id, hlTypes(state)).ranges.map((r) => ({ ...r, text: state.doc.textBetween(r.from, r.to, ' ') }))
}

/** 把一组范围标成某句锚点句的原文，并在意图图标后面插入位置返回（调用方在那里插 # 引用）；图标不在返回 -1 */
export function markSentenceForIntent(view: EditorView, id: string, sentenceId: string): number {
  const { state } = view
  const type = state.schema.marks[SENTENCE_HL_STYLE]
  const at = intentPos(state.doc, id)
  if (!type || at < 0) return -1
  let tr = state.tr
  for (const r of hlOf(state.doc, id, hlTypes(state)).ranges) tr = tr.addMark(r.from, r.to, type.create({ stringValue: sentenceId }))
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, at + 1)))
  view.focus()
  return at + 1
}

/** 把选中的这片字并进一条已有的批注（它照亮的原文多一片）。做不了返回 false */
export function addSelectionToThought(view: EditorView, id: string): boolean {
  const { state } = view
  const { from, to, empty } = state.selection
  if (empty || !id) return false
  const tr = lightRange(state, state.tr, id, { from, to })
  if (!tr) return false
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, to)))
  view.focus()
  return true
}

/** 把选中的这片字从一条批注照亮的原文里拿掉（批注本身还在） */
export function removeSelectionFromThought(view: EditorView, id: string): void {
  const { state } = view
  const { from, to, empty } = state.selection
  if (empty || !id) return
  let tr = state.tr
  for (const type of hlTypes(state)) tr = tr.removeMark(from, to, type.create({ stringValue: id }))
  view.dispatch(tr)
  view.focus()
}

/** 删掉一条意图：图标和它的话整段删掉，照亮的原文恢复原样（夹在话里的 # 引用留下，变成普通引用） */
export function removeThought(view: EditorView, id: string): void {
  const { state } = view
  const thought = state.schema.marks[THOUGHT_STYLE]
  if (!thought || !id) return
  const ranges: Array<[number, number]> = []
  state.doc.descendants((node, pos) => {
    const isWords = node.isText && markId(node.marks, thought) === id
    const isIcon = node.type.name === INTENT_NODE && node.attrs.id === id
    if (isWords || isIcon) ranges.push([pos, pos + node.nodeSize])
  })
  let tr = state.tr.setMeta(thoughtKey, 'forget')
  for (const type of hlTypes(state)) tr = tr.removeMark(0, state.doc.content.size, type.create({ stringValue: id }))
  // 从后往前删，前面的位置不受影响
  for (const [start, end] of ranges.reverse()) tr = tr.delete(start, end)
  view.dispatch(tr)
  view.focus()
}

// ── 原文原地设为锚点句 ──

/** 选区的位置和里面的字（批注的那对括号去掉）；没选中字、或者选的地方放不了字，返回 null */
export function selectionForSentence(view: EditorView): { from: number; to: number; text: string; rect: DOMRect } | null {
  const { state } = view
  const { from, to, empty } = state.selection
  if (empty || !state.doc.resolve(to).parent.inlineContent) return null
  const text = state.doc.textBetween(from, to, ' ').trim().replace(/^（/, '').replace(/）$/, '').trim()
  if (!text) return null
  const a = view.coordsAtPos(from)
  return { from, to, text, rect: new DOMRect(a.left, a.top, 0, a.bottom - a.top) }
}

/** 把这片字标成某句锚点句的原文，光标落到这片字后面（调用方接着在那里插 # 引用） */
export function markSentence(view: EditorView, from: number, to: number, sentenceId: string): boolean {
  const { state } = view
  const type = state.schema.marks[SENTENCE_HL_STYLE]
  if (!type || from >= to || to > state.doc.content.size) return false
  const tr = state.tr.addMark(from, to, type.create({ stringValue: sentenceId }))
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, to)))
  view.focus()
  return true
}

/** 选区碰到的那句「原文锚点句」的 id；没有是 '' */
export function sentenceAtSelection(state: EditorState): string {
  const type = state.schema.marks[SENTENCE_HL_STYLE]
  const { from, to, empty, $from } = state.selection
  if (empty) return markId([...$from.marks(), ...($from.nodeAfter?.marks ?? [])], type)
  let found = ''
  state.doc.nodesBetween(from, to, (node) => {
    if (!found && node.isInline) found = markId(node.marks, type)
  })
  return found
}

/** 去掉一句「原文锚点句」在这一页上的标记（锚点页里的那句话还在；后面的 # 引用要自己删） */
export function unmarkSentence(view: EditorView, sentenceId: string): void {
  const { state } = view
  const type = state.schema.marks[SENTENCE_HL_STYLE]
  if (!type || !sentenceId) return
  view.dispatch(state.tr.removeMark(0, state.doc.content.size, type.create({ stringValue: sentenceId })))
  view.focus()
}

/** 把光标落到文档里的一个位置（右键点在选区外面时用）；那里放不了光标就找最近能放的地方 */
export function placeCursor(view: EditorView, pos: number): void {
  const { state } = view
  const $pos = state.doc.resolve(Math.max(0, Math.min(pos, state.doc.content.size)))
  const sel = $pos.parent.inlineContent ? TextSelection.create(state.doc, $pos.pos) : TextSelection.near($pos)
  view.dispatch(state.tr.setSelection(sel))
  view.focus()
}

/** 把一条批注的话整个换掉（右侧栏里改批注用）；这条批注还没写过字，就接在它的图标后面 */
export function setThoughtWords(view: EditorView, id: string, words: string): void {
  const { state } = view
  const thought = state.schema.marks[THOUGHT_STYLE]
  if (!thought || !id || !words) return
  const ranges: Array<[number, number]> = []
  state.doc.descendants((node, pos) => {
    if (node.isText && markId(node.marks, thought) === id) ranges.push([pos, pos + node.nodeSize])
  })
  const text = state.schema.text(words, [thought.create({ stringValue: id })])
  let tr = state.tr
  if (ranges.length === 0) {
    const at = intentPos(state.doc, id)
    if (at < 0) return
    tr = tr.insert(at + 1, text)
  } else {
    // 话可能被夹在中间的引用切成几段：后面几段删掉，第一段换成新的
    for (const [from, to] of ranges.slice(1).reverse()) tr = tr.delete(from, to)
    tr = tr.replaceWith(ranges[0][0], ranges[0][1], text)
  }
  view.dispatch(tr.setStoredMarks([]).setMeta(leaveKey, true))
}
