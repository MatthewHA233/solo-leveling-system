// ══════════════════════════════════════════════
// 手机上的笔记库对外的口子：函数名、签名、返回的形状和电脑端 lib/notes-api.ts 一样（手机端 lib/notes-api.ts 是经局域网直连电脑的那一份）
//   手机里的笔记网页（经 notes-server.ts 包成 HTTP 的样子）、Fairy 的笔记工具都走这里，读写的是同一个库（notes-db.ts），
//   在线离线一个样，不等网络；写进库以后由 notes-sync.ts 马上推给电脑。
//
//   读的都照电脑端后端（notes.rs / notes_index.rs / notes_loose.rs）的查法从库里现算：
//   页面树、单页、回收站、搜索、锚点统计、锚点连着的语境、锚点句、跨锚点找句子、谁引用了它、产生它的句子、
//   提到它的地方、想法卡片、热力图、语境页。
//   和电脑端不一样的地方：
//   · 锚点句的「第几版」和时间：电脑上拉下来的用电脑上的，手机上改的照「隔十分钟以上再改算新一版」自己记
//   · 提到：电脑上屏蔽过的那几处手机不知道（电脑端没有列屏蔽的接口），只去掉手机上屏蔽的
//   · 想法卡片下面挂的游离锚点句（Fairy 拟的、还没归到锚点底下的）只在电脑上有表，用拉下来的那份卡片里带的
//   电脑上才有的东西（锚点句各版、锚点回溯、本地笔记文件夹、改游离句子）不在这里，见 notes-server.ts。
// ══════════════════════════════════════════════

import type {
  AnchorSentence,
  AnchorStat,
  CardSentence,
  ContextPage,
  NotePage,
  NotePageKind,
  NotePageMeta,
  NotePagePatch,
  NoteSearchHit,
  SentenceHit,
  ThoughtCard,
} from '../notes-api'
import { updateLooseSentence as updateLooseSentenceOnDesktop } from '../notes-api'
import { blocksToText } from '../../components/notes/note-model'
import { mirrorSearch } from './notes-mirror'
import { indexContent, resolveRefTokens } from './notes-index'
import {
  allExtracts,
  allMetas,
  createPage,
  createThoughtPage,
  editPage,
  emptyTrash,
  ensureNotesLoaded,
  getDesktopThoughts,
  getExtract,
  getMeta,
  getMutes,
  movePage,
  purgePage,
  readPage,
  restorePage,
  textToBlocks,
  trashPage,
  type MirrorMeta,
} from './notes-db'
import { newId } from './notes-merge'

export type { AnchorSentence, AnchorStat, ContextPage, NotePage, NotePageMeta, NoteSearchHit, SentenceHit, ThoughtCard }

/** 一处引用：哪一页的哪一块指向了这个锚点（同电脑端 notes-api.ts 的 Backlink） */
export interface Backlink {
  readonly pageId: string
  readonly pageTitle: string
  readonly pageIcon: string | null
  readonly pageKind: string
  readonly blockId: string
  readonly blockText: string
  readonly sentenceId: string
  readonly thoughtId: string
  readonly thoughtText: string
  readonly thoughtQuote: string
  readonly createdAt: string
  readonly word: string
}

export interface Origin {
  readonly anchorId: string
  readonly anchorTitle: string
  readonly blockId: string
  readonly text: string
  readonly category: string
}

export interface Mention {
  readonly pageId: string
  readonly pageTitle: string
  readonly pageIcon: string | null
  readonly pageKind: string
  readonly sourceKind: string
  readonly blockId: string
  readonly blockText: string
  readonly word: string
  readonly marked: boolean
  readonly updatedAt: string
}

export interface MentionList {
  readonly total: number
  readonly muted: number
  readonly words: readonly string[]
  readonly items: readonly Mention[]
}

export interface ThoughtDay {
  readonly day: string
  readonly count: number
}

const SEARCH_LIMIT = 50
const SNIPPET_RADIUS = 36
const SENTENCE_FIND_MAX = 200
const MENTION_LIMIT = 400
const MENTION_WORD_MIN_CHARS = 2
const MENTION_BLOCK_MAX_CHARS = 400

const live = (m: MirrorMeta | null | undefined): m is MirrorMeta => m != null && m.deletedAt == null

