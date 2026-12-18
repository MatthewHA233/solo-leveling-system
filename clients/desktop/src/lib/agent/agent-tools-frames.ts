// ══════════════════════════════════════════════
// Fairy 看视频画面（只有桌面端，视频文件在这台电脑上）：转录里的话不够、要看画面上是什么的时候，
//   照转录的时间点截原视频的几帧给模型看。两种给法：精确的时间点（一个或几个），或者一段时间里均匀截几张。
//   1. 按 BV 号 / 标题找到转录好的视频和它在电脑上的文件（GET /api/bilibili/transcripts/search 带 path）
//   2. 每个时间点用 ffmpeg 截原文件那一帧（Tauri 命令 capture_video_frame，video_frame.rs，和转录小窗的截图键同一个），
//      再把长边压到 MODEL_EDGE 给模型
//   3. 每张配上那一刻正在说的那句转录
//   图跟着工具结果走（llm/types.ts toolResultImages），聊天里那一行只显示文字；图不存库，重开会话后不在了，要再看就重新截
// ══════════════════════════════════════════════

import { invoke } from '@tauri-apps/api/core'
import { searchVideoTranscripts, type TranscriptHit, type TranscriptLine } from '../bili-transcribe-api'
import type { ImageBlock, ToolDefinition, ToolOutput } from '../llm/types'

interface FrameTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<ToolOutput>
}

/** 一次最多截几张：每张约一千多 token，之后每次请求都带着 */
const MAX_FRAMES = 8
const DEFAULT_RANGE_FRAMES = 4
/** 给模型看的长边：读得清幻灯片和代码上的字，又不至于一张太贵 */
const MODEL_EDGE = 1280
const JPEG_QUALITY = 0.8
/** 同时跑几个 ffmpeg */
const CONCURRENCY = 3
/** 配字幕：从这个时间点往前多少秒开始读转录，找那一刻正在说的那句 */
const CAPTION_LOOKBACK_SEC = 90
const CAPTION_LINES = 60
/** 能挑的视频最多列几个 */
const CANDIDATE_LIMIT = 6

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 秒数（754、754.5）或钟点（12:34、1:02:03、12:34.5）→ 秒；认不出给 null */
export function parseVideoTime(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  const s = text(value).replace(/^\[|\]$/g, '').replace(/：/g, ':')
  if (!s) return null
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s)
  const m = /^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(s)
  if (!m) return null
  const [h, min, sec] = [Number(m[1] ?? 0), Number(m[2]), Number(m[3])]
  return min < 60 && sec < 60 ? h * 3600 + min * 60 + sec : null
}

/** 数组，或者被模型序列化成字符串的数组 '["12:34", 800]'，或者逗号分开的一串 */
function toTimeList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  if (typeof value === 'number') return [value]
  const s = text(value)
  if (!s) return []
  if (s.startsWith('[')) {
    try {
      const parsed = JSON.parse(s) as unknown
      if (Array.isArray(parsed)) return parsed
    } catch { /* 当一串来拆 */ }
  }
  return s.split(/[,，、\s]+/).filter(Boolean)
}

export function clock(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const pad = (n: number) => String(n).padStart(2, '0')
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  return h > 0 ? `${h}:${pad(m)}:${pad(total % 60)}` : `${pad(m)}:${pad(total % 60)}`
}

/** 一段时间里均匀截 count 张：头尾都截；只截一张就截中间 */
export function spreadTimes(start: number, end: number, count: number): number[] {
  const [a, b] = start <= end ? [start, end] : [end, start]
  const n = Math.max(1, Math.min(MAX_FRAMES, Math.round(count)))
  if (n === 1 || b - a < 0.5) return [(a + b) / 2]
  return Array.from({ length: n }, (_, i) => Math.round((a + ((b - a) * i) / (n - 1)) * 10) / 10)
}

/** 某一刻正在说的那句：开始时间不晚于它的最后一句 */
export function lineAt(lines: readonly TranscriptLine[], sec: number): TranscriptLine | null {
  let hit: TranscriptLine | null = null
  for (const l of lines) {
    if (l.start != null && l.start <= sec + 0.5) hit = l
  }
  return hit
}

