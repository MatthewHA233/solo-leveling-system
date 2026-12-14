// ══════════════════════════════════════════════
// 手机上的「本地笔记服务」：手机里的笔记网页照电脑端代码发 /api/notes/*，这里照电脑端 notes_api.rs 的样子答，
// 数据从手机上的库来（notes-local-api.ts），返回的 JSON 字段、信封 { success, data, error } 和电脑端一模一样，网页代码不改。
//   在线离线一个样：读写都在手机上，不等网络，写完 notes-sync 在后台推给电脑。
//
//   · 网页存页面（整页 PATCH）：按「网页手里那份是从哪一版改出来的」合到库里现在这份上（notes-db.ts editPage）：
//     这里记着最近给网页的几版正文（GET 读出去的、PATCH 存进来的），挑和这次存的最像的那一版当基线。
//     库在那之后又变了（拉到了电脑上的新版本、Fairy 改过），网页改的块照样落上去，没碰的块用库里的；合过就推
//     notes:page-replaced，网页先存掉手里的、再重读。
//   · 附件：读先看手机上的缓存（原生 notes-assets 目录，300 MB 封顶，最久没用的先清），没有再找电脑要、要到存进缓存；
//     都没有回 404（网页里那张图就空着）。网页新加的图存进缓存（钉住不清）、起一个和电脑端一样格式的名字（uuid.扩展名），
//     notes-sync 连上电脑时传上去；电脑给了别的名字就把正文里的换掉。
//   · 电脑上才有的东西（锚点句各版、锚点回溯、本地笔记文件夹、语境流、B 站转录 / 封面 / 历史）：连得上就找电脑要，
//     要到的存一份进缓存；连不上用上次存的；都没有回「这一项要连上电脑才能看」（网页在那一处显示，不出整页的提示）。
//     锚点句各版没有存过的，用手机上现在这一版顶上。
//   · 电脑上才能做的（从网上取图、改游离的锚点句、建语境页、本地笔记扫描 / 设文件夹、迁旧数据）：连得上就交给电脑，
//     做完把受影响的页拉回来；连不上回「这一项要连上电脑才能做」。
//   · 记练习、屏蔽一处提到：手机上记着（屏蔽的那一处现算「提到」时去掉），排队原样补发给电脑。
//   · 同步冲突的记录（/api/notes/conflicts）：读写手机上存的那一份（notes-conflict-store.ts），notes-sync 和电脑对齐；
//     「恢复成我这版」（被盖掉的计划层、协议志改动）只有电脑能做：交给电脑，做完把电脑那张表拉回来。
// ══════════════════════════════════════════════

import { isDesktopUnreachable } from '../desktop-api'
import type { BridgeBody, BridgeRequest } from './notes-bridge-protocol'
import { base64ToBytes, base64ToText, textToBase64 } from './notes-bytes'
import { assetGet, assetPut, hasAssetCache } from './notes-mirror'
import { newId, touchedBlocks } from './notes-merge'
import {
  addMute,
  clearMutes,
  editPage,
  ensureNotesLoaded,
  getExtract,
  noteLocalAsset,
  queueReplay,
  resolveAssetName,
  resolveId,
  type PageChange,
} from './notes-db'
import {
  createNotePage,
  createThought,
  emptyNoteTrash,
  fetchAnchorBacklinks,
  fetchAnchorContexts,
  fetchAnchorMentions,
  fetchAnchorOrigins,
  fetchAnchorSentences,
  fetchAnchorStats,
  fetchContextPages,
  fetchNotePage,
  fetchNotePages,
  fetchNoteTrash,
  fetchThoughtHeatmap,
  fetchThoughts,
  findContextPage,
  findSentences,
  moveNotePage,
  purgeNotePage,
  restoreNotePage,
  searchNotes,
  toMeta,
  trashNotePage,
  type NotePage,
  type NotePageMeta,
  type ThoughtCard,
} from './notes-local-api'
import { isDesktopOnline, remoteRaw, type RemoteRaw } from './notes-remote'
import { afterDesktopWrite, pullConflictsNow, pullPagesNow } from './notes-sync'
import { listConflicts, putConflicts } from './notes-conflict-store'

