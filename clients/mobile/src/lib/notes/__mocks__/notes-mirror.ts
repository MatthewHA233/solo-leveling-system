// 测试用：手机上的笔记库换成内存里的一份（jest.mock('…/notes-mirror') 时自动用这个）。
//   行为照原生 NotesMirrorModule.kt：页面按 id 存元信息 / 正文 / 抽出的索引，kv、推送队列、附件缓存各一张表。

import type { MirrorRow, OutboxEntry } from '../notes-mirror'

interface Row {
  meta: unknown
  content: unknown[]
  contentText: string
  extract: unknown
  title: string
  updatedAt: string
}

const pages = new Map<string, Row>()
const kv = new Map<string, string>()
let outbox: { seq: number; op: string; attempts: number; lastError: string }[] = []
let seq = 0
const assets = new Map<string, { mime: string; data: string; pinned: boolean }>()

/** 每个用例前清空 */
export function __reset(): void {
  pages.clear()
  kv.clear()
  outbox = []
  seq = 0
  assets.clear()
}

export const __state = { pages, kv, assets, outbox: () => outbox.map((o) => ({ ...o, op: JSON.parse(o.op) as unknown })) }

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

export function isNotesMirrorAvailable(): boolean {
  return true
}

export async function mirrorListMetas<M>(): Promise<M[]> {
  return [...pages.values()].map((r) => clone(r.meta) as M)
}

export async function mirrorListExtracts<E>(): Promise<Record<string, E>> {
  return Object.fromEntries([...pages].map(([id, r]) => [id, clone(r.extract) as E]))
}

export async function mirrorGetPage<M>(id: string): Promise<{ meta: M; content: unknown[] } | null> {
  const r = pages.get(id)
  return r ? { meta: clone(r.meta) as M, content: clone(r.content) } : null
}

export async function mirrorPutPages<M, E>(rows: readonly MirrorRow<M, E>[]): Promise<void> {
  for (const r of rows) {
    pages.set(r.id, { meta: clone(r.meta), content: clone([...r.content]), contentText: r.contentText, extract: clone(r.extract), title: r.title, updatedAt: r.updatedAt })
  }
}

export async function mirrorPutMetas<M extends { id: string; title: string }>(metas: readonly M[]): Promise<void> {
  for (const m of metas) {
    const r = pages.get(m.id)
    if (r) pages.set(m.id, { ...r, meta: clone(m), title: m.title })
  }
}

export async function mirrorDeletePages(ids: readonly string[]): Promise<void> {
  for (const id of ids) pages.delete(id)
}

export async function mirrorSearch<M>(query: string, limit = 40): Promise<{ meta: M; snippet: string }[]> {
  const q = query.toLowerCase()
  const hits = [...pages.values()].filter((r) => r.title.toLowerCase().includes(q) || r.contentText.toLowerCase().includes(q))
  return hits.slice(0, limit).map((r) => {
    const at = r.contentText.toLowerCase().indexOf(q)
    return { meta: clone(r.meta) as M, snippet: at < 0 ? '' : r.contentText.slice(Math.max(0, at - 36), at + q.length + 36) }
  })
}

export async function mirrorGetKv<T>(key: string): Promise<T | null> {
  const raw = kv.get(key)
  return raw == null ? null : (JSON.parse(raw) as T)
}

export async function mirrorSetKv(key: string, value: unknown): Promise<void> {
  kv.set(key, JSON.stringify(value))
}

export async function mirrorDeleteKv(key: string): Promise<void> {
  kv.delete(key)
}

export function hasAssetCache(): boolean {
  return true
}

export async function assetGet(key: string): Promise<{ mime: string; data: string } | null> {
  const a = assets.get(key)
  return a ? { mime: a.mime, data: a.data } : null
}

export async function assetPut(key: string, base64: string, mime: string, pinned = false): Promise<void> {
  const old = assets.get(key)
  assets.set(key, { mime, data: base64, pinned: pinned || (old?.pinned ?? false) })
}

export async function assetUnpin(key: string): Promise<void> {
  const a = assets.get(key)
  if (a) a.pinned = false
}

export async function assetAlias(from: string, to: string): Promise<void> {
  const a = assets.get(from)
  if (a) assets.set(to, { ...a })
}

export async function assetStats(): Promise<{ count: number; bytes: number }> {
  return { count: assets.size, bytes: [...assets.values()].reduce((n, a) => n + a.data.length, 0) }
}

export async function outboxAdd(op: unknown): Promise<number> {
  seq += 1
  outbox.push({ seq, op: JSON.stringify(op), attempts: 0, lastError: '' })
  return seq
}

export async function outboxList<Op>(): Promise<OutboxEntry<Op>[]> {
  return outbox.map((r) => ({ seq: r.seq, op: JSON.parse(r.op) as Op, attempts: r.attempts, lastError: r.lastError }))
}

export async function outboxRemove(s: number): Promise<void> {
  outbox = outbox.filter((r) => r.seq !== s)
}

export async function outboxFail(s: number, error: string): Promise<void> {
  outbox = outbox.map((r) => (r.seq === s ? { ...r, attempts: r.attempts + 1, lastError: error } : r))
}

export async function mirrorStats(): Promise<{ pages: number; bytes: number }> {
  return { pages: pages.size, bytes: 0 }
}

export type { MirrorRow, OutboxEntry }
