// ══════════════════════════════════════════════
// 昼夜表 · 自动换方案：盯着今天，哪一条到点没做上，就出下一版（A → B → C，规则见 day-plan.ts）
//   每分钟看一次；规则、勾选、记录变了（trigger）也看一次
//   换了以后：存下来、发一条系统通知、给 Fairy 留一条后台通知（它空闲时会来说一声，正忙就在下一轮带上）
//   只在主窗口跑一份
// ══════════════════════════════════════════════

import { useEffect, useRef } from 'react'
import type { ActivityPalette } from '../../types'
import { enqueueTaskNotice } from '../agent/message-queue'
import { notifyDayNightChanged } from './island-api'
import { appendVersion, planLabel, replan } from './day-plan'
import { fetchDayPlan, loadDay, saveDayPlan, sendPlanNotice } from './day-plan-api'

const TICK_MS = 60_000

export function useDayPlanAuto(palette: ActivityPalette, trigger: unknown): void {
  const paletteRef = useRef(palette)
  paletteRef.current = palette
  const runningRef = useRef(false)

  useEffect(() => {
    const run = async () => {
      if (runningRef.current) return
      runningRef.current = true
      try {
        const now = new Date()
        const day = await loadDay(now, paletteRef.current, now)
        if (day.plan.autoOff) return
        const next = replan(day.planned, day.plan, day.nowMinute)
        if (!next) return
        // 存之前再读一次：这一分钟里别处（Fairy、主人）已经出了新的一版就不抢
        const fresh = await fetchDayPlan(now)
        if (fresh.versions.length !== day.plan.versions.length || fresh.autoOff) return
        const plan = appendVersion(fresh, next.overrides, next.reason, 'auto', day.nowMinute)
        if (!plan) return
        await saveDayPlan(now, plan)
        const label = planLabel(plan.versions.length)
        sendPlanNotice(`今天换到 ${label} 方案`, next.reason)
        enqueueTaskNotice(
          'day-plan',
          `今天的安排自动换到了 ${label} 方案：${next.reason}。跟主人说一声换了什么；要是主人其实做了只是没勾，帮他勾上；主人不想这么排，用 AdjustDayPlan 重排或退回 A。`,
        )
        notifyDayNightChanged()
      } catch (err) {
        console.warn('[DayPlan] 自动换方案失败', err)
      } finally {
        runningRef.current = false
      }
    }
    void run()
    const timer = setInterval(() => { void run() }, TICK_MS)
    return () => clearInterval(timer)
  }, [trigger])
}
