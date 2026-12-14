// ══════════════════════════════════════════════
// 手机上的笔记库：手机里的笔记网页、Fairy 的笔记工具、旧的原生笔记页都读写这一份（存在 notes_mirror.db，原生 notes-mirror.ts）
//   以页面为单位存：每页一行（元信息 + 整页正文 + 从正文里对出来的索引 extract），附件另存文件。
//   电脑端的 note_blocks / note_refs / note_thoughts 几张索引表这里不建，存正文时现算（notes-index.ts）放进 extract，
//   打开应用时整份读进内存，锚点统计、谁引用了它、锚点句、想法卡片都从这里出（notes-local-api.ts）。
//
//   和电脑对齐（规则在 notes-sync.ts）要的东西也存在这里：
//   · 改过、还没推上电脑的页（dirty）：基线（上次和电脑对齐时的那一版，键 base:<id>）、每一块在手机上
//     什么时候动的（合并时「后改的赢」按它比）、是不是手机上新建的
//   · 推送队列 outbox：新建、挪、删、恢复、附件上传、原样补发这类动作按先后排着；正文和标题的改动不进队列，看 dirty
//   · 手机上新建的页、新加的附件推上电脑后换了 id：idmap / assetmap 记着，旧 id 来的请求照样认
//   这一层只管「本地怎么存、怎么改」，不碰网络。
// ══════════════════════════════════════════════

import { useSyncExternalStore } from 'react'
import type { AnchorSentence, NotePage, ThoughtCard } from '../notes-api'
import { blocksToText, indexPages, type PageIndex } from '../../components/notes/note-model'
import type { PageExtract, PageRef, PageSentence } from '../../components/notes/block-ops'
import {
  isNotesMirrorAvailable,
  mirrorDeleteKv,
  mirrorDeletePages,
  mirrorGetKv,
  mirrorGetPage,
  mirrorListExtracts,
  mirrorListMetas,
  mirrorPutMetas,
  mirrorPutPages,
  mirrorSetKv,
  outboxAdd,
  outboxList,
  type MirrorRow,
} from './notes-mirror'
import { indexContent, stripRefTokens } from './notes-index'
import { appendOtherSide, mergeBlocks, newId, sameContent, touchedBlocks, type MetaField } from './notes-merge'
import { emitNotesEvent } from './notes-events'
import { buildMergeRecord, tailIdsOf, type ConflictRecord } from './notes-conflicts'
import { recordConflict } from './notes-conflict-store'

/** 网页存的时候库里刚变过（电脑同步来的、Fairy 改的）、撞上了：同步冲突的记录里两边这么叫 */
const EDIT_SIDES = { local: '编辑器里', remote: '库里刚变的（同步来的或 Fairy 改的）' } as const

/** 库里一页的元信息：整页去掉正文 */
export type MirrorMeta = Omit<NotePage, 'content'>

/** extract 里的一处引用（比 block-ops 的 PageRef 多了所在批注、次数、什么时候标的，和电脑端 note_refs 的一行对应） */
export interface StoredRef extends PageRef {
  /** 那一块的字，# 引用、@ 页面留着记号（显示前换成标题）；blockText 是去掉记号的 */
  readonly blockRaw: string
  readonly thoughtId: string
  readonly count: number
  readonly createdAt: string
}

/** 一句锚点句。版本和时间：电脑上拉下来的以电脑为准（notes-sync 拉锚点页时补），手机上改的照电脑端规矩自己记 */
export interface StoredSentence extends PageSentence {
  /** 带记号的原文 */
  readonly raw: string
  readonly version: number
  readonly createdAt: string
  readonly updatedAt: string
}

/** 一条批注（想法卡片里 inline 的那种） */
export interface StoredThought {
  readonly id: string
  readonly blockId: string
  /** 它涂过的那几块 */
  readonly quoteBlocks: readonly string[]
  /** 带记号的原话 */
  readonly text: string
  readonly quote: string
  /** 没涂过原文时：它所在那一块去掉批注的话剩下的（带记号） */
  readonly around: string
  readonly createdAt: string
  readonly updatedAt: string
}

export interface StoredExtract extends PageExtract {
  /** 3 = 现在这一版的结构；旧版本存的没有，打开时重算 */
  readonly v?: 3
  readonly refs: readonly StoredRef[]
  readonly sentences: readonly StoredSentence[]
  readonly thoughts?: readonly StoredThought[]
}

export interface DirtyInfo {
  /** 每改一次加一：推的时候靠它看推的途中有没有又改 */
  readonly rev: number
  /** 最后一次改的时刻（本地时间串） */
  readonly editedAt: string
  /** 块 id → 这一块在手机上最后动的时刻（改了、新加、删了、挪了父块） */
  readonly blockTimes: Readonly<Record<string, string>>
  readonly metaTimes: Readonly<Partial<Record<MetaField, string>>>
  /** 手机上新建的，电脑上还没有 */
  readonly created: boolean
  /** 基线是电脑上哪一版（updated_at）；新建、还没建到电脑上的是 '' */
  readonly baseUpdatedAt: string
}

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
  /** 最近一次连电脑没连上 */
  readonly offline: boolean
  readonly error: string | null
  /** 没推上去、作废了的改动，给界面提示一下 */
  readonly dropped: readonly string[]
}

export interface NotesSnapshot {
  readonly ready: boolean
  /** 还在的页面（不含回收站） */
  readonly metas: readonly MirrorMeta[]
  /** 回收站里的（整棵子树都在） */
  readonly trashed: readonly MirrorMeta[]
  readonly byId: ReadonlyMap<string, MirrorMeta>
  readonly index: PageIndex
  readonly extracts: ReadonlyMap<string, StoredExtract>
  /** 锚点 id → 正文里指向它的每一处（带所在页面） */
  readonly refsByAnchor: ReadonlyMap<string, readonly (StoredRef & { readonly pageId: string })[]>
  /** 锚点 id → 被引用了几处（anchor-domains.ts 判断领域用） */
  readonly refCounts: ReadonlyMap<string, number>
  /** 电脑上那份想法卡片（拉下来的，只用来补时间和游离的锚点句；卡片本身从库里现算） */
  readonly thoughts: readonly ThoughtCard[]
  /** 旧版本排着、还没推上去的「记一张想法卡片」（现在新记的卡片直接是一页） */
  readonly pendingThoughts: readonly PendingThought[]
  /** 还没推给电脑的：队列里的动作 + 改过还没推的页 */
  readonly pendingOps: number
  /** 正文每写进库一次加一，打开着的页面靠它重读 */
  readonly contentRev: number
  readonly status: NotesSyncStatus
}

