// ══════════════════════════════════════════════
// 昼夜表 · 今天的方案的取数，和「这一条今天出不出现」的闸（对应 desktop lib/islands/day-plan-api.ts，同名同签名）
//   方案只存在电脑上（表 day_plans，不进同步），手机经局域网读电脑的 /api/day-plan；闸照桌面端：
//   浮岛 / 日程属于某份协议时，协议不算数的日子这一条不出现，协议读不到时不拦。
//   和桌面端的差异：
//   · 电脑可能不在身边。use-islands 是两端逐字一致的那一份，它把读方案和读本地规则一起等，
//     所以这里每次最多等 READ_BUDGET_MS：读到了用电脑的，没读到先用上次读到的（没有就当 A），
//     晚到的结果存下来再发一次昼夜表变了的事件，让落点重算一次；刚连不上过的一分钟里直接不问
//   · 不自动换方案（那是电脑上 use-day-plan-auto 的事），也不发系统通知
//   · loadDay 给 Fairy 的 GetDayPlan / AdjustDayPlan 用：方案一定要读到电脑上现在的那份（不限时、不用缓存），
//     连不上照常抛 DesktopUnreachableError，免得拿旧的一版去改、再盖回电脑；规则、记录、勾选读手机本地（都在同步里）
//   · saveDayPlan 写回电脑（退回 A / 恢复自动 / Fairy 重排），连不上照常抛错
// ══════════════════════════════════════════════

import type { ActivityPalette } from '../../types'
import { fetchBlocks as fetchActivityBlocks } from '../api'
import { desktopRequest, DesktopApiError, DesktopUnreachableError } from '../desktop-api'
import { fetchProtocols } from '../protocol/protocol-api'
import { fetchCharter } from '../protocol/protocol-charter-api'
import { recurCountsOn } from '../protocol/protocol-brief'
import { fetchActivityBlocksRange, fetchIslandChecks, fetchIslands, notifyDayNightChanged } from './island-api'
import { ESTIMATE_LOOKBACK_DAYS, addDays, computePlacements, toDateKey } from './island-model'
import type { Island } from './island-model'
import { SLIP_LOOKBACK_DAYS, applyDayPlan, normalizeDayPlan, slipStats } from './day-plan'
import type { DayPlan, PlannedPlacement, SlipStat } from './day-plan'

/** 一次读取最多等多久（毫秒） */
const READ_BUDGET_MS = 1_200
/** 连不上以后这么久里不再问（毫秒） */
const OFFLINE_HOLD_MS = 60_000

let offlineUntil = 0

async function call<T>(method: 'GET' | 'PUT', path: string, body?: unknown): Promise<T> {
  try {
    const json = await desktopRequest<T>(method, path, body)
    if (!json.success) throw new DesktopApiError(json.error || '当天方案服务出错')
    offlineUntil = 0
    return json.data as T
  } catch (err) {
    if (err instanceof DesktopUnreachableError) offlineUntil = Date.now() + OFFLINE_HOLD_MS
    throw err
  }
}

type Settled<T> = { done: true; value: T } | { done: false }

/** 在时限里等到就返回；等不到返回 done:false，请求照样跑完（结果交给 late） */
async function withinBudget<T>(job: Promise<T>, late: (value: T) => void): Promise<Settled<T>> {
  let timedOut = false
  const result = await Promise.race([
    job.then((value): Settled<T> => ({ done: true, value })),
    new Promise<Settled<T>>((resolve) => setTimeout(() => { timedOut = true; resolve({ done: false }) }, READ_BUDGET_MS)),
  ])
  if (!result.done) job.then((value) => { if (timedOut) late(value) }).catch(() => {})
  return result
}

const planCache = new Map<string, DayPlan>()
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** 读电脑上现在的那份，不限时 */
async function fetchDayPlanFresh(date: Date): Promise<DayPlan> {
  const key = toDateKey(date)
  const row = await call<{ doc: unknown }>('GET', `/api/day-plan?date=${key}`)
  const plan = normalizeDayPlan(row.doc)
  planCache.set(key, plan)
  return plan
}

export async function fetchDayPlan(date: Date): Promise<DayPlan> {
  const cached = planCache.get(toDateKey(date))
  if (Date.now() < offlineUntil) {
    if (cached) return cached
    throw new Error('电脑连不上')
  }
  const job = fetchDayPlanFresh(date)
  try {
    const got = await withinBudget(job, (plan) => { if (!sameJson(plan, cached)) notifyDayNightChanged() })
    if (got.done) return got.value
  } catch (err) {
    // 很快就回了连不上 / 出错：和没等到一样，先用上次读到的
    if (!cached) throw err
    return cached
  }
  if (cached) return cached
  throw new Error('电脑没及时回')
}

export async function saveDayPlan(date: Date, plan: DayPlan): Promise<DayPlan> {
  const row = await call<{ doc: unknown }>('PUT', '/api/day-plan', { date: toDateKey(date), doc: plan })
  const saved = normalizeDayPlan(row.doc)
  planCache.set(toDateKey(date), saved)
  return saved
}

const slipCache = new Map<string, Map<string, SlipStat>>()

