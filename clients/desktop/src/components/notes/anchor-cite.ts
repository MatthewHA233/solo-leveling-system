// 把一处「提到」引到某条锚点句上：先看它前后说了什么（旁观），再决定它说的是这个锚点的哪一句。
//   引过去 = 在原文那一块里，把那个词标成这个锚点、并点到那一句（样式 anchorHl = 「锚点 id 句子 id」）。
//   标完它就从「提到」变成了「引用」，锚点句后面的引用数跟着加一。
//   和 anchor-outline.ts 一样不开编辑器：读出整页正文、动那一块、整页存回去。

import { fetchNotePage, updateNotePage } from '../../lib/notes-api'
import { blocksToText } from './note-model'
import { announceIndexChanged, announcePageReplaced, flushOpenPage } from './notes-store'

interface Block {
  id?: string
  type?: string
  props?: Record<string, unknown>
  content?: unknown
  children?: Block[]
}

interface TextRun {
  type: 'text'
  text: string
  styles: Record<string, unknown>
}

const ANCHOR_STYLE = 'anchorHl'

function plain(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('')
}

function flatten(blocks: readonly Block[], out: Block[] = []): Block[] {
  for (const b of blocks) {
    out.push(b)
    flatten(b.children ?? [], out)
  }
  return out
}

export interface MentionContext {
  /** 前面几块的字（空的块不算） */
  readonly before: readonly string[]
  readonly self: string
  readonly after: readonly string[]
}

/** 这一处提到的前后文：那一块，加上它前面、后面各几块有字的 */
export async function fetchMentionContext(pageId: string, blockId: string, radius = 2): Promise<MentionContext> {
  const page = await fetchNotePage(pageId)
  const lines = flatten(page.content as Block[])
    .map((b) => ({ id: b.id ?? '', text: plain(b.content).trim() }))
    .filter((l) => l.text !== '' || l.id === blockId)
  const at = lines.findIndex((l) => l.id === blockId)
  if (at < 0) throw new Error('原文里的这一块已经不在了')
  return {
    before: lines.slice(Math.max(0, at - radius), at).map((l) => l.text),
    self: lines[at].text,
    after: lines.slice(at + 1, at + 1 + radius).map((l) => l.text),
  }
}

/** 在一块的行内文字里，把第一处还没标过锚点的那个词切出来标上。找不到返回 null */
function markWord(content: unknown, word: string, value: string): unknown[] | null {
  if (!Array.isArray(content)) return null
  const needle = word.toLowerCase()
  const out: unknown[] = []
  let done = false
  for (const item of content) {
    const run = item as Partial<TextRun>
    const usable = !done && run?.type === 'text' && typeof run.text === 'string' && !(run.styles && ANCHOR_STYLE in run.styles)
    const at = usable ? (run.text as string).toLowerCase().indexOf(needle) : -1
    if (at < 0) { out.push(item); continue }
    const text = run.text as string
    const styles = run.styles ?? {}
    if (at > 0) out.push({ type: 'text', text: text.slice(0, at), styles })
    out.push({ type: 'text', text: text.slice(at, at + word.length), styles: { ...styles, [ANCHOR_STYLE]: value } })
    if (at + word.length < text.length) out.push({ type: 'text', text: text.slice(at + word.length), styles })
    done = true
  }
  return done ? out : null
}

/**
 * 这个词已经标成了这个锚点（比如只标了锚点、没点到句子，或者点到的那句已经删了）：改成指向 value。
 * 只认整段字就是这个词的那一处。找不到返回 null
 */
function repointWord(content: unknown, word: string, anchorId: string, value: string): unknown[] | null {
  if (!Array.isArray(content)) return null
  const needle = word.toLowerCase()
  let done = false
  const out = content.map((item) => {
    const run = item as Partial<TextRun>
    const current = run?.styles?.[ANCHOR_STYLE]
    if (done || run?.type !== 'text' || typeof current !== 'string' || current.split(' ')[0] !== anchorId) return item
    if ((run.text ?? '').trim().toLowerCase() !== needle) return item
    done = true
    return { ...run, styles: { ...run.styles, [ANCHOR_STYLE]: value } }
  })
  return done ? out : null
}

function mapBlock(blocks: readonly Block[], id: string, change: (b: Block) => Block): { blocks: Block[]; hit: boolean } {
  let hit = false
  const out = blocks.map((b) => {
    if (b.id === id) { hit = true; return change(b) }
    const inner = mapBlock(b.children ?? [], id, change)
    if (!inner.hit) return b
    hit = true
    return { ...b, children: inner.blocks }
  })
  return { blocks: out, hit }
}

/**
 * 把原文某一块里的那个词引到一条锚点句上。sentenceId 传空串 = 只标成这个锚点，不点到哪一句。
 * 那一块里这个词已经都标过了、或者那一块不是普通文字（表格之类）时抛错。
 */