const KV_THOUGHTS = 'thoughts'
const KV_LAST_SYNC = 'lastSyncAt'
const KV_DIRTY = 'dirty'
const KV_IDMAP = 'idmap'
const KV_ASSETMAP = 'assetmap'
const KV_LOCAL_ASSETS = 'localAssets'
const KV_DISCARDED = 'discarded'
const KV_MUTES = 'mutes'
const baseKey = (id: string) => `base:${id}`

const TITLE_MAX = 500
const SUMMARY_MAX = 600
const ALIAS_MAX_CHARS = 40
const MAX_ALIASES = 12
const THOUGHT_MAX_CHARS = 20_000
/** 电脑端 ALIAS_SOURCE：锚点分身的 source_kind */
const ALIAS_SOURCE = 'anchor'
/** 锚点句隔多久以上再改才算新的一版（同电脑端 notes_index.rs） */
const VERSION_GAP_MS = 10 * 60_000

const IDLE_STATUS: NotesSyncStatus = {
  running: false, step: '', done: 0, total: 0, lastSyncAt: null, offline: false, error: null, dropped: [],
}

// ── 内存里的一份 ──

const all = new Map<string, MirrorMeta>()
const extracts = new Map<string, StoredExtract>()
const dirty = new Map<string, DirtyInfo>()
let idmap: Record<string, string> = {}
let assetmap: Record<string, string> = {}
let localAssets = new Set<string>()
let discarded = new Set<string>()
let mutes: Record<string, { pageId: string; blockId: string }[]> = {}
let thoughts: readonly ThoughtCard[] = []
let pendingThoughts: readonly PendingThought[] = []
let outboxCount = 0
/** 队列里还有动作没推的页（拉的时候不拿电脑上的状态盖它们：比如刚删进回收站、电脑上还在） */
const opPages = new Map<string, number>()
let contentRev = 0
let status: NotesSyncStatus = IDLE_STATUS
let ready = false

let snapshot: NotesSnapshot = buildSnapshot()
const listeners = new Set<() => void>()

function buildSnapshot(): NotesSnapshot {
  const metas: MirrorMeta[] = []
  const trashed: MirrorMeta[] = []
  for (const m of all.values()) (m.deletedAt == null ? metas : trashed).push(m)
  const byId = new Map(metas.map((m) => [m.id, m]))
  const refsByAnchor = new Map<string, (StoredRef & { pageId: string })[]>()
  for (const [pageId, ex] of extracts) {
    if (!byId.has(pageId)) continue
    for (const r of ex.refs) {
      const row = { ...r, pageId }
      const list = refsByAnchor.get(r.anchorId)
      if (list) list.push(row)
      else refsByAnchor.set(r.anchorId, [row])
    }
  }
  const refCounts = new Map([...refsByAnchor].map(([id, list]) => [id, list.length]))
  let pendingPages = 0
  for (const d of dirty.values()) if (!d.created) pendingPages += 1
  return {
    ready,
    metas,
    trashed,
    byId,
    index: indexPages(metas),
    extracts: new Map(extracts),
    refsByAnchor,
    refCounts,
    thoughts,
    pendingThoughts,
    pendingOps: outboxCount + pendingPages,
    contentRev,
    status,
  }
}

function publish(): void {
  snapshot = buildSnapshot()
  listeners.forEach((l) => l())
}