export function toMeta(m: MirrorMeta): NotePageMeta {
  return {
    id: m.id,
    parentId: m.parentId,
    kind: m.kind,
    title: m.title,
    icon: m.icon,
    sortOrder: m.sortOrder,
    favorite: m.favorite,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
    deletedAt: m.deletedAt,
    aliasOf: m.kind === 'alias' ? m.aliasOf ?? m.sourceId : null,
  }
}

/** 还在的页面的标题（照 page_titles：回收站里的不算） */
function titleMap(): Map<string, string> {
  const out = new Map<string, string>()
  for (const m of allMetas()) if (m.deletedAt == null) out.set(m.id, m.title)
  return out
}

const byOrder = (a: MirrorMeta, b: MirrorMeta) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt)

// ── 页面 ──

export async function fetchNotePages(): Promise<NotePageMeta[]> {
  await ensureNotesLoaded()
  return allMetas().filter(live).sort(byOrder).map(toMeta)
}

export async function fetchNotePage(id: string): Promise<NotePage> {
  await ensureNotesLoaded()
  const page = await readPage(id)
  if (!page) throw new Error('页面不存在')
  const m = page.meta
  return {
    ...toMeta(m),
    cover: m.cover,
    fullWidth: m.fullWidth,
    content: page.content,
    sourceKind: m.sourceKind,
    sourceId: m.sourceId,
    contextPageId: m.contextPageId,
    authoredAt: m.authoredAt,
    summary: m.summary,
    aliases: m.aliases,
  }
}

export async function createNotePage(
  parentId: string | null,
  init: { title?: string; icon?: string; kind?: NotePageKind; aliasOf?: string } = {},
): Promise<NotePageMeta> {
  await ensureNotesLoaded()
  return toMeta(await createPage({ parentId, kind: init.kind, title: init.title, icon: init.icon, aliasOf: init.aliasOf }))
}

/** 改一页。base = 改之前读到的正文（读过以后库又变了时按它合并，见 notes-db.ts editPage） */
export async function updateNotePage(id: string, patch: NotePagePatch, base?: readonly unknown[] | null): Promise<void> {
  await ensureNotesLoaded()
  await editPage(id, {
    content: patch.content,
    title: patch.title,
    icon: patch.icon,
    cover: patch.cover,
    favorite: patch.favorite,
    fullWidth: patch.fullWidth,
    contextPageId: patch.contextPageId,
    authored: patch.authored,
    summary: patch.summary,
    aliases: patch.aliases,
  }, base)
}

export async function moveNotePage(id: string, parentId: string | null, index: number): Promise<void> {
  await ensureNotesLoaded()
  await movePage(id, parentId, index)
}

export async function trashNotePage(id: string): Promise<void> {
  await ensureNotesLoaded()
  await trashPage(id)
}

export async function restoreNotePage(id: string): Promise<NotePageMeta> {
  await ensureNotesLoaded()
  return toMeta(await restorePage(id))
}

export async function purgeNotePage(id: string): Promise<void> {
  await ensureNotesLoaded()
  await purgePage(id)
}

/** 回收站：只列每一批删掉的最上面那一页（照 notes_trash_list） */
export async function fetchNoteTrash(): Promise<NotePageMeta[]> {
  await ensureNotesLoaded()
  const byId = new Map(allMetas().map((m) => [m.id, m]))
  return allMetas()
    .filter((p) => {
      if (p.deletedAt == null) return false
      const par = p.parentId ? byId.get(p.parentId) : undefined
      return !par || par.deletedAt == null || par.deletedAt !== p.deletedAt
    })
    .sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''))
    .map(toMeta)
}

export async function emptyNoteTrash(): Promise<number> {
  await ensureNotesLoaded()
  return emptyTrash()
}

/** 命中处前后各截一段（按字算，照 make_snippet） */
export function makeSnippet(text: string, query: string): string {
  const chars = [...text]
  const lowerChars = [...text.toLowerCase()]
  const q = [...query.toLowerCase()]
  if (q.length === 0 || lowerChars.length !== chars.length) return ''
  let pos = -1
  outer: for (let i = 0; i + q.length <= lowerChars.length; i += 1) {
    for (let j = 0; j < q.length; j += 1) if (lowerChars[i + j] !== q[j]) continue outer
    pos = i
    break
  }
  if (pos < 0) return ''
  const start = Math.max(0, pos - SNIPPET_RADIUS)
  const end = Math.min(chars.length, pos + q.length + SNIPPET_RADIUS)
  const body = chars.slice(start, end).join('').replace(/\n/g, ' ').trim()
  return `${start > 0 ? '…' : ''}${body}${end < chars.length ? '…' : ''}`
}