function base64ToBlob(b64: string, type: string): Blob {
  const bin = atob(b64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type })
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(reader.error ?? new Error('读取失败'))
    reader.readAsDataURL(blob)
  })
}

/** ffmpeg 截的是长边 1920 的原画质，给模型的压到 MODEL_EDGE */
async function shrinkForModel(jpegB64: string): Promise<string> {
  const bitmap = await createImageBitmap(base64ToBlob(jpegB64, 'image/jpeg'))
  const scale = Math.min(1, MODEL_EDGE / Math.max(bitmap.width, bitmap.height))
  if (scale >= 1) {
    bitmap.close()
    return jpegB64
  }
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(bitmap.width * scale))
  canvas.height = Math.max(1, Math.round(bitmap.height * scale))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('画布不可用')
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  bitmap.close()
  const jpeg = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', JPEG_QUALITY))
  if (!jpeg) throw new Error('压缩失败')
  return blobToBase64(jpeg)
}

type Shot = { readonly sec: number; readonly image: ImageBlock } | { readonly sec: number; readonly error: string }

async function shoot(path: string, sec: number): Promise<Shot> {
  try {
    const raw = await invoke<string>('capture_video_frame', { filePath: path, sec })
    return { sec, image: { type: 'image', mediaType: 'image/jpeg', data: await shrinkForModel(raw) } }
  } catch (err) {
    return { sec, error: err instanceof Error ? err.message : String(err) }
  }
}

/** 按顺序截，同时最多跑 CONCURRENCY 个 */
async function shootAll(path: string, times: readonly number[]): Promise<Shot[]> {
  const out: Shot[] = new Array(times.length)
  let next = 0
  const worker = async () => {
    while (next < times.length) {
      const i = next++
      out[i] = await shoot(path, times[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, times.length) }, worker))
  return out
}

/** 每个时间点那一刻在说的话（读不到转录就不配） */
async function captionsFor(bvid: string, times: readonly number[]): Promise<(string | null)[]> {
  return Promise.all(times.map(async (sec) => {
    try {
      const [hit] = await searchVideoTranscripts({
        video: bvid,
        afterSec: Math.max(0, sec - CAPTION_LOOKBACK_SEC),
        perVideo: CAPTION_LINES,
        limit: 1,
      })
      return hit ? lineAt(hit.lines, sec)?.text.trim() || null : null
    } catch {
      return null
    }
  }))
}

/** 找视频：BV 号对上的优先；对上好几个就列出来让模型挑 */
async function findVideo(video: string): Promise<TranscriptHit | string> {
  const hits = await searchVideoTranscripts({ video, perVideo: 0, limit: CANDIDATE_LIMIT })
  if (hits.length === 0) return `没有转录好的视频对得上「${video}」。先用 FindVideoTranscript 找到视频（结果里有 BV 号），再拿 BV 号来截。`
  const exact = hits.find((h) => h.bvid.toLowerCase() === video.toLowerCase())
  if (exact) return exact
  if (hits.length === 1) return hits[0]
  return `「${video}」对上了好几个视频，用 BV 号再调一次：\n${hits.map((h) => `- 《${h.title}》 ${h.bvid}`).join('\n')}`
}

/** 要截的时间点：times 优先，否则 start + end + count。返回时间点和没认出来的那些 */
function wantedTimes(args: Record<string, unknown>): { times: number[]; bad: string[]; capped: number } | string {
  const rawTimes = toTimeList(args.times)
  if (rawTimes.length > 0) {
    const bad: string[] = []
    const times: number[] = []
    for (const raw of rawTimes) {
      const sec = parseVideoTime(raw)
      if (sec == null) bad.push(String(raw))
      else if (!times.some((t) => Math.abs(t - sec) < 0.05)) times.push(sec)
    }
    if (times.length === 0) return `times 里没有认得出的时间点（${bad.join('、')}）。写秒数（754）或钟点（12:34、1:02:03）。`
    return { times: times.slice(0, MAX_FRAMES), bad, capped: Math.max(0, times.length - MAX_FRAMES) }
  }
  const start = parseVideoTime(args.start)
  const end = parseVideoTime(args.end)
  if (start == null && end == null) return '给 times（一个或几个时间点），或者给 start + end（一段时间，配 count 截几张）。'
  const count = typeof args.count === 'number' ? args.count : Number(text(args.count)) || DEFAULT_RANGE_FRAMES
  if (start == null || end == null) return { times: [start ?? end ?? 0], bad: [], capped: 0 }
  return { times: spreadTimes(start, end, count), bad: [], capped: 0 }
}

