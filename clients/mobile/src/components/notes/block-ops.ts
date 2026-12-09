// ══════════════════════════════════════════════
// 手机端对笔记正文（BlockNote 的块数组）做的几样事，都是纯函数：
//   · 找块、判断一块能不能在手机上改（只有不带任何标记的纯文字块能改，带锚点 / 批注 / 样式的只读，免得改坏）
//   · 改动：改一块的字、勾选待办、在页尾接一块。改动按块 id 落，推给电脑前先拿电脑上最新的正文再落一遍
//   · 从正文里抽出引用了哪些锚点、写了哪些锚点句（手机上离线也能看「谁引用了它」）
//   样式名、行内件名和桌面端 editor/note-schema.tsx、后端 notes_index.rs 一致
// ══════════════════════════════════════════════

type Loose = Record<string, unknown>

const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)

export interface NoteBlock {
  readonly id: string
  readonly type: string
  readonly props: Loose
  readonly content: unknown
  readonly children: readonly NoteBlock[]
}

/** 库里的块数组 → 统一形状（缺的字段补空） */
export function asBlocks(list: readonly unknown[] | undefined): NoteBlock[] {
  if (!Array.isArray(list)) return []
  return list.filter(isObj).map((b) => ({
    id: typeof b.id === 'string' ? b.id : '',
    type: typeof b.type === 'string' ? b.type : 'paragraph',
    props: isObj(b.props) ? b.props : {},
    content: b.content,
    children: asBlocks(Array.isArray(b.children) ? b.children : []),
  }))
}

export function findBlock(blocks: readonly NoteBlock[], id: string): NoteBlock | null {
  for (const b of blocks) {
    if (b.id === id) return b
    const hit = findBlock(b.children, id)
    if (hit) return hit
  }
  return null
}

/** 某一块落在第几个顶层块里（跳到某一块时滚到那里） */
export function topLevelIndexOf(blocks: readonly NoteBlock[], id: string): number {
  return blocks.findIndex((b) => b.id === id || findBlock(b.children, id) != null)
}

// ── 行内内容 ──

export function inlineItems(content: unknown): unknown[] {
  if (typeof content === 'string') return [{ type: 'text', text: content, styles: {} }]
  return Array.isArray(content) ? content : []
}

function itemText(item: unknown): string {
  if (typeof item === 'string') return item
  if (!isObj(item)) return ''
  if (item.type === 'text' && typeof item.text === 'string') return item.text
  if (item.type === 'link') return inlineItems(item.content).map(itemText).join('')
  return ''
}

export function inlinePlainText(content: unknown): string {
  if (isObj(content) && content.type === 'tableContent') {
    const rows = Array.isArray(content.rows) ? content.rows : []
    return rows.map((row) => {
      const cells = isObj(row) && Array.isArray(row.cells) ? row.cells : []
      return cells.map((cell) => inlinePlainText(isObj(cell) ? cell.content : cell)).join(' | ')
    }).join('\n')
  }
  return inlineItems(content).map(itemText).join('')
}

/** 全是不带样式的纯文字（空也算） */
export function isPlainInline(content: unknown): boolean {
  if (content == null) return true
  if (typeof content === 'string') return true
  if (!Array.isArray(content)) return false
  return content.every((item) => {
    if (typeof item === 'string') return true
    if (!isObj(item) || item.type !== 'text') return false
    const styles = isObj(item.styles) ? item.styles : {}
    return Object.values(styles).every((v) => v === undefined || v === false || v === '')
  })
}

/** 手机上能改字的块：这几种，并且里面只有纯文字 */
const EDITABLE_TYPES = new Set([
  'paragraph', 'heading', 'bulletListItem', 'numberedListItem', 'checkListItem', 'toggleListItem',
  'quote', 'codeBlock', 'anchorSentence', 'topic', 'callout',
])

export function isEditableBlock(b: NoteBlock): boolean {
  return EDITABLE_TYPES.has(b.type) && isPlainInline(b.content)
}

export const textContent = (text: string) => (text ? [{ type: 'text', text, styles: {} }] : [])

// ── 新块 ──

/** BlockNote 的块 id 是 uuid v4 */
export function newBlockId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

export function paragraphBlock(text: string): Loose {
  return {
    id: newBlockId(),
    type: 'paragraph',
    props: { textColor: 'default', backgroundColor: 'default', textAlignment: 'left' },
    content: textContent(text),
    children: [],
  }
}

/** 锚点句块：category = motive / view / practice（'' = 未分类），yields 留空 */
export function anchorSentenceBlock(text: string, category: string): Loose {
  return {
    id: newBlockId(),
    type: 'anchorSentence',
    props: { category, yields: '' },
    content: textContent(text),
    children: [],
  }
}

// ── 改动 ──

/** 手机上的一次改动。页面改动推给电脑时按块 id 落在电脑上最新的正文上 */
export type NoteOp =
  | { readonly kind: 'editText'; readonly pageId: string; readonly blockId: string; readonly text: string }
  | { readonly kind: 'setChecked'; readonly pageId: string; readonly blockId: string; readonly checked: boolean }
  | { readonly kind: 'appendBlock'; readonly pageId: string; readonly block: Loose }
  | { readonly kind: 'createThought'; readonly tempId: string; readonly text: string; readonly createdAt: string }

export type PageOp = Exclude<NoteOp, { kind: 'createThought' }>

