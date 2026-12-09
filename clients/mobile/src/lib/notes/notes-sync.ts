// ══════════════════════════════════════════════
// 笔记多端同步（手机端）：桌面端是唯一数据源，手机存一份镜像（notes-mirror.ts），界面只读镜像
//
//   一轮同步（连得上已配对的电脑时）：
//     1. 先推：手机上排着的改动（outbox）按先后推过去。页面改动每次先拿电脑上最新的正文，按块 id 落上去再存，
//        不拿手机上的旧副本整页盖电脑（电脑上同时改过的别处不会丢）。那一块在电脑上已经没了、或已经被标了
//        锚点 / 批注时这条改动作废，记一条「没推上去」。
//     2. 再拉：页面树对一遍，updated_at 变了的整页拉下来，只是挪了位置 / 改了名的只换元信息，电脑上没了的删掉。
//        语境页（B 站转录、本地笔记 md 转成的页）也是页面，一起拉。
//     3. 想法卡片整份拉（批注是后端从正文里收出来的，手机不自己算）。
//     4. 补语境页：电脑上转录过、还没生成语境页的视频，照桌面端 context-autofill.ts 的做法当场生成。
//   连不上：直接用镜像，改动排队，下次连上再推。
//   什么时候跑：应用启动、回到前台、打开洪流域、下拉刷新、手机上改了东西；在前台时每 5 分钟一轮。
//   已知限制：电脑上正开着同一页的编辑器时，桌面端不会重读正文，它之后再保存会盖掉手机这次的改动。
// ══════════════════════════════════════════════

import { AppState, DeviceEventEmitter } from 'react-native'
import { useSyncExternalStore } from 'react'
import {
  createThought,
  ensureContextPage,
  fetchContextPages,
  fetchNotePage,
  fetchNotePages,
  fetchThoughts,
  updateNotePage,
  type NotePage,
  type NotePageMeta,
  type ThoughtCard,
} from '../notes-api'
import { fetchContextFeed, isDesktopUnreachable } from '../desktop-api'
import { listLinkedDevices } from '../syncclient'
import { CONTEXT_UPDATED_EVENT } from '../ai/anchor-outbox'
import { fetchBiliTranscriptSentences } from '../bili-transcript'
import { transcriptToBlocks } from '../../components/notes/context-blocks'
import { blocksToText, indexPages, type PageIndex } from '../../components/notes/note-model'
import {
  applyPageOp,
  extractPage,
  EMPTY_EXTRACT,
  type NoteOp,
  type PageExtract,
  type PageOp,
  type PageRef,
} from '../../components/notes/block-ops'
import {
  isNotesMirrorAvailable,
  mirrorDeletePages,
  mirrorGetKv,
  mirrorGetPage,
  mirrorListExtracts,
  mirrorListMetas,
  mirrorPutMetas,
  mirrorPutPages,
  mirrorSetKv,
  outboxAdd,
  outboxFail,
  outboxList,
  outboxRemove,
  type MirrorRow,
} from './notes-mirror'

/** 镜像里一页的元信息：整页去掉正文 */
export type MirrorMeta = Omit<NotePage, 'content'>

export interface PendingThought {
  readonly tempId: string
  readonly text: string
  readonly createdAt: string
}

export interface NotesSyncStatus {
  readonly running: boolean
  /** 正在做哪一步（拉页面 / 补语境页……），没在跑是 '' */
  readonly step: string
  readonly done: number
  readonly total: number
  /** 上一次整轮跑完的时刻（毫秒） */
  readonly lastSyncAt: number | null
  /** 上一轮连不上电脑 */
  readonly offline: boolean
  readonly error: string | null
  /** 作废了的改动（电脑上那一块已经变了），给界面提示一下 */
  readonly dropped: readonly string[]
}

export interface NotesSnapshot {
  readonly ready: boolean
  readonly metas: readonly MirrorMeta[]
  readonly byId: ReadonlyMap<string, MirrorMeta>
  readonly index: PageIndex
  readonly extracts: ReadonlyMap<string, PageExtract>
  /** 锚点 id → 正文里指向它的每一处（带所在页面） */
  readonly refsByAnchor: ReadonlyMap<string, readonly (PageRef & { readonly pageId: string })[]>
  /** 锚点 id → 被引用了几处（anchor-domains.ts 判断领域用） */
  readonly refCounts: ReadonlyMap<string, number>
  readonly thoughts: readonly ThoughtCard[]
  readonly pendingThoughts: readonly PendingThought[]
  /** 还没推给电脑的改动条数 */
  readonly pendingOps: number
  /** 正文每写进镜像一次加一，打开着的页面靠它重读 */
  readonly contentRev: number
  readonly status: NotesSyncStatus
}