/** 全文搜索：标题或正文里有这几个字，标题命中的在前、最近改的在前，最多 50 条（照 notes_search） */
export async function searchNotes(query: string): Promise<NoteSearchHit[]> {
  await ensureNotesLoaded()
  const q = query.trim()
  if (!q) return []
  const rows = await mirrorSearch<MirrorMeta>(q, SEARCH_LIMIT * 4)
  const out: NoteSearchHit[] = []
  for (const r of rows) {
    const m = getMeta(r.meta.id)
    if (!live(m)) continue
    const snippet = r.snippet && !r.snippet.toLowerCase().includes(q.toLowerCase()) ? '' : r.snippet
    out.push({ ...toMeta(m), snippet })
    if (out.length >= SEARCH_LIMIT) break
  }
  return out
}

// ── 锚点 ──

export async function fetchAnchorStats(): Promise<AnchorStat[]> {
  await ensureNotesLoaded()
  const refs = new Map<string, number>()
  for (const [pageId, ex] of allExtracts()) {
    if (!live(getMeta(pageId))) continue
    for (const r of ex.refs) refs.set(r.anchorId, (refs.get(r.anchorId) ?? 0) + 1)
  }
  return allMetas()
    .filter((m) => m.kind === 'anchor' && m.deletedAt == null)
    .map((m) => ({
      anchorId: m.id,
      refs: refs.get(m.id) ?? 0,
      sentences: (getExtract(m.id)?.sentences ?? []).filter((s) => s.raw.trim() !== '').length,
    }))
}

/** 锚点 id → 正文里有指到它的页面（不算锚点页），最近动过的在前 */
export async function fetchAnchorContexts(): Promise<Map<string, string[]>> {
  await ensureNotesLoaded()
  const pairs: { anchorId: string; page: MirrorMeta }[] = []
  const seen = new Set<string>()
  for (const [pageId, ex] of allExtracts()) {
    const page = getMeta(pageId)
    if (!live(page) || page.kind === 'anchor') continue
    for (const r of ex.refs) {
      const key = `${r.anchorId}\u0001${pageId}`
      if (seen.has(key) || !live(getMeta(r.anchorId))) continue
      seen.add(key)
      pairs.push({ anchorId: r.anchorId, page })
    }
  }
  pairs.sort((a, b) => (a.anchorId < b.anchorId ? -1 : a.anchorId > b.anchorId ? 1 : b.page.updatedAt.localeCompare(a.page.updatedAt)))
  const out = new Map<string, string[]>()
  for (const p of pairs) out.set(p.anchorId, [...(out.get(p.anchorId) ?? []), p.page.id])
  return out
}

/** 有多少处引用点到了某一句（回收站里的页面不算） */
function sentenceRefCount(anchorId: string, blockId: string): number {
  let n = 0
  for (const [pageId, ex] of allExtracts()) {
    if (!live(getMeta(pageId))) continue
    for (const r of ex.refs) if (r.anchorId === anchorId && r.sentenceId === blockId) n += 1
  }
  return n
}

export async function fetchAnchorSentences(anchorId: string): Promise<AnchorSentence[]> {
  await ensureNotesLoaded()
  const ex = getExtract(anchorId)
  if (!ex) return []
  const titles = titleMap()
  return ex.sentences.map((s) => ({
    blockId: s.blockId,
    text: resolveRefTokens(s.raw, titles),
    category: s.category,
    version: s.version,
    refs: sentenceRefCount(anchorId, s.blockId),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  }))
}

