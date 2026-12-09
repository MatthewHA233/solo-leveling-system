// ══════════════════════════════════════════════
// Fairy 的当天方案工具：看今天的安排走到哪一版（A → B → C）、各条现在排在几点；替主人重排今天。
//   desktop src/lib/agent/agent-tools-dayplan.ts 的手机端，导入之外逐字一致，改工具要两端一起改。
//   方案只存在电脑上，经局域网读写（lib/islands/day-plan-api.ts 的 loadDay / saveDayPlan，一定读电脑上现在那份）；
//   规则、记录、勾选读手机本地。连不上电脑时由 tools/index.ts 给的 desktop 声明说明白（读不到 / 没改成）。
//   带锁的浮岛 / 日程 Fairy 不能动：挪走、压短、放下都等于把锁松开，要改让主人自己去改规则。
// ══════════════════════════════════════════════

import { fetchPalette as fetchActivityPalette } from '../../api'
import type { ToolDefinition } from '../../llm/types'
import { notifyDayNightChanged } from '../../islands/island-api'
import { BLOCK_MINUTES, DAY_MINUTES, describePlacementTime, minuteToHHmm, parseHHmm, toDateKey } from '../../islands/island-model'
import { appendVersion, currentVersion, describeDayPlan, describeSlip, planLabel, revertToA } from '../../islands/day-plan'
import type { DayOverride, DayPlan, PlannedPlacement, SlipStat } from '../../islands/day-plan'
import { fetchSlipStats, loadDay, saveDayPlan } from '../../islands/day-plan-api'

export interface DayPlanTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const MAX_CHANGES = 20

const STATUS_TEXT = { done: '做完了', active: '正在进行', upcoming: '还没到', missed: '过了没做' } as const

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

function placementLine(p: PlannedPlacement, slips?: ReadonlyMap<string, SlipStat>): string {
  const { rule } = p.island
  const notes = [
    p.dropped ? '今天放下了' : STATUS_TEXT[p.status],
    p.movedFrom != null ? `原定 ${minuteToHHmm(p.movedFrom)}` : '',
    p.shrunkFrom != null ? `原来 ${p.shrunkFrom} 分钟` : '',
    p.basis === 'estimated' ? '位置是估的' : '',
    rule.lock ? '带锁，不能挪' : '',
    rule.fallback?.keep ? '保底' : '',
    rule.fallback?.minDurationMin != null ? `最短 ${rule.fallback.minDurationMin} 分钟` : '',
    describeSlip(slips?.get(p.island.id)),
  ].filter(Boolean)
  return `- ${rule.name}（id ${p.island.id}）：${describePlacementTime(p)}，${notes.join('，')}`
}

function planText(dateKey: string, plan: DayPlan, planned: readonly PlannedPlacement[], slips?: ReadonlyMap<string, SlipStat>): string {
  const lines = [`${dateKey} 的安排，现在是${describeDayPlan(plan)}`]
  if (plan.versions.length > 1) {
    lines.push('前面几版：', ...plan.versions.slice(0, -1).map((v) => `  ${planLabel(v.seq)}（${minuteToHHmm(v.atMinute)}）：${v.reason || '没写原因'}`))
  }
  if (planned.length === 0) lines.push('这一天没有浮岛或日程')
  else lines.push('各条现在的位置：', ...planned.map((p) => placementLine(p, slips)))
  return lines.join('\n')
}

function findPlacement(planned: readonly PlannedPlacement[], ref: string): PlannedPlacement {
  const exact = planned.find((p) => p.island.id === ref) ?? planned.find((p) => p.island.rule.name === ref)
  if (exact) return exact
  const partial = planned.filter((p) => p.island.rule.name.includes(ref))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) throw new Error(`「${ref}」对上了好几条：${partial.map((p) => p.island.rule.name).join(' / ')}，写准名字或用 id`)
  throw new Error(`这一天没有叫「${ref}」的浮岛或日程（先用 GetDayPlan 看有哪些）`)
}

// ── GetDayPlan ──

const getDayPlan: DayPlanTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetDayPlan',
      description:
        '看某一天的安排走到哪一版：A 是照规则排的；哪一条到点没做上，电脑会自动换到 B（往后挪）、再换到 C（只留保底的）。' +
        '返回现在这一版各条浮岛 / 日程排在几点、哪些被挪过、哪些今天放下了，以及每一版为什么换。' +
        '当天换过方案以后，各条的时间以这里为准（GetIslands 给的是照规则排的原样）。' +
        '哪一条写着「近 7 天有几天往后挪了 / 放下了，原定的时间可能不合适」，可以找个合适的时候跟主人提一句：要不要把这条规则本身改一改（主人点头了用 SaveIsland 改）。',
      parameters: {
        type: 'object',
        properties: { date: { type: 'string', description: '日期 YYYY-MM-DD，不传 = 今天' } },
      },
    },
  },
  async execute(args) {
    const date = parseDay(args.date)
    const [day, slips] = await Promise.all([loadDay(date, await fetchActivityPalette()), fetchSlipStats(date)])
    return planText(toDateKey(date), day.plan, day.planned, slips)
  },
}

// ── AdjustDayPlan ──