export async function citeMention(pageId: string, blockId: string, word: string, anchorId: string, sentenceId: string): Promise<void> {
  const [outcome] = await citeMentions(pageId, [{ blockId, word, anchorId, sentenceId }])
  if (outcome.error) throw new Error(outcome.error)
}

/** 原文里要标的一处：哪一块里的哪个词，标成哪个锚点、点到哪一句（sentenceId 空串 = 不点到句子） */
export interface CiteMark {
  readonly blockId: string
  readonly word: string
  readonly anchorId: string
  readonly sentenceId: string
}

export interface CiteOutcome {
  readonly mark: CiteMark
  /** null = 标上了 */
  readonly error: string | null
}

/**
 * 在同一页里一次标好几处：读一次、存一次（Fairy 成批建锚点时一个视频要标几十处）。每一处各自成功或失败。
 * 先找这一块里还没标过的这个词；没有的话，这个词已经标成了同一个锚点的，改成点到这一句。
 */
export async function citeMentions(pageId: string, marks: readonly CiteMark[]): Promise<CiteOutcome[]> {
  // 原文那一页要是正开着，先让它把没存的改动存掉
  await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  let blocks = page.content as Block[]
  const outcomes: CiteOutcome[] = []
  for (const mark of marks) {
    const word = mark.word.trim()
    if (!word) {
      outcomes.push({ mark, error: '不知道该标哪个词' })
      continue
    }
    const value = mark.sentenceId ? `${mark.anchorId} ${mark.sentenceId}` : mark.anchorId
    let marked = false
    const next = mapBlock(blocks, mark.blockId, (b) => {
      const content = markWord(b.content, word, value) ?? repointWord(b.content, word, mark.anchorId, value)
      if (!content) return b
      marked = true
      return { ...b, content }
    })
    if (!next.hit) {
      outcomes.push({ mark, error: '原文里的这一块已经不在了' })
    } else if (!marked) {
      outcomes.push({ mark, error: `这一块里没有还能标的「${word}」（可能已经标成了别的锚点，或者它在表格里）` })
    } else {
      blocks = next.blocks
      outcomes.push({ mark, error: null })
    }
  }
  if (outcomes.some((o) => o.error === null)) {
    await updateNotePage(pageId, { content: blocks, contentText: blocksToText(blocks) })
    announcePageReplaced(pageId)
    announceIndexChanged()
  }
  return outcomes
}

/**
 * 取消原文某一块里的引用。
 *   unpin  ：不再点到那一句，但这个词还是标成这个锚点（它会落到锚点页底下「还没点到哪一句的引用」里）
 *   remove ：连锚点的标记一起去掉（这一处回到「提到」里）
 * sentenceId 给了就只动点到这一句的；空串 = 这一块里这个锚点的标记都算。
 */
export async function unciteMention(
  pageId: string, blockId: string, anchorId: string, sentenceId: string, mode: 'unpin' | 'remove',
): Promise<void> {
  await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  let touched = 0
  const hits = (value: unknown): boolean => {
    if (typeof value !== 'string') return false
    const [a, s = ''] = value.split(' ')
    return a === anchorId && (sentenceId === '' || s === sentenceId)
  }
  const next = mapBlock(page.content as Block[], blockId, (b) => {
    if (!Array.isArray(b.content)) return b
    const content = b.content.map((item) => {
      const run = item as { type?: string; styles?: Record<string, unknown>; props?: Record<string, unknown> }
      // 现在的做法：文字样式 anchorHl
      if (run.type === 'text' && run.styles && hits(run.styles[ANCHOR_STYLE])) {
        touched += 1
        const { [ANCHOR_STYLE]: _gone, ...rest } = run.styles
        return { ...run, styles: mode === 'unpin' ? { ...rest, [ANCHOR_STYLE]: anchorId } : rest }
      }
      // 老的行内引用（anchorRef）：只能取消点到哪一句，整个去掉要到原文里删
      if (run.type === 'anchorRef' && run.props?.anchorId === anchorId
        && (sentenceId === '' || run.props?.sentenceId === sentenceId)) {
        if (mode === 'remove') throw new Error('这是一处老式的行内引用，请到原文里把它删掉')
        touched += 1
        return { ...run, props: { ...run.props, sentenceId: '' } }
      }
      return item
    })
    return { ...b, content }
  })
  if (!next.hit) throw new Error('原文里的这一块已经不在了')
  if (touched === 0) throw new Error('这一块里没找到这处引用（可能已经取消过了）')
  await updateNotePage(pageId, { content: next.blocks, contentText: blocksToText(next.blocks) })
  announcePageReplaced(pageId)
  announceIndexChanged()
}