export interface LocalResponse {
  readonly status: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: BridgeBody
  /** local = 手机上的库 / 缓存答的；desktop = 转给电脑、电脑答的 */
  readonly source: 'local' | 'desktop'
}

export const NEED_DESKTOP_READ = '这一项要连上电脑才能看'
export const NEED_DESKTOP_WRITE = '这一项要连上电脑才能做'

/** 附件上限（同电脑端 NOTE_ASSET_MAX_BYTES） */
const ASSET_MAX_BYTES = 50 * 1024 * 1024
/** 找电脑要东西最多等多久（读的给短一点：连不上就用缓存） */
const READ_TIMEOUT_MS = 10_000
const WRITE_TIMEOUT_MS = 30_000
const SLOW_TIMEOUT_MS = 120_000
/** 电脑上才有的读，响应大过这个就不存进缓存 */
const RCACHE_MAX_BYTES = 4 * 1024 * 1024

const JSON_HEADERS = { 'content-type': 'application/json' }

function json(status: number, value: unknown, source: 'local' | 'desktop' = 'local'): LocalResponse {
  return { status, headers: JSON_HEADERS, body: { type: 'text', text: JSON.stringify(value) }, source }
}

const ok = (data: unknown) => json(200, { success: true, data, error: null })
/** 电脑端出错也是 HTTP 200 + success = false（reply() 的写法），网页照它显示 error */
export const fail = (error: string) => json(200, { success: false, data: null, error })

// ── 电脑端的 JSON 写法（snake_case） ──

export function rawMeta(m: NotePageMeta): Record<string, unknown> {
  return {
    id: m.id,
    parent_id: m.parentId,
    kind: m.kind,
    title: m.title,
    icon: m.icon,
    sort_order: m.sortOrder,
    favorite: m.favorite,
    created_at: m.createdAt,
    updated_at: m.updatedAt,
    deleted_at: m.deletedAt,
    alias_of: m.aliasOf,
  }
}

export function rawPage(p: NotePage): Record<string, unknown> {
  return {
    ...rawMeta(p),
    cover: p.cover,
    full_width: p.fullWidth,
    content: p.content,
    source_kind: p.sourceKind,
    source_id: p.sourceId,
    context_page_id: p.contextPageId,
    authored_at: p.authoredAt,
    summary: p.summary,
    aliases: p.aliases,
  }
}

export function rawThought(c: ThoughtCard): Record<string, unknown> {
  return {
    id: c.id,
    origin: c.origin,
    title: c.title,
    text: c.text,
    quote: c.quote,
    around: c.around,
    page_id: c.pageId,
    block_id: c.blockId,
    context_page_id: c.contextPageId,
    context_title: c.contextTitle,
    context_icon: c.contextIcon,
    context_kind: c.contextKind,
    anchors: c.anchors.map((a) => ({ id: a.id, title: a.title })),
    sentences: c.sentences.map((s) => ({ id: s.id, category: s.category, text: s.text, anchor_id: s.anchorId, anchor_title: s.anchorTitle })),
    created_at: c.createdAt,
    updated_at: c.updatedAt,
  }
}

// ── 请求拆开 ──

/** 查询串（RN 自带的 URLSearchParams 大半没实现，自己拆） */
export function parseQuery(qs: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const part of qs.split('&')) {
    if (!part) continue
    const eq = part.indexOf('=')
    const k = eq < 0 ? part : part.slice(0, eq)
    const v = eq < 0 ? '' : part.slice(eq + 1)
    try {
      out.set(decodeURIComponent(k.replace(/\+/g, ' ')), decodeURIComponent(v.replace(/\+/g, ' ')))
    } catch {
      out.set(k, v)
    }
  }
  return out
}

