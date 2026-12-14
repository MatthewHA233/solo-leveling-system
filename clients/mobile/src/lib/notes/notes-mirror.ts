// ══════════════════════════════════════════════
// 手机上的笔记库的原生桥（android/.../notesmirror/NotesMirrorModule.kt，库文件 notes_mirror.db）
//   名字里的 mirror 是早先「电脑笔记的副本」时起的；现在它是手机上单独管的一份笔记库，网页和 Fairy 都读写它，
//   和电脑的对齐规则在 notes-sync.ts。原生层只存字符串，序列化 / 解析都在这里做。
//   附件缓存（assetGet / assetPut …）是后加的：旧安装包没有这几个方法，hasAssetCache() 是 false，调用方当没缓存。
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
  // 下面几个是后加的，旧安装包没有
  deleteKv?(key: string): Promise<boolean>
  assetGet?(key: string): Promise<string | null>
  assetPut?(key: string, base64: string, mime: string, pinned: boolean): Promise<boolean>
  assetUnpin?(key: string): Promise<boolean>
  assetAlias?(from: string, to: string): Promise<boolean>
  assetStats?(): Promise<string>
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

/** 删一个键；旧安装包没有删的方法，就存成 null（读出来一样是 null） */
export async function mirrorDeleteKv(key: string): Promise<void> {
  const native = need()
  if (native.deleteKv) await native.deleteKv(key)
  else await native.setKv(key, 'null')
}

// ── 附件缓存 ──

export function hasAssetCache(): boolean {
  return typeof Native?.assetGet === 'function' && typeof Native?.assetPut === 'function'
}

export async function assetGet(key: string): Promise<{ mime: string; data: string } | null> {
  if (!hasAssetCache() || !Native?.assetGet) return null
  const raw = await Native.assetGet(key)
  return raw ? (JSON.parse(raw) as { mime: string; data: string }) : null
}

export async function assetPut(key: string, base64: string, mime: string, pinned = false): Promise<void> {
  if (!hasAssetCache() || !Native?.assetPut) return
  await Native.assetPut(key, base64, mime, pinned)
}

export async function assetUnpin(key: string): Promise<void> {
  await Native?.assetUnpin?.(key)
}

export async function assetAlias(from: string, to: string): Promise<void> {
  await Native?.assetAlias?.(from, to)
}

export async function assetStats(): Promise<{ count: number; bytes: number }> {
  const raw = await Native?.assetStats?.()
  return raw ? (JSON.parse(raw) as { count: number; bytes: number }) : { count: 0, bytes: 0 }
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