export function subscribeNotes(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

export function getNotesSnapshot(): NotesSnapshot {
  return snapshot
}

export function useNotes<T>(select: (s: NotesSnapshot) => T): T {
  return useSyncExternalStore(subscribeNotes, () => select(snapshot))
}

export function setSyncStatus(patch: Partial<NotesSyncStatus>): void {
  status = { ...status, ...patch }
  publish()
}

export function getSyncStatus(): NotesSyncStatus {
  return status
}

/** 界面上点掉「没推上去」的提示 */
export function clearDroppedNotes(): void {
  setSyncStatus({ dropped: [] })
}

export function addDropped(text: string): void {
  setSyncStatus({ dropped: [...status.dropped, text].slice(-5) })
}

// ── 本地写进库以后：叫 notes-sync 马上推 ──

const writeListeners = new Set<() => void>()

export function onLocalWrite(fn: () => void): () => void {
  writeListeners.add(fn)
  return () => { writeListeners.delete(fn) }
}

function localWrote(): void {
  writeListeners.forEach((fn) => fn())
}

// ── 时间 ──

const pad = (n: number) => String(n).padStart(2, '0')

/** 本地时间串，和电脑端一个格式：2026-12-14 15:30:00 */
export function nowStamp(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function stampMs(t: string): number {
  const ms = Date.parse(t.replace(' ', 'T'))
  return Number.isFinite(ms) ? ms : 0
}

// ── 每一页的锁：同一页的读改写一个一个来 ──

const locks = new Map<string, Promise<unknown>>()

export function withPageLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(id) ?? Promise.resolve()
  const next = prev.catch(() => undefined).then(fn)
  const tail = next.catch(() => undefined)
  locks.set(id, tail)
  void tail.then(() => { if (locks.get(id) === tail) locks.delete(id) })
  return next
}

// ── 读进内存 ──

let loading: Promise<void> | null = null

interface LegacyThoughtOp {
  readonly kind: 'createThought'
  readonly tempId: string
  readonly text: string
  readonly createdAt: string
}

const isLegacyThought = (op: unknown): op is LegacyThoughtOp =>
  typeof op === 'object' && op !== null && (op as { kind?: unknown }).kind === 'createThought'

export function ensureNotesLoaded(): Promise<void> {
  if (!isNotesMirrorAvailable()) {
    ready = true
    status = { ...status, error: '这个安装包没有笔记库模块' }
    publish()
    return Promise.resolve()
  }
  loading ??= (async () => {
    try {
      const [metas, ex, cards, lastSyncAt, dirtyRaw, ids, assets, locals, gone, muteRaw, outbox] = await Promise.all([
        mirrorListMetas<MirrorMeta>(),
        mirrorListExtracts<StoredExtract>(),
        mirrorGetKv<ThoughtCard[]>(KV_THOUGHTS),
        mirrorGetKv<number>(KV_LAST_SYNC),
        mirrorGetKv<Record<string, DirtyInfo>>(KV_DIRTY),
        mirrorGetKv<Record<string, string>>(KV_IDMAP),
        mirrorGetKv<Record<string, string>>(KV_ASSETMAP),
        mirrorGetKv<string[]>(KV_LOCAL_ASSETS),
        mirrorGetKv<string[]>(KV_DISCARDED),
        mirrorGetKv<Record<string, { pageId: string; blockId: string }[]>>(KV_MUTES),
        outboxList<unknown>(),
      ])
      for (const m of metas) all.set(m.id, withDefaults(m))
      for (const [id, e] of Object.entries(ex)) extracts.set(id, e)
      for (const [id, d] of Object.entries(dirtyRaw ?? {})) if (all.has(id)) dirty.set(id, d)
      idmap = ids ?? {}
      assetmap = assets ?? {}
      localAssets = new Set(locals ?? [])
      discarded = new Set(gone ?? [])
      mutes = muteRaw ?? {}
      thoughts = cards ?? []
      outboxCount = outbox.length
      for (const e of outbox) notePending((e.op as { pageId?: unknown }).pageId, 1)
      pendingThoughts = outbox.map((e) => e.op).filter(isLegacyThought)
        .map((op) => ({ tempId: op.tempId, text: op.text, createdAt: op.createdAt }))
      status = { ...status, lastSyncAt }
      ready = true
      publish()
      void reindexOldExtracts()
    } catch (e) {
      ready = true
      status = { ...status, error: `读不出手机上的笔记：${e instanceof Error ? e.message : String(e)}` }
      publish()
    }
  })()
  return loading
}

/** 旧版本存的 meta 少几个字段：补上默认值 */
function withDefaults(m: MirrorMeta): MirrorMeta {
  return {
    ...m,
    cover: m.cover ?? null,
    fullWidth: m.fullWidth ?? false,
    sourceKind: m.sourceKind ?? null,
    sourceId: m.sourceId ?? null,
    contextPageId: m.contextPageId ?? null,
    authoredAt: m.authoredAt ?? null,
    summary: m.summary ?? '',
    aliases: m.aliases ?? [],
    aliasOf: m.aliasOf ?? null,
    deletedAt: m.deletedAt ?? null,
  }
}

/** 旧版本存的 extract 结构不全：后台一页页重算一遍 */
async function reindexOldExtracts(): Promise<void> {
  const old = [...extracts.entries()].filter(([, e]) => e.v !== 3).map(([id]) => id)
  for (let i = 0; i < old.length; i += 20) {
    const rows: MirrorRow<MirrorMeta, StoredExtract>[] = []
    for (const id of old.slice(i, i + 20)) {
      const page = await mirrorGetPage<MirrorMeta>(id).catch(() => null)
      if (!page) continue
      const meta = all.get(id) ?? withDefaults(page.meta)
      rows.push(rowOf(meta, Array.isArray(page.content) ? page.content : [], null, meta.updatedAt))
    }
    await mirrorPutPages(rows)
    for (const r of rows) extracts.set(r.id, r.extract)
  }
  if (old.length > 0) {
    publish()
    emitNotesEvent('notes:index-changed')
  }
}

// ── 从正文对出 extract ──

/**
 * prev = 这一页上一次的 extract：同一处引用、同一句、同一条批注沿用它的时间和版本；
 * 新出现的、改了字的记成 at（手机上改的 = 改的时刻；从电脑拉下来的 = 那一页的 updated_at，锚点句之后用电脑上的补准）
 */
export function extractOf(content: readonly unknown[], prev: StoredExtract | null, at: string): StoredExtract {
  const idx = indexContent(content)
  const byId = new Map(idx.blocks.map((b) => [b.id, b]))
  const refKey = (r: { blockId: string; anchorId: string; sentenceId: string; thoughtId: string }) =>
    [r.blockId, r.anchorId, r.sentenceId, r.thoughtId].join('\u0001')
  const prevRefs = new Map((prev?.refs ?? []).map((r) => [refKey(r), r]))
  const refs: StoredRef[] = idx.refs.map((r) => {
    const raw = byId.get(r.blockId)?.text ?? ''
    return {
      anchorId: r.anchorId,
      sentenceId: r.sentenceId,
      word: r.word,
      blockId: r.blockId,
      blockText: stripRefTokens(raw),
      blockRaw: raw,
      thoughtId: r.thoughtId,
      count: r.count,
      createdAt: prevRefs.get(refKey(r))?.createdAt ?? at,
    }
  })
  const prevSentences = new Map((prev?.sentences ?? []).map((x) => [x.blockId, x]))
  const sentences: StoredSentence[] = idx.blocks
    .filter((b) => b.type === 'anchorSentence')
    .map((b) => {
      const old = prevSentences.get(b.id)
      const base = {
        blockId: b.id,
        text: stripRefTokens(b.text),
        raw: b.text,
        category: typeof b.props.category === 'string' ? b.props.category : '',
        yields: typeof b.props.yields === 'string' ? b.props.yields.split(',').map((y) => y.trim()).filter(Boolean) : [],
      }
      const filled = b.text.trim() !== ''
      if (!old) return { ...base, version: filled ? 1 : 0, createdAt: at, updatedAt: at }
      if (old.raw === b.text) return { ...base, version: old.version, createdAt: old.createdAt, updatedAt: old.updatedAt }
      // 字改了：没写过字的算第 1 版；隔十分钟以上再改才算新的一版（照电脑端）
      const version = !filled
        ? old.version
        : old.version === 0
          ? 1
          : stampMs(at) - stampMs(old.updatedAt) >= VERSION_GAP_MS ? old.version + 1 : old.version
      return { ...base, version, createdAt: old.createdAt, updatedAt: at }
    })
  const prevThoughts = new Map((prev?.thoughts ?? []).map((t) => [t.id, t]))
  const thoughtRows: StoredThought[] = idx.thoughts.map((t) => {
    let around = ''
    if (!t.quote && t.blockId) {
      const block = byId.get(t.blockId)?.text ?? ''
      around = (t.text ? block.replace(t.text, ' ') : block).trim()
    }
    const old = prevThoughts.get(t.id)
    const same = old != null && old.text === t.text && old.quote === t.quote
    return {
      id: t.id,
      blockId: t.blockId,
      quoteBlocks: t.quoteBlocks,
      text: t.text,
      quote: t.quote,
      around,
      createdAt: old?.createdAt ?? at,
      updatedAt: same && old ? old.updatedAt : at,
    }
  })
  return { v: 3, refs, sentences, thoughts: thoughtRows }
}

export function rowOf(
  meta: MirrorMeta,
  content: readonly unknown[],
  prev: StoredExtract | null,
  at: string,
): MirrorRow<MirrorMeta, StoredExtract> {
  return {
    id: meta.id,
    updatedAt: meta.updatedAt,
    title: meta.title,
    meta,
    content,
    contentText: blocksToText(content),
    extract: extractOf(content, prev, at),
  }
}

export function metaOf(page: NotePage): MirrorMeta {
  const meta: Record<string, unknown> = { ...page }
  delete meta.content
  return withDefaults(meta as unknown as MirrorMeta)
}

// ── 读 ──

/** 手机上新建的页推上电脑换了 id：旧 id 照样认 */
export function resolveId(id: string): string {
  let cur = id
  for (let i = 0; i < 4 && idmap[cur]; i += 1) cur = idmap[cur]
  return cur
}

export function getMeta(id: string): MirrorMeta | null {
  return all.get(resolveId(id)) ?? null
}

export function allMetas(): readonly MirrorMeta[] {
  return [...all.values()]
}

export function getExtract(id: string): StoredExtract | null {
  return extracts.get(id) ?? null
}

export function allExtracts(): ReadonlyMap<string, StoredExtract> {
  return extracts
}

export async function readPage(id: string): Promise<{ meta: MirrorMeta; content: unknown[] } | null> {
  const real = resolveId(id)
  if (!all.has(real)) return null
  const page = await mirrorGetPage<MirrorMeta>(real)
  if (!page) return null
  return { meta: all.get(real) ?? withDefaults(page.meta), content: Array.isArray(page.content) ? page.content : [] }
}

export function getDirty(id: string): DirtyInfo | null {
  return dirty.get(resolveId(id)) ?? null
}

export function dirtyIds(): string[] {
  return [...dirty.keys()]
}

export async function readBase(id: string): Promise<{ meta: MirrorMeta; content: unknown[] } | null> {
  return mirrorGetKv<{ meta: MirrorMeta; content: unknown[] }>(baseKey(id))
}

export function getDesktopThoughts(): readonly ThoughtCard[] {
  return thoughts
}

export function getMutes(anchorId: string): readonly { pageId: string; blockId: string }[] {
  return mutes[anchorId] ?? []
}

export function isReady(): boolean {
  return ready
}

/** 这台手机从来没和电脑同步过、库里也一页都没有（刚装上） */
export function isEmptyAndNeverSynced(): boolean {
  return all.size === 0 && status.lastSyncAt == null
}

// ── 写进库（内部） ──

async function putRows(rows: readonly MirrorRow<MirrorMeta, StoredExtract>[]): Promise<void> {
  if (rows.length === 0) return
  await mirrorPutPages(rows)
  for (const r of rows) {
    all.set(r.id, r.meta)
    extracts.set(r.id, r.extract)
  }
  contentRev += 1
}

async function putMetaOnly(metas: readonly MirrorMeta[]): Promise<void> {
  if (metas.length === 0) return
  await mirrorPutMetas(metas)
  for (const m of metas) all.set(m.id, m)
}

async function saveDirty(): Promise<void> {
  await mirrorSetKv(KV_DIRTY, Object.fromEntries(dirty))
}

function notePending(pageId: unknown, delta: number): void {
  if (typeof pageId !== 'string' || !pageId) return
  const n = (opPages.get(pageId) ?? 0) + delta
  if (n > 0) opPages.set(pageId, n)
  else opPages.delete(pageId)
}

async function queue(op: Record<string, unknown>): Promise<void> {
  await outboxAdd(op)
  outboxCount += 1
  notePending(op.pageId, 1)
}

/** 推送队列推掉 / 作废了以后，notes-sync 报一下现在还剩哪些 */
export function setOutboxState(left: readonly unknown[], legacy: readonly PendingThought[] = []): void {
  outboxCount = left.length
  opPages.clear()
  for (const op of left) notePending((op as { pageId?: unknown } | null)?.pageId, 1)
  pendingThoughts = legacy
  publish()
}

export function hasPendingOps(pageId: string): boolean {
  return opPages.has(pageId)
}

// ── 本地改：网页、Fairy、旧的原生页都走这里 ──

/** PATCH /api/notes/pages/{id} 能改的那几样（字段名同电脑端 notes-api.ts 的 NotePagePatch） */
export interface PageChange {
  readonly content?: readonly unknown[]
  readonly title?: string
  readonly icon?: string
  readonly cover?: string
  readonly favorite?: boolean
  readonly fullWidth?: boolean
  readonly contextPageId?: string
  readonly authored?: boolean
  readonly summary?: string
  readonly aliases?: readonly string[]
}

const orNull = (v: string) => (v.trim() ? v.trim() : null)

function cleanAliases(list: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const a of list) {
    const t = [...a.trim()].slice(0, ALIAS_MAX_CHARS).join('')
    if (!t || seen.has(t.toLowerCase())) continue
    seen.add(t.toLowerCase())
    out.push(t)
    if (out.length >= MAX_ALIASES) break
  }
  return out
}

