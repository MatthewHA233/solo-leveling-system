// Fairy 成批建锚点、写锚点句、把原文里的词标过去（lib/agent/agent-tools-anchors.ts 的 SaveAnchors 用）。
//   照主人自己整理视频的样子：领域 → 分组锚点 → 一个个锚点，每个锚点底下一两句「原文说它什么」的锚点句，
//   原文里说到它的那个词标到这一句上。原文写的和锚点名不一样（原文「C分级」、锚点「Rank C角色」），
//   那个写法记成锚点的别的说法（主人在锚点浮窗里也是这么添的）。
//   不开编辑器：读出整页正文、改、整页存回去；正开着的页面先让它把没存的存掉，存完让它重读。
//   不重复：同一个上级底下已有同名锚点就接着用；锚点页里已有一模一样的句子就用那一句。

import { createNotePage, fetchNotePage, fetchNotePages, updateNotePage, type NotePageMeta } from '../../lib/notes-api'
import { citeMentions, type CiteMark } from './anchor-cite'
import { blocksToText } from './note-model'
import { announceIndexChanged, announcePageReplaced, announcePagesChanged, flushOpenPage } from './notes-store'

export interface SourceSpot {
  readonly pageId: string
  readonly blockId: string
  /** 那一块里实际写着的字 */
  readonly word: string
}

export interface SentenceInput {
  readonly text: string
  /** motive / view / practice / '' */
  readonly category: string
  readonly source: SourceSpot | null
}

export interface AnchorInput {
  readonly name: string
  readonly aliases: readonly string[]
  readonly sentences: readonly SentenceInput[]
  /** 只把原文那个词标成这个锚点、不点到哪一句 */
  readonly source: SourceSpot | null
  readonly children: readonly AnchorInput[]
}

export interface AnchorOutcome {
  readonly name: string
  readonly id: string
  readonly created: boolean
  /** 和输入的 sentences 一一对应 */
  readonly sentenceIds: readonly string[]
  /** 其中有几句是锚点页里原来就有的 */
  readonly reused: number
  readonly aliasesAdded: readonly string[]
  readonly linked: number
  readonly linkErrors: readonly string[]
  readonly children: readonly AnchorOutcome[]
}

interface Block {
  id?: string
  type?: string
  props?: Record<string, unknown>
  content?: unknown
  children?: Block[]
}

/** 一页里带上的锚点和句子：先建好、写好，最后统一标原文、补别的说法 */
interface Draft {
  name: string
  id: string
  created: boolean
  sentenceIds: string[]
  reused: number
  aliases: string[]
  aliasesAdded: string[]
  linked: number
  linkErrors: string[]
  children: Draft[]
}

interface PendingMark {
  readonly draft: Draft
  readonly pageId: string
  readonly mark: CiteMark
}

const norm = (s: string) => s.trim().toLowerCase()

function plain(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('').trim()
}

/** 锚点页里已有的锚点句：字 → 块 id（嵌在话题底下的也算） */
function existingSentences(blocks: readonly Block[], out = new Map<string, string>()): Map<string, string> {
  for (const b of blocks) {
    if (b.type === 'anchorSentence' && b.id) {
      const text = norm(plain(b.content))
      if (text && !out.has(text)) out.set(text, b.id)
    }
    existingSentences(b.children ?? [], out)
  }
  return out
}

const isEmptySentence = (b: Block) => b.type === 'anchorSentence' && plain(b.content) === '' && (b.children ?? []).length === 0

function mergeAliases(current: readonly string[], extra: readonly string[], title: string): { all: string[]; added: string[] } {
  const all = [...current]
  const added: string[] = []
  for (const raw of extra) {
    const a = raw.trim()
    if (!a || norm(a) === norm(title) || all.some((x) => norm(x) === norm(a))) continue
    all.push(a)
    added.push(a)
  }
  return { all, added }
}

