// ══════════════════════════════════════════════
// 锚点回溯（原来叫时间锚点域）：某一天提了哪些问题、写了哪些锚点句、哪一句改到了第几版
//   和「树状锚点域」（DomainView，按上下级看）是同一批东西的另一种看法：那边看结构，这边看经过。
//   主人的话（2026-12-09）：「我写了多少个问题和锚点句的这个过程，包括版本迭代也算，其实可能比想法卡片更重要，
//   需要有个地方按照时间倒叙去呈现」；名字后来定成「锚点回溯」。
//   看哪一天由顶栏的日历说了算（和昼夜表共用同一个日期，lib/selected-day.ts）：
//   主人：「昼夜表的那个时间日历顶部栏才是真主人，我们用上这个组件」。这一页自己不再放换天的键。
//   一天占一整个界面，里面是这一天的「生长图」（DayGrowth.tsx：那时候的树 + 这一天一步步长出来的，滚轮走步，底下一行字幕）。
//   在图上滚轮滚过一天的头尾，会请顶栏跳到前一个 / 后一个有动静的日子（中间没动过锚点的日子跳过）。
//   数据：GET /api/notes/anchor-timeline（后端 notes_index.rs anchor_timeline）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { fetchAnchorTimeline, type AnchorEvent } from '../../lib/notes-api'
import { publishDayMarks, requestSelectedDay, useSelectedDay, type DayMark } from '../../lib/selected-day'
import DayGrowth from './DayGrowth'
import type { PageIndex } from './note-model'
import { NOTES_INDEX_CHANGED_EVENT } from './notes-store'
import { TOUCH_NOTES } from './touch-notes'

/** 锚点回溯那一页的选中值 */
export const TIMELINE_VIEW = '@anchor-timeline'

const PAGE_SIZE = 400
const RELOAD_DELAY_MS = 600
const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六']

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 2026-12-09 → 12 月 9 日 周三（今天 / 昨天另说） */
function dayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`)
  if (Number.isNaN(d.getTime())) return day
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const gap = Math.round((today.getTime() - d.getTime()) / 86_400_000)
  const base = `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${WEEKDAYS[d.getDay()]}`
  return gap === 0 ? `今天 · ${base}` : gap === 1 ? `昨天 · ${base}` : d.getFullYear() === today.getFullYear() ? base : `${d.getFullYear()} 年 ${base}`
}

/** 手机顶条上放不下整句：今天 / 昨天 / 12/9 周三 */
function shortDayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`)
  if (Number.isNaN(d.getTime())) return day
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  const gap = Math.round((today.getTime() - d.getTime()) / 86_400_000)
  if (gap === 0) return '今天'
  if (gap === 1) return '昨天'
  const base = `${d.getMonth() + 1}/${d.getDate()} 周${WEEKDAYS[d.getDay()]}`
  return d.getFullYear() === today.getFullYear() ? base : `${d.getFullYear()}/${base}`
}