/** 照电脑端 notes_update_page 改元信息；返回改动后的、改了哪几样、要不要动 updated_at */
function applyMetaChange(meta: MirrorMeta, change: PageChange, now: string): { meta: MirrorMeta; fields: MetaField[]; bump: boolean } {
  const next: Record<string, unknown> = { ...meta }
  const fields: MetaField[] = []
  let bump = false
  const set = (f: MetaField, v: unknown, bumps: boolean) => {
    if (JSON.stringify(next[f] ?? null) === JSON.stringify(v ?? null)) return
    next[f] = v
    fields.push(f)
    if (bumps) bump = true
  }
  if (change.title !== undefined) set('title', [...change.title].slice(0, TITLE_MAX).join(''), true)
  if (change.icon !== undefined) set('icon', orNull(change.icon), true)
  if (change.cover !== undefined) set('cover', orNull(change.cover), true)
  if (change.aliases !== undefined) set('aliases', cleanAliases(change.aliases), false)
  if (change.contextPageId !== undefined) {
    const ctx = change.contextPageId.trim()
    if (ctx && resolveId(ctx) === meta.id) throw new Error('不能把想法卡片关联到它自己')
    if (ctx && getMeta(ctx)?.deletedAt !== null) throw new Error('语境页不可用：页面不存在')
    set('contextPageId', ctx ? resolveId(ctx) : null, false)
  }
  if (change.favorite !== undefined) set('favorite', change.favorite, false)
  if (change.fullWidth !== undefined) set('fullWidth', change.fullWidth, false)
  if (change.authored !== undefined) {
    if (change.authored && meta.kind !== 'page') throw new Error('只有普通页面可以标成自己写的文章')
    set('authoredAt', change.authored ? meta.authoredAt ?? now : null, false)
  }
  if (change.summary !== undefined) set('summary', [...change.summary.trim()].slice(0, SUMMARY_MAX).join(''), false)
  if (bump) next.updatedAt = now
  return { meta: next as unknown as MirrorMeta, fields, bump }
}

export interface EditResult {
  readonly meta: MirrorMeta
  readonly content: unknown[]
  /** 库里真的变了 */
  readonly changed: boolean
  /** 存进库的正文和调用方给的不一样（库在它读过以后又变了，合过一次）：调用方手里那份要重读 */
  readonly merged: boolean
}