/** 所有锚点底下写了字的锚点句，最近改过的在前；按类别、按字（句子或锚点名里有）筛（照 find_sentences） */
export async function findSentences(opts: { category?: string; query?: string; limit?: number } = {}): Promise<SentenceHit[]> {
  await ensureNotesLoaded()
  const titles = titleMap()
  const needle = (opts.query ?? '').trim().toLowerCase()
  const cap = Math.min(Math.max(opts.limit ?? 60, 1), SENTENCE_FIND_MAX)
  const rows: SentenceHit[] = []
  for (const m of allMetas()) {
    if (m.kind !== 'anchor' || m.deletedAt != null) continue
    for (const s of getExtract(m.id)?.sentences ?? []) {
      if (s.raw.trim() === '') continue
      rows.push({ anchorId: m.id, anchorTitle: m.title, blockId: s.blockId, text: resolveRefTokens(s.raw, titles), category: s.category, updatedAt: s.updatedAt })
    }
  }
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return rows
    .filter((s) => !opts.category || s.category === opts.category)
    .filter((s) => !needle || s.text.toLowerCase().includes(needle) || s.anchorTitle.toLowerCase().includes(needle))
    .slice(0, cap)
}

/** 谁引用了这个锚点（不算它自己那一页），最近改过的页面在前（照 anchor_backlinks） */
export async function fetchAnchorBacklinks(anchorId: string): Promise<Backlink[]> {
  await ensureNotesLoaded()
  const titles = titleMap()
  const rows: { page: MirrorMeta; seq: number; link: Backlink }[] = []
  for (const [pageId, ex] of allExtracts()) {
    const page = getMeta(pageId)
    if (!live(page) || pageId === anchorId) continue
    const thoughts = new Map((ex.thoughts ?? []).map((t) => [t.id, t]))
    const order = new Map<string, number>()
    ex.refs.forEach((r, i) => { if (!order.has(r.blockId)) order.set(r.blockId, i) })
    for (const r of ex.refs) {
      if (r.anchorId !== anchorId) continue
      const t = r.thoughtId ? thoughts.get(r.thoughtId) : undefined
      rows.push({
        page,
        seq: order.get(r.blockId) ?? 0,
        link: {
          pageId,
          pageTitle: page.title,
          pageIcon: page.icon,
          pageKind: page.kind,
          blockId: r.blockId,
          blockText: resolveRefTokens(r.blockRaw ?? r.blockText, titles),
          sentenceId: r.sentenceId,
          thoughtId: r.thoughtId,
          thoughtText: t ? resolveRefTokens(t.text, titles) : '',
          thoughtQuote: t?.quote ?? '',
          createdAt: r.createdAt ?? page.updatedAt,
          word: r.word,
        },
      })
    }
  }
  rows.sort((a, b) => b.page.updatedAt.localeCompare(a.page.updatedAt) || (a.page.id < b.page.id ? -1 : a.page.id > b.page.id ? 1 : a.seq - b.seq))
  return rows.map((r) => r.link)
}

/** 这个锚点是由哪几句锚点句产生的（句子上标了 yields），最近改的在前 */
export async function fetchAnchorOrigins(anchorId: string): Promise<Origin[]> {
  await ensureNotesLoaded()
  const rows: { at: string; o: Origin }[] = []
  for (const [pageId, ex] of allExtracts()) {
    const page = getMeta(pageId)
    if (!live(page)) continue
    for (const s of ex.sentences) {
      if (!s.yields.includes(anchorId)) continue
      rows.push({ at: s.updatedAt, o: { anchorId: pageId, anchorTitle: page.title, blockId: s.blockId, text: s.raw, category: s.category } })
    }
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at)).map((r) => r.o)
}

function mentionWords(title: string, aliases: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of [title, ...aliases]) {
    const w = raw.trim()
    if ([...w].length < MENTION_WORD_MIN_CHARS || seen.has(w.toLowerCase())) continue
    seen.add(w.toLowerCase())
    out.push(w)
  }
  return out
}

function clipAround(text: string, word: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  const byteAt = text.toLowerCase().indexOf(word.toLowerCase())
  const at = byteAt < 0 ? 0 : [...text.slice(0, byteAt)].length
  const start = Math.max(0, at - Math.floor(max / 3))
  const end = Math.min(chars.length, start + max)
  return `${start > 0 ? '…' : ''}${chars.slice(start, end).join('')}${end < chars.length ? '…' : ''}`
}

