// 顶栏那个日历选的是哪一天，给主舞台上不在 App.tsx 里的页面用（现在是笔记的「锚点回溯」）。
//   日期的主人是 App.tsx 的 selectedDate（昼夜表用的同一个）：它每次变就报到这里；
//   别的页面想换一天（比如滚轮滚过了一天的头）调 requestSelectedDay，由 App 去改。

import { useSyncExternalStore } from 'react'

const pad = (n: number) => String(n).padStart(2, '0')
export const dayKeyOf = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

let current = dayKeyOf(new Date())
let setter: ((day: Date) => void) | null = null
const listeners = new Set<() => void>()

/** App 用：日期变了报一声 */
export function publishSelectedDay(date: Date): void {
  const next = dayKeyOf(date)
  if (next === current) return
  current = next
  for (const l of listeners) l()
}

/** App 用：登记「换一天」由谁来做 */
export function registerSelectedDaySetter(fn: ((day: Date) => void) | null): void {
  setter = fn
}

/** 别的页面用：请顶栏换到这一天（2026-12-09） */
export function requestSelectedDay(day: string): void {
  const date = new Date(`${day}T00:00:00`)
  if (!Number.isNaN(date.getTime())) setter?.(date)
}

const subscribe = (l: () => void) => {
  listeners.add(l)
  return () => { listeners.delete(l) }
}

/** 顶栏现在选的那一天（2026-12-09） */
export function useSelectedDay(): string {
  return useSyncExternalStore(subscribe, () => current)
}

// ── 日历每一格上写什么 ──
//   平常是昼夜表的那一圈。正看着「锚点回溯」时换成那一天问了几个、写了几句：由那一页把数报上来，离开时收回去。

export interface DayMark {
  /** 提了几个问题 */
  readonly asked: number
  /** 写了几句锚点句 */
  readonly wrote: number
  /** 改了几次 */
  readonly revised: number
}

let marks: ReadonlyMap<string, DayMark> | null = null
const markListeners = new Set<() => void>()

/** 给 null = 收回，日历照平常的画 */
export function publishDayMarks(next: ReadonlyMap<string, DayMark> | null): void {
  if (marks === next) return
  marks = next
  for (const l of markListeners) l()
}

const subscribeMarks = (l: () => void) => {
  markListeners.add(l)
  return () => { markListeners.delete(l) }
}

/** 日历用：有就按它写每一格，没有（null）照平常的画 */
export function useDayMarks(): ReadonlyMap<string, DayMark> | null {
  return useSyncExternalStore(subscribeMarks, () => marks)
}