/**
 * 改一页（正文和 / 或元信息）：先写进库，记下基线和每一块动的时刻，再叫 notes-sync 马上推。
 * base = 调用方改之前读到的那份正文。库在那之后又变了（拉到了电脑上的新版本、Fairy 刚改过），
 * 就拿 base 当基线把调用方的改动合到库里现在这份上（同一块两边都改了：调用方的是刚改的，它赢；
 * 被盖掉的那一版放到页尾「另一边的版本」里），不整页盖掉。
 * 正文和库里一模一样、元信息也没变就什么都不做（编辑器读进来又原样存回来的那种）。
 */
export async function editPage(
  id: string,
  change: PageChange,
  base?: readonly unknown[] | null,
  origin: 'web' | 'app' = 'app',
): Promise<EditResult> {
  const real = resolveId(id)
  let record: ConflictRecord | null = null
  const out = await withPageLock(real, async (): Promise<EditResult> => {
    const cur = await readPage(real)
    if (!cur) throw new Error('页面不存在')
    const now = nowStamp()
    let content: readonly unknown[] = cur.content
    let merged = false
    if (change.content) {
      const mine = rewriteLocalRefs(change.content)
      content = mine
      if (base && !sameContent(base, cur.content)) {
        const r = mergeBlocks(base, mine, cur.content, {
          local: () => '9999', remote: () => '', localPage: '9999', remotePage: '',
        })
        content = appendOtherSide(r.content, r.lost, {}, now)
        merged = !sameContent(content, mine)
        record = buildMergeRecord({
          id: newId(), pageId: real, pageTitle: change.title ?? cur.meta.title, device: 'phone', sides: EDIT_SIDES, when: now,
          blocks: r, tailIds: tailIdsOf(r.content, content),
        })
      }
    }
    const contentChanged = change.content != null && !sameContent(cur.content, content)
    const { meta: nextMeta, fields } = applyMetaChange(cur.meta, change, now)
    if (!contentChanged && fields.length === 0) return { ...cur, changed: false, merged }
    let info = dirty.get(real)
    if (!info) {
      await mirrorSetKv(baseKey(real), { meta: cur.meta, content: cur.content })
      info = { rev: 0, editedAt: now, blockTimes: {}, metaTimes: {}, created: false, baseUpdatedAt: cur.meta.updatedAt }
    }
    const blockTimes: Record<string, string> = { ...info.blockTimes }
    if (contentChanged) for (const b of touchedBlocks(cur.content, content)) blockTimes[b] = now
    const metaTimes: Partial<Record<MetaField, string>> = { ...info.metaTimes }
    for (const f of fields) metaTimes[f] = now
    const meta = contentChanged ? { ...nextMeta, updatedAt: now } : nextMeta
    dirty.set(real, { ...info, rev: info.rev + 1, editedAt: now, blockTimes, metaTimes })
    await putRows([rowOf(meta, content, extracts.get(real) ?? null, now)])
    await saveDirty()
    publish()
    return { meta, content: [...content], changed: true, merged }
  })
  if (out.changed) {
    if (record) await recordConflict(record)
    localWrote()
    emitNotesEvent('notes:index-changed')
    emitNotesEvent('notes:pages-changed')
    // 网页自己存的不用叫它重读（除非合过）；Fairy、原生页改的要让开着这一页的网页重读
    if (origin === 'app' || out.merged) emitNotesEvent('notes:page-replaced', { pageId: out.meta.id })
  }
  return out
}

/** 页面树变了：推给网页，叫 notes-sync 推给电脑 */
function treeWrote(): void {
  publish()
  localWrote()
  emitNotesEvent('notes:pages-changed')
  emitNotesEvent('notes:index-changed')
}

/** 一段纯文本 → 一行一个段落块（照电脑端 text_to_blocks） */
export function textToBlocks(text: string): unknown[] {
  return text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim()).map((line) => ({
    id: newId(),
    type: 'paragraph',
    props: {},
    content: [{ type: 'text', text: line, styles: {} }],
    children: [],
  }))
}

function nextSortOrder(parentId: string | null): number {
  let max = -1
  for (const m of all.values()) {
    if (m.deletedAt == null && m.parentId === parentId && m.sortOrder > max) max = m.sortOrder
  }
  return max + 1
}

function requireLive(id: string): MirrorMeta {
  const m = getMeta(id)
  if (!m) throw new Error('页面不存在')
  if (m.deletedAt != null) throw new Error('页面在回收站里')
  return m
}

const CREATABLE_KINDS = new Set(['page', 'anchor', 'thought', 'alias'])

export interface NewPage {
  readonly parentId: string | null
  readonly kind?: string
  readonly title?: string
  readonly icon?: string | null
  readonly aliasOf?: string
  readonly content?: readonly unknown[]
}

/** 新建一页（照电脑端 notes_create_page）：先建在手机上，排一条「建到电脑上」 */
export async function createPage(input: NewPage): Promise<MirrorMeta> {
  const parentId = input.parentId ? resolveId(input.parentId) : null
  if (parentId) {
    try { requireLive(parentId) } catch (e) { throw new Error(`父页面不可用：${e instanceof Error ? e.message : String(e)}`) }
  }
  const kind = (input.kind ?? '').trim() || 'page'
  if (!CREATABLE_KINDS.has(kind)) throw new Error(`不认识的页面种类：${kind}`)
  let aliasOf: string | null = null
  if (kind === 'alias') {
    const target = getMeta(input.aliasOf ?? '')
    if (!target || target.deletedAt != null) throw new Error('要放分身的锚点不可用：页面不存在')
    if (target.kind !== 'anchor') throw new Error('只有锚点能放分身')
    aliasOf = target.id
  }
  const now = nowStamp()
  const id = newId()
  const meta: MirrorMeta = {
    id,
    parentId,
    kind,
    title: kind === 'alias' ? '' : [...(input.title ?? '')].slice(0, TITLE_MAX).join(''),
    icon: kind === 'alias' ? null : input.icon?.trim() ? input.icon.trim() : null,
    sortOrder: nextSortOrder(parentId),
    favorite: false,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    aliasOf,
    cover: null,
    fullWidth: false,
    sourceKind: aliasOf ? ALIAS_SOURCE : null,
    sourceId: aliasOf,
    contextPageId: null,
    authoredAt: null,
    summary: '',
    aliases: [],
  }
  const content = input.content
    ? [...input.content]
    : kind === 'anchor'
      ? [{ id: newId(), type: 'anchorSentence', props: { category: '' }, content: [], children: [] }]
      : []
  await withPageLock(id, async () => {
    await putRows([rowOf(meta, content, null, now)])
    await mirrorSetKv(baseKey(id), { meta, content: [] })
    dirty.set(id, { rev: 1, editedAt: now, blockTimes: {}, metaTimes: {}, created: true, baseUpdatedAt: '' })
    await saveDirty()
    await queue({ kind: 'create', pageId: id, parentId, pageKind: kind, title: meta.title, icon: meta.icon, aliasOf })
  })
  treeWrote()
  return meta
}

