// ══════════════════════════════════════════════
// 「浓缩」：鼠标停在一个锚点词上的时候，它所在的那一段原文当场变成你写的那句锚点句的样子——
//   · 句子里和原文撞上的字留着原样；
//   · 原文里别的字淡下去；
//   · 句子里原文没有的字（你自己的话），填在它们该在的空当里。
//   填进来的字和留着的字一个颜色，不画框：停上去看到的就是一句完整的话。鼠标挪开，原文恢复原样。
//
//   不用手动画线、选字：句子里有哪些字是原文里现成的，系统自己找。
//   · 只在锚点词所在的那一块里找；
//   · 撞上的至少要连着两个字（英文要是完整的词、至少三个字母），免得「的」「a」这种到处都算上；
//   · 全是画出来的（装饰），不存进正文。填进来的字盖在淡下去的字上面；比那段淡字宽的时候，
//     把后面留着的字往右挤开一点（像临时加了几个空格），不会压住它；
//   · 在悬浮面板里打字的时候就会跟着变（setCondenseText），不用等保存。
// ══════════════════════════════════════════════

import { createExtension } from '@blocknote/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { ANCHOR_HL_STYLE } from './anchor-highlight'

/** 中文、日文这类不靠空格分词的字 */
const CJK = /[㐀-鿿豈-﫿぀-ヿ]/
const WORD_CHAR = /[A-Za-z0-9]/
const MIN_CJK = 2
const MIN_LATIN = 3
const MAX_PIECES = 16
/** 第一个片段前面这么多个字之内有锚点词，就算「紧挨着」 */
const NEAR_WORD = 6

interface CondenseState {
  /** 锚点词的记号值（anchorHl 的原值）→ 它在这里的锚点句 */
  readonly texts: ReadonlyMap<string, string>
  /** 鼠标正停在哪个锚点词上（它的记号值）；没有是 '' */
  readonly active: string
  /** 那个词用的字体（量字宽用，CSS 的 font 写法）；量不了是 '' */
  readonly font: string
  readonly deco: DecorationSet
}

type CondenseMeta =
  | { readonly set: ReadonlyMap<string, string> }
  | { readonly put: readonly [string, string] }
  | { readonly active: string; readonly font: string }

const condenseKey = new PluginKey<CondenseState>('nt-condense')

/** 一段撞上的字够不够格 */
function worthMarking(piece: string, text: string, start: number): boolean {
  const body = piece.trim()
  if (!body || !/[\p{L}\p{N}]/u.test(body)) return false
  if (CJK.test(body)) return [...body].filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length >= MIN_CJK
  // 纯字母数字：要是完整的词（两头不能还连着字母），而且不能太短。两头带着的空格、标点不算在词里
  const lead = piece.length - piece.trimStart().length
  const wordStart = start + lead
  const wordEnd = wordStart + body.length
  const before = wordStart > 0 ? text[wordStart - 1] : ' '
  const after = wordEnd < text.length ? text[wordEnd] : ' '
  if (WORD_CHAR.test(before) || WORD_CHAR.test(after)) return false
  return body.replace(/[^A-Za-z0-9]/g, '').length >= MIN_LATIN
}

/** 一处撞上的地方：在句子里的范围和在原文里的范围，都是字符下标 [起, 止) */
export interface Collision {
  readonly inSentence: readonly [number, number]
  readonly inText: readonly [number, number]
}

/**
 * 句子和原文撞上的那些片段，**按顺序**对：句子里靠后的字，只能撞原文里也靠后的地方。
 * 做法：先在整句和整段里找最长的一段公共的字，定下来；它左边的句子只在它左边的原文里接着找，右边的只在右边找。
 * 这样句子里的一个词不会去撞原文里老远之前碰巧出现的同一个词——那种对不上的，留给「填字」。
 * 结果按在句子里的先后排（也就是在原文里的先后）。
 */
