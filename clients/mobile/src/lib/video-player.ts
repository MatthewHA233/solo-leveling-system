// ══════════════════════════════════════════════
// 叫出视频播放器（全屏，components/video/VideoPlayerHost.tsx 挂在 App 最外层）
//   谁叫：存储空间 → 视频里点一个视频；笔记里点语境页转录前面的时间（NotesScreen 收到网页的 playVideo）
//   放哪一份：手机上有就放手机上的文件；没有、电脑连得上就从电脑边下边放（带令牌，GET /api/sync/videos/{id}，支持 Range）；
//   都不行就在底下出一行「这个视频不在这台手机上」，带「下到手机」
// ══════════════════════════════════════════════

import { desktopAuthedSource } from './desktop-api'
import { videoLocalUri } from './videos'

export interface VideoRequest {
  readonly id: string
  readonly title?: string
  /** 从第几秒开始放 */
  readonly sec?: number
  /** 它的语境页（放的时候在画面下面显示当前那句转录） */
  readonly pageId?: string | null
}

export type PlaySource =
  | { readonly kind: 'local'; readonly uri: string }
  | { readonly kind: 'stream'; readonly uri: string; readonly headers: Readonly<Record<string, string>> }

export interface PlayerState {
  /** 正在放的（null = 播放器关着） */
  readonly playing: (VideoRequest & { readonly source: PlaySource }) | null
  /** 放不了时底下那一行（null = 没有） */
  readonly missing: VideoRequest | null
  /** 每叫一次加一，同一个视频再点一次也会从新的时间放 */
  readonly tick: number
}

let state: PlayerState = { playing: null, missing: null, tick: 0 }
const listeners = new Set<() => void>()

function set(next: Partial<PlayerState>) {
  state = { ...state, ...next }
  listeners.forEach((l) => l())
}

export function getPlayerState(): PlayerState {
  return state
}

export function subscribePlayer(l: () => void): () => void {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

export interface SourceDeps {
  localUri(id: string): Promise<string | null>
  /** 电脑上这个地址的绝对地址和认证头；连不上抛错 */
  remote(path: string): Promise<{ uri: string; headers: Record<string, string> }>
}

/** 放哪一份：手机上的 → 电脑上的 → 都没有给 null */
export async function resolveSource(id: string, deps: SourceDeps): Promise<PlaySource | null> {
  const local = await deps.localUri(id).catch(() => null)
  if (local) return { kind: 'local', uri: local }
  try {
    const r = await deps.remote(`/api/sync/videos/${encodeURIComponent(id)}`)
    return { kind: 'stream', uri: r.uri, headers: r.headers }
  } catch {
    return null
  }
}

let seq = 0

const REAL_DEPS: SourceDeps = { localUri: videoLocalUri, remote: desktopAuthedSource }

/** 叫出播放器（deps 只有测试换） */
export async function openVideo(req: VideoRequest, deps: SourceDeps = REAL_DEPS): Promise<void> {
  seq += 1
  const mine = seq
  const source = await resolveSource(req.id, deps)
  if (mine !== seq) return
  if (source) set({ playing: { ...req, source }, missing: null, tick: state.tick + 1 })
  else set({ playing: null, missing: req, tick: state.tick + 1 })
}

export function closeVideo(): void {
  seq += 1
  set({ playing: null })
}

/** 从电脑边下边放出了错（电脑上也没有、中途断了）：关掉播放器，出那一行 */
export function streamFailed(): void {
  const p = state.playing
  if (!p || p.source.kind !== 'stream') return
  set({ playing: null, missing: { id: p.id, title: p.title, sec: p.sec, pageId: p.pageId } })
}

export function dismissMissing(): void {
  set({ missing: null })
}