/** 单独写一张想法卡片（照电脑端 notes_create_thought） */
export async function createThoughtPage(text: string): Promise<MirrorMeta> {
  const t = text.trim()
  if (!t) throw new Error('想法是空的')
  if ([...t].length > THOUGHT_MAX_CHARS) throw new Error(`太长了（上限 ${THOUGHT_MAX_CHARS} 字），长文请进页面里写`)
  return createPage({ parentId: null, kind: 'thought', content: textToBlocks(t) })
}

function subtreeOf(id: string, pick: (m: MirrorMeta) => boolean): MirrorMeta[] {
  const out: MirrorMeta[] = []
  const stack = [id]
  const seen = new Set<string>()
  while (stack.length) {
    const cur = stack.pop() as string
    if (seen.has(cur)) continue
    seen.add(cur)
    const m = all.get(cur)
    if (m && pick(m)) out.push(m)
    for (const c of all.values()) if (c.parentId === cur) stack.push(c.id)
  }
  return out
}

/** 移进回收站：整棵子树里还活着的页面打上同一个删除时间 */
export async function trashPage(id: string): Promise<void> {
  const m = requireLive(id)
  const now = nowStamp()
  await putMetaOnly(subtreeOf(m.id, (x) => x.deletedAt == null).map((x) => ({ ...x, deletedAt: now })))
  await queue({ kind: 'trash', pageId: m.id })
  treeWrote()
}

/** 从回收站恢复：和它同一批删掉的子页面一起回来；原父页面不在了就落到顶层 */
export async function restorePage(id: string): Promise<MirrorMeta> {
  const m = getMeta(id)
  if (!m) throw new Error('页面不存在')
  if (m.deletedAt == null) return m
  const stamp = m.deletedAt
  const parentAlive = m.parentId == null || getMeta(m.parentId)?.deletedAt === null
  const back = subtreeOf(m.id, (x) => x.deletedAt === stamp).map((x) => (
    x.id === m.id && !parentAlive
      ? { ...x, deletedAt: null, parentId: null, sortOrder: nextSortOrder(null) }
      : { ...x, deletedAt: null }
  ))
  await putMetaOnly(back)
  await queue({ kind: 'restore', pageId: m.id })
  treeWrote()
  return all.get(m.id) as MirrorMeta
}

async function dropLocal(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await mirrorDeletePages(ids)
  for (const id of ids) {
    all.delete(id)
    extracts.delete(id)
    if (dirty.delete(id)) await mirrorDeleteKv(baseKey(id))
  }
  // 分身指着的锚点没了：分身也删
  const orphans = [...all.values()].filter((m) => m.kind === 'alias' && (!m.aliasOf || !all.has(m.aliasOf))).map((m) => m.id)
  if (orphans.length) await dropLocal(orphans)
  await saveDirty()
  contentRev += 1
}

/** 彻底删除（只能删回收站里的）：整棵子树 */
export async function purgePage(id: string): Promise<void> {
  const m = getMeta(id)
  if (!m) throw new Error('页面不存在')
  if (m.deletedAt == null) throw new Error('只能彻底删除回收站里的页面')
  const ids = subtreeOf(m.id, () => true).map((x) => x.id)
  for (const x of ids) if (dirty.get(x)?.created) discarded.add(x)
  await mirrorSetKv(KV_DISCARDED, [...discarded])
  await dropLocal(ids)
  await queue({ kind: 'purge', pageId: m.id })
  treeWrote()
}

/** 清空回收站，返回删了几页 */
export async function emptyTrash(): Promise<number> {
  const ids = [...all.values()].filter((m) => m.deletedAt != null).map((m) => m.id)
  for (const x of ids) if (dirty.get(x)?.created) discarded.add(x)
  await mirrorSetKv(KV_DISCARDED, [...discarded])
  await dropLocal(ids)
  await queue({ kind: 'emptyTrash' })
  treeWrote()
  return ids.length
}

/** 换父页面 / 换位置：目标父页面下的兄弟重新从 0 编号（照电脑端 notes_move_page） */
export async function movePage(id: string, parentId: string | null, index: number): Promise<void> {
  const m = requireLive(id)
  const target = parentId ? resolveId(parentId) : null
  if (target) {
    try { requireLive(target) } catch (e) { throw new Error(`目标页面不可用：${e instanceof Error ? e.message : String(e)}`) }
    if (subtreeOf(m.id, () => true).some((x) => x.id === target)) throw new Error('不能把页面移到它自己的子页面里')
  }
  const siblings: MirrorMeta[] = [...all.values()]
    .filter((x) => x.deletedAt == null && x.parentId === target && x.id !== m.id)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt.localeCompare(b.createdAt))
  siblings.splice(Math.min(Math.max(0, index), siblings.length), 0, { ...m, parentId: target })
  await putMetaOnly(siblings.map((x, i) => ({ ...x, sortOrder: i })))
  await queue({ kind: 'move', pageId: m.id, parentId: target, index })
  treeWrote()
}

/** 排一条原样补发的请求（记练习：只往电脑上记，手机上不存） */
export async function queueReplay(method: string, path: string, body: string | null): Promise<void> {
  await queue({ kind: 'replay', method, path, body })
  publish()
  localWrote()
}

/** 屏蔽一处提到（手机上记一份，现算「提到」时去掉；同时排着补发给电脑） */
export async function addMute(anchorId: string, pageId: string, blockId: string, path: string, body: string): Promise<void> {
  const list = (mutes[anchorId] ?? []).filter((x) => !(x.pageId === pageId && x.blockId === blockId))
  mutes = { ...mutes, [anchorId]: [...list, { pageId, blockId }] }
  await mirrorSetKv(KV_MUTES, mutes)
  await queueReplay('POST', path, body)
}

/** 锚点 id ← 补发「屏蔽 / 恢复提到」的路径 /api/notes/anchors/{id}/mentions/mute */
function muteAnchorOf(path: unknown): string | null {
  if (typeof path !== 'string') return null
  const m = /^\/api\/notes\/anchors\/([^/?]+)\/mentions\/mute/.exec(path)
  return m ? decodeURIComponent(m[1]) : null
}

/**
 * 电脑上屏蔽过的提到（GET /api/notes/mention-mutes，电脑上点的屏蔽手机才知道）对过来：以电脑为准；
 * 手机上屏蔽 / 恢复了、还排着没发给电脑的那几个锚点留手机上的。返回有没有变
 */
