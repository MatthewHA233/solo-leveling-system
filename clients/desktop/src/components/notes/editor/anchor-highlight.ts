// ══════════════════════════════════════════════
// 原文里被标成锚点的词：选中一个词（或短语）按 Ctrl+Shift+R，它原地成为一个锚点，被高亮出来，字不变。
//   记号是一个文字样式 anchorHl，值 =「锚点 id」，后面可以再跟一个空格和「这个词在这里对应的那句锚点句的块 id」。
//   锚点句不显示在原文里：鼠标停在高亮的词上，冒出一个小面板，在里面写 / 改这个词在这里的锚点句
//   （界面在 AnchorHoverPanel.tsx）。句子存在那个锚点的页面里，和别的锚点句一样可以迭代、看各版。
//   后端把它当成一处引用来算（src-tauri/src/notes_index.rs 的 STYLE_ANCHOR_HL，样式名和值的格式两边要一致）。
// ══════════════════════════════════════════════

import { createStyleSpecFromTipTapMark } from '@blocknote/core'
import { Mark } from '@tiptap/core'
import { TextSelection, type EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

export const ANCHOR_HL_STYLE = 'anchorHl'

const anchorHlMark = Mark.create({
  name: ANCHOR_HL_STYLE,
  // 在高亮的词边上接着打字，打出来的是普通字
  inclusive: false,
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
    return [{ tag: `span[data-style-type="${ANCHOR_HL_STYLE}"]` }]
  },
  renderHTML({ HTMLAttributes }) {
    return ['span', { ...HTMLAttributes, 'data-style-type': ANCHOR_HL_STYLE, class: 'nt-anchor-hl' }, 0]
  },
})

export const anchorHlStyleSpec = createStyleSpecFromTipTapMark(anchorHlMark, 'string')

export interface AnchorHlValue {
  readonly anchorId: string
  /** 这个词在这里对应的那句锚点句；还没写是 '' */
  readonly sentenceId: string
}

export function parseAnchorHl(value: string | null | undefined): AnchorHlValue {
  const [anchorId = '', sentenceId = ''] = (value ?? '').trim().split(/\s+/)
  return { anchorId, sentenceId }
}

export function formatAnchorHl(v: AnchorHlValue): string {
  return v.sentenceId ? `${v.anchorId} ${v.sentenceId}` : v.anchorId
}

/** 选中的字（去掉两头的空白和标点），和它在文档里的范围；没选中、或者选的地方放不了字，返回 null */
export function selectionForAnchor(state: EditorState): { from: number; to: number; text: string } | null {
  const { from, to, empty } = state.selection
  if (empty || !state.doc.resolve(to).parent.inlineContent) return null
  const raw = state.doc.textBetween(from, to, ' ')
  const text = raw.trim()
  if (!text || text.length > 80) return null
  // 两头多选的空白不算在高亮里
  const lead = raw.length - raw.trimStart().length
  const trail = raw.length - raw.trimEnd().length
  return { from: from + lead, to: to - trail, text }
}

/** 把一段字标成某个锚点，光标落到这段字后面 */
export function markAnchor(view: EditorView, from: number, to: number, anchorId: string): boolean {
  const { state } = view
  const type = state.schema.marks[ANCHOR_HL_STYLE]
  if (!type || from >= to || to > state.doc.content.size) return false
  const tr = state.tr
    .removeMark(from, to, type)
    .addMark(from, to, type.create({ stringValue: anchorId }))
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, to)))
  view.focus()
  return true
}

/** 一个高亮的词在文档里的范围和它的值（el = 那个高亮的 span）；找不到返回 null */
export function anchorHlAtDom(view: EditorView, el: Element): { from: number; to: number; value: string } | null {
  const type = view.state.schema.marks[ANCHOR_HL_STYLE]
  if (!type || !el.isConnected) return null
  let pos = -1
  try {
    pos = view.posAtDOM(el, 0)
  } catch {
    return null
  }
  const { doc } = view.state
  const $pos = doc.resolve(Math.min(pos, doc.content.size))
  const node = $pos.nodeAfter
  const value = String(node?.marks.find((m) => m.type === type)?.attrs.stringValue ?? '')
  if (!value) return null
  // 同一个值、挨在一起的几段文字（中间只是换了粗体之类）算一个词
  const parent = $pos.parent
  const base = $pos.start()
  let from = pos
  let to = pos
  let offset = 0
  let run: { from: number; to: number } | null = null
  parent.forEach((child) => {
    const at = base + offset
    offset += child.nodeSize
    const same = String(child.marks.find((m) => m.type === type)?.attrs.stringValue ?? '') === value
    if (same) {
      run = run ? { from: run.from, to: at + child.nodeSize } : { from: at, to: at + child.nodeSize }
      if (run.from <= pos && pos < run.to) { from = run.from; to = run.to }
    } else {
      run = null
    }
  })
  return from < to ? { from, to, value } : null
}

/** 改一个高亮的词的值（给它挂上 / 换掉锚点句） */
export function setAnchorHlValue(view: EditorView, from: number, to: number, value: string): void {
  const type = view.state.schema.marks[ANCHOR_HL_STYLE]
  if (!type) return
  view.dispatch(view.state.tr.removeMark(from, to, type).addMark(from, to, type.create({ stringValue: value })))
}

/** 去掉一个词的锚点标记（字还在，锚点页和里面的句子也还在） */
export function unmarkAnchor(view: EditorView, from: number, to: number): void {
  const type = view.state.schema.marks[ANCHOR_HL_STYLE]
  if (!type) return
  view.dispatch(view.state.tr.removeMark(from, to, type))
}

/** 一个高亮的词所在的那句原文（按句号、问号、叹号断句）；取不到返回 '' */
export function sentenceAround(view: EditorView, from: number): string {
  const $pos = view.state.doc.resolve(Math.min(from, view.state.doc.content.size))
  const text = $pos.parent.textBetween(0, $pos.parent.content.size, ' ')
  const at = Math.max(0, Math.min($pos.parentOffset, text.length))
  const isEnd = (ch: string) => '。！？!?；;'.includes(ch) || ch === String.fromCharCode(10)
  // 英文的句点后面跟着空白或到头才算断句（免得把 3.5、e.g. 这种切开）
  const isDot = (i: number) => text[i] === '.' && (i + 1 >= text.length || /\s/.test(text[i + 1]))
  let start = at
  while (start > 0 && !isEnd(text[start - 1]) && !isDot(start - 1)) start -= 1
  let end = at
  while (end < text.length && !isEnd(text[end]) && !isDot(end)) end += 1
  return text.slice(start, Math.min(end + 1, text.length)).trim()
}

/** 这一页的正文里还有没有用到这个锚点（高亮的词，或者老的行内引用） */
export function anchorUsedIn(state: EditorState, anchorId: string): boolean {
  const type = state.schema.marks[ANCHOR_HL_STYLE]
  let used = false
  state.doc.descendants((node) => {
    if (used) return false
    if (node.type.name === 'anchorRef' && node.attrs.anchorId === anchorId) used = true
    else if (node.isText && type) {
      const value = String(node.marks.find((m) => m.type === type)?.attrs.stringValue ?? '')
      if (parseAnchorHl(value).anchorId === anchorId) used = true
    }
    return !used
  })
  return used
}
