// ══════════════════════════════════════════════
// 电脑上的视频挑着下到手机、在手机上放（Native Module「Videos」桥接 + 几条纯规则）
//   · 选了哪些、后台下载、续传、只在 Wi-Fi 下：原生层 android/.../videos/（规则在 VideoSync.kt 文件头）
//   · 电脑那头的接口：GET /api/sync/videos、GET /api/sync/videos/{id}（desktop src-tauri/src/sync_videos.rs）
//   · 界面：存储空间 → 视频（components/fairy/StorageVideos.tsx）；播放器（components/video/VideoPlayerHost.tsx，
//     由 lib/video-player.ts 叫出来）；笔记里点转录的时间经桥接到这里（screens/NotesScreen.tsx）
// ══════════════════════════════════════════════

import { DeviceEventEmitter, NativeModules, Platform } from 'react-native'

export interface VideoProgress {
  readonly done: number
  readonly total: number
  /** downloading 正在下 / paused 断了，下次接着下 / waitWifi 等不按流量计费的网络 / error 出错了 */
  readonly state: 'downloading' | 'paused' | 'waitWifi' | 'error' | string
  readonly error: string | null
}

export interface VideoRow {
  readonly id: string
  readonly title: string
  /** 下完的：手机上这份多大；其余：电脑上那份多大 */
  readonly bytes: number
  readonly time: number
  readonly durationSec: number | null
  readonly transcribed: boolean
  readonly contextPageId: string | null
  readonly bvid: string | null
  /** 手机上有 */
  readonly here: boolean
  /** 电脑上有没有；null = 还没拿到过电脑的清单 */
  readonly peer: boolean | null
  /** 选了要下到手机 */
  readonly selected: boolean
  /** 没下完的已经下了多少 */
  readonly partBytes: number
  readonly status: 'here' | 'queued' | 'desktop'
  readonly progress: VideoProgress | null
}

export interface VideoList {
  readonly rows: readonly VideoRow[]
  /** 上次拿到电脑清单的时间（毫秒），0 = 没拿到过 */
  readonly catalogAt: number
  /** 「用流量也下」 */
  readonly allowMetered: boolean
}

export type VideosEvent =
  | { readonly type: 'changed' }
  | ({ readonly type: 'progress'; readonly id: string; readonly cleared?: boolean } & Partial<VideoProgress>)

interface VideosNative {
  list(): Promise<VideoList>
  refresh(): Promise<null>
  select(ids: string[], on: boolean): Promise<number>
  localUri(id: string): Promise<string | null>
  setAllowMetered(on: boolean): Promise<null>
}

const Native: VideosNative | null = Platform.OS === 'android' ? (NativeModules.Videos as VideosNative) ?? null : null

const EMPTY: VideoList = { rows: [], catalogAt: 0, allowMetered: false }

export const hasVideos = () => Native != null
export const listVideos = async (): Promise<VideoList> => (Native ? Native.list() : EMPTY)
/** 去电脑上拿一次新清单，选了的接着下（结果经 onVideosEvent 的 changed 告诉界面） */
export const refreshVideos = async (): Promise<void> => { await Native?.refresh() }
/** 选上 = 下到手机；取消 = 删掉手机上这份（电脑上的不动）。返回空出多少字节 */
export const selectVideos = async (ids: readonly string[], on: boolean): Promise<number> =>
  (Native ? Native.select([...ids], on) : 0)
export const videoLocalUri = async (id: string): Promise<string | null> => (Native ? Native.localUri(id) : null)
export const setVideosAllowMetered = async (on: boolean): Promise<void> => { await Native?.setAllowMetered(on) }

export function onVideosEvent(cb: (e: VideosEvent) => void): () => void {
  const sub = DeviceEventEmitter.addListener('SolevupVideos', (e: VideosEvent) => cb(e))
  return () => sub.remove()
}

// ── 纯规则 ──

/** id 只许字母、数字、- 和 _，最长 64（和电脑端 sync_videos.rs、手机端 VideoSync.kt 一样） */
export function isVideoId(id: string): boolean {
  return /^[A-Za-z0-9_-]{1,64}$/.test(id)
}

/** 语境页的来源 → 视频 id。现在只有 B 站：id 就是 BV 号 */
export function videoIdForSource(sourceKind: string | null | undefined, sourceId: string | null | undefined): string | null {
  if (sourceKind !== 'bili' || !sourceId) return null
  return isVideoId(sourceId) ? sourceId : null
}

/** 「1:02」「1:02:03」 */
export function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(Number.isFinite(sec) ? sec : 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`
}

/** 改变的事件合进列表：进度直接改那一行，别的等重拉 */
export function applyProgress(rows: readonly VideoRow[], e: VideosEvent): readonly VideoRow[] {
  if (e.type !== 'progress') return rows
  return rows.map((r) => {
    if (r.id !== e.id) return r
    if (e.cleared) return { ...r, progress: null }
    return {
      ...r,
      progress: { done: e.done ?? 0, total: e.total ?? r.bytes, state: e.state ?? 'downloading', error: e.error ?? null },
      partBytes: e.done ?? r.partBytes,
    }
  })
}

/** 一行的状态那几个字 */
export function videoStatusText(r: VideoRow): string {
  if (r.here) return r.peer === true ? '手机和电脑都有' : r.peer === false ? '只在手机上' : '在手机上'
  if (r.selected) {
    const p = r.progress
    const pct = (done: number, total: number) => (total > 0 ? `${Math.min(99, Math.floor((done / total) * 100))}%` : '')
    if (p?.state === 'downloading') return `正在下 ${pct(p.done, p.total)}`.trim()
    if (p?.state === 'waitWifi') return '等 Wi-Fi 再下'
    if (p?.state === 'error') return p.error ? `没下成：${p.error}` : '没下成'
    if (r.peer === false) return '电脑上已经没有了'
    if (r.partBytes > 0) return `下了 ${pct(r.partBytes, r.bytes) || '一部分'}，同步时接着下`
    return '同步时下到手机'
  }
  if (r.partBytes > 0 && !r.peer) return '没下完，电脑上已经没有了'
  return '在电脑上'
}

// ── 转录（语境页里的转录行）──

export interface TranscriptLine {
  readonly start: number
  readonly text: string
}

function inlineText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((c) => {
    if (!c || typeof c !== 'object') return ''
    const item = c as { type?: string; text?: unknown; content?: unknown }
    if (typeof item.text === 'string') return item.text
    if (item.content != null) return inlineText(item.content)
    return ''
  }).join('')
}

/** 语境页正文里的转录行（transcriptLine 块，props.start = 第几秒；没有时间的不要），按时间排 */
export function transcriptLinesOf(blocks: readonly unknown[]): TranscriptLine[] {
  const out: TranscriptLine[] = []
  const walk = (list: readonly unknown[]) => {
    for (const b of list) {
      if (!b || typeof b !== 'object') continue
      const block = b as { type?: string; props?: { start?: unknown }; content?: unknown; children?: unknown }
      if (block.type === 'transcriptLine') {
        const start = Number(block.props?.start)
        const text = inlineText(block.content).trim()
        if (Number.isFinite(start) && start >= 0 && text) out.push({ start, text })
      }
      if (Array.isArray(block.children)) walk(block.children)
    }
  }
  walk(blocks)
  return out.sort((a, b) => a.start - b.start)
}

/** 放到第 sec 秒时该显示哪一行（还没到第一行给 null） */
export function lineAt(lines: readonly TranscriptLine[], sec: number): TranscriptLine | null {
  let lo = 0
  let hi = lines.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (lines[mid].start <= sec) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found >= 0 ? lines[found] : null
}
