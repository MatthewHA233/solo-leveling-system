// 监督规则此刻在不在它的时段里、下一次什么时候开始（协议页「现在」那一条用）。
//   和后端 watch_schedule.rs 的 active_window / day_counts 同一个算法：
//   几种循环是「或」，一样都没选 = 每天；「每隔几天」从规则建出来那天数起；
//   跨半夜的时段，后半夜算前一天的那一段。
//   真正执不执行还要看调用它的协议今天算不算数（protocol-brief.ts charterInForce），那一层由调用方管。

import type { RuleRecur, WatchRule } from './watch-rules-api'

const DAY_MS = 24 * 60 * 60 * 1000
/** 往后找下一次开始最多看几天 */
const LOOKAHEAD_DAYS = 62

type RuleTime = Pick<WatchRule, 'startMin' | 'endMin' | 'recur' | 'createdAt'>

export type RuleNow =
  | { readonly active: true; readonly until: Date }
  | { readonly active: false; readonly next: Date | null }

const startOfDay = (d: Date): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate())
const addDays = (d: Date, n: number): Date => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)
const atMinute = (day: Date, minute: number): Date =>
  new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minute / 60), minute % 60)

function dayCounts(recur: RuleRecur, day: Date, anchor: Date): boolean {
  if (recur.weekdays.length === 0 && recur.everyDays === null && recur.monthDays.length === 0) return true
  const weekday = day.getDay() === 0 ? 7 : day.getDay()
  if (recur.weekdays.includes(weekday)) return true
  if (recur.monthDays.includes(day.getDate())) return true
  if (recur.everyDays !== null && recur.everyDays > 0) {
    const gap = Math.round((startOfDay(day).getTime() - startOfDay(anchor).getTime()) / DAY_MS)
    return ((gap % recur.everyDays) + recur.everyDays) % recur.everyDays === 0
  }
  return false
}

/** 某一天那一段从几点到几点 */
function windowOf(rule: RuleTime, day: Date): readonly [Date, Date] {
  if (rule.startMin === 0 && rule.endMin === 0) return [startOfDay(day), addDays(day, 1)]
  const start = atMinute(day, rule.startMin)
  const endDay = rule.endMin > rule.startMin ? day : addDays(day, 1)
  return [start, atMinute(endDay, rule.endMin)]
}

export function ruleNow(rule: RuleTime, now: Date): RuleNow {
  const anchor = rule.createdAt ? new Date(rule.createdAt.replace(' ', 'T')) : now
  // 昨天那一段（跨半夜的）和今天那一段，哪个把此刻包在里面
  for (const offset of [-1, 0]) {
    const day = addDays(now, offset)
    if (!dayCounts(rule.recur, day, anchor)) continue
    const [start, end] = windowOf(rule, day)
    if (now >= start && now < end) return { active: true, until: end }
  }
  for (let offset = 0; offset <= LOOKAHEAD_DAYS; offset += 1) {
    const day = addDays(now, offset)
    if (!dayCounts(rule.recur, day, anchor)) continue
    const [start] = windowOf(rule, day)
    if (start > now) return { active: false, next: start }
  }
  return { active: false, next: null }
}

const clock = (d: Date): string => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`

/** 「今天 22:00」「明天 06:00」「12 月 12 日 22:00」 */
export function whenText(at: Date, now: Date): string {
  const days = Math.round((startOfDay(at).getTime() - startOfDay(now).getTime()) / DAY_MS)
  if (days === 0) return `今天 ${clock(at)}`
  if (days === 1) return `明天 ${clock(at)}`
  return `${at.getMonth() + 1} 月 ${at.getDate()} 日 ${clock(at)}`
}

/** 一句话：「正在管，到明天 06:00」「今天 22:00 开始管」 */
export function ruleNowText(rule: RuleTime, now: Date): string {
  const s = ruleNow(rule, now)
  if (s.active) return `正在管，到${whenText(s.until, now)}`
  return s.next ? `${whenText(s.next, now)}开始管` : '最近两个月都不在它的日子里'
}