export default function AnchorTimelineView({ index, topbarHost, active }: {
  readonly index: PageIndex
  /** 主舞台现在是不是笔记（不是的时候不占顶栏日历的格子） */
  readonly active: boolean
  /** 共用的顶部栏：这一天的日期和统计写在那里，跟在页面名字后面 */
  readonly topbarHost: HTMLElement | null
}) {
  // 看哪一天：顶栏的日历说了算
  const dayKey = useSelectedDay()
  // 进那一天时停在第一步还是最后一步（从前一天滚过来的停在第一步）
  const [enter, setEnter] = useState<'first' | 'last'>('last')
  const [events, setEvents] = useState<readonly AnchorEvent[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  // 全部读进来：看某一天时，要拿它之前所有的事还原那时候的树
  const load = useCallback(async () => {
    try {
      const all: AnchorEvent[] = []
      for (let guard = 0; guard < 200; guard++) {
        const list = await fetchAnchorTimeline({ before: all[all.length - 1]?.at, limit: PAGE_SIZE })
        all.push(...list)
        if (list.length < PAGE_SIZE) break
      }
      setEvents(all)
      setError(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  // 哪一页存了正文（多了一个问题、一句改了）就重读
  useEffect(() => {
    let timer: number | null = null
    const onChanged = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => { void load() }, RELOAD_DELAY_MS)
    }
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    return () => {
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    }
  }, [load])

  const days = useMemo(() => {
    const out: { day: string; items: AnchorEvent[] }[] = []
    for (const e of events) {
      const day = e.at.slice(0, 10)
      const lastDay = out[out.length - 1]
      if (lastDay && lastDay.day === day) lastDay.items.push(e)
      else out.push({ day, items: [e] })
    }
    return out
  }, [events])

  // 看着这一页的时候，顶栏日历的每一格写那一天问了几个、写了几句
  useEffect(() => {
    if (!active) return
    const marks = new Map<string, DayMark>()
    for (const d of days) {
      marks.set(d.day, {
        asked: d.items.filter((e) => e.kind === 'topic').length,
        wrote: d.items.filter((e) => e.kind === 'sentence').length,
        revised: d.items.filter((e) => e.kind === 'version').length,
      })
    }
    publishDayMarks(marks)
    return () => publishDayMarks(null)
  }, [active, days])

  // days 是最近的在前。at = 第一个不晚于选中那天的日子的位置
  const firstNotLater = days.findIndex((d) => d.day <= dayKey)
  const at = firstNotLater < 0 ? days.length : firstNotLater
  const day = days[at]?.day === dayKey ? days[at] : undefined
  // 选中那天之前所有的事（最近的在前）
  const earlier = useMemo(() => days.slice(day ? at + 1 : at).flatMap((d) => d.items), [days, at, day])
  // 前一个 / 后一个有动静的日子
  const olderDay = days[day ? at + 1 : at]?.day
  const newerDay = days[at - 1]?.day

  const go = useCallback((to: string | undefined, land: 'first' | 'last'): boolean => {
    if (!to) return false
    setEnter(land)
    requestSelectedDay(to)
    return true
  }, [])

  const asked = day ? day.items.filter((e) => e.kind === 'topic').length : 0
  const wrote = day ? day.items.filter((e) => e.kind === 'sentence').length : 0
  const revised = day ? day.items.filter((e) => e.kind === 'version').length : 0

  return (
    <div className="nt-library">
      {topbarHost && createPortal(
        <div className="tl-bar-note">
          {/* 手机里没有顶栏的日历：换一天用这两颗键，跳到前 / 后最近有动静的那一天 */}
          {TOUCH_NOTES && (
            <button type="button" className="nt-ghost-key tl-day-key" aria-label="前一天" disabled={!olderDay}
              onClick={() => go(olderDay, 'last')}><ChevronLeft size={16} /></button>
          )}
          <span className="tl-day-name">{TOUCH_NOTES ? shortDayLabel(dayKey) : dayLabel(dayKey)}</span>
          {TOUCH_NOTES && (
            <button type="button" className="nt-ghost-key tl-day-key" aria-label="后一天" disabled={!newerDay}
              onClick={() => go(newerDay, 'first')}><ChevronRight size={16} /></button>
          )}
          {day && (
            <span className="nt-kind-note">
              {[asked > 0 ? `问了 ${asked} 个` : '', wrote > 0 ? `写了 ${wrote} 句` : '', revised > 0 ? `改了 ${revised} 次` : ''].filter(Boolean).join(' · ')}
            </span>
          )}
        </div>,
        topbarHost,
      )}
      {error && <div className="nt-float-error">{error}</div>}
      <div className="tl-body">
        {day && <DayGrowth key={day.day} day={day.day} events={day.items} earlier={earlier} index={index} enter={enter}
          onLeave={(dir) => (dir > 0 ? go(newerDay, 'first') : go(olderDay, 'last'))} />}
        {!loading && !day && events.length > 0 && (
          <div className="nt-thoughts-empty tl-quiet">
            <div>这一天没有动过锚点。</div>
            <div className="tl-quiet-keys">
              {olderDay && (
                <button type="button" className="nt-ghost-key" onClick={() => go(olderDay, 'last')}>往前最近的一天 · {dayLabel(olderDay)}</button>
              )}
              {newerDay && (
                <button type="button" className="nt-ghost-key" onClick={() => go(newerDay, 'first')}>往后最近的一天 · {dayLabel(newerDay)}</button>
              )}
            </div>
          </div>
        )}
        {!loading && events.length === 0 && !error && (
          <div className="nt-thoughts-empty">还没有。在某个锚点底下问一个问题、写一句锚点句，它就会出现在这里。</div>
        )}
      </div>
    </div>
  )
}
