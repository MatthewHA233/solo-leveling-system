// ══════════════════════════════════════════════
// 手机上的笔记库和电脑说话的那一层：带令牌发 /api/notes/*（desktop-api.ts desktopRawRequest），拆信封、snake_case → 驼峰
//   notes-sync.ts（推、拉）和 notes-server.ts（电脑上才有的几样）都经这里，所以「连没连上电脑」也记在这里：
//   连上一次记在线，连不上记离线，界面不显示这个，只用来决定要不要等网络（离线时电脑上才有的东西直接用缓存）。
//   电脑回 409（整页 PATCH 带了版本守卫、电脑上这一页已经又变了）抛 RemoteConflict，notes-sync 重新拉、重新合、重新推。
// ══════════════════════════════════════════════

import { desktopRawRequest, DesktopApiError, isDesktopUnreachable } from '../desktop-api'
import type { AnchorSentence, ContextPage, NotePage, NotePageMeta, ThoughtCard } from '../notes-api'

let online: boolean | null = null
const onlineListeners = new Set<(online: boolean) => void>()

/** 最近一次和电脑说话成没成（null = 还没试过） */
export function isDesktopOnline(): boolean | null {
  return online
}

export function onDesktopOnlineChange(fn: (online: boolean) => void): () => void {
  onlineListeners.add(fn)
  return () => { onlineListeners.delete(fn) }
}

export function markDesktopOnline(next: boolean): void {
  if (online === next) return
  online = next
  onlineListeners.forEach((fn) => fn(next))
}

/** 电脑上这一页已经又变了（版本守卫没过） */
export class RemoteConflict extends Error {
  constructor(message = '电脑上这一页刚变过') {
    super(message)
    this.name = 'RemoteConflict'
  }
}

export const isRemoteConflict = (e: unknown): e is RemoteConflict => e instanceof Error && e.name === 'RemoteConflict'

export interface RemoteRaw {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: { readonly type: 'none' } | { readonly type: 'text'; readonly text: string } | { readonly type: 'base64'; readonly data: string; readonly mime: string }
}

/** 原样转一个请求（不拆信封），顺手记在线 / 离线 */
export async function remoteRaw(
  method: string,
  path: string,
  opts: { headers?: Readonly<Record<string, string>>; body?: string | Uint8Array; timeoutMs?: number } = {},
): Promise<RemoteRaw> {
  try {
    const res = await desktopRawRequest(method, path, opts)
    markDesktopOnline(true)
    return res
  } catch (e) {
    if (isDesktopUnreachable(e)) markDesktopOnline(false)
    throw e
  }
}

/** 发一个请求、拆 { success, data, error } 信封。电脑拒绝抛 DesktopApiError，409 抛 RemoteConflict */
export async function remoteCall<T>(
  method: string,
  path: string,
  opts: { json?: unknown; bytes?: Uint8Array; mime?: string; headers?: Readonly<Record<string, string>>; timeoutMs?: number } = {},
): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers }
  let body: string | Uint8Array | undefined
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(opts.json)
  } else if (opts.bytes) {
    headers['Content-Type'] = opts.mime || 'application/octet-stream'
    body = opts.bytes
  }
  const res = await remoteRaw(method, path, { headers, body, timeoutMs: opts.timeoutMs })
  if (res.status === 409) throw new RemoteConflict()
  const text = res.body.type === 'text' ? res.body.text : ''
  let env: { success?: boolean; data?: T; error?: string | null }
  try {
    env = JSON.parse(text) as typeof env
  } catch {
    throw new DesktopApiError(`电脑返回的不对（HTTP ${res.status}）：${method} ${path}`, res.status)
  }
  if (!env.success) throw new DesktopApiError(env.error || `电脑没答应：${method} ${path}`, res.status)
  return env.data as T
}

// ── 电脑端的 JSON（snake_case）→ 这边的类型 ──