/** 全部页面里提到这个锚点的地方（名字和别的说法，两个字以上），最近改过的页面在前（照 anchor_mentions） */
export async function fetchAnchorMentions(anchorId: string): Promise<MentionList> {
  await ensureNotesLoaded()
  const anchor = getMeta(anchorId)
  if (!anchor || anchor.kind !== 'anchor') throw new Error('锚点不存在')
  const words = mentionWords(anchor.title, anchor.aliases)
  const mutes = getMutes(anchor.id)
  if (words.length === 0) return { total: 0, muted: mutes.length, words, items: [] }
  const lowerWords = words.map((w) => w.toLowerCase())
  // 先用库里的全文找出可能提到的页，再一块块对
  const candidates = new Set<string>()
  for (const w of words) for (const r of await mirrorSearch<MirrorMeta>(w, 5000)) candidates.add(r.meta.id)
  const found: { page: MirrorMeta; seq: number; blockId: string; text: string }[] = []
  for (const id of candidates) {
    const page = getMeta(id)
    if (!live(page) || page.id === anchor.id) continue
    const doc = await readPage(page.id)
    if (!doc) continue
    const marked = new Set((getExtract(page.id)?.refs ?? []).filter((r) => r.anchorId === anchor.id).map((r) => r.blockId))
    for (const b of indexContent(doc.content).blocks) {
      const lower = b.text.toLowerCase()
      if (!lowerWords.some((w) => lower.includes(w))) continue
      if (marked.has(b.id)) continue
      if (mutes.some((m) => m.pageId === page.id && (m.blockId === '' || m.blockId === b.id))) continue
      found.push({ page, seq: b.seq, blockId: b.id, text: b.text })
    }
  }
  found.sort((a, b) => b.page.updatedAt.localeCompare(a.page.updatedAt) || (a.page.id < b.page.id ? -1 : a.page.id > b.page.id ? 1 : a.seq - b.seq))
  const titles = titleMap()
  const items: Mention[] = found.slice(0, MENTION_LIMIT).map((f) => {
    const text = resolveRefTokens(f.text, titles)
    const lower = text.toLowerCase()
    const word = words.find((w) => lower.includes(w.toLowerCase())) ?? ''
    return {
      pageId: f.page.id,
      pageTitle: f.page.title,
      pageIcon: f.page.icon,
      pageKind: f.page.kind,
      sourceKind: f.page.sourceKind ?? '',
      blockId: f.blockId,
      blockText: clipAround(text, word, MENTION_BLOCK_MAX_CHARS),
      word,
      marked: false,
      updatedAt: f.page.updatedAt,
    }
  })
  return { total: found.length, muted: mutes.length, words, items }
}

// ── 想法卡片 ──

/** 一张卡片下面的锚点句（照 notes_loose.rs card_sentences；游离的那几句用电脑上拉下来的） */
function cardSentences(card: { id: string; origin: string }, pageId: string, refs: readonly { anchorId: string; sentenceId: string }[]): CardSentence[] {
  const out: CardSentence[] = []
  for (const { anchorId, sentenceId } of refs) {
    if (!sentenceId || out.some((s) => s.id === sentenceId && s.anchorId === anchorId)) continue
    const anchor = getMeta(anchorId)
    if (!live(anchor)) continue
    const s = getExtract(anchorId)?.sentences.find((x) => x.blockId === sentenceId)
    if (!s || s.raw.trim() === '') continue
    out.push({ id: sentenceId, category: s.category, text: s.raw, anchorId, anchorTitle: anchor.title })
  }
  const desktop = getDesktopThoughts().find((c) => c.id === card.id && c.pageId === pageId)
  for (const s of desktop?.sentences ?? []) {
    if (out.some((x) => x.id === s.id)) continue
    if (s.anchorId == null) {
      out.push(s)
      continue
    }
    const now = getExtract(s.anchorId)?.sentences.find((x) => x.blockId === s.id)
    const anchor = getMeta(s.anchorId)
    if (now && live(anchor)) out.push({ ...s, category: now.category, text: now.raw, anchorTitle: anchor.title })
  }
  return out
}