const KV_THOUGHTS = 'thoughts'
const KV_LAST_SYNC = 'lastSyncAt'
const FETCH_CONCURRENCY = 4
const PUT_BATCH = 20
const THOUGHTS_PAGE = 200
const AUTO_SYNC_MS = 5 * 60_000
/** 一条改动推失败（电脑拒收）几次以后作废 */
const OP_MAX_ATTEMPTS = 3

const IDLE_STATUS: NotesSyncStatus = {
  running: false, step: '', done: 0, total: 0, lastSyncAt: null, offline: false, error: null, dropped: [],
}

let snapshot: NotesSnapshot = build([], new Map(), [], [], 0, 0, IDLE_STATUS, false)
const listeners = new Set<() => void>()

function build(
  metas: readonly MirrorMeta[],
  extracts: ReadonlyMap<string, PageExtract>,
  thoughts: readonly ThoughtCard[],
  pendingThoughts: readonly PendingThought[],
  pendingOps: number,
  contentRev: number,
  status: NotesSyncStatus,
  ready: boolean,
): NotesSnapshot {
  const byId = new Map(metas.map((m) => [m.id, m]))
  const refsByAnchor = new Map<string, (PageRef & { pageId: string })[]>()
  for (const [pageId, ex] of extracts) {
    if (!byId.has(pageId)) continue
    for (const r of ex.refs) {
      const list = refsByAnchor.get(r.anchorId)
      const row = { ...r, pageId }
      if (list) list.push(row)
      else refsByAnchor.set(r.anchorId, [row])
    }
  }
  const refCounts = new Map([...refsByAnchor].map(([id, list]) => [id, list.length]))
  return {
    ready, metas, byId, index: indexPages(metas), extracts, refsByAnchor, refCounts,
    thoughts, pendingThoughts, pendingOps, contentRev, status,
  }
}

function publish(patch: Partial<{
  metas: readonly MirrorMeta[]
  extracts: ReadonlyMap<string, PageExtract>
  thoughts: readonly ThoughtCard[]
  pendingThoughts: readonly PendingThought[]
  pendingOps: number
  contentRev: number
  status: Partial<NotesSyncStatus>
  ready: boolean
}>): void {
  const s = snapshot
  snapshot = build(
    patch.metas ?? s.metas,
    patch.extracts ?? s.extracts,
    patch.thoughts ?? s.thoughts,
    patch.pendingThoughts ?? s.pendingThoughts,
    patch.pendingOps ?? s.pendingOps,
    patch.contentRev ?? s.contentRev,
    patch.status ? { ...s.status, ...patch.status } : s.status,
    patch.ready ?? s.ready,
  )
  listeners.forEach((l) => l())
}

function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

export function getNotesSnapshot(): NotesSnapshot {
  return snapshot
}

export function useNotes<T>(select: (s: NotesSnapshot) => T): T {
  return useSyncExternalStore(subscribe, () => select(snapshot))
}

/** 界面上点掉「没推上去」的提示 */
export function clearDroppedNotes(): void {
  publish({ status: { dropped: [] } })
}

// ── 读镜像 ──

let loading: Promise<void> | null = null

/** 从镜像读进内存（只读一次；之后靠同步更新） */
export function ensureNotesLoaded(): Promise<void> {
  if (!isNotesMirrorAvailable()) {
    publish({ ready: true, status: { error: '这个安装包没有笔记镜像模块' } })
    return Promise.resolve()
  }
  loading ??= (async () => {
    try {
      const [metas, extracts, thoughts, lastSyncAt, outbox] = await Promise.all([
        mirrorListMetas<MirrorMeta>(),
        mirrorListExtracts<PageExtract>(),
        mirrorGetKv<ThoughtCard[]>(KV_THOUGHTS),
        mirrorGetKv<number>(KV_LAST_SYNC),
        outboxList<NoteOp>(),
      ])
      publish({
        ready: true,
        metas,
        extracts: new Map(Object.entries(extracts)),
        thoughts: thoughts ?? [],
        pendingThoughts: pendingThoughtsOf(outbox.map((e) => e.op)),
        pendingOps: outbox.length,
        status: { lastSyncAt },
      })
    } catch (e) {
      publish({ ready: true, status: { error: `读不出手机上的笔记：${errorText(e)}` } })
    }
  })()
  return loading
}

