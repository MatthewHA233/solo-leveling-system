// ══════════════════════════════════════════════
// 笔记的本地 API 客户端（后端 src-tauri/src/notes_api.rs）
//   页面树只拉元信息；正文进页面时单独拉。附件在正文里存 note-asset://{文件名}，显示时才换成 HTTP 地址。
//   锚点 / 想法卡片 / 语境的数据是后端每次存正文时从正文里对出来的（notes_index.rs），这里只读。
// ══════════════════════════════════════════════

import { API_BASE } from './local-api'

/** 页面的种类：普通页 / 锚点页（标题就是那个词）/ 单独写的想法卡片 / 语境页（从某个来源生成） */
/**
  * 没有「结点」这个种类：归拢别的锚点的就是一个锚点，顶层的锚点就是领域
 * alias = 锚点的分身：目录里的一格，指向某个锚点，让它能同时出现在几个领域里
 */
export type NotePageKind = 'page' | 'anchor' | 'thought' | 'context' | 'alias'

export interface NotePageMeta {
  readonly id: string
  readonly parentId: string | null
  /** 见 NotePageKind；后端以后加了新种类，旧界面当普通页看 */
  readonly kind: string
  readonly title: string
  readonly icon: string | null
  readonly sortOrder: number
  readonly favorite: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly deletedAt: string | null
  /** 这一格是哪个锚点的分身；不是分身就是 null */
  readonly aliasOf: string | null
}

export interface NotePage extends NotePageMeta {
  readonly cover: string | null
  readonly fullWidth: boolean
  /** 编辑器的块数组 */
  readonly content: readonly unknown[]
  /** 语境页的来源（比如 'bili' + BV 号）；别的页面是 null */
  readonly sourceKind: string | null
  readonly sourceId: string | null
  /** 单独写的想法卡片关联到的语境页；没关联是 null */
  readonly contextPageId: string | null
  /** 标成「自己写的文章」的时刻；没标是 null */
  readonly authoredAt: string | null
  /** 文章的梗概（模型写的） */
  readonly summary: string
  /** 锚点的别的说法：全文里找「提到它的地方」时和名字一起找 */
  readonly aliases: readonly string[]
  /** 每一块最后改内容的时刻（后端索引里的，合并时按块比先后）；旧后端、索引没对上时没有 */
  readonly blockTimes?: Readonly<Record<string, string>> | null
}

export interface NoteSearchHit extends NotePageMeta {
  readonly snippet: string
}

export interface NoteAsset {
  readonly url: string
  readonly name: string
  readonly originalName: string
  readonly mime: string
  readonly size: number
}

/** 只改传了的字段；icon / cover 传 '' = 去掉 */
export interface NotePagePatch {
  readonly title?: string
  readonly icon?: string
  readonly cover?: string
  readonly content?: readonly unknown[]
  readonly contentText?: string
  readonly favorite?: boolean
  readonly fullWidth?: boolean
  /** 想法卡片关联到哪个语境页；'' = 取消关联 */
  readonly contextPageId?: string
  /** 标成 / 取消「自己写的文章」（只有普通页面可以） */
  readonly authored?: boolean
  readonly summary?: string
  /** 锚点的别的说法，整份换掉 */
  readonly aliases?: readonly string[]
}

/** 一个锚点被引用了几处、里面有几条写了字的锚点句 */
export interface AnchorStat {
  readonly anchorId: string
  readonly refs: number
  readonly sentences: number
}