/** 全部想法卡片（批注 + 单独写的 + 标成文章的），按创建时间倒序；before = 上一页最后一张的创建时间（照 list_thoughts） */
export async function fetchThoughts(opts: { before?: string; limit?: number } = {}): Promise<ThoughtCard[]> {
  await ensureNotesLoaded()
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500)
  const before = opts.before && opts.before !== '' ? opts.before : '9999'
  const titles = titleMap()
  const desktopTimes = new Map(getDesktopThoughts().map((c) => [`${c.pageId}\u0001${c.id}`, c]))
  type Draft = { card: Omit<ThoughtCard, 'anchors' | 'sentences'>; refs: { anchorId: string; sentenceId: string }[] }
  const drafts: Draft[] = []

  for (const [pageId, ex] of allExtracts()) {
    const page = getMeta(pageId)
    if (!live(page)) continue
    for (const t of ex.thoughts ?? []) {
      const d = desktopTimes.get(`${pageId}\u0001${t.id}`)
      const createdAt = d?.createdAt ?? t.createdAt
      if (!(createdAt < before)) continue
      const near = new Set([t.blockId, ...t.quoteBlocks])
      const own = ex.refs.filter((r) => r.thoughtId === t.id)
      const nearby = ex.refs.filter((r) => near.has(r.blockId) && r.thoughtId === '')
      drafts.push({
        card: {
          id: t.id,
          origin: 'inline',
          title: '',
          text: t.text,
          quote: t.quote,
          around: t.quote ? '' : resolveRefTokens(t.around, titles),
          pageId,
          blockId: t.blockId,
          contextPageId: pageId,
          contextTitle: page.title,
          contextIcon: page.icon,
          contextKind: page.kind,
          createdAt,
          updatedAt: d && d.text === resolveRefTokens(t.text, titles) ? d.updatedAt : t.updatedAt,
        },
        refs: [...own, ...nearby],
      })
    }
  }

  for (const page of allMetas()) {
    if (!live(page)) continue
    if (page.kind === 'thought' && page.createdAt < before) {
      const doc = await readPage(page.id)
      const body = doc ? blocksToText(doc.content) : ''
      const title = page.title
      const text = !title.trim() ? body : !body.trim() ? title : `${title.trim()}\n${body}`
      const ctx = page.contextPageId ? getMeta(page.contextPageId) : null
      drafts.push({
        card: {
          id: page.id,
          origin: 'page',
          title: '',
          text,
          quote: '',
          around: '',
          pageId: page.id,
          blockId: '',
          contextPageId: live(ctx) ? ctx.id : null,
          contextTitle: live(ctx) ? ctx.title : '',
          contextIcon: live(ctx) ? ctx.icon : null,
          contextKind: live(ctx) ? ctx.kind : '',
          createdAt: page.createdAt,
          updatedAt: page.updatedAt,
        },
        refs: [...(getExtract(page.id)?.refs ?? [])],
      })
    }
    if (page.kind === 'page' && page.authoredAt != null && page.authoredAt < before) {
      drafts.push({
        card: {
          id: page.id,
          origin: 'article',
          title: page.title,
          text: page.summary,
          quote: '',
          around: '',
          pageId: page.id,
          blockId: '',
          contextPageId: null,
          contextTitle: '',
          contextIcon: null,
          contextKind: '',
          createdAt: page.authoredAt,
          updatedAt: page.updatedAt,
        },
        refs: [...(getExtract(page.id)?.refs ?? [])],
      })
    }
  }

  drafts.sort((a, b) => b.card.createdAt.localeCompare(a.card.createdAt) || (b.card.id < a.card.id ? -1 : b.card.id > a.card.id ? 1 : 0))
  return drafts.slice(0, limit).map(({ card, refs }) => {
    const anchorIds: string[] = []
    const pool = card.origin === 'inline'
      ? (getExtract(card.pageId)?.refs ?? []).filter((r) => r.thoughtId === card.id)
      : refs
    for (const r of pool) if (!anchorIds.includes(r.anchorId)) anchorIds.push(r.anchorId)
    return {
      ...card,
      text: resolveRefTokens(card.text, titles),
      anchors: anchorIds.filter((id) => titles.has(id)).map((id) => ({ id, title: titles.get(id) as string })),
      sentences: card.origin === 'article' ? [] : cardSentences(card, card.pageId, refs),
    }
  })
}

/** 单独写一张想法卡片 */
export async function createThought(text: string): Promise<NotePageMeta> {
  await ensureNotesLoaded()
  return toMeta(await createThoughtPage(text))
}

/** 引用最多留多少字（同电脑端 notes_loose.rs QUOTE_MAX_CHARS） */
const QUOTE_MAX_CHARS = 600