export function collisions(sentence: string, text: string): Collision[] {
  const a = sentence.toLowerCase()
  const b = text.toLowerCase()
  const out: Collision[] = []
  // 在句子的 [a0, a1) 和原文的 [b0, b1) 里找最长的一段公共的字
  const longest = (a0: number, a1: number, b0: number, b1: number) => {
    let best = { len: 0, endA: 0, endB: 0 }
    let prev = new Array<number>(b1 - b0 + 1).fill(0)
    for (let i = a0; i < a1; i += 1) {
      const cur = new Array<number>(b1 - b0 + 1).fill(0)
      for (let j = b0; j < b1; j += 1) {
        if (a[i] === b[j]) {
          cur[j - b0 + 1] = prev[j - b0] + 1
          if (cur[j - b0 + 1] > best.len) best = { len: cur[j - b0 + 1], endA: i + 1, endB: j + 1 }
        }
      }
      prev = cur
    }
    return best
  }
  const walk = (a0: number, a1: number, b0: number, b1: number) => {
    if (out.length >= MAX_PIECES || a1 - a0 < MIN_CJK || b1 - b0 < MIN_CJK) return
    const best = longest(a0, a1, b0, b1)
    if (best.len < MIN_CJK) return
    const startA = best.endA - best.len
    const startB = best.endB - best.len
    // 这一段不够格（比如只是个「的」加标点）：这个区间里更短的也不会够格，停
    if (!worthMarking(text.slice(startB, best.endB), text, startB)) return
    walk(a0, startA, b0, startB)
    out.push({ inSentence: [startA, best.endA], inText: [startB, best.endB] })
    walk(best.endA, a1, best.endB, b1)
  }
  walk(0, a.length, 0, b.length)
  return out
}

/** 一块里的字：每个字在文档里的位置、属于第几个文字节点、是不是锚点词 */
interface BlockChars {
  readonly text: string
  readonly posOf: readonly number[]
  readonly nodeOf: readonly number[]
  readonly isAnchorWord: readonly boolean[]
}

/** 填进来的字左右各留的空（和 notes.css 里 .nt-condense-dim::before 的 left + padding 对应） */
const FILL_PAD = 12

let measureCanvas: CanvasRenderingContext2D | null | undefined
/** 一段字画出来有多宽（像素）；量不了返回 null */
function textWidth(text: string, font: string): number | null {
  if (!font) return null
  if (measureCanvas === undefined) measureCanvas = document.createElement('canvas').getContext('2d')
  if (!measureCanvas) return null
  measureCanvas.font = font
  return measureCanvas.measureText(text).width
}

function decorate(state: EditorState, texts: ReadonlyMap<string, string>, active: string, font: string): DecorationSet {
  const type = state.schema.marks[ANCHOR_HL_STYLE]
  const sentence = active ? (texts.get(active) ?? '').trim() : ''
  if (!type || !sentence) return DecorationSet.empty
  const decos: Decoration[] = []
  state.doc.descendants((block: PMNode, blockPos: number) => {
    if (!block.isTextblock) return
    let text = ''
    const posOf: number[] = []
    const nodeOf: number[] = []
    const isAnchorWord: boolean[] = []
    let here = false
    let nodeIndex = 0
    block.forEach((child, offset) => {
      nodeIndex += 1
      if (!child.isText || !child.text) return
      const value = String(child.marks.find((m) => m.type === type)?.attrs.stringValue ?? '')
      if (value === active) here = true
      for (let i = 0; i < child.text.length; i += 1) {
        text += child.text[i]
        posOf.push(blockPos + 1 + offset + i)
        nodeOf.push(nodeIndex)
        isAnchorWord.push(value !== '')
      }
    })
    if (!here) return false
    condenseBlock({ text, posOf, nodeOf, isAnchorWord }, sentence, font, decos)
    return false
  })
  return decos.length > 0 ? DecorationSet.create(state.doc, decos) : DecorationSet.empty
}