function changeToOverride(p: PlannedPlacement, change: Record<string, unknown>, nowMinute: number, isToday: boolean): DayOverride | null {
  const name = `「${p.island.rule.name}」`
  if (p.island.rule.lock) throw new Error(`${name}带着锁，不能替主人挪走、压短或放下；要改让主人自己去改这条规则`)
  if (change.restore === true) return null
  if (p.status === 'done') throw new Error(`${name}今天已经做完了，不用再排`)
  if (change.drop === true) return { start: null, durationMin: null, dropped: true }
  const start = change.start_time == null || change.start_time === '' ? null : parseHHmm(change.start_time)
  if (change.start_time != null && change.start_time !== '' && start == null) throw new Error(`${name}的 start_time 要写成 HH:mm`)
  const rawDuration = change.duration_minutes == null || change.duration_minutes === '' ? null : Number(change.duration_minutes)
  if (rawDuration != null && (!Number.isFinite(rawDuration) || rawDuration < BLOCK_MINUTES || rawDuration > DAY_MINUTES)) throw new Error(`${name}的 duration_minutes 要在 ${BLOCK_MINUTES} 到 ${DAY_MINUTES} 之间`)
  if (start == null && rawDuration == null) throw new Error(`${name}要给 start_time、duration_minutes、drop 或 restore 其中一样`)
  if (start != null && start >= DAY_MINUTES) throw new Error(`${name}排到当天之外了`)
  if (start != null && isToday && start + BLOCK_MINUTES <= nowMinute) throw new Error(`${name}不能挪到已经过去的时刻（现在 ${minuteToHHmm(nowMinute)}）`)
  const min = p.island.rule.fallback?.minDurationMin
  if (rawDuration != null && min != null && rawDuration < min) throw new Error(`${name}主人定了最短 ${min} 分钟，不能压得更短`)
  return { start, durationMin: rawDuration, dropped: false }
}

const adjustDayPlan: DayPlanTool = {
  definition: {
    type: 'function',
    function: {
      name: 'AdjustDayPlan',
      description:
        '替主人重排某一天的浮岛 / 日程，出新的一版方案（只改这一天，不动规则本身）。' +
        '主人说「今天起晚了，往后排一下」「下午有事，把 XX 挪到晚上」「今天不跑步了」时用；主人不满意自动换的方案时也用它重排，或 back_to_a 退回照规则排的原样。' +
        '先用 GetDayPlan 看现状。带锁的那几条你不能动。每次都要写 reason：一句话说为什么这样排，主人在面板上看得到。',
      parameters: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日期 YYYY-MM-DD，不传 = 今天。过去的日子不能改' },
          changes: {
            type: 'array',
            description: '要改的几条；没列的保持现在这一版的样子',
            items: {
              type: 'object',
              properties: {
                island: { type: 'string', description: '浮岛 / 日程的 id 或名字' },
                start_time: { type: 'string', description: '挪到几点开始，HH:mm' },
                duration_minutes: { type: 'number', description: '这一天压到多久（分钟）' },
                drop: { type: 'boolean', description: 'true = 今天放下不做' },
                restore: { type: 'boolean', description: 'true = 去掉这一条今天的改动，回到照规则排的位置' },
              },
              required: ['island'],
            },
          },
          reason: { type: 'string', description: '为什么这样排（给 changes 时必填）' },
          back_to_a: { type: 'boolean', description: 'true = 清掉这一天换过的各版，回到照规则排的原样，并且今天不再自动换' },
          auto: { type: 'boolean', description: '这一天还要不要自动换方案：true = 恢复自动，false = 今天不自动换' },
        },
      },
    },
  },
  async execute(args) {
    const date = parseDay(args.date)
    const now = new Date()
    const day = await loadDay(date, await fetchActivityPalette(), now)
    if (day.dayOffset < 0) throw new Error('过去的日子不能再排')
    const dateKey = toDateKey(date)
    let plan = day.plan

    if (args.back_to_a === true) {
      // 带锁的那几条被挪过的留在挪过的位置：退回去等于把锁解开
      plan = { ...revertToA(plan, day.planned, day.nowMinute), autoOff: args.auto !== true }
    } else if (typeof args.auto === 'boolean') {
      plan = { ...plan, autoOff: !args.auto }
    }

    const changes = Array.isArray(args.changes) ? args.changes.slice(0, MAX_CHANGES) : []
    if (changes.length > 0) {
      if (args.back_to_a === true) throw new Error('back_to_a 和 changes 不要一起给：先退回，再另出一版')
      const reason = text(args.reason)
      if (!reason) throw new Error('要写 reason：一句话说为什么这样排')
      const overrides: Record<string, DayOverride> = { ...(currentVersion(plan)?.overrides ?? {}) }
      for (const raw of changes) {
        const change = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
        const p = findPlacement(day.planned, text(change.island))
        const override = changeToOverride(p, change, day.nowMinute, day.dayOffset === 0)
        if (override) overrides[p.island.id] = override
        else delete overrides[p.island.id]
      }
      const next = appendVersion(plan, overrides, reason, 'fairy', day.dayOffset === 0 ? day.nowMinute : 0)
      if (!next) throw new Error('这一天已经换过太多版了，先 back_to_a 退回再排')
      plan = next
    } else if (args.back_to_a !== true && typeof args.auto !== 'boolean') {
      throw new Error('要给 changes、back_to_a 或 auto 其中一样')
    }

    await saveDayPlan(date, plan)
    notifyDayNightChanged()
    const after = await loadDay(date, await fetchActivityPalette(), now)
    return `已保存。\n${planText(dateKey, after.plan, after.planned)}`
  },
}

export const DAY_PLAN_TOOLS: readonly DayPlanTool[] = [getDayPlan, adjustDayPlan]