const quoteBlock = (line: string) => ({ id: newId(), type: 'quote', props: {}, content: [{ type: 'text', text: line, styles: {} }], children: [] })

/**
 * Fairy 记一张想法卡片（照电脑端 notes_fairy_thought）：quote = 听哪段原文想到的，放成最上面的引用块；
 * sourceBvid = 源于哪个视频，手机上有那个视频的语境页就关联上
 */
export async function createFairyThought(text: string, opts: { quote?: string; sourceBvid?: string } = {}): Promise<NotePageMeta> {
  await ensureNotesLoaded()
  const body = text.trim()
  if (!body) throw new Error('想法是空的')
  const quote = [...(opts.quote ?? '').trim()].slice(0, QUOTE_MAX_CHARS).join('')
  const lines = quote.split('\n').map((l) => l.trim()).filter(Boolean)
  const meta = await createPage({ parentId: null, kind: 'thought', content: [...lines.map(quoteBlock), ...textToBlocks(body)] })
  const bvid = opts.sourceBvid?.trim()
  const ctx = bvid ? findContextPage('bili', bvid) : null
  if (ctx) await editPage(meta.id, { contextPageId: ctx.id })
  return toMeta(getMeta(meta.id) ?? meta)
}

/** 改一张单独写的想法卡片的话：最上面的引用块留着，只换下面的（照电脑端 notes_thought_rewrite） */
export async function rewriteThoughtPage(id: string, text: string): Promise<void> {
  await ensureNotesLoaded()
  const body = text.trim()
  if (!body) throw new Error('正文不能为空')
  const page = await readPage(id)
  if (!page || page.meta.deletedAt != null) throw new Error('卡片不存在')
  if (page.meta.kind !== 'thought') throw new Error('不是单独写的想法卡片')
  const lead: unknown[] = []
  for (const b of page.content) {
    if (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'quote') lead.push(b)
    else break
  }
  await editPage(page.meta.id, { content: [...lead, ...textToBlocks(body)] }, page.content)
}

/** 每天写了几张想法卡片（批注 + 单独写的 + 标成文章的），since = 从哪一天起（照 thought_heatmap） */
export async function fetchThoughtHeatmap(since: string): Promise<ThoughtDay[]> {
  await ensureNotesLoaded()
  const days = new Map<string, number>()
  const add = (at: string | null | undefined) => {
    if (!at || at < since) return
    const day = at.slice(0, 10)
    days.set(day, (days.get(day) ?? 0) + 1)
  }
  const desktopTimes = new Map(getDesktopThoughts().map((c) => [`${c.pageId}\u0001${c.id}`, c.createdAt]))
  for (const [pageId, ex] of allExtracts()) {
    if (!live(getMeta(pageId))) continue
    for (const t of ex.thoughts ?? []) add(desktopTimes.get(`${pageId}\u0001${t.id}`) ?? t.createdAt)
  }
  for (const m of allMetas()) {
    if (!live(m)) continue
    if (m.kind === 'thought') add(m.createdAt)
    if (m.kind === 'page') add(m.authoredAt)
  }
  return [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, count]) => ({ day, count }))
}

// ── 语境 ──

export async function fetchContextPages(): Promise<ContextPage[]> {
  await ensureNotesLoaded()
  return allMetas()
    .filter((m) => m.kind === 'context' && m.deletedAt == null)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .map((m) => ({
      id: m.id,
      title: m.title,
      icon: m.icon,
      sourceKind: m.sourceKind ?? '',
      sourceId: m.sourceId ?? '',
      thoughts: getExtract(m.id)?.thoughts?.length ?? 0,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
    }))
}

/** 已经有这个来源的语境页就返回它（手机上建语境页要连电脑，见 notes-server.ts） */
export function findContextPage(sourceKind: string, sourceId: string): MirrorMeta | null {
  return allMetas().find((m) => m.kind === 'context' && m.deletedAt == null && m.sourceKind === sourceKind && m.sourceId === sourceId) ?? null
}

// ── 只在电脑上的 ──

/** 改一句游离的锚点句：游离句子只在电脑上有表，直接改电脑上的（连不上就报错） */
export async function updateLooseSentence(id: string, patch: { text?: string; category?: string }): Promise<void> {
  await updateLooseSentenceOnDesktop(id, patch)
}