export interface AnchorSentence {
  readonly blockId: string
  readonly text: string
  /** 动机 motive / 观点 view / 实践 practice，没标是 '' */
  readonly category: string
  /** 现在是第几版（还没写字是 0） */
  readonly version: number
  /** 有多少处引用点到了这一句 */
  readonly refs: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface SentenceVersion {
  readonly version: number
  readonly text: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** 一处引用：哪一页的哪一块指向了这个锚点 */
export interface Backlink {
  readonly pageId: string
  readonly pageTitle: string
  readonly pageIcon: string | null
  readonly pageKind: string
  readonly blockId: string
  readonly blockText: string
  /** 点到了哪一句（'' = 整个锚点） */
  readonly sentenceId: string
  /** 这处引用在某条批注里：批注的 id、原话、涂上的原文（不在批注里都是 ''） */
  readonly thoughtId: string
  readonly thoughtText: string
  readonly thoughtQuote: string
  readonly createdAt: string
  /** 原文里实际被标的那几个字（可以和锚点的名字不一样）；老的行内引用是 '' */
  readonly word: string
}

/** 一张想法卡片。inline = 插在某一页里的批注；page = 单独写的 */
export interface ThoughtCard {
  readonly id: string
  /** inline 批注 / page 单独写的 / article 标成自己写的文章的页面（text 是梗概） */
  readonly origin: 'inline' | 'page' | 'article'
  /** 文章的标题；别的两种是 '' */
  readonly title: string
  readonly text: string
  /** 涂上的原文（只有批注有） */
  readonly quote: string
  /** 批注所在的那一段原文（去掉批注自己的话）；没涂过原文的批注靠它知道是对着哪里说的 */
  readonly around: string
  /** 它在哪一页：批注 = 所在的语境页；单独写的 = 它自己 */
  readonly pageId: string
  /** 批注文字所在的块（跳回原处用；单独写的是 ''） */
  readonly blockId: string
  /** 关联的语境页；单独写的可以是 null（未关联语境） */
  readonly contextPageId: string | null
  readonly contextTitle: string
  readonly contextIcon: string | null
  readonly contextKind: string
  readonly anchors: readonly { readonly id: string; readonly title: string }[]
  /** 卡片下面的锚点句：正文里点到的那几句 + 挂在卡片上的（Fairy 拟的） */
  readonly sentences: readonly CardSentence[]
  readonly createdAt: string
  readonly updatedAt: string
}

/** 想法卡片下面的一句锚点句。anchorId 是 null = 还游离着，没归到哪个锚点底下 */
export interface CardSentence {
  readonly id: string
  /** motive / view / practice，没标是 '' */
  readonly category: string
  readonly text: string
  readonly anchorId: string | null
  readonly anchorTitle: string
}

export interface ThoughtDay {
  /** 2026-11-23 */
  readonly day: string
  readonly count: number
}

/** 已经生成的语境页 */
export interface ContextPage {
  readonly id: string
  readonly title: string
  readonly icon: string | null
  readonly sourceKind: string
  readonly sourceId: string
  /** 上面留了几条批注 */
  readonly thoughts: number
  readonly createdAt: string
  readonly updatedAt: string
}

interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
}

interface RawMeta {
  id: string
  parent_id: string | null
  kind: string
  title: string
  icon: string | null
  sort_order: number
  favorite: boolean
  created_at: string
  updated_at: string
  deleted_at: string | null
  alias_of?: string | null
}

interface RawPage extends RawMeta {
  cover: string | null
  full_width: boolean
  content: unknown
  source_kind?: string | null
  source_id?: string | null
  context_page_id?: string | null
  authored_at?: string | null
  summary?: string
  aliases?: string[]
  block_times?: Record<string, string>
}

interface RawHit extends RawMeta {
  snippet: string
}

interface RawAsset {
  url: string
  name: string
  original_name: string
  mime: string
  size: number
}

const NOTES = `${API_BASE}/api/notes`
const ASSET_SCHEME = 'note-asset://'
/** 浏览器对 keepalive 请求体的上限是 64KB，超了整个请求直接失败 */
const KEEPALIVE_MAX_BODY = 60_000

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, init)
  } catch {
    throw new Error('连不上本地服务（应用后端没在运行？）')
  }
  if (!res.ok) throw new Error(`笔记服务出错（${res.status}）`)
  const json = (await res.json()) as ApiResponse<T>
  if (!json.success) throw new Error(json.error ?? '笔记服务出错')
  return json.data as T
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

function mapMeta(r: RawMeta): NotePageMeta {
  return {
    id: r.id,
    parentId: r.parent_id,
    kind: r.kind,
    title: r.title,
    icon: r.icon,
    sortOrder: r.sort_order,
    favorite: r.favorite,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    deletedAt: r.deleted_at,
    aliasOf: r.alias_of ?? null,
  }
}