const getVideoFrames: FrameTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetVideoFrames',
      description:
        '截视频某几个时间点的画面给你看（电脑上下载好、转录过的视频）。转录里的话不够、要看画面上是什么的时候用：' +
        '幻灯片、代码、图表、界面、人物在做什么、转录没转出来的字。' +
        '两种给法：times 给精确的时间点（一个或几个，秒数或 12:34 / 1:02:03，就是 FindVideoTranscript 结果里每句前面的时间）；' +
        `或者 start + end 给一段，count 是这一段里均匀截几张（默认 ${DEFAULT_RANGE_FRAMES}）。一次最多 ${MAX_FRAMES} 张。` +
        'video 填 BV 号最稳，也可以填标题里的词（要只对上一个视频）。每张画面配着那一刻在说的那句话。' +
        '截的图跟着这次结果给你，重开会话后就不在了，要再看就重新截。',
      parameters: {
        type: 'object',
        properties: {
          video: { type: 'string', description: 'BV 号，或者标题里的词' },
          times: {
            description: '要截的时间点：秒数或钟点（12:34），一个或一组',
            oneOf: [
              { type: 'array', items: { oneOf: [{ type: 'number' }, { type: 'string' }] } },
              { type: 'string' },
              { type: 'number' },
            ],
          },
          start: { description: '一段的开始（秒数或钟点），和 end 一起用', oneOf: [{ type: 'number' }, { type: 'string' }] },
          end: { description: '一段的结束（秒数或钟点）', oneOf: [{ type: 'number' }, { type: 'string' }] },
          count: { type: 'number', description: `这一段里均匀截几张，默认 ${DEFAULT_RANGE_FRAMES}，最多 ${MAX_FRAMES}` },
        },
        required: ['video'],
      },
    },
  },
  async execute(args) {
    const video = text(args.video)
    if (!video) return '请给 video（BV 号或标题里的词）'
    const wanted = wantedTimes(args)
    if (typeof wanted === 'string') return wanted
    const found = await findVideo(video)
    if (typeof found === 'string') return found
    if (!found.path) return `《${found.title}》 ${found.bvid} 的视频文件不在这台电脑上了（可能删掉了），截不了画面。`

    const [shots, captions] = await Promise.all([shootAll(found.path, wanted.times), captionsFor(found.bvid, wanted.times)])
    const images: ImageBlock[] = []
    const rows = shots.map((shot, i) => {
      const said = captions[i] ? `　在说：${captions[i]}` : ''
      if ('error' in shot) return `- [${clock(shot.sec)}] 没截到：${shot.error}`
      images.push(shot.image)
      return `- 图 ${images.length} [${clock(shot.sec)}]${said}`
    })
    const notes = [
      wanted.bad.length > 0 ? `没认出来的时间点：${wanted.bad.join('、')}` : '',
      wanted.capped > 0 ? `一次最多 ${MAX_FRAMES} 张，后面 ${wanted.capped} 个没截` : '',
    ].filter(Boolean)
    const head = images.length > 0
      ? `《${found.title}》 ${found.bvid} · 截了 ${images.length} 张画面，按下面的顺序附上：`
      : `《${found.title}》 ${found.bvid} · 一张都没截到：`
    const body = [head, ...rows, ...notes.map((n) => `（${n}）`)].join('\n')
    return images.length > 0 ? { text: body, images } : body
  },
}

export const VIDEO_FRAME_TOOLS: readonly FrameTool[] = [getVideoFrames]
