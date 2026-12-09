// ══════════════════════════════════════════════
// 笔记的局域网客户端（mobile 版）— 类型、函数名、签名和桌面端 src/lib/notes-api.ts 一致
//   笔记不在同步协议里，桌面端是唯一数据源：这里经 desktop-api.ts 读写已配对桌面端的 /api/notes/*。
//   手机上看到的是镜像（src/lib/notes/notes-sync.ts 负责拉和推），界面不直接调这里。
//   连不上抛 DesktopUnreachableError，桌面端拒绝抛 DesktopApiError。
//   附件在正文里存 note-asset://{文件名}，显示要带令牌：noteAssetSource()。
//   桌面端独有的（上传附件、设本地笔记文件夹、扫描）这里不带。
// ══════════════════════════════════════════════

import { desktopAuthedSource, desktopRequest, DesktopApiError, type DesktopMethod } from './desktop-api'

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
}

export interface NoteSearchHit extends NotePageMeta {
  readonly snippet: string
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
}

interface RawHit extends RawMeta {
  snippet: string
}

const NOTES = '/api/notes'
const ASSET_SCHEME = 'note-asset://'

async function call<T>(method: DesktopMethod, path: string, body?: unknown): Promise<T> {
  const json = await desktopRequest<T>(method, path, body)
  if (!json.success) throw new DesktopApiError(json.error || '笔记服务出错')
  return json.data as T
}

/** RN 的 URLSearchParams 不全，查询串自己拼 */
function query(params: Record<string, string | number | undefined>): string {
  const parts = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  return parts.length ? `?${parts.join('&')}` : ''
}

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
  return (await call<RawMeta[]>('GET', `${NOTES}/pages`)).map(mapMeta)
}

export async function fetchNotePage(id: string): Promise<NotePage> {
  const r = await call<RawPage>('GET', `${NOTES}/pages/${encodeURIComponent(id)}`)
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
  }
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

export async function updateNotePage(id: string, patch: NotePagePatch): Promise<void> {
  await call<null>('PATCH', `${NOTES}/pages/${encodeURIComponent(id)}`, notePatchBody(patch))
}

export async function searchNotes(q: string): Promise<NoteSearchHit[]> {
  const rows = await call<RawHit[]>('GET', `${NOTES}/search${query({ q })}`)
  return rows.map((r) => ({ ...mapMeta(r), snippet: r.snippet }))
}

/**
 * 正文里的 note-asset://xxx → 能交给 <Image> 的地址 + 令牌头；别的 http(s) 地址原样返回。
 * 桌面端存的 http://localhost:39733/... （比如 B 站封面经本地代理）换成电脑的局域网地址。
 */
export async function noteAssetSource(url: string): Promise<{ uri: string; headers?: Record<string, string> } | null> {
  if (url.startsWith(ASSET_SCHEME)) {
    return desktopAuthedSource(`${NOTES}/assets/${encodeURIComponent(url.slice(ASSET_SCHEME.length))}`)
  }
  const local = url.match(/^https?:\/\/(?:localhost|127\.0\.0\.1):39733(\/.*)$/)
  if (local) return desktopAuthedSource(local[1])
  if (/^https?:\/\//.test(url)) return { uri: url }
  return null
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
  const rows = await call<RawThought[]>('GET', `${NOTES}/thoughts${query({ before: opts.before, limit: opts.limit })}`)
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

/** 单独写一张想法卡片（未关联语境） */
export async function createThought(text: string): Promise<NotePageMeta> {
  return mapMeta(await call<RawMeta>('POST', `${NOTES}/thoughts`, { text }))
}

/** 建一页（Fairy 的提议认下时，锚点不存在就在顶层建一个） */
export async function createNotePage(
  parentId: string | null,
  init: { title?: string; icon?: string; kind?: NotePageKind } = {},
): Promise<NotePageMeta> {
  return mapMeta(await call<RawMeta>('POST', `${NOTES}/pages`, { parent_id: parentId, ...init }))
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

/** 一个锚点底下的锚点句（协议的来路要核对句子在不在、类别对不对） */
export async function fetchAnchorSentences(anchorId: string): Promise<AnchorSentence[]> {
  const rows = await call<{
    block_id: string; text: string; category: string; version: number; refs: number; created_at: string; updated_at: string
  }[]>('GET', `${NOTES}/anchors/${encodeURIComponent(anchorId)}/sentences`)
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
  const rows = await call<{
    anchor_id: string; anchor_title: string; block_id: string; text: string; category: string; updated_at: string
  }[]>('GET', `${NOTES}/sentences${query({ category: opts.category, q: opts.query, limit: opts.limit })}`)
  return rows.map((r) => ({
    anchorId: r.anchor_id, anchorTitle: r.anchor_title, blockId: r.block_id, text: r.text, category: r.category, updatedAt: r.updated_at,
  }))
}

/** 改一句还游离着（还没归到锚点底下）的锚点句；已经归了锚点的要去锚点页里改，后端会报错 */
export async function updateLooseSentence(id: string, patch: { text?: string; category?: string }): Promise<void> {
  await call<null>('PATCH', `${NOTES}/loose-sentences/${encodeURIComponent(id)}`, patch)
}

// ── 语境 ──

export async function fetchContextPages(): Promise<ContextPage[]> {
  const rows = await call<{
    id: string; title: string; icon: string | null; source_kind: string; source_id: string; thoughts: number
    created_at: string; updated_at: string
  }[]>('GET', `${NOTES}/contexts`)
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
  return mapMeta(await call<RawMeta>('POST', `${NOTES}/contexts/ensure`, {
    source_kind: input.sourceKind,
    source_id: input.sourceId,
    title: input.title,
    icon: input.icon,
    content: input.content,
    content_text: input.contentText,
  }))
}