export async function fetchNotePages(): Promise<NotePageMeta[]> {
  return (await call<RawMeta[]>(`${NOTES}/pages`)).map(mapMeta)
}

function mapPage(r: RawPage): NotePage {
  return {
    ...mapMeta(r),
    cover: r.cover,
    fullWidth: r.full_width,
    content: Array.isArray(r.content) ? r.content : [],
    sourceKind: r.source_kind ?? null,
    sourceId: r.source_id ?? null,
    contextPageId: r.context_page_id ?? null,
    authoredAt: r.authored_at ?? null,
    summary: r.summary ?? '',
    aliases: r.aliases ?? [],
    blockTimes: r.block_times ?? null,
  }
}

export async function fetchNotePage(id: string): Promise<NotePage> {
  return mapPage(await call<RawPage>(`${NOTES}/pages/${encodeURIComponent(id)}`))
}

export async function createNotePage(
  parentId: string | null,
  init: { title?: string; icon?: string; kind?: NotePageKind; aliasOf?: string } = {},
): Promise<NotePageMeta> {
  const { aliasOf, ...rest } = init
  return mapMeta(await call<RawMeta>(`${NOTES}/pages`, jsonInit('POST', { parent_id: parentId, ...rest, alias_of: aliasOf })))
}

export function notePatchBody(patch: NotePagePatch): Record<string, unknown> {
  return {
    title: patch.title,
    icon: patch.icon,
    cover: patch.cover,
    content: patch.content,
    content_text: patch.contentText,
    favorite: patch.favorite,
    full_width: patch.fullWidth,
    context_page_id: patch.contextPageId,
    authored: patch.authored,
    summary: patch.summary,
    aliases: patch.aliases,
  }
}

/** 存一页的结果。updatedAt = 写完以后这一页的版本（下一次存的时候当 baseUpdatedAt）；后端没给（旧后端、手机上的本地服务）是 null */
export interface NoteSaveResult {
  readonly updatedAt: string | null
}

/** 带了版本守卫、库里这一页在那之后又改过了（HTTP 409）：page = 库里现在的整页（带 blockTimes） */
export class NoteConflictError extends Error {
  readonly page: NotePage | null
  readonly updatedAt: string
  constructor(page: NotePage | null, updatedAt: string) {
    super('这一页刚被别处改过')
    this.name = 'NoteConflictError'
    this.page = page
    this.updatedAt = updatedAt
  }
}

export const isNoteConflict = (e: unknown): e is NoteConflictError => e instanceof Error && e.name === 'NoteConflictError'

/**
 * 改一页。baseUpdatedAt = 这次改动是照哪一版改的（版本守卫）：给了的话库里这一页已经不是这一版就不写，
 * 抛 NoteConflictError（带着库里现在的整页），调用方合并了再存（components/notes/page-sync.ts）。
 * 只改收藏、图标这类单个字段的不用给。
 */
export async function updateNotePage(
  id: string,
  patch: NotePagePatch,
  opts: { keepalive?: boolean; baseUpdatedAt?: string | null } = {},
): Promise<NoteSaveResult> {
  const guard = opts.baseUpdatedAt ? { base_updated_at: opts.baseUpdatedAt } : {}
  const init = jsonInit('PATCH', { ...notePatchBody(patch), ...guard })
  const body = typeof init.body === 'string' ? init.body : ''
  let res: Response
  try {
    res = await fetch(`${NOTES}/pages/${encodeURIComponent(id)}`, {
      ...init,
      // 关窗时的最后一次保存：窗口没了请求也要发完。长文超过 keepalive 上限就只能普通发（尽力而为）
      keepalive: opts.keepalive === true && body.length < KEEPALIVE_MAX_BODY,
    })
  } catch {
    throw new Error('连不上本地服务（应用后端没在运行？）')
  }
  if (res.status === 409) {
    const json = (await res.json().catch(() => null)) as ApiResponse<{ updated_at?: string; page?: RawPage | null }> | null
    const raw = json?.data?.page
    throw new NoteConflictError(raw ? mapPage(raw) : null, json?.data?.updated_at ?? '')
  }
  if (!res.ok) throw new Error(`笔记服务出错（${res.status}）`)
  const json = (await res.json()) as ApiResponse<{ updated_at?: string | null } | null>
  if (!json.success) throw new Error(json.error ?? '笔记服务出错')
  return { updatedAt: json.data?.updated_at ?? null }
}

