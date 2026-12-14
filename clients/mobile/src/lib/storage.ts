// ══════════════════════════════════════════════
// 存储空间 Native Module 桥接（Fairy 设置 → 存储空间，界面在 components/fairy/StorageSection.tsx）。
// 各类占多少、按会话清理聊天图片和录音、每一类往下的文件列表、没人用的文件、按时间清理、清空笔记图片缓存。
// 计算和删文件都在原生层（android/.../storage/StorageModule.kt），规则在 ChatMedia.kt、StorageFiles.kt 文件头；
// 桌面端同一套在 desktop lib/storage-api.ts（后端 storage.rs、storage_files.rs、chat_media.rs），函数同名同用法。
// ══════════════════════════════════════════════

import { NativeModules, Platform } from 'react-native'

export interface StorageCategory {
  readonly key: 'database' | 'chatImages' | 'chatAudio' | 'notes' | 'videos' | 'other'
  readonly label: string
  readonly bytes: number
  readonly files: number
  readonly note: string | null
  /** 「其他」拆开的几项 */
  readonly parts?: readonly { readonly label: string; readonly bytes: number }[]
}

export interface StorageReport {
  readonly total: number
  readonly disk: { readonly free: number; readonly total: number }
  readonly categories: readonly StorageCategory[]
}

export interface MediaUsage {
  readonly imageCount: number
  readonly imageBytes: number
  readonly audioCount: number
  readonly audioBytes: number
}

export interface SessionMediaRow extends MediaUsage {
  readonly sessionId: string
  readonly title: string
  readonly updatedAt: string
  /** 这个会话里本机清理过的文件个数 */
  readonly cleared: number
}

export interface ChatMediaOverview {
  readonly sessions: readonly SessionMediaRow[]
  readonly orphans: MediaUsage
}

/** 一个文件（或一组文件）。字段和桌面端 storage-api.ts 的 StorageFile 一样 */
export interface StorageFile {
  readonly category: string
  readonly key: string
  readonly name: string
  readonly bytes: number
  readonly files: number
  /** 毫秒：聊天文件是消息的时间，笔记缓存是上次用到的时间，其余是文件的修改时间 */
  readonly time: number
  readonly owner: string
  readonly ownerKind: 'chat' | 'note' | 'video' | 'app' | 'cache' | 'none'
  readonly ownerId: string | null
  readonly orphan: boolean
  readonly locked: string | null
  /** 这台手机上有（以后从电脑挑视频时会有只在电脑上的条目） */
  readonly here: boolean
  /** 电脑上有没有；null = 不知道 / 不适用 */
  readonly peer: boolean | null
}

export interface FileSelection {
  readonly files: readonly StorageFile[]
  readonly count: number
  readonly bytes: number
}

export interface DeleteResult {
  readonly files: number
  readonly bytes: number
  readonly skipped: number
  readonly sessions: readonly string[]
  readonly audio: readonly string[]
}

interface StorageNative {
  report(): Promise<StorageReport>
  chatMediaSessions(): Promise<ChatMediaOverview>
  cleanSession(sessionId: string): Promise<{ files: number; bytes: number }>
  restoreSession(sessionId: string): Promise<number>
  fetchBack(kind: 'image' | 'audio', key: string): Promise<{ ok: boolean; reason: string | null }>
  listFiles(category: string): Promise<StorageFile[]>
  listOrphans(): Promise<FileSelection>
  previewOld(category: string, days: number): Promise<FileSelection>
  deleteFiles(items: { category: string; key: string }[]): Promise<DeleteResult>
  clearNotesCache(): Promise<DeleteResult & { kept: number }>
}

const Native: StorageNative | null =
  Platform.OS === 'android' ? (NativeModules.Storage as StorageNative) ?? null : null

function need(): StorageNative {
  if (!Native) throw new Error('这台设备上没有存储空间这一页')
  return Native
}

export const getStorageReport = () => need().report()
export const listChatMediaSessions = () => need().chatMediaSessions()
export const cleanChatSessionMedia = (sessionId: string) => need().cleanSession(sessionId)
export const restoreChatSessionMedia = (sessionId: string) => need().restoreSession(sessionId)
/** 点占位取回一个文件：kind = image（图片 id）/ audio（录音相对路径）。不在安卓上时直接说取不回 */
export async function fetchBackChatMedia(kind: 'image' | 'audio', key: string): Promise<{ ok: boolean; reason: string | null }> {
  if (!Native) return { ok: false, reason: '这台设备上取不回' }
  return Native.fetchBack(kind, key)
}
export const listStorageFiles = (category: string) => need().listFiles(category)
export const listOrphanFiles = () => need().listOrphans()
export const previewOldFiles = (category: string, days: number) => need().previewOld(category, days)
export const deleteStorageFiles = (items: readonly { category: string; key: string }[]) =>
  need().deleteFiles(items.map((i) => ({ category: i.category, key: i.key })))
/** 清空笔记图片缓存：手机上新加、还没传到电脑的不删（kept = 留下几张） */
export const clearNotesCache = () => need().clearNotesCache()

/** 能点进去看文件的类（视频先留位置） */
export const LISTABLE_CATEGORIES: readonly string[] = ['database', 'chatImages', 'chatAudio', 'notes', 'videos', 'other']
/** 能按时间清理的类和档位（天） */
export const AGE_OPTIONS: Readonly<Record<string, readonly number[]>> = {
  chatImages: [30, 90, 180],
  chatAudio: [30, 90, 180],
  notes: [30, 90],
}

export type FileSort = 'size' | 'time'
export function sortFiles(files: readonly StorageFile[], by: FileSort): StorageFile[] {
  return [...files].sort((a, b) => (by === 'size' ? b.bytes - a.bytes || b.time - a.time : b.time - a.time || b.bytes - a.bytes))
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 「3月5日」，不是今年的带上年 */
export function formatDay(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime()) || ms <= 0) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return `${sameYear ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日`
}

/** 「图片 3 张 · 录音 2 条」 */
export function describeUsage(u: MediaUsage): string {
  const parts: string[] = []
  if (u.imageCount > 0) parts.push(`图片 ${u.imageCount} 张`)
  if (u.audioCount > 0) parts.push(`录音 ${u.audioCount} 条`)
  return parts.join(' · ')
}
