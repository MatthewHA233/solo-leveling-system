// ══════════════════════════════════════════════
// 从一页正文里对出索引（纯函数）：照电脑端后端 notes_index.rs 的 push_atoms / walk_blocks 逐条抄
//   电脑端每次存正文时把这些对进 note_blocks / note_refs / note_thoughts 三张表；手机上的笔记库不建这几张表，
//   要用的时候拿正文现算（notes-server.ts 答锚点统计、谁引用了它、锚点句、想法卡片都靠它）。
//   · 每一块的纯文字：# 引用、@ 页面在里面是记号 #id / @id，给人看之前用 resolveRefTokens 换成标题
//   · 引用：原文里标成锚点的词（anchorHl 样式）、行内 # 引用（anchorRef）、锚点意图（intent 带 anchorId）
//     按（块, 锚点, 句子, 批注）去重，同一个键数几处；词取第一次出现的
//   · 批注：thought 样式的字是批注的话，thoughtHl… 样式是它涂上的原文
//   样式名、行内件名和电脑端 editor/note-schema.tsx、后端 notes_index.rs 一致，改要一起改。
// ══════════════════════════════════════════════

type Loose = Record<string, unknown>

const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)

export const REF_OPEN = ''
export const REF_CLOSE = ''

const STYLE_THOUGHT = 'thought'
const STYLE_ANCHOR_HL = 'anchorHl'
const STYLE_THOUGHT_HLS = ['thoughtHl', 'thoughtHl2', 'thoughtHl3', 'thoughtHl4'] as const
const INTENT_PICK_LATER = 'pick'

type Atom =
  | { readonly kind: 'text'; readonly text: string; readonly thought: string; readonly hls: readonly string[]; readonly mark: string }
  | { readonly kind: 'ref'; readonly anchor: string; readonly sentence: string }
  | { readonly kind: 'mention'; readonly page: string }
  | { readonly kind: 'other' }

const str = (v: unknown, key: string): string => (isObj(v) && typeof v[key] === 'string' ? (v[key] as string) : '')
const styleValue = (item: Loose, key: string): string => str(item.styles, key)

function pushAtoms(items: unknown, out: Atom[]): void {
  if (typeof items === 'string') {
    out.push({ kind: 'text', text: items, thought: '', hls: [], mark: '' })
    return
  }
  if (!Array.isArray(items)) return
  for (const item of items) {
    if (typeof item === 'string') {
      out.push({ kind: 'text', text: item, thought: '', hls: [], mark: '' })
      continue
    }
    if (!isObj(item)) { out.push({ kind: 'other' }); continue }
    switch (item.type) {
      case 'text':
        out.push({
          kind: 'text',
          text: typeof item.text === 'string' ? item.text : '',
          thought: styleValue(item, STYLE_THOUGHT),
          hls: STYLE_THOUGHT_HLS.map((k) => styleValue(item, k)).filter(Boolean),
          mark: styleValue(item, STYLE_ANCHOR_HL).trim(),
        })
        break
      case 'link':
        if (item.content !== undefined) pushAtoms(item.content, out)
        break
      case 'anchorRef': {
        const anchor = str(item.props, 'anchorId')
        out.push(anchor ? { kind: 'ref', anchor, sentence: str(item.props, 'sentenceId') } : { kind: 'other' })
        break
      }
      case 'intent': {
        const anchor = str(item.props, 'anchorId')
        out.push(anchor && anchor !== INTENT_PICK_LATER ? { kind: 'ref', anchor, sentence: str(item.props, 'sentenceId') } : { kind: 'other' })
        break
      }
      case 'pageMention': {
        const page = str(item.props, 'pageId')
        out.push(page ? { kind: 'mention', page } : { kind: 'other' })
        break
      }
      default:
        out.push({ kind: 'other' })
    }
  }
}

/** 一块的行内内容拆成几串：普通块一串，表格每个单元格一串 */
function inlineRuns(content: unknown): Atom[][] {
  if (content == null) return []
  if (Array.isArray(content) || typeof content === 'string') {
    const run: Atom[] = []
    pushAtoms(content, run)
    return [run]
  }
  if (!isObj(content) || content.type !== 'tableContent') return []
  const runs: Atom[][] = []
  for (const row of Array.isArray(content.rows) ? content.rows : []) {
    for (const cell of isObj(row) && Array.isArray(row.cells) ? row.cells : []) {
      const inner = Array.isArray(cell) ? cell : isObj(cell) ? cell.content : undefined
      const run: Atom[] = []
      if (inner !== undefined) pushAtoms(inner, run)
      runs.push(run)
    }
  }
  return runs
}