function bodyText(body: BridgeBody): string {
  if (body.type === 'text') return body.text
  if (body.type === 'base64') return base64ToText(body.data)
  return ''
}

function bodyJson(body: BridgeBody): Record<string, unknown> {
  const text = bodyText(body)
  if (!text.trim()) return {}
  const v = JSON.parse(text) as unknown
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)

const segDecode = (s: string) => {
  try { return decodeURIComponent(s) } catch { return s }
}

// ── 网页手里的正文是从哪一版改出来的 ──
//   GET 读出去的、PATCH 存进来的都记着（每页最近 4 版，最多记 24 页），存的时候挑和这次最像的那一版当基线

const SERVED_PER_PAGE = 4
const SERVED_PAGES = 24
const served = new Map<string, unknown[][]>()

export function rememberServed(pageId: string, content: readonly unknown[]): void {
  const list = (served.get(pageId) ?? []).filter((c) => c !== content)
  served.delete(pageId)
  served.set(pageId, [...list, [...content]].slice(-SERVED_PER_PAGE))
  while (served.size > SERVED_PAGES) {
    const oldest = served.keys().next().value
    if (oldest === undefined) break
    served.delete(oldest)
  }
}

/** 和这次存进来的正文差得最少的那一版；一版都没记着返回 null（就当网页手里的是从库里现在这份改的） */
export function pickBase(pageId: string, incoming: readonly unknown[]): unknown[] | null {
  const list = served.get(pageId)
  if (!list || list.length === 0) return null
  let best: unknown[] | null = null
  let bestScore = Infinity
  // 后记的优先：差得一样多时取最近给出去的
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const score = touchedBlocks(list[i], incoming).length
    if (score < bestScore) {
      best = list[i]
      bestScore = score
    }
  }
  return best
}

export function forgetServed(): void {
  served.clear()
}

// ── 找电脑 ──

function forwardBody(req: BridgeRequest): { headers: Record<string, string>; body?: string | Uint8Array } {
  const headers: Record<string, string> = {}
  const ct = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1]
  if (req.body.type === 'text') {
    if (ct) headers['content-type'] = ct
    return { headers, body: req.body.text }
  }
  if (req.body.type === 'base64') {
    headers['content-type'] = ct ?? req.body.mime
    // 桥上来的是 base64，转给电脑要字节
    return { headers, body: base64ToBytes(req.body.data) }
  }
  return { headers }
}

function fromRemote(res: RemoteRaw): LocalResponse {
  return { status: res.status, headers: res.headers, body: res.body, source: 'desktop' }
}

/** 电脑上才有的读：电脑 → 缓存 → 「要连上电脑才能看」。fallback 给了就用它顶最后一档 */
async function desktopRead(req: BridgeRequest, fallback?: () => Promise<LocalResponse | null>): Promise<LocalResponse> {
  const key = req.path
  const cached = async (): Promise<LocalResponse | null> => {
    const hit = hasAssetCache() ? await assetGet(key).catch(() => null) : null
    if (!hit) return null
    const text = hit.mime.includes('json') || hit.mime.startsWith('text/')
    return {
      status: 200,
      headers: { 'content-type': hit.mime },
      body: text ? { type: 'text', text: base64ToText(hit.data) } : { type: 'base64', data: hit.data, mime: hit.mime },
      source: 'local',
    }
  }
  const fetchAndStore = async (): Promise<LocalResponse> => {
    const res = await remoteRaw('GET', key, { timeoutMs: READ_TIMEOUT_MS })
    if (res.status === 200 && hasAssetCache()) await storeRead(key, res).catch(() => undefined)
    return fromRemote(res)
  }
  // 上次就没连上、缓存里有：先用缓存，后台顺手再试一次
  if (isDesktopOnline() === false) {
    const hit = await cached()
    if (hit) {
      void fetchAndStore().catch(() => undefined)
      return hit
    }
  }
  try {
    return await fetchAndStore()
  } catch (e) {
    if (!isDesktopUnreachable(e)) return fail(e instanceof Error ? e.message : String(e))
    const hit = (await cached()) ?? (fallback ? await fallback() : null)
    return hit ?? (key.startsWith('/api/notes/assets/') || key.startsWith('/api/bilibili/cover') ? notFound() : fail(NEED_DESKTOP_READ))
  }
}

