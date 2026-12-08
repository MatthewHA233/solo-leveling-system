// ══════════════════════════════════════════════
// Fairy 的应用工具：看某一天各应用用了多久、属于哪类活动；给应用挂活动标签（应用分类）。
//   数据和协议志「应用」页是同一份（lib/app-tags-api.ts）。只有桌面端有：应用名是这台电脑的 exe。
// ══════════════════════════════════════════════

import type { ActivityPalette, ActivityTag } from '../../types'
import { durationText, fetchAppTags, fetchDayAppUsage, saveAppTags } from '../app-tags-api'
import { fetchActivityPalette } from '../local-api'
import type { ToolDefinition } from '../llm/types'

export interface AppTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const MAX_DAYS = 7
const APPS_PER_DAY = 25
const MIN_SECONDS = 60
const MAX_ITEMS = 40

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseDay(value: unknown): Date {
  const s = text(value)
  if (!s) return new Date()
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s)
  if (!m) throw new Error('date 要写成 YYYY-MM-DD')
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
}

function dayLabel(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 标签要写准：整条路径、叶子名或主人记过的说法，对上唯一一个才算 */
function findTag(palette: ActivityPalette, query: string): ActivityTag | string {
  const q = query.trim().toLowerCase().replace(/\s*[,，]\s*/g, ',')
  const hits = palette.tags.filter((t) =>
    t.fullPath.toLowerCase() === q || t.leafName.toLowerCase() === q || (t.aliases ?? []).some((a) => a.toLowerCase() === q))
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return `「${query}」对上了好几个：${hits.map((t) => t.fullPath).join(' / ')}，写整条路径`
  return `没有叫「${query}」的标签`
}

// ── GetAppUsageByDay ──

const getAppUsageByDay: AppTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetAppUsageByDay',
      description:
        '看某一天电脑上各个应用在前台用了多久，以及每个应用现在挂着哪些活动标签（应用分类）。' +
        '回顾一天、看时间花在哪、或者要给应用分类之前用它。days 大于 1 时从 date 往前连着看几天。' +
        '只要过去一小时的细节用 GetAppUsage。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '哪一天，YYYY-MM-DD；不填 = 今天' },
          days: { type: 'number', description: `连着看几天（含 date 这天，往前数），1 到 ${MAX_DAYS}，默认 1` },
        },
        required: [],
      },
    },
  },
  async execute(args) {
    const end = parseDay(args.date)
    const days = Math.min(MAX_DAYS, Math.max(1, Math.floor(typeof args.days === 'number' ? args.days : 1)))
    const [palette, links] = await Promise.all([fetchActivityPalette(), fetchAppTags()])
    const tagById = new Map(palette.tags.map((t) => [t.id, t]))
    const linkByApp = new Map(links.map((l) => [l.app.toLowerCase(), l]))
    const blocks: string[] = []
    for (let i = 0; i < days; i++) {
      const day = new Date(end.getFullYear(), end.getMonth(), end.getDate() - i)
      const usage = (await fetchDayAppUsage(day)).filter((u) => u.seconds >= MIN_SECONDS)
      if (usage.length === 0) {
        blocks.push(`${dayLabel(day)}：没有应用使用记录`)
        continue
      }
      const total = usage.reduce((n, u) => n + u.seconds, 0)
      const lines = usage.slice(0, APPS_PER_DAY).map((u) => {
        const link = linkByApp.get(u.app.toLowerCase())
        const tags = (link?.tagIds ?? []).map((id) => tagById.get(id)?.fullPath).filter(Boolean)
        const tagText = tags.length === 0 ? '未分类' : `${tags.join(' / ')}${link?.source === 'ai' ? '（你分的，主人还没确认）' : ''}`
        const top = u.titles[0] ? ` — 最久的窗口：${u.titles[0].title.slice(0, 60)}` : ''
        return `- ${u.app} ${durationText(u.seconds)} · ${tagText}${top}`
      })
      const more = usage.length > APPS_PER_DAY ? `\n（还有 ${usage.length - APPS_PER_DAY} 个用得更少的没列）` : ''
      blocks.push(`${dayLabel(day)}：前台合计 ${durationText(total)}\n${lines.join('\n')}${more}`)
    }
    return blocks.join('\n\n')
  },
}

// ── ClassifyApps ──

const classifyApps: AppTool = {
  definition: {
    type: 'function',
    function: {
      name: 'ClassifyApps',
      description:
        '给应用挂活动标签（应用分类）：一个应用可以挂好几个标签，例如浏览器既算「工作」也算「娱乐」。' +
        'app 用 GetAppUsageByDay 里的应用名原样填；tags 填已有的活动标签（整条路径或叶子名，用 GetActivityTags 能看到有哪些），整份替换，空数组 = 清掉分类。' +
        '你自己判断着分的不要带 confirmed，会标成「待确认」，分完把分法念给主人听；主人明确说过某个应用该怎么分，或者认可了你的分法，再带 confirmed=true。' +
        '拿不准一个应用是干什么的就先不分，问主人。不要新建标签。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: `要分类的应用，一次最多 ${MAX_ITEMS} 个`,
            items: {
              type: 'object',
              properties: {
                app: { type: 'string', description: '应用名（exe 名），照 GetAppUsageByDay 的写法' },
                tags: { type: 'array', items: { type: 'string' }, description: '活动标签，整条路径或叶子名' },
              },
              required: ['app', 'tags'],
            },
          },
          confirmed: { type: 'boolean', description: '主人定的或认可了的才传 true' },
        },
        required: ['items'],
      },
    },
  },
  async execute(args) {
    const raw = Array.isArray(args.items) ? args.items : []
    if (raw.length === 0) return '请给出要分类的应用（items）'
    if (raw.length > MAX_ITEMS) return `一次最多 ${MAX_ITEMS} 个应用`
    const source = args.confirmed === true ? 'user' : 'ai'
    const palette = await fetchActivityPalette()
    const done: string[] = []
    const failed: string[] = []
    for (const entry of raw) {
      const item = (entry ?? {}) as { app?: unknown; tags?: unknown }
      const app = text(item.app)
      if (!app) { failed.push('有一项没写应用名'); continue }
      const names = Array.isArray(item.tags) ? item.tags.map(text).filter(Boolean) : []
      const found = names.map((n) => findTag(palette, n))
      const problems = found.filter((f): f is string => typeof f === 'string')
      if (problems.length > 0) { failed.push(`${app}：${problems.join('；')}`); continue }
      const tags = found as ActivityTag[]
      try {
        await saveAppTags(app, tags.map((t) => t.id), source)
        done.push(`${app} → ${tags.length > 0 ? tags.map((t) => t.fullPath).join(' / ') : '清掉了分类'}`)
      } catch (e) {
        failed.push(`${app}：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const lines: string[] = []
    if (done.length > 0) {
      lines.push(`分好了 ${done.length} 个${source === 'ai' ? '（标成待确认，把分法念给主人听）' : ''}：`, ...done.map((d) => `- ${d}`))
    }
    if (failed.length > 0) lines.push(`没分成 ${failed.length} 个：`, ...failed.map((f) => `- ${f}`))
    return lines.join('\n')
  },
}

export const APP_TOOLS: readonly AppTool[] = [getAppUsageByDay, classifyApps]