export async function getMirrorPage(id: string): Promise<{ meta: MirrorMeta; content: unknown[] } | null> {
  return mirrorGetPage<MirrorMeta>(id)
}

function pendingThoughtsOf(ops: readonly NoteOp[]): PendingThought[] {
  return ops
    .filter((op): op is Extract<NoteOp, { kind: 'createThought' }> => op.kind === 'createThought')
    .map((op) => ({ tempId: op.tempId, text: op.text, createdAt: op.createdAt }))
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

function metaOf(page: NotePage): MirrorMeta {
  const meta: Record<string, unknown> = { ...page }
  delete meta.content
  return meta as unknown as MirrorMeta
}

function rowOf(page: NotePage): MirrorRow<MirrorMeta, PageExtract> {
  return {
    id: page.id,
    updatedAt: page.updatedAt,
    title: page.title,
    meta: metaOf(page),
    content: page.content,
    contentText: blocksToText(page.content),
    extract: extractPage(page.content),
  }
}

// ── 手机上的改动 ──

/** 记下一次改动：先落进镜像（界面立刻看到），再排队推给电脑，接着试一轮同步 */
export async function submitNoteOp(op: NoteOp): Promise<void> {
  if (op.kind === 'createThought') {
    await outboxAdd(op)
    publish({
      pendingThoughts: [{ tempId: op.tempId, text: op.text, createdAt: op.createdAt }, ...snapshot.pendingThoughts],
      pendingOps: snapshot.pendingOps + 1,
    })
  } else {
    const page = await mirrorGetPage<MirrorMeta>(op.pageId)
    if (!page) throw new Error('手机上没有这一页')
    const r = applyPageOp(page.content, op)
    if (!r.applied) throw new Error('这一段在电脑上已经变了，同步一下再改')
    await mirrorPutPages([{
      id: page.meta.id,
      updatedAt: page.meta.updatedAt,
      title: page.meta.title,
      meta: page.meta,
      content: r.content,
      contentText: blocksToText(r.content),
      extract: extractPage(r.content),
    }])
    await outboxAdd(op)
    const extracts = new Map(snapshot.extracts)
    extracts.set(op.pageId, extractPage(r.content))
    publish({ extracts, pendingOps: snapshot.pendingOps + 1, contentRev: snapshot.contentRev + 1 })
  }
  void syncNotes()
}

// ── 同步 ──

let running: Promise<void> | null = null
/** 跑着的时候又有人要同步（刚排了改动、Fairy 刚经局域网写了电脑上的笔记）：这一轮完了再跑一轮 */
let rerun = false
/** 读不到转录的视频这次运行里不再试（同桌面端 context-autofill.ts） */
const autofillSkipped = new Set<string>()

export function syncNotes(): Promise<void> {
  if (!isNotesMirrorAvailable()) return Promise.resolve()
  if (running) {
    rerun = true
    return running
  }
  running = runSync().finally(() => {
    running = null
    if (rerun) {
      rerun = false
      void syncNotes()
    }
  })
  return running
}

async function runSync(): Promise<void> {
  await ensureNotesLoaded()
  const links = await listLinkedDevices().catch(() => [])
  if (links.length === 0) {
    publish({ status: { offline: true, error: '还没有和电脑配对', running: false, step: '' } })
    return
  }
  publish({ status: { running: true, step: '推送手机上的改动', done: 0, total: 0, error: null } })
  try {
    await flushOutbox()
    await pullPages()
    await pullThoughts()
    await autofillContexts()
    const now = Date.now()
    await mirrorSetKv(KV_LAST_SYNC, now)
    publish({ status: { running: false, step: '', offline: false, lastSyncAt: now, done: 0, total: 0 } })
  } catch (e) {
    const offline = isDesktopUnreachable(e)
    publish({ status: { running: false, step: '', offline, error: offline ? null : errorText(e), done: 0, total: 0 } })
  }
}

async function flushOutbox(): Promise<void> {
  const entries = await outboxList<NoteOp>()
  const dropped: string[] = []
  for (const entry of entries) {
    try {
      const op = entry.op
      if (op.kind === 'createThought') {
        await createThought(op.text)
      } else {
        const ok = await pushPageOp(op)
        if (!ok) dropped.push(describeOp(op))
      }
      await outboxRemove(entry.seq)
    } catch (e) {
      if (isDesktopUnreachable(e)) throw e
      if (entry.attempts + 1 >= OP_MAX_ATTEMPTS) {
        await outboxRemove(entry.seq)
        dropped.push(`${describeOp(entry.op)}（${errorText(e)}）`)
      } else {
        await outboxFail(entry.seq, errorText(e))
      }
    }
  }
  const left = await outboxList<NoteOp>()
  publish({
    pendingOps: left.length,
    pendingThoughts: pendingThoughtsOf(left.map((e) => e.op)),
    status: dropped.length ? { dropped: [...snapshot.status.dropped, ...dropped].slice(-5) } : {},
  })
}

/** 拿电脑上最新的正文，把改动按块落上去再存；落不上返回 false（这条作废） */
async function pushPageOp(op: PageOp): Promise<boolean> {
  const latest = await fetchNotePage(op.pageId)
  const r = applyPageOp(latest.content, op)
  if (!r.applied) return false
  await updateNotePage(op.pageId, { content: r.content, contentText: blocksToText(r.content) })
  return true
}

function describeOp(op: NoteOp): string {
  const title = op.kind === 'createThought' ? '' : snapshot.byId.get(op.pageId)?.title || '无标题'
  switch (op.kind) {
    case 'editText': return `「${title}」里改的一段字`
    case 'setChecked': return `「${title}」里勾的一项`
    case 'appendBlock': return `「${title}」末尾接的一段`
    case 'createThought': return `一张想法卡片「${op.text.slice(0, 12)}」`
  }
}

const sameMeta = (a: MirrorMeta, b: NotePageMeta) =>
  a.parentId === b.parentId && a.sortOrder === b.sortOrder && a.title === b.title && a.icon === b.icon
  && a.favorite === b.favorite && a.aliasOf === b.aliasOf && a.deletedAt === b.deletedAt && a.kind === b.kind

async function pullPages(): Promise<void> {
  publish({ status: { step: '对页面' } })
  const remote = await fetchNotePages()
  const local = new Map(snapshot.metas.map((m) => [m.id, m]))
  const remoteIds = new Set(remote.map((m) => m.id))

  const toFetch = remote.filter((r) => local.get(r.id)?.updatedAt !== r.updatedAt)
  const metaOnly: MirrorMeta[] = []
  for (const r of remote) {
    const l = local.get(r.id)
    if (l && l.updatedAt === r.updatedAt && !sameMeta(l, r)) metaOnly.push({ ...l, ...r })
  }
  const gone = [...local.keys()].filter((id) => !remoteIds.has(id))

  const metas = new Map(local)
  const extracts = new Map(snapshot.extracts)
  for (const id of gone) {
    metas.delete(id)
    extracts.delete(id)
  }
  for (const m of metaOnly) metas.set(m.id, m)
  await mirrorDeletePages(gone)
  await mirrorPutMetas(metaOnly)

  let done = 0
  let buffer: MirrorRow<MirrorMeta, PageExtract>[] = []
  const flush = async () => {
    const rows = buffer
    buffer = []
    await mirrorPutPages(rows)
    for (const row of rows) {
      metas.set(row.id, row.meta)
      extracts.set(row.id, row.extract)
    }
    publish({ metas: [...metas.values()], extracts, contentRev: snapshot.contentRev + 1, status: { done, total: toFetch.length } })
  }
  publish({ status: { step: '拉页面', done: 0, total: toFetch.length } })
  for (let i = 0; i < toFetch.length; i += FETCH_CONCURRENCY) {
    const batch = toFetch.slice(i, i + FETCH_CONCURRENCY)
    const pages = await Promise.all(batch.map(async (m) => {
      try {
        return await fetchNotePage(m.id)
      } catch (e) {
        // 拉的中途这一页被删了：跳过，下一轮对页面树时自然去掉
        if (isDesktopUnreachable(e)) throw e
        return null
      }
    }))
    for (const p of pages) if (p) buffer.push(rowOf(p))
    done += batch.length
    if (buffer.length >= PUT_BATCH) await flush()
    else publish({ status: { done, total: toFetch.length } })
  }
  await flush()
}

async function pullThoughts(): Promise<void> {
  publish({ status: { step: '拉想法卡片', done: 0, total: 0 } })
  const all: ThoughtCard[] = []
  let before: string | undefined
  for (;;) {
    const page = await fetchThoughts({ before, limit: THOUGHTS_PAGE })
    all.push(...page)
    if (page.length < THOUGHTS_PAGE) break
    before = page[page.length - 1].createdAt
  }
  await mirrorSetKv(KV_THOUGHTS, all)
  publish({ thoughts: all })
}

/** 照桌面端 context-autofill.ts：转录过、还没有语境页的 B 站视频，生成语境页 */
async function autofillContexts(): Promise<void> {
  let feed
  try {
    feed = await fetchContextFeed()
  } catch (e) {
    if (isDesktopUnreachable(e)) throw e
    return
  }
  let made
  try {
    made = await fetchContextPages()
  } catch (e) {
    if (isDesktopUnreachable(e)) throw e
    return
  }
  const have = new Set(made.map((p) => `${p.sourceKind}:${p.sourceId}`))
  const todo = feed.filter((v) => {
    if (v.kind !== 'bili_transcript' || !v.ref_path) return false
    const sourceId = v.bvid ?? v.id
    return !have.has(`bili:${sourceId}`) && !autofillSkipped.has(sourceId)
  })
  if (todo.length === 0) return
  publish({ status: { step: '补语境页', done: 0, total: todo.length } })
  const rows: MirrorRow<MirrorMeta, PageExtract>[] = []
  for (let i = 0; i < todo.length; i += 1) {
    const v = todo[i]
    const sourceId = v.bvid ?? v.id
    try {
      const sentences = await fetchBiliTranscriptSentences(v.ref_path)
      if (!sentences) {
        autofillSkipped.add(sourceId)
      } else {
        const { blocks, text } = transcriptToBlocks(sentences)
        const meta = await ensureContextPage({
          sourceKind: 'bili', sourceId, title: v.title ?? sourceId, icon: '🎬', content: blocks, contentText: text,
        })
        if (v.cover_url) {
          await updateNotePage(meta.id, { cover: `http://localhost:39733/api/bilibili/cover?url=${encodeURIComponent(v.cover_url)}` })
        }
        rows.push(rowOf(await fetchNotePage(meta.id)))
      }
    } catch (e) {
      if (isDesktopUnreachable(e)) throw e
      autofillSkipped.add(sourceId)
    }
    publish({ status: { done: i + 1, total: todo.length } })
  }
  if (rows.length === 0) return
  await mirrorPutPages(rows)
  const metas = new Map(snapshot.metas.map((m) => [m.id, m]))
  const extracts = new Map(snapshot.extracts)
  for (const row of rows) {
    metas.set(row.id, row.meta)
    extracts.set(row.id, row.extract)
  }
  publish({ metas: [...metas.values()], extracts, contentRev: snapshot.contentRev + 1 })
}

// ── 自动跑 ──

let autoStarted = false

/** 应用启动时调一次：先读镜像，过一会儿同步；回到前台同步；在前台每 5 分钟一轮 */
export function startNotesAutoSync(): void {
  if (autoStarted || !isNotesMirrorAvailable()) return
  autoStarted = true
  void ensureNotesLoaded()
  setTimeout(() => { void syncNotes() }, 8_000)
  AppState.addEventListener('change', (state) => {
    if (state === 'active') void syncNotes()
  })
  // 想法卡片在电脑上变了（Fairy 记卡改卡、后台沉淀推上去了）：拉一轮，手机上的副本跟上
  DeviceEventEmitter.addListener(CONTEXT_UPDATED_EVENT, () => { void syncNotes() })
  setInterval(() => {
    if (AppState.currentState === 'active') void syncNotes()
  }, AUTO_SYNC_MS)
}

export const NO_EXTRACT = EMPTY_EXTRACT