function atomText(a: Atom): string {
  switch (a.kind) {
    case 'text': return a.text
    case 'ref': return `${REF_OPEN}#${a.anchor}${REF_CLOSE}`
    case 'mention': return `${REF_OPEN}@${a.page}${REF_CLOSE}`
    default: return ''
  }
}

function neighborThought(run: readonly Atom[], i: number, forward: boolean): string {
  for (let j = i + (forward ? 1 : -1); j >= 0 && j < run.length; j += forward ? 1 : -1) {
    const a = run[j]
    if (a.kind === 'text') return a.thought
    if (a.kind === 'other') return ''
  }
  return ''
}

export interface IndexedBlock {
  readonly id: string
  readonly parentId: string | null
  /** 文档里的先后（深度优先，从 0 起） */
  readonly seq: number
  readonly type: string
  readonly props: Loose
  /** 纯文字，# 引用 / @ 页面是记号（表格的单元格用 | 连起来） */
  readonly text: string
}

export interface IndexedRef {
  readonly blockId: string
  readonly anchorId: string
  readonly sentenceId: string
  /** 这处引用在哪条批注里（'' = 不在） */
  readonly thoughtId: string
  /** 原文里被标的那几个字（行内 # 引用、锚点意图是 ''） */
  readonly word: string
  readonly count: number
}

export interface IndexedThought {
  readonly id: string
  /** 批注的话所在的块（没写话的批注是它涂的第一块） */
  readonly blockId: string
  /** 它涂过的那几块（按先后） */
  readonly quoteBlocks: readonly string[]
  readonly text: string
  readonly quote: string
}

export interface PageIndexData {
  readonly blocks: readonly IndexedBlock[]
  readonly refs: readonly IndexedRef[]
  readonly thoughts: readonly IndexedThought[]
}

interface Draft {
  readonly id: string
  readonly textParts: [string, string][]
  readonly quoteParts: [string, string[]][]
}

function stripBrackets(s: string): string {
  const t = s.trim()
  const chars = [...t]
  if (chars.length < 2) return t
  const first = chars[0]
  const last = chars[chars.length - 1]
  if ((first === '（' || first === '(') && (last === '）' || last === ')')) return chars.slice(1, -1).join('').trim()
  return t
}

function draftText(d: Draft): string {
  let out = ''
  let last: string | null = null
  for (const [block, part] of d.textParts) {
    if (last != null && last !== block) out += '\n'
    out += part
    last = block
  }
  return stripBrackets(out)
}

function draftQuote(d: Draft): string {
  return d.quoteParts
    .map(([, pieces]) => pieces.map((p) => p.trim()).filter(Boolean).join(' … '))
    .filter(Boolean)
    .join('\n')
}