export interface RawMeta {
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

export interface RawPage extends RawMeta {
  cover: string | null
  full_width: boolean
  content: unknown
  source_kind?: string | null
  source_id?: string | null
  context_page_id?: string | null
  authored_at?: string | null
  summary?: string
  aliases?: string[]
  /** 以后电脑端可能带上：每一块最后改的时刻（合并时按块比先后） */
  block_times?: Record<string, string>
}

export function fromRawMeta(r: RawMeta): NotePageMeta {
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

export interface RemotePage extends NotePage {
  readonly blockTimes: Readonly<Record<string, string>> | null
}

export function fromRawPage(r: RawPage): RemotePage {
  return {
    ...fromRawMeta(r),
    cover: r.cover ?? null,
    fullWidth: r.full_width === true,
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

interface RawThought {
  id: string
  origin: string
  title?: string
  text: string
  quote: string
  around?: string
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

function fromRawThought(r: RawThought): ThoughtCard {
  return {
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
    sentences: (r.sentences ?? []).map((s) => ({ id: s.id, category: s.category, text: s.text, anchorId: s.anchor_id, anchorTitle: s.anchor_title })),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

const enc = encodeURIComponent

// ── 用到的几个接口 ──

export async function remoteListPages(): Promise<NotePageMeta[]> {
  return (await remoteCall<RawMeta[]>('GET', '/api/notes/pages')).map(fromRawMeta)
}

export async function remoteTrash(): Promise<NotePageMeta[]> {
  return (await remoteCall<RawMeta[]>('GET', '/api/notes/trash')).map(fromRawMeta)
}

/** 单页；电脑上没有这一页返回 null（电脑端回「页面不存在」） */
export async function remoteGetPage(id: string): Promise<RemotePage | null> {
  try {
    return fromRawPage(await remoteCall<RawPage>('GET', `/api/notes/pages/${enc(id)}`))
  } catch (e) {
    if (e instanceof DesktopApiError && /不存在/.test(e.message)) return null
    throw e
  }
}

/** 屏蔽过的一处提到（blockId 空串 = 整页） */
export interface RemoteMute {
  readonly anchorId: string
  readonly pageId: string
  readonly blockId: string
}

/** 电脑上全部锚点屏蔽过的提到；老版本的电脑没有这个接口，返回 null */
export async function remoteMentionMutes(): Promise<RemoteMute[] | null> {
  try {
    const rows = await remoteCall<{ anchor_id: string; page_id: string; block_id?: string | null }[]>('GET', '/api/notes/mention-mutes')
    return rows.map((r) => ({ anchorId: r.anchor_id, pageId: r.page_id, blockId: r.block_id ?? '' }))
  } catch (e) {
    if (e instanceof DesktopApiError && (e.status === 404 || e.status === 405)) return null
    throw e
  }
}

/** 电脑上的同步冲突记录（格式见 notes-conflicts.ts）；老版本的电脑没有这个接口，返回 null */
export async function remoteConflicts(): Promise<unknown[] | null> {
  try {
    return await remoteCall<unknown[]>('GET', '/api/notes/conflicts')
  } catch (e) {
    if (e instanceof DesktopApiError && (e.status === 404 || e.status === 405)) return null
    throw e
  }
}

/** 把手机上新记、处理过的记录合进电脑那张表；老版本的电脑没有这个接口，返回 false */
export async function remotePutConflicts(records: readonly unknown[]): Promise<boolean> {
  try {
    await remoteCall<number>('PUT', '/api/notes/conflicts', { json: records })
    return true
  } catch (e) {
    if (e instanceof DesktopApiError && (e.status === 404 || e.status === 405)) return false
    throw e
  }
}

export async function remoteCreatePage(input: {
  id: string
  parentId: string | null
  kind: string
  title: string
  icon: string | null
  aliasOf: string | null
}): Promise<NotePageMeta> {
  return fromRawMeta(await remoteCall<RawMeta>('POST', '/api/notes/pages', {
    // id：手机上起的，电脑端认的话两边 id 一样，不认就换成电脑给的（notes-db.ts renamePage）
    json: { id: input.id, parent_id: input.parentId, kind: input.kind, title: input.title, icon: input.icon ?? undefined, alias_of: input.aliasOf ?? undefined },
  }))
}

/**
 * 整页 PATCH，带版本守卫：body 的 base_updated_at 和请求头 If-Match 都是「我是照电脑上这一版合的」。
 * 电脑端认这个守卫以后，这一版已经不是最新的会回 409（RemoteConflict）；不认就当普通 PATCH。
 */
export async function remotePatchPage(id: string, body: Record<string, unknown>, baseUpdatedAt: string): Promise<void> {
  await remoteCall<unknown>('PATCH', `/api/notes/pages/${enc(id)}`, {
    json: { ...body, base_updated_at: baseUpdatedAt },
    headers: { 'If-Match': `"${baseUpdatedAt}"` },
    timeoutMs: 30_000,
  })
}

export async function remoteMove(id: string, parentId: string | null, index: number): Promise<void> {
  await remoteCall<unknown>('POST', `/api/notes/pages/${enc(id)}/move`, { json: { parent_id: parentId, index } })
}

export async function remoteTrashPage(id: string): Promise<void> {
  await remoteCall<unknown>('DELETE', `/api/notes/pages/${enc(id)}`)
}

export async function remoteRestore(id: string): Promise<void> {
  await remoteCall<unknown>('POST', `/api/notes/pages/${enc(id)}/restore`)
}

export async function remotePurge(id: string): Promise<void> {
  await remoteCall<unknown>('DELETE', `/api/notes/pages/${enc(id)}/purge`)
}

export async function remoteEmptyTrash(): Promise<void> {
  await remoteCall<unknown>('DELETE', '/api/notes/trash')
}

/** 上传一个附件；clientName 是手机上起的名字（电脑端认的话就用它，两边名字一样） */
export async function remoteUploadAsset(bytes: Uint8Array, mime: string, originalName: string, pageId: string | null, clientName: string): Promise<{ name: string; url: string }> {
  const qs = [`name=${enc(originalName)}`, `client_name=${enc(clientName)}`]
  if (pageId) qs.push(`page_id=${enc(pageId)}`)
  return remoteCall<{ name: string; url: string }>('POST', `/api/notes/assets?${qs.join('&')}`, { bytes, mime, timeoutMs: 120_000 })
}

export async function remoteThoughts(): Promise<ThoughtCard[]> {
  const out: ThoughtCard[] = []
  let before = ''
  for (let i = 0; i < 50; i += 1) {
    const rows = await remoteCall<RawThought[]>('GET', `/api/notes/thoughts?limit=500${before ? `&before=${enc(before)}` : ''}`)
    out.push(...rows.map(fromRawThought))
    if (rows.length < 500) break
    before = rows[rows.length - 1].created_at
  }
  return out
}

export async function remoteAnchorSentences(anchorId: string): Promise<AnchorSentence[]> {
  const rows = await remoteCall<{ block_id: string; text: string; category: string; version: number; refs: number; created_at: string; updated_at: string }[]>(
    'GET', `/api/notes/anchors/${enc(anchorId)}/sentences`,
  )
  return rows.map((r) => ({ blockId: r.block_id, text: r.text, category: r.category, version: r.version, refs: r.refs, createdAt: r.created_at, updatedAt: r.updated_at }))
}

export async function remoteContextPages(): Promise<ContextPage[]> {
  const rows = await remoteCall<{ id: string; title: string; icon: string | null; source_kind: string; source_id: string; thoughts: number; created_at: string; updated_at: string }[]>(
    'GET', '/api/notes/contexts',
  )
  return rows.map((r) => ({ id: r.id, title: r.title, icon: r.icon, sourceKind: r.source_kind, sourceId: r.source_id, thoughts: r.thoughts, createdAt: r.created_at, updatedAt: r.updated_at }))
}

export async function remoteEnsureContext(input: { sourceKind: string; sourceId: string; title: string; icon?: string; content: readonly unknown[]; contentText: string }): Promise<NotePageMeta> {
  return fromRawMeta(await remoteCall<RawMeta>('POST', '/api/notes/contexts/ensure', {
    json: { source_kind: input.sourceKind, source_id: input.sourceId, title: input.title, icon: input.icon, content: input.content, content_text: input.contentText },
  }))
}
