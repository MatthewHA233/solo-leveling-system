// 视频截图放进语境页：转录回放小窗上的截图键（TranscriptPlayerWindow.tsx）调 shootIntoContextPage。
//   1. ffmpeg 截原视频这一秒的那一帧（后端 video_frame.rs），存成这一页的附件
//   2. 放进这个视频的语境页：开始时间不晚于这一秒的最后一段转录后面；那一段后面已经有截图的，排在它们后面（按时间先后）
//      一段都对不上（转录没记时间、截的是第一段之前）就放在第一段转录前面。图注是那一秒（12:34）
//   3. 照 page-replace.ts 的规矩：先让开着的那一页存掉，整页读出来、插一块、存回去，再让开着的那一页重读

import { invoke } from '@tauri-apps/api/core'
import { fetchContextFeed } from '../../lib/local-api'
import { fetchContextPages, fetchNotePage, updateNotePage, uploadNoteAsset } from '../../lib/notes-api'
import { blocksToText } from './note-model'
import { announcePageReplaced, flushOpenPage } from './notes-store'

interface Block {
  readonly id?: string
  readonly type: string
  readonly props?: Readonly<Record<string, unknown>>
  readonly content?: unknown
  readonly children?: readonly Block[]
}

export interface ShotResult {
  readonly pageId: string
  readonly blockId: string
  readonly stamp: string
}

export function fmtShotTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const pad = (n: number) => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`
}

/** 截图插在第几个位置（顶层块的下标） */
export function shotInsertIndex(blocks: readonly Block[], sec: number): number {
  let at = -1
  blocks.forEach((b, i) => {
    if (b.type !== 'transcriptLine') return
    const start = Number(b.props?.start)
    if (Number.isFinite(start) && start >= 0 && start <= sec + 0.001) at = i
  })
  if (at < 0) {
    const first = blocks.findIndex((b) => b.type === 'transcriptLine')
    return first < 0 ? blocks.length : first
  }
  let i = at + 1
  while (i < blocks.length && blocks[i].type === 'image') i++
  return i
}

/** 本地视频文件 → 它的语境页（没转录过、语境页还没生成的给 null） */
export async function findContextPageForVideo(refPath: string): Promise<string | null> {
  const feed = await fetchContextFeed()
  const video = feed.find((f) => f.kind === 'bili_transcript' && f.ref_path === refPath)
  if (!video?.bvid) return null
  const pages = await fetchContextPages()
  return pages.find((p) => p.sourceKind === 'bili' && p.sourceId === video.bvid)?.id ?? null
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export async function shootIntoContextPage(opts: {
  readonly refPath: string
  readonly sec: number
  /** 从语境页里点开的播放，带着那一页；从别处点开的按视频去找 */
  readonly pageId?: string | null
}): Promise<ShotResult> {
  const pageId = opts.pageId ?? await findContextPageForVideo(opts.refPath)
  if (!pageId) throw new Error('这个视频还没有语境页（转录好以后会自动生成）')
  const b64 = await invoke<string>('capture_video_frame', { filePath: opts.refPath, sec: opts.sec })
  const stamp = fmtShotTime(opts.sec)
  const file = new File([base64ToBytes(b64)], `截图 ${stamp.replace(/:/g, '-')}.jpg`, { type: 'image/jpeg' })
  const asset = await uploadNoteAsset(file, pageId)

  await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  const blocks = page.content as readonly Block[]
  const block: Block = {
    id: crypto.randomUUID(),
    type: 'image',
    props: { url: asset.url, name: file.name, caption: stamp, showPreview: true, textAlignment: 'left', backgroundColor: 'default' },
    children: [],
  }
  const at = shotInsertIndex(blocks, opts.sec)
  const content = [...blocks.slice(0, at), block, ...blocks.slice(at)]
  await updateNotePage(pageId, { content, contentText: blocksToText(content) })
  announcePageReplaced(pageId)
  return { pageId, blockId: block.id as string, stamp }
}
