// ══════════════════════════════════════════════
// 昼夜表 · 今天的方案的取数（后端 src-tauri/src/day_plan.rs），和「这一条今天出不出现」的闸
//   闸 = 浮岛 / 日程属于某份协议时，协议不算数的日子（过了期限、不在循环里、协议被删了）这一条不出现。
//        协议读不到时不拦：宁可多显示，也不让一次读取失败把一天的安排清空
//   loadDay = 一口气取齐某一天的规则、勾选、记录、方案，算出叠了方案的落点（自动换方案、锁、Fairy 的工具都用它）
// ══════════════════════════════════════════════

import type { ActivityPalette } from '../../types'
import { API_BASE, fetchActivityBlocks } from '../local-api'
import { fetchProtocols } from '../protocol-api'
import { fetchCharter } from '../protocol-charter-api'
import { recurCountsOn } from '../protocol-brief'
import { fetchActivityBlocksRange, fetchIslandChecks, fetchIslands } from './island-api'
import { ESTIMATE_LOOKBACK_DAYS, addDays, computePlacements, toDateKey } from './island-model'
import type { Island } from './island-model'
import { SLIP_LOOKBACK_DAYS, applyDayPlan, normalizeDayPlan, slipStats } from './day-plan'
import type { DayPlan, PlannedPlacement, SlipStat } from './day-plan'

interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, init)
  } catch {
    throw new Error('连不上本地服务（应用后端没在运行？）')
  }
  if (!res.ok) throw new Error(`当天方案服务出错（${res.status}）`)
  const json = (await res.json()) as ApiResponse<T>
  if (!json.success) throw new Error(json.error ?? '当天方案服务出错')
  return json.data as T
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

export async function fetchDayPlan(date: Date): Promise<DayPlan> {
  const row = await call<{ doc: unknown }>(`/api/day-plan?date=${toDateKey(date)}`)
  return normalizeDayPlan(row.doc)
}

export async function saveDayPlan(date: Date, plan: DayPlan): Promise<DayPlan> {
  const row = await call<{ doc: unknown }>('/api/day-plan', jsonInit('PUT', { date: toDateKey(date), doc: plan }))
  return normalizeDayPlan(row.doc)
}

/** 这一天之前几天各条被挪 / 放下的次数（读不到就当都没有） */
export async function fetchSlipStats(day: Date): Promise<Map<string, SlipStat>> {
  try {
    const rows = await call<{ doc: unknown }[]>(`/api/day-plan/range?from=${toDateKey(addDays(day, -SLIP_LOOKBACK_DAYS))}&to=${toDateKey(addDays(day, -1))}`)
    return slipStats(rows.map((r) => normalizeDayPlan(r.doc)))
  } catch (err) {
    console.warn('[DayPlan] 读近几天的方案失败', err)
    return new Map()
  }
}

/** 发一条系统通知（失败不算事） */
export function sendPlanNotice(title: string, body: string): void {
  call<null>('/api/day-plan/notice', jsonInit('POST', { title, body })).catch((err) => console.warn('[DayPlan] 发通知失败', err))
}

// ── 这一条今天出不出现 ──

/** 属于某份协议的浮岛，这一天出不出现 */
export type IslandGate = (island: Island, day: Date) => boolean

export const OPEN_GATE: IslandGate = () => true

const dayKey = (d: Date) => toDateKey(d)

/** 取一次各协议的期限和循环，做成闸。没有哪条浮岛属于协议时不发请求 */
export async function fetchIslandGate(islands: readonly Island[]): Promise<IslandGate> {
  const wanted = new Set(islands.map((i) => i.rule.protocolId).filter((id): id is string => !!id))
  if (wanted.size === 0) return OPEN_GATE
  try {
    const alive = new Set((await fetchProtocols()).map((p) => p.id))
    const views = await Promise.allSettled([...wanted].filter((id) => alive.has(id)).map((id) => fetchCharter(id)))
    const byId = new Map(views.flatMap((r) => (r.status === 'fulfilled' ? [[r.value.protocolId, r.value] as const] : [])))
    return (island, day) => {
      const id = island.rule.protocolId
      if (!id) return true
      if (!alive.has(id)) return false
      const view = byId.get(id)
      // 章程没读到：不拦
      if (!view) return true
      if (view.endsOn && view.endsOn < dayKey(day)) return false
      return recurCountsOn(view.charter.recur, day, view.since)
    }
  } catch (err) {
    console.warn('[DayPlan] 读协议失败，属于协议的浮岛先照常显示', err)
    return OPEN_GATE
  }
}

// ── 取齐某一天 ──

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
    fetchDayPlan(day),
  ])
  const gate = await fetchIslandGate(islands)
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