/** 这一天之前几天各条被挪 / 放下的次数（读不到就当都没有） */
export async function fetchSlipStats(day: Date): Promise<Map<string, SlipStat>> {
  const key = toDateKey(day)
  const cached = slipCache.get(key) ?? new Map<string, SlipStat>()
  if (Date.now() < offlineUntil) return cached
  const job = call<{ doc: unknown }[]>('GET', `/api/day-plan/range?from=${toDateKey(addDays(day, -SLIP_LOOKBACK_DAYS))}&to=${toDateKey(addDays(day, -1))}`)
    .then((rows) => {
      const stats = slipStats(rows.map((r) => normalizeDayPlan(r.doc)))
      slipCache.set(key, stats)
      return stats
    })
  try {
    const got = await withinBudget(job, (stats) => { if (!sameJson([...stats], [...cached])) notifyDayNightChanged() })
    return got.done ? got.value : cached
  } catch (err) {
    console.warn('[DayPlan] 读近几天的方案失败', err)
    return cached
  }
}

// ── 这一条今天出不出现 ──

/** 属于某份协议的浮岛，这一天出不出现 */
export type IslandGate = (island: Island, day: Date) => boolean

export const OPEN_GATE: IslandGate = () => true

const dayKey = (d: Date) => toDateKey(d)

/** 上一次做成的闸和它依据的数据（晚到的结果没变就不再叫昼夜表重算，免得电脑一直慢时来回重算） */
let lastGate: { gate: IslandGate; signature: string } | null = null

/** 读各协议的期限和循环做成闸（不限时）；changed = 和上一次做成的不一样 */
async function buildGate(wanted: ReadonlySet<string>): Promise<{ gate: IslandGate; changed: boolean }> {
  const alive = new Set((await fetchProtocols()).map((p) => p.id))
  const views = await Promise.allSettled([...wanted].filter((id) => alive.has(id)).map((id) => fetchCharter(id)))
  const byId = new Map(views.flatMap((r) => (r.status === 'fulfilled' ? [[r.value.protocolId, r.value] as const] : [])))
  const gate: IslandGate = (island, day) => {
    const id = island.rule.protocolId
    if (!id) return true
    if (!alive.has(id)) return false
    const view = byId.get(id)
    // 章程没读到：不拦
    if (!view) return true
    if (view.endsOn && view.endsOn < dayKey(day)) return false
    return recurCountsOn(view.charter.recur, day, view.since)
  }
  const signature = JSON.stringify([[...alive].sort(), [...byId.values()].map((v) => [v.protocolId, v.endsOn, v.since, v.charter.recur])])
  const changed = signature !== lastGate?.signature
  lastGate = { gate, signature }
  return { gate, changed }
}

const wantedProtocols = (islands: readonly Island[]) =>
  new Set(islands.map((i) => i.rule.protocolId).filter((id): id is string => !!id))

/** 取一次各协议的期限和循环，做成闸。没有哪条浮岛属于协议时不发请求；电脑连不上、没及时回时用上一次的，没有就不拦 */
export async function fetchIslandGate(islands: readonly Island[]): Promise<IslandGate> {
  const wanted = wantedProtocols(islands)
  if (wanted.size === 0) return OPEN_GATE
  const fallback = lastGate?.gate ?? OPEN_GATE
  if (Date.now() < offlineUntil) return fallback
  try {
    const got = await withinBudget(buildGate(wanted), ({ changed }) => { if (changed) notifyDayNightChanged() })
    return got.done ? got.value.gate : fallback
  } catch (err) {
    if (err instanceof DesktopUnreachableError) offlineUntil = Date.now() + OFFLINE_HOLD_MS
    console.warn('[DayPlan] 读协议失败，属于协议的浮岛先照常显示', err)
    return fallback
  }
}

// ── 取齐某一天（Fairy 的工具用） ──

export interface LoadedDay {
  /** 全部规则（没过闸的也在） */
  readonly islands: readonly Island[]
  readonly plan: DayPlan
  /** 叠了现在这一版方案的落点 */
  readonly planned: readonly PlannedPlacement[]
  readonly dayOffset: -1 | 0 | 1
  readonly nowMinute: number
}

export async function loadDay(date: Date, palette: ActivityPalette, now: Date = new Date()): Promise<LoadedDay> {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate())
  const [islands, blocks, history, checks, plan] = await Promise.all([
    fetchIslands(),
    fetchActivityBlocks(day),
    fetchActivityBlocksRange(addDays(day, -ESTIMATE_LOOKBACK_DAYS), addDays(day, -1)),
    fetchIslandChecks(day),
    fetchDayPlanFresh(day),
  ])
  // 闸照桌面端：协议读不到不拦
  const wanted = wantedProtocols(islands)
  const gate = wanted.size === 0 ? OPEN_GATE : await buildGate(wanted).then((g) => g.gate, () => lastGate?.gate ?? OPEN_GATE)
  const dateKey = toDateKey(day)
  const todayKey = toDateKey(now)
  const dayOffset = dateKey < todayKey ? -1 : dateKey > todayKey ? 1 : 0
  const nowMinute = now.getHours() * 60 + now.getMinutes()
  const base = computePlacements({
    islands: islands.filter((i) => gate(i, day)),
    palette,
    blocks,
    historyByDate: history,
    checks,
    dayOffset,
    nowMinute,
  })
  return { islands, plan, planned: applyDayPlan(base, plan, dayOffset, nowMinute), dayOffset, nowMinute }
}