/** 一页正文 → 块、引用、批注（照 notes_index.rs extract） */
export function indexContent(content: readonly unknown[]): PageIndexData {
  const blocks: IndexedBlock[] = []
  const refKeys: string[] = []
  const refs = new Map<string, { blockId: string; anchorId: string; sentenceId: string; thoughtId: string; word: string; count: number }>()
  const drafts: Draft[] = []
  const draftIndex = new Map<string, Draft>()
  const seenIds = new Set<string>()
  let seq = 0
  let lastWordKey: string | null = null

  const draft = (id: string): Draft => {
    let d = draftIndex.get(id)
    if (!d) {
      d = { id, textParts: [], quoteParts: [] }
      draftIndex.set(id, d)
      drafts.push(d)
    }
    return d
  }
  const addRef = (blockId: string, anchorId: string, sentenceId: string, thoughtId: string, word: string | null) => {
    const key = [blockId, anchorId, sentenceId, thoughtId].join('\u0001')
    const hit = refs.get(key)
    if (hit) {
      hit.count += 1
    } else {
      refKeys.push(key)
      refs.set(key, { blockId, anchorId, sentenceId, thoughtId, word: word ?? '', count: 1 })
    }
    lastWordKey = word != null && !hit ? key : null
  }

  const walk = (list: unknown, parentId: string | null) => {
    if (!Array.isArray(list)) return
    for (const block of list) {
      if (!isObj(block)) continue
      const id = typeof block.id === 'string' ? block.id : ''
      // 电脑端存的时候会给没有 id、重复 id 的块补 id；这里只跳过（手机上不改正文）
      if (!id || seenIds.has(id)) continue
      seenIds.add(id)
      const runs = inlineRuns(block.content)
      const text = runs.map((run) => run.map(atomText).join('')).join(' | ')

      for (const run of runs) {
        let prevHls: readonly string[] = []
        let prevMark = ''
        run.forEach((atom, i) => {
          if (atom.kind === 'text') {
            if (atom.mark && atom.mark !== prevMark) {
              const [anchor, sentence = ''] = atom.mark.split(/\s+/)
              if (anchor) addRef(id, anchor, sentence, atom.thought, atom.text)
            } else if (atom.mark && lastWordKey) {
              const r = refs.get(lastWordKey)
              if (r) r.word += atom.text
            }
            prevMark = atom.mark
            if (atom.thought) draft(atom.thought).textParts.push([id, atom.text])
            for (const hl of atom.hls) {
              const d = draft(hl)
              const lastPart = d.quoteParts[d.quoteParts.length - 1]
              const sameBlock = lastPart != null && lastPart[0] === id
              if (sameBlock && prevHls.includes(hl)) {
                const pieces = lastPart[1]
                pieces[pieces.length - 1] += atom.text
              } else if (sameBlock) {
                lastPart[1].push(atom.text)
              } else {
                d.quoteParts.push([id, [atom.text]])
              }
            }
            prevHls = atom.hls
            return
          }
          if (atom.kind === 'ref') {
            const left = neighborThought(run, i, false)
            const right = neighborThought(run, i, true)
            const inside = left && left === right ? left : ''
            if (inside) draft(inside).textParts.push([id, atomText(atom)])
            addRef(id, atom.anchor, atom.sentence, inside, null)
            prevHls = []
            prevMark = ''
            return
          }
          if (atom.kind === 'mention') {
            const left = neighborThought(run, i, false)
            const right = neighborThought(run, i, true)
            if (left && left === right) draft(left).textParts.push([id, atomText(atom)])
            prevHls = []
            return
          }
          prevHls = []
        })
      }

      blocks.push({
        id,
        parentId,
        seq: seq++,
        type: typeof block.type === 'string' ? block.type : '',
        props: isObj(block.props) ? block.props : {},
        text,
      })
      walk(block.children, id)
    }
  }
  walk(content, null)

  const thoughts: IndexedThought[] = []
  for (const d of drafts) {
    const t = draftText(d)
    const q = draftQuote(d)
    if (!t && !q) continue
    const blockId = d.textParts[0]?.[0] ?? d.quoteParts[0]?.[0] ?? ''
    const quoteBlocks: string[] = []
    for (const [block] of d.quoteParts) if (!quoteBlocks.includes(block)) quoteBlocks.push(block)
    thoughts.push({ id: d.id, blockId, quoteBlocks, text: t, quote: q })
  }
  return {
    blocks,
    refs: refKeys.map((k) => {
      const r = refs.get(k) as IndexedRef
      return { ...r, word: r.word.trim() }
    }),
    thoughts,
  }
}

/** `#id` → `#标题`，`@id` → `@标题`（照 resolve_ref_tokens） */
export function resolveRefTokens(text: string, titles: ReadonlyMap<string, string>): string {
  if (!text.includes(REF_OPEN)) return text
  let out = ''
  let rest = text
  for (;;) {
    const start = rest.indexOf(REF_OPEN)
    if (start < 0) break
    out += rest.slice(0, start)
    const after = rest.slice(start + REF_OPEN.length)
    const end = after.indexOf(REF_CLOSE)
    if (end < 0) {
      rest = after
      continue
    }
    const token = after.slice(0, end)
    const sigil = token.charAt(0) || '#'
    const id = token.slice(1)
    const title = titles.get(id)?.trim()
    out += sigil + (title || (sigil === '#' ? '已删除的锚点' : '已删除的页面'))
    rest = after.slice(end + REF_CLOSE.length)
  }
  return out + rest
}

/** 去掉记号（给只要字的地方用） */
export function stripRefTokens(text: string): string {
  return text.replace(/[^]*/g, '')
}
