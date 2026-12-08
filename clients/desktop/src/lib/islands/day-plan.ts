// ══════════════════════════════════════════════
// 昼夜表 · 今天的方案（A → B → C）：规则排出来的一天是 A；哪一条到点没做上，就出下一版，把它往后安排
//   （主人：「自适应的迭代版本，根据当下行进到planb，planc」。下面的规则是我定的，设计见 docs/协议志梳理/07）
//   纯函数，不碰网络和界面。一天的方案存成一份 JSON（后端 src-tauri/src/day_plan.rs 只管存取）
//
//   一版 = 这一天各条的改动（挪到几点、压到多久、今天放下），每一版都带齐，不用叠着前几版看
//   没做上 = 位置是确定的（锚已经记了 / 钉在钟点 / 上一版安排的）、过了结束时刻 MISS_GRACE_MIN 分钟还没勾完
//     · 位置只是估出来的不算：那件事可能只是还没记
//     · 带「做完才解开」的锁的不挪：挪走等于把锁松开，它就停在原地等做完
//   B：没做上的按原来的先后往后放，找此刻之后第一段放得下的空；放不下整段、但放得下「最短」的，压短了放
//      哪儿都放不下：今天放下
//   C：没做上的里面，不是保底的今天放下；保底的压到「最短」再往后放
//   自动只走到 C。之后还没做上就停在那儿，不再换；Fairy 和主人可以再出新的一版
//   退回 A = 清掉这一天的各版，并且今天不再自动换（autoOff）
// ══════════════════════════════════════════════

import { BLOCK_MINUTES, DAY_MINUTES, minuteToHHmm } from './island-model'
import type { IslandPlacement, PlacementStatus } from './island-model'

/** 过了结束时刻这么久还没勾完，才算没做上（刚做完还没来得及勾的不算） */
export const MISS_GRACE_MIN = 10
/** 自动最多走到第几版（0 = A，1 = B，2 = C） */
export const AUTO_MAX_SEQ = 2
/** 一天最多留几版（Fairy 和主人出的也算） */
export const MAX_VERSIONS = 8

const REASON_MAX_CHARS = 400
const ID_MAX_CHARS = 80
const MAX_OVERRIDES = 60

export type PlanAuthor = 'auto' | 'fairy' | 'user'

/** 这一天对一条浮岛 / 日程的改动 */
export interface DayOverride {
  /** 挪到几点开始；null = 不挪 */
  readonly start: number | null
  /** 压到多久；null = 不压 */
  readonly durationMin: number | null
  /** 今天放下 */
  readonly dropped: boolean
}

export interface DayPlanVersion {
  /** 1 = B，2 = C……（A 是规则本身，不存） */
  readonly seq: number
  readonly overrides: Readonly<Record<string, DayOverride>>
  /** 为什么换、换了什么（给主人和 Fairy 看的一段话） */
  readonly reason: string
  readonly by: PlanAuthor
  /** 这一版是当天几点出的（分钟数） */
  readonly atMinute: number
}

export interface DayPlan {
  readonly versions: readonly DayPlanVersion[]
  /** 今天不再自动换 */
  readonly autoOff: boolean
}

export const EMPTY_DAY_PLAN: DayPlan = { versions: [], autoOff: false }

/** 落点叠上今天的方案以后 */
export interface PlannedPlacement extends IslandPlacement {
  /** 今天放下了 */
  readonly dropped: boolean
  /** 被挪过：原来几点开始 */
  readonly movedFrom: number | null
  /** 被压短过：原来多久 */
  readonly shrunkFrom: number | null
}

/** 第几版叫什么：0 → A，1 → B…… */
export function planLabel(seq: number): string {
  return String.fromCharCode(65 + Math.max(0, Math.min(25, seq)))
}

export function currentVersion(plan: DayPlan): DayPlanVersion | null {
  return plan.versions.length > 0 ? plan.versions[plan.versions.length - 1] : null
}

