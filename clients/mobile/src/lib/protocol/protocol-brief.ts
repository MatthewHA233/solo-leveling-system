// ══════════════════════════════════════════════
// 协议志 · 协议今天生不生效（对应 desktop lib/protocol-brief.ts 的 recurCountsOn / charterInForce，算法一致）
//   生效 = 写了条文 + 期限没过 + 今天在循环里。设计见 docs/协议志梳理/05。
//   差异：since 是「YYYY-MM-DD HH:MM:SS」，Hermes 不认中间的空格，先换成 T 再解析。
//   Fairy 每轮背景（lib/agent/chat-prompt.ts）、协议页「现在」那一条、手机执行（原生 watch/WatchPlan.kt 是同一个算法的 Kotlin 版）共用。
// ══════════════════════════════════════════════

import type { CharterRecur, CharterView } from './protocol-charter-api'

const DAY_MS = 24 * 60 * 60 * 1000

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
    const anchor = since ? new Date(since.replace(' ', 'T')) : day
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