async function storeRead(key: string, res: RemoteRaw): Promise<void> {
  if (res.body.type === 'text') {
    // 信封里 success = false 的不存
    if (/^\s*\{\s*"success"\s*:\s*false/.test(res.body.text)) return
    if (res.body.text.length > RCACHE_MAX_BYTES) return
    const mime = (res.headers['content-type'] ?? 'application/json').split(';')[0].trim() || 'application/json'
    await assetPut(key, textToBase64(res.body.text), mime)
  } else if (res.body.type === 'base64') {
    await assetPut(key, res.body.data, res.body.mime)
  }
}

const notFound = (): LocalResponse => ({ status: 404, headers: { 'content-type': 'text/plain' }, body: { type: 'text', text: 'asset not found' }, source: 'local' })

/** 电脑上才能做的写：交给电脑；连不上回「要连上电脑才能做」。成功了 then 拿电脑的回答做后续（拉页面） */
async function desktopWrite(
  req: BridgeRequest,
  then: (data: unknown) => Promise<void> | void = () => afterDesktopWrite(),
  timeoutMs = WRITE_TIMEOUT_MS,
): Promise<LocalResponse> {
  try {
    const res = await remoteRaw(req.method, req.path, { ...forwardBody(req), timeoutMs })
    if (res.status >= 200 && res.status < 300 && res.body.type === 'text') {
      try {
        const env = JSON.parse(res.body.text) as { success?: boolean; data?: unknown }
        if (env.success) await then(env.data)
      } catch {
        /* 不是 JSON：原样给网页 */
      }
    }
    return fromRemote(res)
  } catch (e) {
    if (isDesktopUnreachable(e)) return fail(NEED_DESKTOP_WRITE)
    return fail(e instanceof Error ? e.message : String(e))
  }
}

// ── 附件 ──

const ASSET_PREFIX = '/api/notes/assets/'
export const assetCacheKey = (name: string) => `${ASSET_PREFIX}${name}`

/** 起附件名：uuid.扩展名（照电脑端 asset_ext） */
export function assetNameFor(originalName: string, mime: string): string {
  const dot = originalName.lastIndexOf('.')
  const fromName = dot >= 0 ? originalName.slice(dot + 1).toLowerCase() : ''
  const ext = fromName && fromName.length <= 8 && /^[a-z0-9]+$/.test(fromName)
    ? fromName
    : ({
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/gif': 'gif',
        'image/webp': 'webp',
        'image/svg+xml': 'svg',
        'video/mp4': 'mp4',
        'audio/mpeg': 'mp3',
        'application/pdf': 'pdf',
      } as Record<string, string>)[mime] ?? 'bin'
  return `${newId()}.${ext}`
}

async function getAsset(req: BridgeRequest, name: string): Promise<LocalResponse> {
  if (hasAssetCache()) {
    for (const n of new Set([name, resolveAssetName(name)])) {
      const hit = await assetGet(assetCacheKey(n)).catch(() => null)
      if (hit) return { status: 200, headers: { 'content-type': hit.mime }, body: { type: 'base64', data: hit.data, mime: hit.mime }, source: 'local' }
    }
  }
  const real = resolveAssetName(name)
  return desktopRead({ ...req, path: assetCacheKey(real) })
}

async function uploadAsset(req: BridgeRequest, query: Map<string, string>): Promise<LocalResponse> {
  if (req.body.type !== 'base64') return fail('附件是空的')
  const data = req.body.data
  const size = Math.floor((data.replace(/=+$/, '').length * 3) / 4)
  if (size === 0) return fail('文件是空的')
  if (size > ASSET_MAX_BYTES) return fail(`文件太大（上限 ${ASSET_MAX_BYTES / 1024 / 1024} MB）`)
  if (!hasAssetCache()) {
    // 旧安装包没有附件缓存：只能直接交给电脑
    return desktopWrite(req, () => undefined, SLOW_TIMEOUT_MS)
  }
  const ctHeader = Object.entries(req.headers).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? ''
  const mime = (ctHeader || req.body.mime || '').trim() || 'application/octet-stream'
  const originalName = [...(query.get('name') ?? '')].slice(0, 200).join('')
  const pageId = query.get('page_id') || null
  const name = assetNameFor(originalName, mime)
  await assetPut(assetCacheKey(name), data, mime, true)
  await noteLocalAsset(name, pageId ? resolveId(pageId) : null, originalName, mime)
  return ok({ url: `note-asset://${name}`, name, original_name: originalName, mime, size })
}

// ── 分派 ──

/** 网页里的一个请求，照电脑端的样子答 */
export async function serveNotesRequest(req: BridgeRequest): Promise<LocalResponse> {
  const q = req.path.indexOf('?')
  const pathname = q < 0 ? req.path : req.path.slice(0, q)
  const query = parseQuery(q < 0 ? '' : req.path.slice(q + 1))
  const method = req.method.toUpperCase()

  if (pathname === '/api/context/feed' || pathname.startsWith('/api/bilibili/')) {
    return method === 'GET' ? desktopRead(req) : desktopWrite(req)
  }

  const seg = pathname.replace(/^\/api\/notes\/?/, '').split('/').filter(Boolean).map(segDecode)
  await ensureNotesLoaded()

  try {
    switch (seg[0]) {
      case 'pages': return await pagesRoute(req, method, seg)
      case 'trash':
        if (method === 'GET') return ok((await fetchNoteTrash()).map(rawMeta))
        if (method === 'DELETE') return ok(await emptyNoteTrash())
        break
      case 'search':
        if (method === 'GET') return ok((await searchNotes(query.get('q') ?? '')).map((h) => ({ ...rawMeta(h), snippet: h.snippet })))
        break
      case 'assets':
        if (seg[1] === 'from-url') return desktopWrite(req, () => undefined, SLOW_TIMEOUT_MS)
        if (seg.length === 1 && method === 'POST') return await uploadAsset(req, query)
        if (seg.length === 2 && method === 'GET') return await getAsset(req, seg[1])
        break
      case 'anchor-stats':
        return ok((await fetchAnchorStats()).map((s) => ({ anchor_id: s.anchorId, refs: s.refs, sentences: s.sentences })))
      case 'anchor-contexts': {
        const map = await fetchAnchorContexts()
        return ok([...map].flatMap(([anchorId, pages]) => pages.map((pageId) => ({ anchor_id: anchorId, page_id: pageId }))))
      }
      case 'practice':
        await queueReplay('POST', req.path, bodyText(req.body))
        return ok(0)
      case 'import-legacy':
        return desktopWrite(req)
      case 'anchors': return await anchorsRoute(req, method, seg)
      case 'anchor-timeline':
        return desktopRead(req)
      case 'sentences':
        if (seg.length === 1) {
          const limit = Number(query.get('limit') ?? '')
          const hits = await findSentences({ category: query.get('category') || undefined, query: query.get('q') || undefined, limit: Number.isFinite(limit) && limit > 0 ? limit : undefined })
          return ok(hits.map((s) => ({ anchor_id: s.anchorId, anchor_title: s.anchorTitle, block_id: s.blockId, text: s.text, category: s.category, updated_at: s.updatedAt })))
        }
        if (seg.length === 4 && seg[3] === 'versions') return desktopRead(req, () => localVersions(seg[1], seg[2]))
        break
      case 'thoughts':
        if (seg[1] === 'heatmap') return ok(await fetchThoughtHeatmap(query.get('since') ?? ''))
        if (method === 'GET') {
          const limit = Number(query.get('limit') ?? '')
          const cards = await fetchThoughts({ before: query.get('before') || undefined, limit: Number.isFinite(limit) && limit > 0 ? limit : undefined })
          return ok(cards.map(rawThought))
        }
        if (method === 'POST') return ok(rawMeta(await createThought(str(bodyJson(req.body).text) ?? '')))
        break
      case 'loose-sentences':
        return desktopWrite(req)
      case 'contexts':
        if (seg.length === 1 && method === 'GET') {
          return ok((await fetchContextPages()).map((c) => ({
            id: c.id, title: c.title, icon: c.icon, source_kind: c.sourceKind, source_id: c.sourceId,
            thoughts: c.thoughts, created_at: c.createdAt, updated_at: c.updatedAt,
          })))
        }
        if (seg[1] === 'ensure') return await ensureContext(req)
        break
      case 'vault':
        return method === 'GET' ? desktopRead(req) : desktopWrite(req, () => afterDesktopWrite(), SLOW_TIMEOUT_MS)
      case 'conflicts':
        if (seg.length === 1 && method === 'GET') return ok(await listConflicts())
        if (seg.length === 1 && method === 'PUT') {
          const list = JSON.parse(bodyText(req.body) || '[]') as unknown
          return ok(await putConflicts(Array.isArray(list) ? list : [], 'local'))
        }
        if (seg.length === 3 && seg[2] === 'reapply' && method === 'POST') return desktopWrite(req, () => pullConflictsNow())
        break
    }
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e))
  }
  // 手机上没有对应的：交给电脑
  return method === 'GET' ? desktopRead(req) : desktopWrite(req)
}