// ── 读进来的文档收成合法的 ──

function minuteOrNull(value: unknown, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const snapped = Math.round(value / BLOCK_MINUTES) * BLOCK_MINUTES
  return snapped >= 0 && snapped <= max ? snapped : null
}

function normalizeOverrides(raw: unknown): Record<string, DayOverride> {
  const out: Record<string, DayOverride> = {}
  if (typeof raw !== 'object' || raw === null) return out
  for (const [id, value] of Object.entries(raw as Record<string, unknown>).slice(0, MAX_OVERRIDES)) {
    if (!id || id.length > ID_MAX_CHARS || typeof value !== 'object' || value === null) continue
    const o = value as Record<string, unknown>
    const duration = minuteOrNull(o.durationMin, DAY_MINUTES)
    const override: DayOverride = {
      start: minuteOrNull(o.start, DAY_MINUTES - BLOCK_MINUTES),
      durationMin: duration != null && duration >= BLOCK_MINUTES ? duration : null,
      dropped: o.dropped === true,
    }
    if (override.start != null || override.durationMin != null || override.dropped) out[id] = override
  }
  return out
}

export function normalizeDayPlan(raw: unknown): DayPlan {
  if (typeof raw !== 'object' || raw === null) return EMPTY_DAY_PLAN
  const o = raw as Record<string, unknown>
  const versions: DayPlanVersion[] = []
  for (const item of Array.isArray(o.versions) ? o.versions.slice(0, MAX_VERSIONS) : []) {
    if (typeof item !== 'object' || item === null) continue
    const v = item as Record<string, unknown>
    versions.push({
      seq: versions.length + 1,
      overrides: normalizeOverrides(v.overrides),
      reason: typeof v.reason === 'string' ? v.reason.trim().slice(0, REASON_MAX_CHARS) : '',
      by: v.by === 'fairy' || v.by === 'user' ? v.by : 'auto',
      atMinute: typeof v.atMinute === 'number' && Number.isFinite(v.atMinute) ? Math.max(0, Math.min(DAY_MINUTES, Math.floor(v.atMinute))) : 0,
    })
  }
  return { versions, autoOff: o.autoOff === true }
}

/** 在现在这一版上再出一版；已经到上限返回 null */
export function appendVersion(plan: DayPlan, overrides: Readonly<Record<string, DayOverride>>, reason: string, by: PlanAuthor, nowMinute: number): DayPlan | null {
  if (plan.versions.length >= MAX_VERSIONS) return null
  const version: DayPlanVersion = {
    seq: plan.versions.length + 1,
    overrides: normalizeOverrides(overrides),
    reason: reason.trim().slice(0, REASON_MAX_CHARS),
    by,
    atMinute: Math.max(0, Math.min(DAY_MINUTES, Math.floor(nowMinute))),
  }
  return { ...plan, versions: [...plan.versions, version] }
}

// ── 把方案叠到落点上 ──

function statusAt(done: boolean, dayOffset: -1 | 0 | 1, nowMinute: number, start: number | null, end: number | null): PlacementStatus {
  if (done) return 'done'
  if (dayOffset < 0) return 'missed'
  if (dayOffset === 0 && start != null && end != null) {
    if (nowMinute >= end) return 'missed'
    if (nowMinute >= start) return 'active'
  }
  return 'upcoming'
}

