// ══════════════════════════════════════════════
// 昼夜表 · 浮岛与日程：取规则、当天勾选、近几天记录、当天的方案，算出当天各条的落点
//   规则 / 勾选 / 方案变了调 reload；实际记录变了（activityBlocks 是参数）落点自动重算
//   落点 = 规则排出来的（A）叠上这一天现在的方案（day-plan.ts）；属于协议的那几条，协议不算数的日子不出
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ActivityBlock, ActivityPalette } from '../../types'
import { fetchActivityBlocksRange, fetchIslandChecks, fetchIslands } from './island-api'
import { ESTIMATE_LOOKBACK_DAYS, addDays, computePlacements, toDateKey } from './island-model'
import type { Island } from './island-model'
import { EMPTY_DAY_PLAN, applyDayPlan } from './day-plan'
import type { DayPlan, PlannedPlacement, SlipStat } from './day-plan'
import { OPEN_GATE, fetchDayPlan, fetchIslandGate, fetchSlipStats } from './day-plan-api'
import type { IslandGate } from './day-plan-api'

/** 「此刻」多久更新一次：只影响进行中 / 已错过的判断，不用太勤 */
const NOW_TICK_MS = 60_000

interface State {
  readonly islands: readonly Island[]
  readonly checks: ReadonlyMap<string, ReadonlySet<string>>
  readonly history: ReadonlyMap<string, readonly ActivityBlock[]>
  readonly plan: DayPlan
  readonly gate: IslandGate
  readonly slips: ReadonlyMap<string, SlipStat>
  /** 上面几样是给哪一天取的 */
  readonly dateKey: string
}

const EMPTY: State = { islands: [], checks: new Map(), history: new Map(), plan: EMPTY_DAY_PLAN, gate: OPEN_GATE, slips: new Map(), dateKey: '' }

export interface UseIslands {
  readonly islands: readonly Island[]
  readonly placements: readonly PlannedPlacement[]
  /** 这一天的方案（A → B → C） */
  readonly plan: DayPlan
  /** 各条近几天被挪 / 放下了几天（浮岛 id → 次数） */
  readonly slips: ReadonlyMap<string, SlipStat>
  readonly error: string | null
  readonly reload: () => void
}

function nowMinuteOf(date: Date): number {
  return date.getHours() * 60 + date.getMinutes()
}

export function useIslands(selectedDate: Date, activityBlocks: readonly ActivityBlock[], palette: ActivityPalette): UseIslands {
  const [state, setState] = useState<State>(EMPTY)
  const [error, setError] = useState<string | null>(null)
  const [version, setVersion] = useState(0)
  const [now, setNow] = useState(() => new Date())
  const dateKey = toDateKey(selectedDate)

  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), NOW_TICK_MS)
    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    let cancelled = false
    const day = new Date(selectedDate.getFullYear(), selectedDate.getMonth(), selectedDate.getDate())
    Promise.all([
      fetchIslands(),
      fetchIslandChecks(day),
      fetchActivityBlocksRange(addDays(day, -ESTIMATE_LOOKBACK_DAYS), addDays(day, -1)),
      // 方案读不到不挡着落点：当它是 A
      fetchDayPlan(day).catch(() => EMPTY_DAY_PLAN),
      fetchSlipStats(day),
    ])
      .then(async ([islands, checks, history, plan, slips]) => {
        const gate = await fetchIslandGate(islands)
        if (cancelled) return
        setState({ islands, checks, history, plan, gate, slips, dateKey: toDateKey(day) })
        setError(null)
      })
      .catch((err) => {
        if (cancelled) return
        setError(err instanceof Error ? err.message : '读取浮岛失败')
      })
    return () => { cancelled = true }
    // selectedDate 每次渲染可能是新对象，用 dateKey 判断是不是换了一天
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateKey, version])

  const placements = useMemo(() => {
    // 换了日期、新数据还没到：先不画，免得把前一天的勾选套到这一天
    if (state.dateKey !== dateKey) return []
    const todayKey = toDateKey(now)
    const dayOffset = dateKey < todayKey ? -1 : dateKey > todayKey ? 1 : 0
    const base = computePlacements({
      islands: state.islands.filter((island) => state.gate(island, selectedDate)),
      palette,
      blocks: activityBlocks,
      historyByDate: state.history,
      checks: state.checks,
      dayOffset,
      nowMinute: nowMinuteOf(now),
    })
    return applyDayPlan(base, state.plan, dayOffset, nowMinuteOf(now))
    // selectedDate 换了天 dateKey 会变
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, dateKey, activityBlocks, palette, now])

  const reload = useCallback(() => setVersion((v) => v + 1), [])

  return { islands: state.islands, placements, plan: state.dateKey === dateKey ? state.plan : EMPTY_DAY_PLAN, slips: state.slips, error, reload }
}
