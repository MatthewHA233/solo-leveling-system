// ══════════════════════════════════════════════
// 笔记镜像的原生桥（android/.../notesmirror/NotesMirrorModule.kt，库文件 notes_mirror.db）
//   原生层只存字符串，序列化 / 解析都在这里做。
// ══════════════════════════════════════════════

import { NativeModules, Platform } from 'react-native'

interface NotesMirrorNative {
  listMetas(): Promise<string>
  listExtracts(): Promise<string>
  getPage(id: string): Promise<string | null>
  putPages(rowsJson: string): Promise<number>
  putMetas(rowsJson: string): Promise<number>
  deletePages(idsJson: string): Promise<number>
  search(query: string, limit: number): Promise<string>
  getKv(key: string): Promise<string | null>
  setKv(key: string, value: string): Promise<boolean>
  outboxAdd(op: string): Promise<number>
  outboxList(): Promise<string>
  outboxRemove(seq: number): Promise<number>
  outboxFail(seq: number, error: string): Promise<boolean>
  stats(): Promise<string>
}

const Native: NotesMirrorNative | null =
  Platform.OS === 'android' ? (NativeModules.NotesMirror as NotesMirrorNative) ?? null : null

function need(): NotesMirrorNative {
  if (!Native) throw new Error('这个安装包没有笔记镜像模块，请装新版')
  return Native
}

export function isNotesMirrorAvailable(): boolean {
  return Native != null
}

export interface MirrorRow<M, E> {
  readonly id: string
  readonly updatedAt: string
  readonly title: string
  readonly meta: M
  readonly content: readonly unknown[]
  readonly contentText: string
  readonly extract: E
}

export async function mirrorListMetas<M>(): Promise<M[]> {
  return JSON.parse(await need().listMetas()) as M[]
}

export async function mirrorListExtracts<E>(): Promise<Record<string, E>> {
  return JSON.parse(await need().listExtracts()) as Record<string, E>
}

export async function mirrorGetPage<M>(id: string): Promise<{ meta: M; content: unknown[] } | null> {
  const raw = await need().getPage(id)
  return raw ? (JSON.parse(raw) as { meta: M; content: unknown[] }) : null
}

export async function mirrorPutPages<M, E>(rows: readonly MirrorRow<M, E>[]): Promise<void> {
  if (rows.length === 0) return
  await need().putPages(JSON.stringify(rows.map((r) => ({
    id: r.id,
    updatedAt: r.updatedAt,
    title: r.title,
    meta: JSON.stringify(r.meta),
    content: JSON.stringify(r.content),
    contentText: r.contentText,
    extract: JSON.stringify(r.extract),
  }))))
}

export async function mirrorPutMetas<M extends { id: string; title: string }>(metas: readonly M[]): Promise<void> {
  if (metas.length === 0) return
  await need().putMetas(JSON.stringify(metas.map((m) => ({ id: m.id, title: m.title, meta: JSON.stringify(m) }))))
}

export async function mirrorDeletePages(ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await need().deletePages(JSON.stringify(ids))
}

export async function mirrorSearch<M>(query: string, limit = 40): Promise<{ meta: M; snippet: string }[]> {
  return JSON.parse(await need().search(query, limit)) as { meta: M; snippet: string }[]
}

export async function mirrorGetKv<T>(key: string): Promise<T | null> {
  const raw = await need().getKv(key)
  if (raw == null) return null
  try { return JSON.parse(raw) as T } catch { return null }
}

export async function mirrorSetKv(key: string, value: unknown): Promise<void> {
  await need().setKv(key, JSON.stringify(value))
}

export interface OutboxEntry<Op> {
  readonly seq: number
  readonly op: Op
  readonly attempts: number
  readonly lastError: string
}

export async function outboxAdd(op: unknown): Promise<number> {
  return need().outboxAdd(JSON.stringify(op))
}

export async function outboxList<Op>(): Promise<OutboxEntry<Op>[]> {
  const rows = JSON.parse(await need().outboxList()) as { seq: number; op: string; attempts: number; lastError: string }[]
  return rows.map((r) => ({ seq: r.seq, op: JSON.parse(r.op) as Op, attempts: r.attempts, lastError: r.lastError }))
}

export async function outboxRemove(seq: number): Promise<void> {
  await need().outboxRemove(seq)
}

export async function outboxFail(seq: number, error: string): Promise<void> {
  await need().outboxFail(seq, error)
}

export async function mirrorStats(): Promise<{ pages: number; bytes: number }> {
  return JSON.parse(await need().stats()) as { pages: number; bytes: number }
}