export async function moveNotePage(id: string, parentId: string | null, index: number): Promise<void> {
  await call<null>(`${NOTES}/pages/${encodeURIComponent(id)}/move`, jsonInit('POST', { parent_id: parentId, index }))
}

export async function trashNotePage(id: string): Promise<void> {
  await call<null>(`${NOTES}/pages/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

export async function restoreNotePage(id: string): Promise<NotePageMeta> {
  return mapMeta(await call<RawMeta>(`${NOTES}/pages/${encodeURIComponent(id)}/restore`, { method: 'POST' }))
}

export async function purgeNotePage(id: string): Promise<void> {
  await call<null>(`${NOTES}/pages/${encodeURIComponent(id)}/purge`, { method: 'DELETE' })
}

export async function fetchNoteTrash(): Promise<NotePageMeta[]> {
  return (await call<RawMeta[]>(`${NOTES}/trash`)).map(mapMeta)
}

export async function emptyNoteTrash(): Promise<number> {
  return call<number>(`${NOTES}/trash`, { method: 'DELETE' })
}

export async function searchNotes(query: string): Promise<NoteSearchHit[]> {
  const rows = await call<RawHit[]>(`${NOTES}/search?q=${encodeURIComponent(query)}`)
  return rows.map((r) => ({ ...mapMeta(r), snippet: r.snippet }))
}

export async function uploadNoteAsset(file: File, pageId: string | null): Promise<NoteAsset> {
  const qs = new URLSearchParams({ name: file.name })
  if (pageId) qs.set('page_id', pageId)
  const r = await call<RawAsset>(`${NOTES}/assets?${qs.toString()}`, {
    method: 'POST',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
  })
  return { url: r.url, name: r.name, originalName: r.original_name, mime: r.mime, size: r.size }
}

/** 从网上取来的图：附件 + 它是从哪来的 */
export interface WebImageAsset extends NoteAsset {
  readonly imageUrl: string
  /** 给的是网页时：网页地址、标题、图是按哪条规则找到的（og:image 之类） */
  readonly pageUrl: string | null
  readonly pageTitle: string | null
  readonly foundBy: string | null
  readonly width: number | null
  readonly height: number | null
}

/** 给一个图片地址或网页地址，后端下下来存成附件（网页取它的主图，见 notes_web_image.rs） */
export async function fetchWebImage(url: string, pageId: string | null): Promise<WebImageAsset> {
  const r = await call<RawAsset & {
    image_url: string; page_url: string | null; page_title: string | null; found_by: string | null
    width: number | null; height: number | null
  }>(`${NOTES}/assets/from-url`, jsonInit('POST', { url, page_id: pageId }))
  return {
    url: r.url, name: r.name, originalName: r.original_name, mime: r.mime, size: r.size,
    imageUrl: r.image_url, pageUrl: r.page_url, pageTitle: r.page_title, foundBy: r.found_by,
    width: r.width, height: r.height,
  }
}

/** 正文里的 note-asset://xxx → 能直接显示的 HTTP 地址；别的地址原样返回 */
export function resolveNoteAssetUrl(url: string): string {
  if (!url.startsWith(ASSET_SCHEME)) return url
  return `${NOTES}/assets/${encodeURIComponent(url.slice(ASSET_SCHEME.length))}`
}

// ── 锚点 ──

export async function fetchAnchorStats(): Promise<AnchorStat[]> {
  const rows = await call<{ anchor_id: string; refs: number; sentences: number }[]>(`${NOTES}/anchor-stats`)
  return rows.map((r) => ({ anchorId: r.anchor_id, refs: r.refs, sentences: r.sentences }))
}

/** 每个锚点连着哪些语境（那一页的正文里有指到它的 # 引用）：锚点 id → 页面 id，最近动过的页面在前 */
export async function fetchAnchorContexts(): Promise<Map<string, string[]>> {
  const rows = await call<{ anchor_id: string; page_id: string }[]>(`${NOTES}/anchor-contexts`)
  const out = new Map<string, string[]>()
  for (const r of rows) out.set(r.anchor_id, [...(out.get(r.anchor_id) ?? []), r.page_id])
  return out
}

/**
 * 记一次练习，只记过程、不改正文。
 *   recall：又遇到一个写过句子的锚点，先凭记忆说的那一遍。结果：same 还是旧的那句 / revised 改成刚说的 / new 另算一句 / skipped 没说直接看了
 *   challenge：答 AI 出的一道题。结果：revised 回头改了句子 / kept 不改 / dismissed 这题不好
 */
export interface PracticeRecord {
  readonly kind: 'recall' | 'challenge'
  readonly anchorId: string
  readonly sentenceId?: string
  readonly pageId?: string
  readonly blockId?: string
  readonly prompt?: string
  readonly attempt?: string
  readonly outcome: 'same' | 'revised' | 'new' | 'skipped' | 'kept' | 'dismissed'
}

export async function recordPractice(r: PracticeRecord): Promise<void> {
  await call<number>(`${NOTES}/practice`, jsonInit('POST', {
    kind: r.kind, anchor_id: r.anchorId, sentence_id: r.sentenceId ?? '', page_id: r.pageId ?? '', block_id: r.blockId ?? '',
    prompt: r.prompt ?? '', attempt: r.attempt ?? '', outcome: r.outcome,
  }))
}

export async function fetchAnchorSentences(anchorId: string): Promise<AnchorSentence[]> {
  const rows = await call<{
    block_id: string; text: string; category: string; version: number; refs: number; created_at: string; updated_at: string
  }[]>(`${NOTES}/anchors/${encodeURIComponent(anchorId)}/sentences`)
  return rows.map((r) => ({
    blockId: r.block_id, text: r.text, category: r.category, version: r.version, refs: r.refs,
    createdAt: r.created_at, updatedAt: r.updated_at,
  }))
}

/** 跨锚点找出来的一句锚点句 */
export interface SentenceHit {
  readonly anchorId: string
  readonly anchorTitle: string
  readonly blockId: string
  readonly text: string
  /** motive / view / practice，没标是 '' */
  readonly category: string
  readonly updatedAt: string
}

/** 所有锚点底下写了字的锚点句，最近改过的在前；可以按类别、按字（句子或锚点名里有）筛 */
export async function findSentences(opts: { category?: string; query?: string; limit?: number } = {}): Promise<SentenceHit[]> {
  const qs = new URLSearchParams()
  if (opts.category) qs.set('category', opts.category)
  if (opts.query) qs.set('q', opts.query)
  if (opts.limit) qs.set('limit', String(opts.limit))
  const rows = await call<{
    anchor_id: string; anchor_title: string; block_id: string; text: string; category: string; updated_at: string
  }[]>(`${NOTES}/sentences?${qs.toString()}`)
  return rows.map((r) => ({
    anchorId: r.anchor_id, anchorTitle: r.anchor_title, blockId: r.block_id, text: r.text, category: r.category, updatedAt: r.updated_at,
  }))
}

/** 某个锚点是由哪一句锚点句产生的（那一句上标了「产生了这个词」） */
export interface Origin {
  /** 那一句所在的锚点 */
  readonly anchorId: string
  readonly anchorTitle: string
  readonly blockId: string
  readonly text: string
  readonly category: string
}

export async function fetchAnchorOrigins(anchorId: string): Promise<Origin[]> {
  const rows = await call<{ anchor_id: string; anchor_title: string; block_id: string; text: string; category: string }[]>(
    `${NOTES}/anchors/${encodeURIComponent(anchorId)}/origins`,
  )
  return rows.map((r) => ({ anchorId: r.anchor_id, anchorTitle: r.anchor_title, blockId: r.block_id, text: r.text, category: r.category }))
}

/** 全文里提到某个锚点的一处（按字找出来的，不用谁动手标过） */
export interface Mention {
  readonly pageId: string
  readonly pageTitle: string
  readonly pageIcon: string | null
  readonly pageKind: string
  readonly sourceKind: string
  readonly blockId: string
  readonly blockText: string
  /** 这一块里对上的是哪个说法 */
  readonly word: string
  /** 这一处已经被亲手标成这个锚点了 */
  readonly marked: boolean
  readonly updatedAt: string
}

export interface MentionList {
  /** 一共找到多少处（items 可能只给了前面一部分）。已经标成这个锚点的、屏蔽掉的都不算 */
  readonly total: number
  /** 屏蔽掉了几条（一条 = 一处，或者一整页） */
  readonly muted: number
  /** 实际拿去找的那几个说法（太短的不找） */
  readonly words: readonly string[]
  readonly items: readonly Mention[]
}

export async function fetchAnchorMentions(anchorId: string): Promise<MentionList> {
  const r = await call<{
    total: number; muted?: number; words: string[]
    items: {
      page_id: string; page_title: string; page_icon: string | null; page_kind: string; source_kind: string
      block_id: string; block_text: string; word: string; marked: boolean; updated_at: string
    }[]
  }>(`${NOTES}/anchors/${encodeURIComponent(anchorId)}/mentions`)
  return {
    total: r.total,
    muted: r.muted ?? 0,
    words: r.words,
    items: r.items.map((m) => ({
      pageId: m.page_id, pageTitle: m.page_title, pageIcon: m.page_icon, pageKind: m.page_kind, sourceKind: m.source_kind,
      blockId: m.block_id, blockText: m.block_text, word: m.word, marked: m.marked, updatedAt: m.updated_at,
    })),
  }
}

/** 屏蔽一处提到：以后不在这个锚点的「提到」里列出来。不给 blockId = 这一整页都不列 */
export async function muteMention(anchorId: string, pageId: string, blockId = ''): Promise<void> {
  await call<null>(`${NOTES}/anchors/${encodeURIComponent(anchorId)}/mentions/mute`, jsonInit('POST', { page_id: pageId, block_id: blockId }))
}

/** 这个锚点屏蔽过的全部恢复 */
export async function clearMentionMutes(anchorId: string): Promise<void> {
  await call<null>(`${NOTES}/anchors/${encodeURIComponent(anchorId)}/mentions/mute`, { method: 'DELETE' })
}

export async function fetchAnchorBacklinks(anchorId: string): Promise<Backlink[]> {
  const rows = await call<{
    page_id: string; page_title: string; page_icon: string | null; page_kind: string; block_id: string; block_text: string
    sentence_id: string; thought_id: string; thought_text: string; thought_quote: string; created_at: string; word?: string
  }[]>(`${NOTES}/anchors/${encodeURIComponent(anchorId)}/backlinks`)
  return rows.map((r) => ({
    pageId: r.page_id, pageTitle: r.page_title, pageIcon: r.page_icon, pageKind: r.page_kind,
    blockId: r.block_id, blockText: r.block_text, sentenceId: r.sentence_id,
    thoughtId: r.thought_id, thoughtText: r.thought_text, thoughtQuote: r.thought_quote, createdAt: r.created_at,
    word: r.word ?? '',
  }))
}

export async function fetchSentenceVersions(pageId: string, blockId: string): Promise<SentenceVersion[]> {
  const rows = await call<{ version: number; text: string; created_at: string; updated_at: string }[]>(
    `${NOTES}/sentences/${encodeURIComponent(pageId)}/${encodeURIComponent(blockId)}/versions`,
  )
  return rows.map((r) => ({ version: r.version, text: r.text, createdAt: r.created_at, updatedAt: r.updated_at }))
}

// ── 想法卡片 ──

interface RawThought {
  around?: string
  id: string
  origin: string
  title?: string
  text: string
  quote: string
  page_id: string
  block_id: string
  context_page_id: string | null
  context_title: string
  context_icon: string | null
  context_kind: string
  anchors: { id: string; title: string }[]
  sentences?: { id: string; category: string; text: string; anchor_id: string | null; anchor_title: string }[]
  created_at: string
  updated_at: string
}

/** 全部想法卡片（批注 + 单独写的），按创建时间倒序；before = 上一页最后一张的创建时间 */
export async function fetchThoughts(opts: { before?: string; limit?: number } = {}): Promise<ThoughtCard[]> {
  const qs = new URLSearchParams()
  if (opts.before) qs.set('before', opts.before)
  if (opts.limit) qs.set('limit', String(opts.limit))
  const rows = await call<RawThought[]>(`${NOTES}/thoughts?${qs.toString()}`)
  return rows.map((r) => ({
    id: r.id,
    origin: r.origin === 'inline' ? 'inline' : r.origin === 'article' ? 'article' : 'page',
    title: r.title ?? '',
    text: r.text,
    quote: r.quote,
    around: r.around ?? '',
    pageId: r.page_id,
    blockId: r.block_id,
    contextPageId: r.context_page_id,
    contextTitle: r.context_title,
    contextIcon: r.context_icon,
    contextKind: r.context_kind,
    anchors: r.anchors,
    sentences: (r.sentences ?? []).map((s) => ({
      id: s.id, category: s.category, text: s.text, anchorId: s.anchor_id, anchorTitle: s.anchor_title,
    })),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }))
}

/** 改一句还游离着（还没归到锚点底下）的锚点句；已经归了锚点的要去锚点页里改，后端会报错 */
export async function updateLooseSentence(id: string, patch: { text?: string; category?: string }): Promise<void> {
  await call<null>(`${NOTES}/loose-sentences/${encodeURIComponent(id)}`, jsonInit('PATCH', patch))
}

/** 单独写一张想法卡片（未关联语境） */
export async function createThought(text: string): Promise<NotePageMeta> {
  return mapMeta(await call<RawMeta>(`${NOTES}/thoughts`, jsonInit('POST', { text })))
}

/** 每天写了几张想法卡片；since = 从哪一天起（2026-01-01） */
export async function fetchThoughtHeatmap(since: string): Promise<ThoughtDay[]> {
  return call<ThoughtDay[]>(`${NOTES}/thoughts/heatmap?since=${encodeURIComponent(since)}`)
}

// ── 语境 ──

export async function fetchContextPages(): Promise<ContextPage[]> {
  const rows = await call<{
    id: string; title: string; icon: string | null; source_kind: string; source_id: string; thoughts: number
    created_at: string; updated_at: string
  }[]>(`${NOTES}/contexts`)
  return rows.map((r) => ({
    id: r.id, title: r.title, icon: r.icon, sourceKind: r.source_kind, sourceId: r.source_id, thoughts: r.thoughts,
    createdAt: r.created_at, updatedAt: r.updated_at,
  }))
}

/** 打开某个语境：这个来源已经有页面就用它，没有就照传来的标题和正文建一页 */
export async function ensureContextPage(input: {
  sourceKind: string
  sourceId: string
  title: string
  icon?: string
  content: readonly unknown[]
  contentText: string
}): Promise<NotePageMeta> {
  return mapMeta(await call<RawMeta>(`${NOTES}/contexts/ensure`, jsonInit('POST', {
    source_kind: input.sourceKind,
    source_id: input.sourceId,
    title: input.title,
    icon: input.icon,
    content: input.content,
    content_text: input.contentText,
  })))
}

// ── 本地笔记：硬盘上的一个文件夹，里面每个 .md 是一页（后端 notes_vault.rs）──

export interface VaultFile {
  readonly pageId: string
  readonly sourceId: string
  /** 相对那个文件夹的路径，正斜杠 */
  readonly relPath: string
  readonly title: string
  /** 文件真实的修改时间（本地时间 YYYY-MM-DD HH:MM:SS）；从没扫到过文件是空串 */
  readonly mtime: string
  readonly size: number
  readonly thoughts: number
  /** 页面还在，文件已经不在了 */
  readonly missing: boolean
}

export interface VaultScanReport {
  readonly root: string
  readonly scanned: number
  readonly created: number
  readonly updated: number
  readonly unchanged: number
  readonly skipped: number
  readonly missing: readonly string[]
  readonly marksKept: number
  /** 那一段的字变了、标记没处落的 */
  readonly marksLost: readonly { readonly pageTitle: string; readonly blockText: string; readonly count: number }[]
  readonly errors: readonly string[]
}

export async function fetchVault(): Promise<{ root: string | null }> {
  return call<{ root: string | null }>(`${NOTES}/vault`)
}

/** 设本地笔记的文件夹（绝对路径）；传空串 = 取消 */
export async function setVaultRoot(root: string): Promise<{ root: string | null }> {
  return call<{ root: string | null }>(`${NOTES}/vault`, jsonInit('PUT', { root }))
}

/** 扫一遍文件夹：新文件建页，改过的文件跟上。只读文件，不写 */
export async function scanVault(): Promise<VaultScanReport> {
  const r = await call<{
    root: string; scanned: number; created: number; updated: number; unchanged: number; skipped: number
    missing: string[]; marks_kept: number; marks_lost: { page_title: string; block_text: string; count: number }[]; errors?: string[]
  }>(`${NOTES}/vault/scan`, { method: 'POST' })
  return {
    root: r.root, scanned: r.scanned, created: r.created, updated: r.updated, unchanged: r.unchanged, skipped: r.skipped,
    missing: r.missing, marksKept: r.marks_kept,
    marksLost: r.marks_lost.map((m) => ({ pageTitle: m.page_title, blockText: m.block_text, count: m.count })),
    errors: r.errors ?? [],
  }
}

export async function fetchVaultFiles(): Promise<VaultFile[]> {
  const rows = await call<{
    page_id: string; source_id: string; rel_path: string; title: string; mtime: string; size: number; thoughts: number; missing: boolean
  }[]>(`${NOTES}/vault/files`)
  return rows.map((r) => ({
    pageId: r.page_id, sourceId: r.source_id, relPath: r.rel_path, title: r.title,
    mtime: r.mtime, size: r.size, thoughts: r.thoughts, missing: r.missing,
  }))
}

// ── 锚点回溯：提问题、写锚点句、改锚点句的经过，按时间倒着排 ──

export interface AnchorEvent {
  /** topic 提了一个问题 / sentence 写了一句 / version 改到了新的一版 */
  readonly kind: 'topic' | 'sentence' | 'version'
  readonly anchorId: string
  readonly anchorTitle: string
  readonly blockId: string
  readonly text: string
  readonly category: string
  readonly version: number
  readonly at: string
  /** 那一块现在已经不在正文里了 */
  readonly gone: boolean
}

export async function fetchAnchorTimeline(opts: { before?: string; limit?: number } = {}): Promise<AnchorEvent[]> {
  const qs = new URLSearchParams()
  if (opts.before) qs.set('before', opts.before)
  if (opts.limit) qs.set('limit', String(opts.limit))
  const rows = await call<{
    kind: string; anchor_id: string; anchor_title: string; block_id: string; text: string; category: string; version: number; at: string; gone: boolean
  }[]>(`${NOTES}/anchor-timeline?${qs.toString()}`)
  return rows.map((r) => ({
    kind: r.kind === 'topic' ? 'topic' : r.kind === 'version' ? 'version' : 'sentence',
    anchorId: r.anchor_id, anchorTitle: r.anchor_title, blockId: r.block_id, text: r.text,
    category: r.category, version: r.version, at: r.at, gone: r.gone,
  }))
}

// ── 同步冲突的记录（components/notes/notes-conflicts.ts；后端 sync_conflicts.rs） ──

/** 全部记录，新的在前（格式见 notes-conflicts.ts，这里不拆） */
export async function fetchSyncConflicts(): Promise<unknown[]> {
  return call<unknown[]>(`${NOTES}/conflicts`)
}

/** 新记、处理过的记录合进去（按 id，updatedAt 新的赢） */
export async function saveSyncConflicts(records: readonly unknown[]): Promise<void> {
  await call<number>(`${NOTES}/conflicts`, jsonInit('PUT', records))
}

/** 「被盖掉的改动」恢复成本机那一版（电脑写回去再同步出去） */
export async function reapplySyncConflict(id: string): Promise<void> {
  await call<number>(`${NOTES}/conflicts/${encodeURIComponent(id)}/reapply`, jsonInit('POST', {}))
}