/** 规则排出来的落点（A）叠上现在这一版 */
export function applyDayPlan(placements: readonly IslandPlacement[], plan: DayPlan, dayOffset: -1 | 0 | 1, nowMinute: number): PlannedPlacement[] {
  const overrides = currentVersion(plan)?.overrides ?? {}
  return placements
    .map((p): PlannedPlacement => {
      const override = overrides[p.island.id]
      if (!override) return { ...p, dropped: false, movedFrom: null, shrunkFrom: null }
      const done = p.status === 'done'
      if (override.dropped) {
        return { ...p, status: done ? 'done' : 'missed', dropped: !done, movedFrom: null, shrunkFrom: null }
      }
      const fullDuration = p.island.rule.durationMin
      const start = override.start ?? p.start
      const duration = override.durationMin ?? fullDuration
      const end = start != null ? Math.min(DAY_MINUTES, start + duration) : null
      return {
        ...p,
        // 这一版定下的位置是确定的，不再是估的
        basis: override.start != null ? 'fixed' : p.basis,
        start,
        end,
        late: override.start != null ? false : p.late,
        status: statusAt(done, dayOffset, nowMinute, start, end),
        dropped: false,
        movedFrom: override.start != null && override.start !== p.start ? p.start : null,
        shrunkFrom: duration !== fullDuration ? fullDuration : null,
      }
    })
    .sort((a, b) => (a.start ?? DAY_MINUTES) - (b.start ?? DAY_MINUTES))
}

// ── 出下一版 ──

/** 位置确定：锚已经记了、钉在钟点，或者是上一版安排的 */
function positionKnown(p: PlannedPlacement): boolean {
  return p.basis === 'anchored' || p.basis === 'fixed'
}

/** 此刻没做上的那几条（按现在这一版的位置看） */
export function brokenPlacements(planned: readonly PlannedPlacement[], nowMinute: number): PlannedPlacement[] {
  return planned.filter((p) =>
    !p.dropped
    && p.status === 'missed'
    && p.end != null
    && nowMinute >= p.end + MISS_GRACE_MIN
    && positionKnown(p)
    && !p.island.rule.lock?.untilDone)
}

interface Span {
  readonly start: number
  readonly end: number
}

function ceilToBlock(minute: number): number {
  return Math.ceil(minute / BLOCK_MINUTES) * BLOCK_MINUTES
}

function floorToBlock(minute: number): number {
  return Math.floor(minute / BLOCK_MINUTES) * BLOCK_MINUTES
}

/** from 之后的空档（busy 之间、到午夜为止） */
function gapsAfter(from: number, busy: readonly Span[]): Span[] {
  const sorted = [...busy].filter((s) => s.end > from).sort((a, b) => a.start - b.start)
  const gaps: Span[] = []
  let cursor = from
  for (const span of sorted) {
    if (span.start > cursor) gaps.push({ start: cursor, end: span.start })
    cursor = Math.max(cursor, ceilToBlock(span.end))
  }
  if (cursor < DAY_MINUTES) gaps.push({ start: cursor, end: DAY_MINUTES })
  return gaps
}

/** 在空档里找位置：先找放得下 want 的第一段；没有就找放得下 min 的第一段，有多少用多少 */
function findSlot(gaps: readonly Span[], want: number, min: number): Span | null {
  const full = gaps.find((g) => g.end - g.start >= want)
  if (full) return { start: full.start, end: full.start + want }
  if (min >= want) return null
  const tight = gaps.find((g) => g.end - g.start >= min)
  if (!tight) return null
  return { start: tight.start, end: tight.start + floorToBlock(tight.end - tight.start) }
}

export interface Replan {
  readonly overrides: Readonly<Record<string, DayOverride>>
  readonly reason: string
}

/**
 * 按此刻的情况出下一版。没有哪条没做上、或者自动已经走到头，返回 null。
 * nextSeq = 要出的是第几版（1 = B，2 = C）
 */