/** 把一块原文画成那句锚点句的样子（见文件头） */
function condenseBlock(chars: BlockChars, sentence: string, font: string, decos: Decoration[]): void {
  const { text, posOf, nodeOf, isAnchorWord } = chars
  const hits = collisions(sentence, text)
  if (hits.length === 0) return
  const kept = new Array<boolean>(text.length).fill(false)
  for (const h of hits) for (let i = h.inText[0]; i < h.inText[1]; i += 1) kept[i] = true

  // 一段连着的、状态相同的字 → 一条装饰（跨文字节点、或者位置不连着就断开）
  const runs = (want: (i: number) => boolean, make: (from: number, to: number, start: number) => void) => {
    let run = -1
    for (let i = 0; i <= text.length; i += 1) {
      const on = i < text.length && want(i)
      const contiguous = on && run >= 0 && nodeOf[i] === nodeOf[i - 1] && posOf[i] === posOf[i - 1] + 1
      if (run >= 0 && !contiguous) { make(posOf[run], posOf[i - 1] + 1, run); run = -1 }
      if (on && run < 0) run = i
    }
  }

  // 开头那段自己的话要贴在第一个片段前面。可第一个片段前面几个字之内要是正好是锚点词（很常见：词后面紧跟着它的解释），
  // 填进来的字会把锚点词盖住。这时候往前挪，贴到锚点词的前面去。
  const leadSlot = (first: number): number => {
    let i = first
    let steps = 0
    while (i > 0 && !kept[i - 1] && !isAnchorWord[i - 1] && steps < NEAR_WORD) { i -= 1; steps += 1 }
    if (i === 0 || !isAnchorWord[i - 1]) return first
    while (i > 0 && isAnchorWord[i - 1]) i -= 1
    return i
  }

  // 句子里原文没有的字（你自己的话）：填在哪个字的前面 / 后面
  //   · 前面有撞上的片段：接在那个片段在原文里的末尾后面；
  //   · 句子一开头就是自己的话：贴在第一个片段在原文里的开头前面。
  const fillAfter = new Map<number, string>()   // 原文下标 i → 填在 i 这个字的位置上（盖住从 i 开始的淡字）
  const fillBefore = new Map<number, string>()  // 原文下标 i → 填在 i 这个字前面（盖住 i 之前的淡字，右边对齐）
  let cursor = 0
  hits.forEach((h, index) => {
    const own = sentence.slice(cursor, h.inSentence[0]).trim()
    if (own) {
      if (index === 0) fillBefore.set(leadSlot(h.inText[0]), own)
      else fillAfter.set(hits[index - 1].inText[1], (fillAfter.get(hits[index - 1].inText[1]) ?? '') + own)
    }
    cursor = h.inSentence[1]
  })
  const tail = sentence.slice(cursor).trim()
  if (tail) {
    const lastEnd = hits[hits.length - 1].inText[1]
    fillAfter.set(lastEnd, (fillAfter.get(lastEnd) ?? '') + tail)
  }

  // 从下标 i 起，往一个方向连着的淡字（到留着的字或锚点词为止）
  const dimSpan = (i: number, step: 1 | -1): string => {
    let j = i
    while (j >= 0 && j < text.length && !kept[j] && !isAnchorWord[j]) j += step
    return step === 1 ? text.slice(i, j) : text.slice(j + 1, i + 1)
  }
  // 填的字比这段淡字宽出多少像素（量不了字宽就当不超）
  const overflow = (own: string, dim: string): number => {
    const need = textWidth(own, font)
    const have = textWidth(dim, font)
    return need == null || have == null ? 0 : Math.max(0, Math.ceil(need + FILL_PAD - have))
  }

  // 撞上的：留着原样（锚点词自己是高亮的，不用管）
  runs((i) => kept[i] && !isAnchorWord[i] && !/\s/.test(text[i]), (from, to) => {
    decos.push(Decoration.inline(from, to, { class: 'nt-condense' }))
  })
  // 别的字：淡下去。要填字的地方，把那几个字挂在这一段淡字上（由样式画出来，盖在淡字上面）
  runs((i) => !kept[i] && !isAnchorWord[i], (from, to, start) => {
    const end = start + (to - from)
    const attrs: Record<string, string> = { class: 'nt-condense-dim' }
    const after = fillAfter.get(start)
    const before = fillBefore.get(end)
    // 填进来的字比它盖住的那段淡字还宽，就会压到后面留着的字：差多少，就把这段淡字撑宽多少，
    // 后面的字跟着往右让（像临时加了几个空格）。开头那段是右对齐的，往左撑。
    const styles: string[] = []
    if (after) {
      attrs['data-fill'] = after
      fillAfter.delete(start)
      const extra = overflow(after, dimSpan(start, 1))
      if (extra > 0) styles.push(`padding-right: ${extra}px`)
    }
    if (before) {
      attrs['data-fill-end'] = before
      fillBefore.delete(end)
      const extra = overflow(before, dimSpan(end - 1, -1))
      if (extra > 0) styles.push(`padding-left: ${extra}px`)
    }
    if (styles.length > 0) attrs.style = styles.join('; ')
    decos.push(Decoration.inline(from, to, attrs))
  })
  // 要填的地方旁边没有淡字可挂（两个片段紧挨着、或者在块的最前最后）：放一个不占位置的小件
  const widget = (index: number, own: string, side: 'after' | 'before') => {
    const pos = index < text.length ? posOf[index] : posOf[text.length - 1] + 1
    decos.push(Decoration.widget(pos, () => {
      const el = document.createElement('span')
      el.className = 'nt-condense-fill'
      el.setAttribute(side === 'after' ? 'data-fill' : 'data-fill-end', own)
      el.setAttribute('contenteditable', 'false')
      // 这里没有淡字可以盖：填的字自己占位置
      const need = textWidth(own, font)
      if (need != null) el.style.width = `${Math.ceil(need + FILL_PAD)}px`
      return el
    }, { side: side === 'after' ? 1 : -1, key: `fill:${side}:${index}:${own}:${font}`, ignoreSelection: true }))
  }
  fillAfter.forEach((own, index) => widget(index, own, 'after'))
  fillBefore.forEach((own, index) => widget(index, own, 'before'))
}