/** 按 id 改一块（不管多深）；返回新数组和改没改到 */
export function mapBlock(list: readonly unknown[], id: string, fn: (b: Loose) => Loose | null): { list: unknown[]; hit: boolean } {
  let hit = false
  const out = list.map((raw) => {
    if (hit || !isObj(raw)) return raw
    if (raw.id === id) {
      const next = fn(raw)
      if (next) hit = true
      return next ?? raw
    }
    if (Array.isArray(raw.children)) {
      const sub = mapBlock(raw.children, id, fn)
      if (sub.hit) {
        hit = true
        return { ...raw, children: sub.list }
      }
    }
    return raw
  })
  return { list: out, hit }
}

function hasBlock(list: readonly unknown[], id: string): boolean {
  return list.some((raw) => isObj(raw) && (raw.id === id || (Array.isArray(raw.children) && hasBlock(raw.children, id))))
}

/**
 * 把一次改动落到正文上。applied = false：那一块不在了，或者在电脑上已经被标了锚点 / 批注（手机上不能再按纯文字改）。
 * 接一块时那一块已经在了（上次推到一半）算已经落过。
 */
export function applyPageOp(content: readonly unknown[], op: PageOp): { content: unknown[]; applied: boolean } {
  switch (op.kind) {
    case 'editText': {
      const r = mapBlock(content, op.blockId, (b) => (isPlainInline(b.content) ? { ...b, content: textContent(op.text) } : null))
      return { content: r.list, applied: r.hit }
    }
    case 'setChecked': {
      const r = mapBlock(content, op.blockId, (b) => ({ ...b, props: { ...(isObj(b.props) ? b.props : {}), checked: op.checked } }))
      return { content: r.list, applied: r.hit }
    }
    case 'appendBlock': {
      const id = typeof op.block.id === 'string' ? op.block.id : ''
      if (id && hasBlock(content, id)) return { content: [...content], applied: true }
      return { content: [...content, op.block], applied: true }
    }
  }
}

// ── 从正文里抽出来的东西 ──

/** 正文里一处指向锚点的地方 */
export interface PageRef {
  readonly anchorId: string
  /** 点到了哪一句（'' = 整个锚点） */
  readonly sentenceId: string
  /** 原文里被标的那几个字（行内引用、锚点意图是 ''） */
  readonly word: string
  readonly blockId: string
  readonly blockText: string
}

/** 锚点页里的一句锚点句 */
export interface PageSentence {
  readonly blockId: string
  readonly text: string
  readonly category: string
  /** 这一句产生了哪几个锚点 */
  readonly yields: readonly string[]
}

export interface PageExtract {
  readonly refs: readonly PageRef[]
  readonly sentences: readonly PageSentence[]
}

export const EMPTY_EXTRACT: PageExtract = { refs: [], sentences: [] }

function styleValue(item: Loose, key: string): string {
  const styles = isObj(item.styles) ? item.styles : {}
  const v = styles[key]
  return typeof v === 'string' ? v.trim() : ''
}

function refsInInline(content: unknown, blockId: string, blockText: string, out: PageRef[]): void {
  // 连着几段字带同一个锚点记号算一处
  let run: { value: string; word: string } | null = null
  const flush = () => {
    if (!run) return
    const [anchorId, sentenceId = ''] = run.value.split(/\s+/)
    if (anchorId) out.push({ anchorId, sentenceId, word: run.word, blockId, blockText })
    run = null
  }
  const walk = (items: unknown[]) => {
    for (const item of items) {
      if (!isObj(item)) continue
      if (item.type === 'text') {
        const mark = styleValue(item, 'anchorHl')
        const text = typeof item.text === 'string' ? item.text : ''
        if (mark && run && run.value === mark) run.word += text
        else {
          flush()
          if (mark) run = { value: mark, word: text }
        }
        continue
      }
      flush()
      if (item.type === 'link') {
        walk(inlineItems(item.content))
        flush()
        continue
      }
      if (item.type === 'anchorRef' || item.type === 'intent') {
        const props = isObj(item.props) ? item.props : {}
        const anchorId = typeof props.anchorId === 'string' ? props.anchorId : ''
        const sentenceId = typeof props.sentenceId === 'string' ? props.sentenceId : ''
        if (anchorId && anchorId !== 'pick') out.push({ anchorId, sentenceId, word: '', blockId, blockText })
      }
    }
    flush()
  }
  walk(inlineItems(content))
}

export function extractPage(content: readonly unknown[]): PageExtract {
  const refs: PageRef[] = []
  const sentences: PageSentence[] = []
  const walk = (blocks: readonly NoteBlock[]) => {
    for (const b of blocks) {
      const text = inlinePlainText(b.content)
      if (isObj(b.content) && (b.content as Loose).type === 'tableContent') {
        const rows = Array.isArray((b.content as Loose).rows) ? ((b.content as Loose).rows as unknown[]) : []
        for (const row of rows) {
          const cells = isObj(row) && Array.isArray(row.cells) ? row.cells : []
          for (const cell of cells) refsInInline(isObj(cell) ? cell.content : cell, b.id, text, refs)
        }
      } else {
        refsInInline(b.content, b.id, text, refs)
      }
      if (b.type === 'anchorSentence') {
        const yields = typeof b.props.yields === 'string' ? b.props.yields.split(',').map((s) => s.trim()).filter(Boolean) : []
        sentences.push({ blockId: b.id, text, category: typeof b.props.category === 'string' ? b.props.category : '', yields })
      }
      walk(b.children)
    }
  }
  walk(asBlocks(content))
  return { refs, sentences }
}