async function pagesRoute(req: BridgeRequest, method: string, seg: readonly string[]): Promise<LocalResponse> {
  if (seg.length === 1) {
    if (method === 'GET') return ok((await fetchNotePages()).map(rawMeta))
    if (method === 'POST') {
      const b = bodyJson(req.body)
      const meta = await createNotePage(str(b.parent_id) ?? null, {
        title: str(b.title),
        icon: str(b.icon),
        kind: str(b.kind) as 'page' | undefined,
        aliasOf: str(b.alias_of),
      })
      return ok(rawMeta(meta))
    }
  }
  const id = seg[1]
  if (seg.length === 2) {
    if (method === 'GET') {
      const page = await fetchNotePage(id)
      rememberServed(page.id, page.content)
      return ok(rawPage(page))
    }
    if (method === 'PATCH') return patchPage(id, bodyJson(req.body))
    if (method === 'DELETE') {
      await trashNotePage(id)
      return ok(null)
    }
  }
  if (seg.length === 3) {
    if (seg[2] === 'move' && method === 'POST') {
      const b = bodyJson(req.body)
      await moveNotePage(id, str(b.parent_id) ?? null, typeof b.index === 'number' ? b.index : 0)
      return ok(null)
    }
    if (seg[2] === 'restore' && method === 'POST') return ok(rawMeta(await restoreNotePage(id)))
    if (seg[2] === 'purge' && method === 'DELETE') {
      await purgeNotePage(id)
      return ok(null)
    }
  }
  return fail('不认识的请求')
}