/** 交给编辑器的扩展（useCreateBlockNote 的 extensions） */
export const CondenseExtension = createExtension(() => ({
  key: 'nt-condense',
  prosemirrorPlugins: [
    new Plugin<CondenseState>({
      key: condenseKey,
      state: {
        init: () => ({ texts: new Map(), active: '', font: '', deco: DecorationSet.empty }),
        apply(tr, prev, _old, next) {
          const meta = tr.getMeta(condenseKey) as CondenseMeta | undefined
          let texts = prev.texts
          let active = prev.active
          let font = prev.font
          // 读回来的是并进去，不是整个换掉：这时候面板里可能正打着一句还没存的，不能被冲掉
          if (meta && 'set' in meta) texts = new Map([...prev.texts, ...meta.set])
          else if (meta && 'put' in meta) texts = new Map(prev.texts).set(meta.put[0], meta.put[1])
          else if (meta && 'active' in meta) { active = meta.active; font = meta.font }
          if (texts === prev.texts && active === prev.active && font === prev.font && !tr.docChanged) return prev
          // 没有停在任何词上：什么都不画，也不用算
          return { texts, active, font, deco: active ? decorate(next, texts, active, font) : DecorationSet.empty }
        },
      },
      props: { decorations: (state) => condenseKey.getState(state)?.deco },
    }),
  ],
}))

/** 这一页上所有挂着锚点句的锚点词：记号值 → { 锚点 id, 句子的块 id } */
export function sentenceMarksIn(state: EditorState): Map<string, { anchorId: string; sentenceId: string }> {
  const type = state.schema.marks[ANCHOR_HL_STYLE]
  const out = new Map<string, { anchorId: string; sentenceId: string }>()
  if (!type) return out
  state.doc.descendants((node) => {
    if (!node.isText) return
    const value = String(node.marks.find((m) => m.type === type)?.attrs.stringValue ?? '')
    const [anchorId, sentenceId] = value.trim().split(/\s+/)
    if (anchorId && sentenceId) out.set(value, { anchorId, sentenceId })
  })
  return out
}

/** 从后端读回来的一批句子：并进去 */
export function setCondenseTexts(view: EditorView, texts: ReadonlyMap<string, string>): void {
  view.dispatch(view.state.tr.setMeta(condenseKey, { set: texts }))
}

/** 改一个（悬浮面板里正在打字 / 刚保存） */
export function setCondenseText(view: EditorView, markValue: string, sentence: string): void {
  if (!markValue) return
  if ((condenseKey.getState(view.state)?.texts.get(markValue) ?? '') === sentence) return
  view.dispatch(view.state.tr.setMeta(condenseKey, { put: [markValue, sentence] }))
}

/** 鼠标停在哪个锚点词上（传它的记号值，和那个词的元素——用来取字体、量字宽）；挪开了传 '' */
export function setCondenseActive(view: EditorView, markValue: string, el?: Element | null): void {
  if ((condenseKey.getState(view.state)?.active ?? '') === markValue) return
  // 字体取这个词所在的那一行的（词自己可能带粗体之类，量普通字要用外面那层的）
  const host = el?.parentElement ?? null
  let font = ''
  if (markValue && host) {
    // 不直接读 font 这个简写：有的字体设置下浏览器给的是空串。自己拼一个
    const cs = getComputedStyle(host)
    font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
  }
  view.dispatch(view.state.tr.setMeta(condenseKey, { active: markValue, font }))
}