/** 建好（或找到）一个锚点，写上句子和明说的别的说法；原文要标的几处记进 pending */
async function ensureAnchor(
  parentId: string | null, input: AnchorInput, pages: NotePageMeta[], pending: PendingMark[],
): Promise<Draft> {
  const name = input.name.trim()
  const hit = pages.find((p) => p.kind === 'anchor' && p.deletedAt === null && p.parentId === parentId && norm(p.title) === norm(name))
  let id = hit?.id ?? ''
  const created = !hit
  if (!hit) {
    const made = await createNotePage(parentId, { title: name, kind: 'anchor' })
    pages.push(made)
    id = made.id
  }
  const title = hit?.title ?? name

  await flushOpenPage(id)
  const page = await fetchNotePage(id)
  const blocks = page.content as Block[]
  const known = existingSentences(blocks)
  const sentenceIds: string[] = []
  const added: Block[] = []
  let reused = 0
  for (const s of input.sentences) {
    const text = s.text.trim()
    const same = known.get(norm(text))
    if (same) {
      sentenceIds.push(same)
      reused += 1
      continue
    }
    const block: Block = { id: crypto.randomUUID(), type: 'anchorSentence', props: { category: s.category }, content: [{ type: 'text', text, styles: {} }], children: [] }
    known.set(norm(text), block.id as string)
    sentenceIds.push(block.id as string)
    added.push(block)
  }
  const aliases = mergeAliases(page.aliases, input.aliases, title)
  if (added.length > 0 || aliases.added.length > 0) {
    // 新建锚点时自带的空句不留（和 anchor-sentence-store 的 writeAnchorSentence 一样）
    const content = added.length > 0 ? [...blocks.filter((b) => !isEmptySentence(b)), ...added] : blocks
    await updateNotePage(id, {
      ...(added.length > 0 ? { content, contentText: blocksToText(content) } : {}),
      ...(aliases.added.length > 0 ? { aliases: aliases.all } : {}),
    })
    announcePageReplaced(id)
  }

  const draft: Draft = {
    name: title, id, created, sentenceIds, reused, aliases: aliases.all, aliasesAdded: aliases.added,
    linked: 0, linkErrors: [], children: [],
  }
  const spot = (s: SourceSpot, sentenceId: string): PendingMark => ({
    draft, pageId: s.pageId, mark: { blockId: s.blockId, word: s.word, anchorId: id, sentenceId },
  })
  input.sentences.forEach((s, i) => { if (s.source) pending.push(spot(s.source, sentenceIds[i])) })
  if (input.source) pending.push(spot(input.source, ''))
  for (const child of input.children) draft.children.push(await ensureAnchor(id, child, pages, pending))
  return draft
}

/** 原文按页标：每页读一次、存一次。标上了、且原文的字和锚点名不一样的，记成别的说法 */
async function applyMarks(pending: readonly PendingMark[]): Promise<void> {
  const byPage = new Map<string, PendingMark[]>()
  for (const p of pending) byPage.set(p.pageId, [...(byPage.get(p.pageId) ?? []), p])
  const aliasWanted = new Map<Draft, string[]>()
  for (const [pageId, list] of byPage) {
    let outcomes
    try {
      outcomes = await citeMentions(pageId, list.map((p) => p.mark))
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e)
      for (const p of list) p.draft.linkErrors.push(`「${p.mark.word}」：读不到原文那一页（${why}）`)
      continue
    }
    outcomes.forEach((o, i) => {
      const draft = list[i].draft
      if (o.error) {
        draft.linkErrors.push(`「${o.mark.word}」：${o.error}`)
        return
      }
      draft.linked += 1
      aliasWanted.set(draft, [...(aliasWanted.get(draft) ?? []), o.mark.word])
    })
  }
  for (const [draft, words] of aliasWanted) {
    const merged = mergeAliases(draft.aliases, words, draft.name)
    if (merged.added.length === 0) continue
    await updateNotePage(draft.id, { aliases: merged.all })
    announcePageReplaced(draft.id)
    draft.aliases = merged.all
    draft.aliasesAdded.push(...merged.added)
  }
}

function freeze(d: Draft): AnchorOutcome {
  return {
    name: d.name, id: d.id, created: d.created, sentenceIds: d.sentenceIds, reused: d.reused,
    aliasesAdded: d.aliasesAdded, linked: d.linked, linkErrors: d.linkErrors, children: d.children.map(freeze),
  }
}

/**
 * 在 parentId 底下（null = 顶层，即新的领域）建好 items 里的锚点、句子，标好原文。
 * 顺序就是 items 的顺序；中途某一页写失败会抛错，已经建好的留着（下次再调会接着用，不重复）。
 */
export async function buildAnchors(parentId: string | null, items: readonly AnchorInput[]): Promise<AnchorOutcome[]> {
  const pages = [...(await fetchNotePages())]
  const pending: PendingMark[] = []
  const drafts: Draft[] = []
  for (const item of items) drafts.push(await ensureAnchor(parentId, item, pages, pending))
  await applyMarks(pending)
  if (drafts.some(anyCreated)) announcePagesChanged()
  announceIndexChanged()
  return drafts.map(freeze)
}

function anyCreated(d: Draft): boolean {
  return d.created || d.children.some(anyCreated)
}

/**
 * 把原文某一块里的一个词标到已有的锚点（和它的某一句）上；sentenceId 空串 = 只标锚点。
 * 词和锚点名不一样时记成别的说法。返回记上的那个说法（没记是 null）；标不上抛错。
 */
export async function linkInText(spot: SourceSpot, anchorId: string, sentenceId: string): Promise<string | null> {
  const anchor = await fetchNotePage(anchorId)
  if (anchor.kind !== 'anchor') throw new Error('这一页不是锚点')
  const [outcome] = await citeMentions(spot.pageId, [{ blockId: spot.blockId, word: spot.word, anchorId, sentenceId }])
  if (outcome.error) throw new Error(outcome.error)
  const merged = mergeAliases(anchor.aliases, [spot.word], anchor.title)
  if (merged.added.length === 0) return null
  await updateNotePage(anchorId, { aliases: merged.all })
  announcePageReplaced(anchorId)
  return merged.added[0]
}
