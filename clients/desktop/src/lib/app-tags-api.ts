// ══════════════════════════════════════════════
// 应用分类：一个应用（exe 名）挂哪几个活动标签，加上「某一天各应用用了多久」的汇总。
//   协议志「应用」页和 Fairy 的两个工具（agent-tools-apps.ts）共用。
//   分类只存在这台电脑上（应用名是这台电脑的 exe），不进同步。
// ══════════════════════════════════════════════

import { API_BASE, fetchPerceptionSpans, type PerceptionSpan } from './local-api'

/** 分类变了（页面或 Fairy 改的）：开着的「应用」页收到就重读 */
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
  return { app: r.app, tagIds: r.tag_ids, source: r.source === 'ai' ? 'ai' : 'user', updatedAt: r.updated_at }
}

async function call<T>(init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}/api/app-tags`, init)
  const json = (await res.json()) as { success: boolean; data?: T; error?: string }
  if (!json.success || json.data == null) throw new Error(json.error || '应用分类读写失败')
  return json.data
}

export async function fetchAppTags(): Promise<AppTagLink[]> {
  return (await call<RawLink[]>()).map(mapLink)
}

/** 把一个应用的标签整份换掉（空数组 = 不分类） */
export async function saveAppTags(app: string, tagIds: readonly number[], source: 'user' | 'ai'): Promise<AppTagLink> {
  const link = mapLink(await call<RawLink>({
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app, tag_ids: tagIds, source }),
  }))
  window.dispatchEvent(new CustomEvent(APP_TAGS_CHANGED_EVENT))
  return link
}

// ── 某一天的应用使用 ──

export interface DayAppUsage {
  readonly app: string
  readonly seconds: number
  /** 用得最久的几个窗口标题 */
  readonly titles: readonly { readonly title: string; readonly seconds: number }[]
}

const TOP_TITLES = 3

function spanSeconds(s: PerceptionSpan): number {
  const start = new Date(s.start_at.replace(' ', 'T')).getTime()
  const end = new Date(s.end_at.replace(' ', 'T')).getTime()
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, Math.round((end - start) / 1000)) : 0
}

/** 感知层的应用轨道 → 每个应用在前台的总时长，久的在前 */
export function summarizeAppUsage(spans: readonly PerceptionSpan[]): DayAppUsage[] {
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
  return summarizeAppUsage(await fetchPerceptionSpans(date))
}

/** 「2 小时 5 分」「37 分」「不到 1 分」 */
export function durationText(seconds: number): string {
  const minutes = Math.round(seconds / 60)
  if (minutes < 1) return '不到 1 分'
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  if (h === 0) return `${m} 分`
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}