export async function adoptDesktopMutes(rows: readonly { anchorId: string; pageId: string; blockId: string }[]): Promise<boolean> {
  const pending = new Set<string>()
  for (const e of await outboxList<unknown>()) {
    const op = e.op as { kind?: unknown; path?: unknown }
    const anchor = op.kind === 'replay' ? muteAnchorOf(op.path) : null
    if (anchor) pending.add(anchor)
  }
  const next: Record<string, { pageId: string; blockId: string }[]> = {}
  for (const r of rows) {
    if (pending.has(r.anchorId)) continue
    const list = next[r.anchorId] ?? (next[r.anchorId] = [])
    if (!list.some((x) => x.pageId === r.pageId && x.blockId === r.blockId)) list.push({ pageId: r.pageId, blockId: r.blockId })
  }
  for (const a of pending) if (mutes[a]) next[a] = mutes[a]
  const key = (m: typeof next) => JSON.stringify(Object.keys(m).sort().map((k) => [k, [...m[k]].map((x) => `${x.pageId}|${x.blockId}`).sort()]))
  if (key(next) === key(mutes)) return false
  mutes = next
  await mirrorSetKv(KV_MUTES, mutes)
  return true
}

export async function clearMutes(anchorId: string, path: string): Promise<void> {
  const next = { ...mutes }
  delete next[anchorId]
  mutes = next
  await mirrorSetKv(KV_MUTES, mutes)
  await queueReplay('DELETE', path, null)
}

// ── 附件 ──

/** 手机上新加的附件：名字和电脑端一个格式（uuid.扩展名），推上电脑前记着 */
export async function noteLocalAsset(name: string, pageId: string | null, originalName: string, mime: string): Promise<void> {
  localAssets.add(name)
  await mirrorSetKv(KV_LOCAL_ASSETS, [...localAssets])
  await queue({ kind: 'asset', name, pageId, originalName, mime })
  publish()
  localWrote()
}

/** 正文里还引用着没传上电脑的附件：这一页先不推，等附件传上去、名字换好再推 */
export function refsLocalAsset(content: readonly unknown[]): boolean {
  if (localAssets.size === 0) return false
  const raw = JSON.stringify(content)
  for (const n of localAssets) if (raw.includes(n)) return true
  return false
}

/** 附件传不上去、作废了：不再等它 */
export async function forgetLocalAsset(name: string): Promise<void> {
  if (!localAssets.delete(name)) return
  await mirrorSetKv(KV_LOCAL_ASSETS, [...localAssets])
}

export function resolveAssetName(name: string): string {
  return assetmap[name] ?? name
}

/** 附件传上电脑了：记下电脑上的名字，库里正文里的旧名字换掉 */
export async function mapAsset(local: string, real: string): Promise<void> {
  if (local !== real) assetmap = { ...assetmap, [local]: real }
  localAssets.delete(local)
  await mirrorSetKv(KV_ASSETMAP, assetmap)
  await mirrorSetKv(KV_LOCAL_ASSETS, [...localAssets])
  if (local !== real) await replaceInDirtyContent(local, real)
}

// ── 手机上新建的页、加的附件换了 id：正文里的旧 id 换掉 ──

/** 只有改过还没推的页里才可能有手机上起的 id */
async function replaceInDirtyContent(from: string, to: string): Promise<void> {
  const rows: MirrorRow<MirrorMeta, StoredExtract>[] = []
  for (const id of dirty.keys()) {
    const page = await readPage(id)
    if (!page) continue
    const raw = JSON.stringify(page.content)
    if (!raw.includes(from)) continue
    const content = JSON.parse(raw.split(from).join(to)) as unknown[]
    rows.push(rowOf(page.meta, content, extracts.get(id) ?? null, page.meta.updatedAt))
  }
  await putRows(rows)
  if (rows.length) {
    publish()
    for (const r of rows) emitNotesEvent('notes:page-replaced', { pageId: r.id })
  }
}

/** 网页、Fairy 存进来的正文：手机上起的页 id、附件名换成电脑上的 */
export function rewriteLocalRefs(content: readonly unknown[]): readonly unknown[] {
  const pairs = [...Object.entries(idmap), ...Object.entries(assetmap)]
  if (pairs.length === 0) return content
  let raw = JSON.stringify(content)
  let hit = false
  for (const [from, to] of pairs) {
    if (raw.includes(from)) {
      raw = raw.split(from).join(to)
      hit = true
    }
  }
  return hit ? (JSON.parse(raw) as unknown[]) : content
}

/** 一段文字里手机上起的页 id 换成电脑上的（排着原样补发的请求：地址和请求体里可能有） */
export function rewriteLocalIdsText(text: string): string {
  let out = text
  for (const [from, to] of Object.entries(idmap)) if (out.includes(from)) out = out.split(from).join(to)
  return out
}

/** 手机上新建的页建到电脑上了、电脑给了另一个 id：库里整页换成新 id，引用它的地方跟着换 */
export async function renamePage(from: string, to: string): Promise<void> {
  if (from === to) return
  await withPageLock(from, async () => {
    const page = await readPage(from)
    if (!page) return
    idmap = { ...idmap, [from]: to }
    await mirrorSetKv(KV_IDMAP, idmap)
    await putRows([rowOf({ ...page.meta, id: to }, page.content, extracts.get(from) ?? null, page.meta.updatedAt)])
    await mirrorDeletePages([from])
    all.delete(from)
    extracts.delete(from)
    const info = dirty.get(from)
    if (info) {
      dirty.delete(from)
      dirty.set(to, info)
      const base = await readBase(from)
      if (base) await mirrorSetKv(baseKey(to), { ...base, meta: { ...base.meta, id: to } })
      await mirrorDeleteKv(baseKey(from))
      await saveDirty()
    }
    const kids = [...all.values()]
      .filter((m) => m.parentId === from || m.aliasOf === from || m.contextPageId === from || m.sourceId === from)
      .map((m) => ({
        ...m,
        parentId: m.parentId === from ? to : m.parentId,
        aliasOf: m.aliasOf === from ? to : m.aliasOf,
        sourceId: m.sourceId === from ? to : m.sourceId,
        contextPageId: m.contextPageId === from ? to : m.contextPageId,
      }))
    await putMetaOnly(kids)
  })
  await replaceInDirtyContent(from, to)
  publish()
  emitNotesEvent('notes:page-id-changed', { from, to })
  emitNotesEvent('notes:pages-changed')
}

export function isDiscarded(id: string): boolean {
  return discarded.has(id)
}

// ── 和电脑对齐（notes-sync 调） ──

/** 页面树上看得到的那几样 */
type TreeFields = Pick<MirrorMeta, 'parentId' | 'sortOrder' | 'title' | 'icon' | 'favorite' | 'aliasOf' | 'kind' | 'deletedAt'>

export function sameTreeMeta(a: TreeFields, b: TreeFields): boolean {
  return a.parentId === b.parentId && a.sortOrder === b.sortOrder && a.title === b.title && a.icon === b.icon
    && a.favorite === b.favorite && a.aliasOf === b.aliasOf && a.kind === b.kind && a.deletedAt === b.deletedAt
}

