// ══════════════════════════════════════════════
// 应用分类：电脑上一个应用（exe 名）挂哪几个活动标签，加上「某一天电脑上各应用用了多久」的汇总。
//   对应 desktop lib/app-tags-api.ts（后端 src-tauri/src/protocols_api.rs 的 /api/app-tags）。
//   分类只存在电脑上（应用名是电脑的 exe），不进同步；手机经局域网直接读写。
//   监督规则名单的挑选面板用它列「分类」那一组（只列挂了应用的标签）。
//   差异：经局域网调电脑（protocol-call.ts），连不上抛 DesktopUnreachableError；
//         事件走 DeviceEventEmitter；某一天的应用轨道读电脑的 /api/perception/spans（不是手机自己的感知层）。
// ══════════════════════════════════════════════

import { DeviceEventEmitter } from 'react-native'
import { toLocalDateStr } from '../time'
import { protocolCall } from './protocol-call'

/** 分类变了（页面或 Fairy 改的）：开着的页面收到就重读 */
export const APP_TAGS_CHANGED_EVENT = 'solevup:app-tags-changed'

export interface AppTagLink {
  readonly app: string
  readonly tagIds: readonly number[]
  /** user = 主人定的；ai = Fairy 分的，还没经主人确认 */
  readonly source: 'user' | 'ai'
  readonly updatedAt: string
}

interface RawLink { app: string; tag_ids: number[]; source: string; updated_at: string }

function mapLink(r: RawLink): AppTagLink {
  return { app: r.app, tagIds: r.tag_ids ?? [], source: r.source === 'ai' ? 'ai' : 'user', updatedAt: r.updated_at }
}

export async function fetchAppTags(): Promise<AppTagLink[]> {
  return (await protocolCall<RawLink[]>('GET', '/api/app-tags', undefined, '读取应用分类失败')).map(mapLink)
}

/** 把一个应用的标签整份换掉（空数组 = 不分类） */
export async function saveAppTags(app: string, tagIds: readonly number[], source: 'user' | 'ai'): Promise<AppTagLink> {
  const link = mapLink(await protocolCall<RawLink>('PUT', '/api/app-tags', { app, tag_ids: [...tagIds], source }, '保存应用分类失败'))
  DeviceEventEmitter.emit(APP_TAGS_CHANGED_EVENT)
  return link
}

/** 标签 id → 挂了它的应用（exe 名） */
export function appsByTag(links: readonly AppTagLink[]): ReadonlyMap<number, readonly string[]> {
  const out = new Map<number, string[]>()
  for (const l of links) for (const id of l.tagIds) out.set(id, [...(out.get(id) ?? []), l.app])
  return out
}

// ── 某一天电脑上的应用使用 ──

/** 电脑感知层的一段（desktop lib/local-api.ts 的 PerceptionSpan） */
interface DesktopPerceptionSpan {
  readonly track: string
  readonly start_at: string
  readonly end_at: string
  readonly title: string | null
  readonly group_name: string | null
}

export interface DayAppUsage {
  readonly app: string
  readonly seconds: number
  /** 用得最久的几个窗口标题 */
  readonly titles: readonly { readonly title: string; readonly seconds: number }[]
}

const TOP_TITLES = 3
const MS_PER_SECOND = 1000
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60

function spanSeconds(s: DesktopPerceptionSpan): number {
  const start = new Date(s.start_at.replace(' ', 'T')).getTime()
  const end = new Date(s.end_at.replace(' ', 'T')).getTime()
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) / MS_PER_SECOND)) : 0
}

/** 感知层的应用轨道 → 每个应用在前台的总时长，久的在前 */
export function summarizeAppUsage(spans: readonly DesktopPerceptionSpan[]): DayAppUsage[] {
  const apps = new Map<string, { seconds: number; titles: Map<string, number> }>()
  for (const s of spans) {
    // 应用轨道：group_name 是 exe 名，title 是当时的窗口标题
    const app = (s.group_name ?? '').trim()
    if (s.track !== 'apps' || !app) continue
    const seconds = spanSeconds(s)
    if (seconds <= 0) continue
    const entry = apps.get(app) ?? { seconds: 0, titles: new Map<string, number>() }
    entry.seconds += seconds
    const title = (s.title ?? '').trim()
    if (title) entry.titles.set(title, (entry.titles.get(title) ?? 0) + seconds)
    apps.set(app, entry)
  }
  return [...apps.entries()]
    .map(([app, e]) => ({
      app,
      seconds: e.seconds,
      titles: [...e.titles.entries()]
        .map(([title, seconds]) => ({ title, seconds }))
        .sort((a, b) => b.seconds - a.seconds)
        .slice(0, TOP_TITLES),
    }))
    .sort((a, b) => b.seconds - a.seconds)
}

export async function fetchDayAppUsage(date: Date): Promise<DayAppUsage[]> {
  const spans = await protocolCall<DesktopPerceptionSpan[]>(
    'GET', `/api/perception/spans?date=${toLocalDateStr(date)}`, undefined, '读取电脑感知数据失败',
  )
  return summarizeAppUsage(spans ?? [])
}

/** 「2 小时 5 分」「37 分」「不到 1 分」 */
export function durationText(seconds: number): string {
  const minutes = Math.round(seconds / SECONDS_PER_MINUTE)
  if (minutes < 1) return '不到 1 分'
  const h = Math.floor(minutes / MINUTES_PER_HOUR)
  const m = minutes % MINUTES_PER_HOUR
  if (h === 0) return `${m} 分`
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}
