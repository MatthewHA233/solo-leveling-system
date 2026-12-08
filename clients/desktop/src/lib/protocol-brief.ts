// ══════════════════════════════════════════════
// 协议志 · 今天生效的协议，写成给 Fairy 每轮背景用的一小份
//   生效 = 写了条文 + 期限没过 + 今天在循环里。设计见 docs/协议志梳理/05：
//   没有图标（靠自己）的条文不检查，由 Fairy 聊天时顺口带一句，哪一轮带是随机的。
// ══════════════════════════════════════════════

import { fetchProtocols } from './protocol-api'
import { fetchCharter, type CharterRecur, type CharterView, type ClauseTool } from './protocol-charter-api'
import { fetchRules } from './watch-rules-api'
import type { ProtocolBriefRecord } from './ai/prompt-templates'

const DAY_MS = 24 * 60 * 60 * 1000
/** 两次顺口提醒至少隔多久 */
const NUDGE_GAP_MS = 30 * 60 * 1000
/** 隔够了以后，每一轮有多大可能带一句 */
const NUDGE_CHANCE = 0.35

const localDay = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

const dayStart = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()

/** 今天在不在循环里。几种循环是「或」；一样都没设 = 每天；一周几次的当天商量，算在 */
export function recurCountsOn(recur: CharterRecur, day: Date, since: string | null): boolean {
  const none = !recur.daily && recur.weekdays.length === 0 && recur.everyDays === null
    && recur.monthDays.length === 0 && recur.perWeek === null
  if (none || recur.daily || recur.perWeek !== null) return true
  const weekday = day.getDay() === 0 ? 7 : day.getDay()
  if (recur.weekdays.includes(weekday)) return true
  if (recur.monthDays.includes(day.getDate())) return true
  if (recur.everyDays !== null && recur.everyDays > 0) {
    const anchor = since ? new Date(since) : day
    const gap = Math.round((dayStart(day) - dayStart(anchor)) / DAY_MS)
    if (gap >= 0 && gap % recur.everyDays === 0) return true
  }
  return false
}

/** 这份章程今天生不生效 */
export function charterInForce(view: CharterView, now: Date): boolean {
  if (view.charter.clauses.length === 0) return false
  if (view.endsOn && view.endsOn < localDay(now)) return false
  return recurCountsOn(view.charter.recur, now, view.since)
}

let lastNudgeAt = 0

/** 这一轮要不要顺口提一条「靠自己」的条文；要就从里面随机挑一条 */
function pickNudge(briefs: readonly ProtocolBriefRecord[], now: number): string | null {
  if (now - lastNudgeAt < NUDGE_GAP_MS || Math.random() >= NUDGE_CHANCE) return null
  const pool = briefs.flatMap((b) => b.clauses.filter((c) => c.tool === 'none').map((c) => c.text))
  if (pool.length === 0) return null
  lastNudgeAt = now
  return pool[Math.floor(Math.random() * pool.length)]
}

export interface ProtocolBriefing {
  readonly protocols: ProtocolBriefRecord[]
  /** 这一轮顺口提的那条条文；不提是 null */
  readonly nudge: string | null
}

/** 今天生效的协议。读不到就当没有，不挡着聊天 */
export async function fetchProtocolBriefing(now: Date = new Date()): Promise<ProtocolBriefing> {
  const [protocols, rules] = await Promise.all([fetchProtocols(), fetchRules().catch(() => [])])
  const ruleNames = new Map(rules.map((r) => [r.id, r.name]))
  const views = await Promise.allSettled(protocols.map((p) => fetchCharter(p.id)))
  const briefs: ProtocolBriefRecord[] = []
  views.forEach((res, i) => {
    if (res.status !== 'fulfilled' || !charterInForce(res.value, now)) return
    const view = res.value
    briefs.push({
      name: protocols[i].name,
      visions: view.charter.sources.filter((s) => s.role === 'vision').map((s) => s.text).filter(Boolean),
      clauses: view.charter.clauses.map((c) => ({
        text: c.text,
        tool: c.tool as ClauseTool,
        rules: c.ruleIds.map((id) => ruleNames.get(id)).filter((n): n is string => !!n),
      })),
      endsOn: view.endsOn,
      inTrial: view.open,
    })
  })
  return { protocols: briefs, nudge: pickNudge(briefs, now.getTime()) }
}