export function replan(planned: readonly PlannedPlacement[], plan: DayPlan, nowMinute: number): Replan | null {
  const nextSeq = plan.versions.length + 1
  if (nextSeq > AUTO_MAX_SEQ) return null
  const broken = brokenPlacements(planned, nowMinute)
  if (broken.length === 0) return null
  const brokenIds = new Set(broken.map((p) => p.island.id))
  const floorOnly = nextSeq >= AUTO_MAX_SEQ

  // 还在后面等着的、正在进行的，占着它们的位置
  const busy: Span[] = planned
    .filter((p) => !brokenIds.has(p.island.id) && !p.dropped && p.status !== 'done' && p.start != null && p.end != null && p.end > nowMinute)
    .map((p) => ({ start: p.start as number, end: p.end as number }))

  const overrides: Record<string, DayOverride> = { ...(currentVersion(plan)?.overrides ?? {}) }
  const lines: string[] = []
  const from = ceilToBlock(nowMinute)

  for (const p of [...broken].sort((a, b) => (a.movedFrom ?? a.start ?? 0) - (b.movedFrom ?? b.start ?? 0))) {
    const { rule } = p.island
    const name = `「${rule.name}」`
    const min = rule.fallback?.minDurationMin ?? rule.durationMin
    if (floorOnly && !rule.fallback?.keep) {
      overrides[p.island.id] = { start: null, durationMin: null, dropped: true }
      lines.push(`${name}今天放下`)
      continue
    }
    const want = floorOnly ? min : rule.durationMin
    const slot = findSlot(gapsAfter(from, busy), want, min)
    if (!slot) {
      overrides[p.island.id] = { start: null, durationMin: null, dropped: true }
      lines.push(`${name}今天排不下了，放下`)
      continue
    }
    const duration = slot.end - slot.start
    overrides[p.island.id] = { start: slot.start, durationMin: duration === rule.durationMin ? null : duration, dropped: false }
    busy.push(slot)
    const shrunk = duration < rule.durationMin ? `，压到 ${duration} 分钟` : ''
    lines.push(`${name}没做上，挪到 ${minuteToHHmm(slot.start)}–${minuteToHHmm(slot.end)}${shrunk}`)
  }

  return { overrides, reason: lines.join('；') }
}

// ── 近几天的情况（长期那一半：哪一条老是做不上）──

/** 回头看几天 */
export const SLIP_LOOKBACK_DAYS = 7
/** 这么多天里有几天被挪走或放下，就提一句「原定的时间可能不合适」 */
export const SLIP_HINT_DAYS = 3

export interface SlipStat {
  /** 被往后挪或压短的天数 */
  readonly moved: number
  /** 被放下的天数 */
  readonly dropped: number
}

/** 各条浮岛 / 日程在这些天里被挪了几天、放下了几天（按每天最后那一版算） */
export function slipStats(plans: Iterable<DayPlan>): Map<string, SlipStat> {
  const out = new Map<string, SlipStat>()
  for (const plan of plans) {
    for (const [id, o] of Object.entries(currentVersion(plan)?.overrides ?? {})) {
      const stat = out.get(id) ?? { moved: 0, dropped: 0 }
      out.set(id, o.dropped ? { ...stat, dropped: stat.dropped + 1 } : { ...stat, moved: stat.moved + 1 })
    }
  }
  return out
}

/** 一句话说这一条近几天的情况；没出过状况返回空串 */
export function describeSlip(stat: SlipStat | undefined): string {
  if (!stat || stat.moved + stat.dropped === 0) return ''
  const parts = [stat.moved > 0 ? `${stat.moved} 天往后挪了` : '', stat.dropped > 0 ? `${stat.dropped} 天放下了` : ''].filter(Boolean)
  const hint = stat.moved + stat.dropped >= SLIP_HINT_DAYS ? '，原定的时间可能不合适' : ''
  return `近 ${SLIP_LOOKBACK_DAYS} 天有 ${parts.join('、')}${hint}`
}

/** 一句话说现在是哪一版、怎么来的（面板和 Fairy 都用） */
export function describeDayPlan(plan: DayPlan): string {
  const current = currentVersion(plan)
  if (!current) return plan.autoOff ? 'A 方案（今天不自动换）' : 'A 方案（照规则排的）'
  const who = current.by === 'auto' ? '自动换的' : current.by === 'fairy' ? 'Fairy 调的' : '主人自己调的'
  return `${planLabel(current.seq)} 方案（${minuteToHHmm(current.atMinute)} ${who}）：${current.reason || '没写原因'}`
}