/** 网页存一页（字段照电脑端 UpdateNotePageRequest；content_text 不用，库里自己算） */
async function patchPage(id: string, b: Record<string, unknown>): Promise<LocalResponse> {
  const change: PageChange = {
    content: Array.isArray(b.content) ? (b.content as unknown[]) : undefined,
    title: str(b.title),
    icon: str(b.icon),
    cover: str(b.cover),
    favorite: bool(b.favorite),
    fullWidth: bool(b.full_width),
    contextPageId: str(b.context_page_id),
    authored: bool(b.authored),
    summary: str(b.summary),
    aliases: Array.isArray(b.aliases) ? b.aliases.filter((x): x is string => typeof x === 'string') : undefined,
  }
  const real = resolveId(id)
  const base = change.content ? pickBase(real, change.content) : null
  const r = await editPage(real, change, base, 'web')
  if (change.content) rememberServed(r.meta.id, r.content)
  // 电脑端返回 { vault }：手机上没有本地笔记文件夹，一律 null
  return ok({ vault: null })
}

async function anchorsRoute(req: BridgeRequest, method: string, seg: readonly string[]): Promise<LocalResponse> {
  const id = seg[1] ?? ''
  switch (seg[2]) {
    case 'sentences':
      return ok((await fetchAnchorSentences(id)).map((s) => ({
        block_id: s.blockId, text: s.text, category: s.category, version: s.version, refs: s.refs,
        created_at: s.createdAt, updated_at: s.updatedAt,
      })))
    case 'backlinks':
      return ok((await fetchAnchorBacklinks(id)).map((r) => ({
        page_id: r.pageId, page_title: r.pageTitle, page_icon: r.pageIcon, page_kind: r.pageKind,
        block_id: r.blockId, block_text: r.blockText, sentence_id: r.sentenceId,
        thought_id: r.thoughtId, thought_text: r.thoughtText, thought_quote: r.thoughtQuote,
        created_at: r.createdAt, word: r.word,
      })))
    case 'origins':
      return ok((await fetchAnchorOrigins(id)).map((o) => ({
        anchor_id: o.anchorId, anchor_title: o.anchorTitle, block_id: o.blockId, text: o.text, category: o.category,
      })))
    case 'mentions': {
      if (seg[3] === 'mute') {
        const anchorId = resolveId(id)
        if (method === 'POST') {
          const b = bodyJson(req.body)
          const pageId = str(b.page_id) ?? ''
          if (!pageId) return fail('缺少页面')
          await addMute(anchorId, resolveId(pageId), str(b.block_id) ?? '', req.path, bodyText(req.body))
          return ok(null)
        }
        if (method === 'DELETE') {
          await clearMutes(anchorId, req.path)
          return ok(null)
        }
        break
      }
      const m = await fetchAnchorMentions(id)
      return ok({
        total: m.total,
        muted: m.muted,
        words: m.words,
        items: m.items.map((x) => ({
          page_id: x.pageId, page_title: x.pageTitle, page_icon: x.pageIcon, page_kind: x.pageKind, source_kind: x.sourceKind,
          block_id: x.blockId, block_text: x.blockText, word: x.word, marked: x.marked, updated_at: x.updatedAt,
        })),
      })
    }
  }
  return fail('不认识的请求')
}

/** 锚点句各版：电脑上的没存过时，拿手机上现在这一版顶上 */
async function localVersions(pageId: string, blockId: string): Promise<LocalResponse | null> {
  const s = getExtract(resolveId(pageId))?.sentences.find((x) => x.blockId === blockId)
  if (!s) return ok([])
  return ok(s.version > 0 ? [{ version: s.version, text: s.text, created_at: s.createdAt, updated_at: s.updatedAt }] : [])
}

/** 打开某个语境：手机上已经有这一页就用它；没有就交给电脑建（建好马上拉进手机的库，网页接着就要打开它） */
async function ensureContext(req: BridgeRequest): Promise<LocalResponse> {
  const b = bodyJson(req.body)
  const have = findContextPage(str(b.source_kind) ?? '', str(b.source_id) ?? '')
  if (have) return ok(rawMeta(toMeta(have)))
  return desktopWrite(req, async (data) => {
    const id = data && typeof data === 'object' ? str((data as { id?: unknown }).id) : undefined
    if (id) await pullPagesNow([id]).catch(() => undefined)
  })
}
