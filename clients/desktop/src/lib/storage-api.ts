// ══════════════════════════════════════════════
// 存储空间（设置 → 存储空间）的数据：各类占多少、按会话清理聊天图片和录音、换数据文件夹。
// 后端：src-tauri/src/storage.rs（统计）、storage_files.rs（每一类的文件、没人用的、按时间清理）、
//       chat_media.rs（按会话清理，规则在文件头）、data_dir.rs（换位置，规则在文件头）
// ══════════════════════════════════════════════

import { invoke } from '@tauri-apps/api/core'

export interface StorageCategory {
  readonly key: 'database' | 'chatImages' | 'chatAudio' | 'noteAssets' | 'videos' | 'screenshots' | 'other'
  readonly label: string
  readonly bytes: number
  readonly files: number
  /** 放在数据文件夹外面的才有 */
  readonly path: string | null
  readonly note: string | null
}

export interface StorageReport {
  readonly dataDir: string
  readonly homeDir: string
  readonly moved: boolean
  /** 设置里换过去的文件夹这次打不开，用的是默认位置 */
  readonly fallback: { readonly wanted: string; readonly reason: string } | null
  /** 换位置前的旧文件夹（留着当备份） */
  readonly previous: { readonly path: string; readonly bytes: number; readonly exists: boolean } | null
  readonly disk: { readonly free: number; readonly total: number } | null
  readonly dataDirBytes: number
  readonly total: number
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

export type TargetCheck =
  | { readonly mode: 'copy'; readonly needBytes: number; readonly freeBytes: number | null }
  | { readonly mode: 'adopt'; readonly dbBytes: number; readonly modifiedAt: string | null; readonly needBytes: number; readonly freeBytes: number | null }

export interface MoveProgress {
  readonly phase: 'copy' | 'database' | 'verify' | 'restart'
  readonly doneBytes: number
  readonly totalBytes: number
  readonly doneFiles: number
  readonly totalFiles: number
}

/** window 事件：存储空间里清掉了聊天文件，开着的会话把清掉的录音换成只显示文字 */
export const CHAT_MEDIA_CLEARED = 'chat-media-cleared'
/** sessionIds = 清了哪些会话的；audio = 清掉的录音相对路径，null = 这些会话的录音全清了 */
export interface ChatMediaClearedDetail {
  readonly sessionIds: readonly string[]
  readonly audio: readonly string[] | null
}
export function announceChatMediaCleared(detail: ChatMediaClearedDetail): void {
  if (detail.sessionIds.length === 0) return
  window.dispatchEvent(new CustomEvent<ChatMediaClearedDetail>(CHAT_MEDIA_CLEARED, { detail }))
}

// ── 一类往下看到一个个文件（后端 storage_files.rs，规则在文件头；手机端同一套在 StorageFiles.kt）──

export interface StorageFile {
  readonly category: string
  /** 删的时候用 */
  readonly key: string
  readonly name: string
  readonly bytes: number
  /** 一条可以是一组文件（一个文件夹） */
  readonly files: number
  /** 毫秒：聊天文件是消息的时间，其余是文件的修改时间 */
  readonly time: number
  /** 属于谁：「会话」· 消息开头 / 「页面」/ 视频标题 */
  readonly owner: string
  readonly ownerKind: 'chat' | 'note' | 'video' | 'app' | 'cache' | 'none'
  readonly ownerId: string | null
  /** 没人用的 */
  readonly orphan: boolean
  /** 不能在这里删的原因 */
  readonly locked: string | null
  /** 这台设备上有（视频以后会有只在对端的条目） */
  readonly here: boolean
  /** 对端有没有；null = 不知道 / 不适用 */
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

export const listStorageFiles = (category: string) =>
  invoke<{ category: string; files: StorageFile[] }>('list_storage_files', { category }).then((r) => r.files)
export const listOrphanFiles = () => invoke<FileSelection>('list_orphan_files')
export const previewOldFiles = (category: string, days: number) => invoke<FileSelection>('preview_old_files', { category, days })
export const deleteStorageFiles = (items: readonly { category: string; key: string }[]) =>
  invoke<DeleteResult>('delete_storage_files', { items })

/** 能点进去看文件的类（截图在感知设置里管） */
export const LISTABLE_CATEGORIES: readonly string[] = ['database', 'chatImages', 'chatAudio', 'noteAssets', 'videos', 'other']
/** 能按时间清理的类和档位（天） */
export const AGE_OPTIONS: Readonly<Record<string, readonly number[]>> = {
  chatImages: [30, 90, 180],
  chatAudio: [30, 90, 180],
}

export type FileSort = 'size' | 'time'
export function sortFiles(files: readonly StorageFile[], by: FileSort): StorageFile[] {
  return [...files].sort((a, b) => (by === 'size' ? b.bytes - a.bytes || b.time - a.time : b.time - a.time || b.bytes - a.bytes))
}

/** 「2026年3月5日」，今年的省掉年 */
export function formatDay(ms: number): string {
  const d = new Date(ms)
  if (!Number.isFinite(d.getTime()) || ms <= 0) return ''
  const sameYear = d.getFullYear() === new Date().getFullYear()
  return `${sameYear ? '' : `${d.getFullYear()}年`}${d.getMonth() + 1}月${d.getDate()}日`
}

export const getStorageReport = () => invoke<StorageReport>('get_storage_report')
export const listChatMediaSessions = () => invoke<ChatMediaOverview>('list_chat_media_sessions')
export const cleanChatSessionMedia = (sessionId: string) =>
  invoke<{ files: number; bytes: number }>('clean_chat_session_media', { sessionId })
export const restoreChatSessionMedia = (sessionId: string) =>
  invoke<number>('restore_chat_session_media', { sessionId })
export const fetchBackChatMedia = (kind: 'image' | 'audio', key: string) =>
  invoke<{ ok: boolean; reason: string | null }>('fetch_back_chat_media', { kind, key })
export const checkDataDirTarget = (target: string) => invoke<TargetCheck>('check_data_dir_target', { target })
export const startDataDirMove = (target: string) => invoke<void>('start_data_dir_move', { target })
export const cancelDataDirMove = () => invoke<void>('cancel_data_dir_move')
export const deletePreviousDataDir = () => invoke<void>('delete_previous_data_dir')

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** 「图片 3 张 · 录音 2 条」 */
export function describeUsage(u: MediaUsage): string {
  const parts: string[] = []
  if (u.imageCount > 0) parts.push(`图片 ${u.imageCount} 张`)
  if (u.audioCount > 0) parts.push(`录音 ${u.audioCount} 条`)
  return parts.join(' · ')
}