/** 电脑上的锚点句版本和时间补进 extract（拉锚点页时 notes-sync 顺手拿的） */
function withDesktopSentences(ex: StoredExtract, rows: readonly AnchorSentence[] | undefined): StoredExtract {
  if (!rows || rows.length === 0) return ex
  const byBlock = new Map(rows.map((r) => [r.blockId, r]))
  return {
    ...ex,
    sentences: ex.sentences.map((s) => {
      const d = byBlock.get(s.blockId)
      return d ? { ...s, version: d.version, createdAt: d.createdAt, updatedAt: d.updatedAt } : s
    }),
  }
}

/**
 * 电脑上的一页拿来当手机上的（这一页手机上没改过）。返回和原来比变了什么：
 * content = 正文变了，tree = 标题、位置这类页面树上看得到的变了。
 */
export async function adoptRemote(page: NotePage, sentences?: readonly AnchorSentence[]): Promise<{ content: boolean; tree: boolean; skipped: boolean }> {
  return withPageLock(page.id, async () => {
    if (dirty.has(page.id)) return { content: false, tree: false, skipped: true }
    if (opPages.has(page.id)) return { content: false, tree: false, skipped: false }
    const prev = await readPage(page.id)
    const meta = metaOf(page)
    const content = Array.isArray(page.content) ? [...page.content] : []
    const contentChanged = !prev || !sameContent(prev.content, content)
    const tree = !prev || !sameTreeMeta(prev.meta, meta)
    const row = rowOf(meta, content, extracts.get(page.id) ?? null, meta.updatedAt)
    await putRows([{ ...row, extract: withDesktopSentences(row.extract, sentences) }])
    return { content: contentChanged, tree, skipped: false }
  })
}

/** 电脑上只是挪了位置、改了收藏这类（不动 updated_at 的）：手机上没改过的字段跟上 */
export async function adoptRemoteTreeMeta(remote: TreeFields & { id: string }): Promise<boolean> {
  const cur = all.get(remote.id)
  if (!cur || opPages.has(remote.id)) return false
  const info = dirty.get(remote.id)
  const next: MirrorMeta = {
    ...cur,
    parentId: remote.parentId,
    sortOrder: remote.sortOrder,
    kind: remote.kind,
    aliasOf: remote.aliasOf,
    favorite: info?.metaTimes.favorite ? cur.favorite : remote.favorite,
    title: info?.metaTimes.title ? cur.title : remote.title,
    icon: info?.metaTimes.icon ? cur.icon : remote.icon,
    deletedAt: remote.deletedAt,
  }
  if (sameTreeMeta(cur, next)) return false
  await putMetaOnly([next])
  return true
}

/** 电脑上没了的页（回收站里也没有）：手机上也删掉 */
export async function removeRemotePurged(ids: readonly string[]): Promise<void> {
  await dropLocal(ids)
}

/**
 * 手机上改过的页和电脑上的新版本合好了：合的结果写进库，基线换成电脑上这一版。
 * rev 对不上（合的途中又改了）就不写，返回 false，调用方重来一遍。
 */
export async function writeMerged(
  id: string,
  rev: number,
  result: { meta: MirrorMeta; content: unknown[] },
  remote: NotePage,
): Promise<{ written: boolean; contentChanged: boolean }> {
  return withPageLock(id, async () => {
    const info = dirty.get(id)
    if (!info || info.rev !== rev) return { written: false, contentChanged: false }
    const cur = await readPage(id)
    const remoteMeta = metaOf(remote)
    await mirrorSetKv(baseKey(id), { meta: remoteMeta, content: Array.isArray(remote.content) ? remote.content : [] })
    dirty.set(id, { ...info, created: false, baseUpdatedAt: remote.updatedAt })
    await putRows([rowOf(result.meta, result.content, extracts.get(id) ?? null, result.meta.updatedAt)])
    await saveDirty()
    publish()
    return { written: true, contentChanged: !cur || !sameContent(cur.content, result.content) }
  })
}

/**
 * 推上电脑以后：pushed = 电脑上现在的这一页（推完再读的）。推的途中没再改（rev 没变）就对齐到它、不再算改过；
 * 又改过就保留手机上的，基线换成 pushed，等下一次推。
 */
export async function commitPushed(id: string, rev: number, pushed: NotePage): Promise<{ stillDirty: boolean; contentChanged: boolean }> {
  return withPageLock(id, async () => {
    const info = dirty.get(id)
    if (!info) return { stillDirty: false, contentChanged: false }
    const pushedMeta = metaOf(pushed)
    const pushedContent = Array.isArray(pushed.content) ? [...pushed.content] : []
    if (info.rev === rev) {
      const cur = await readPage(id)
      dirty.delete(id)
      await mirrorDeleteKv(baseKey(id))
      await putRows([rowOf(pushedMeta, pushedContent, extracts.get(id) ?? null, pushedMeta.updatedAt)])
      await saveDirty()
      publish()
      return { stillDirty: false, contentChanged: !cur || !sameContent(cur.content, pushedContent) }
    }
    await mirrorSetKv(baseKey(id), { meta: pushedMeta, content: pushedContent })
    dirty.set(id, { ...info, created: false, baseUpdatedAt: pushed.updatedAt })
    await saveDirty()
    publish()
    return { stillDirty: true, contentChanged: false }
  })
}

/** 手机上新建的页建到电脑上了：基线换成电脑上刚建出来的那一版（之后按普通的改动合并、推） */
export async function markCreatedOnDesktop(id: string, created: NotePage): Promise<void> {
  await withPageLock(id, async () => {
    const info = dirty.get(id)
    if (!info) return
    await mirrorSetKv(baseKey(id), { meta: metaOf(created), content: Array.isArray(created.content) ? created.content : [] })
    dirty.set(id, { ...info, created: false, baseUpdatedAt: created.updatedAt })
    await saveDirty()
  })
  publish()
}

/** 这一页的改动推不上去了（电脑上这一页没了）：不再算改过，下一轮对页面树时跟着电脑处理 */
export async function dropDirty(id: string): Promise<void> {
  if (!dirty.delete(id)) return
  await mirrorDeleteKv(baseKey(id))
  await saveDirty()
  publish()
}

export async function setDesktopThoughts(cards: readonly ThoughtCard[]): Promise<void> {
  thoughts = cards
  await mirrorSetKv(KV_THOUGHTS, cards)
  publish()
}

export async function setLastSyncAt(at: number): Promise<void> {
  await mirrorSetKv(KV_LAST_SYNC, at)
  status = { ...status, lastSyncAt: at }
  publish()
}

export function notifyChanged(): void {
  publish()
}
