// 章程 · 期限和循环。
//   期限：不设 / 多少天（写下条文那天起算）/ 到哪天。
//   循环：每天、每周哪几天、每隔几天、每月几号可以同时选；一周几次是灵活的，哪几天当天由 Fairy 来问。
//   磨合期过了只读（要改跟 Fairy 说理由）。

import { ti } from '../../../theme'
import Segmented from '../../ui/Segmented'
import {
  recurText, termText, type CharterRecur, type CharterTerm, type CharterView,
} from '../../../lib/protocol-charter-api'

type TermKind = 'none' | 'days' | 'until'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const DEFAULT_TERM_DAYS = 30
const MAX_TERM_DAYS = 3650
const MAX_EVERY_DAYS = 60

function termKind(term: CharterTerm): TermKind {
  if (term.until) return 'until'
  return term.days !== null ? 'days' : 'none'
}

function todayPlus(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 「1, 15，28」→ [1, 15, 28]（只留 1 到 31） */
function parseMonthDays(raw: string): number[] {
  const days = raw.split(/[^\d]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
  return [...new Set(days)].sort((a, b) => a - b)
}

function numberOrNull(raw: string, min: number, max: number): number | null {
  const n = Math.floor(Number(raw))
  return raw.trim() !== '' && Number.isFinite(n) && n >= min && n <= max ? n : null
}

export default function ScheduleEditor({ view, editable, onTerm, onRecur }: {
  view: CharterView
  editable: boolean
  onTerm: (term: CharterTerm) => void
  onRecur: (recur: CharterRecur) => void
}) {
  const { term, recur } = view.charter

  if (!editable) {
    return (
      <div className="pc-schedule-read">
        <div><span className="pc-label">期限</span>{termText(view)}</div>
        <div><span className="pc-label">循环</span>{recurText(recur)}</div>
      </div>
    )
  }

  const kind = termKind(term)
  const setKind = (k: TermKind) => {
    if (k === kind) return
    if (k === 'none') onTerm({ days: null, until: null })
    else if (k === 'days') onTerm({ days: DEFAULT_TERM_DAYS, until: null })
    else onTerm({ days: null, until: todayPlus(DEFAULT_TERM_DAYS) })
  }
  const toggleWeekday = (d: number) => {
    const has = recur.weekdays.includes(d)
    onRecur({ ...recur, weekdays: has ? recur.weekdays.filter((x) => x !== d) : [...recur.weekdays, d].sort((a, b) => a - b) })
  }

  return (
    <div className="pc-schedule">
      <div className="pc-schedule-row">
        <span className="pc-label">期限</span>
        <Segmented<TermKind>
          value={kind}
          onChange={setKind}
          options={[
            { value: 'none', label: '不设', led: ti.led, tip: '一直做下去，你说停才停' },
            { value: 'days', label: '多少天', led: ti.led, tip: '从写下条文那天起算' },
            { value: 'until', label: '到哪天', led: ti.led, tip: '做到某一天为止' },
          ]}
        />
        {kind === 'days' && (
          <>
            <input
              key={`days-${term.days}`}
              className="pl-input"
              type="number"
              min={1}
              max={MAX_TERM_DAYS}
              style={{ width: 74 }}
              defaultValue={term.days ?? DEFAULT_TERM_DAYS}
              aria-label="多少天"
              onBlur={(e) => {
                const n = numberOrNull(e.target.value, 1, MAX_TERM_DAYS)
                if (n !== null && n !== term.days) onTerm({ days: n, until: null })
              }}
            />
            <span className="pl-hint">天{view.endsOn ? `，到 ${view.endsOn}` : ''}</span>
          </>
        )}
        {kind === 'until' && (
          <input
            className="pl-input"
            type="date"
            style={{ width: 150 }}
            value={term.until ?? ''}
            aria-label="到哪天"
            onChange={(e) => { if (e.target.value) onTerm({ days: null, until: e.target.value }) }}
          />
        )}
      </div>

      <div className="pc-schedule-row">
        <span className="pc-label">循环</span>
        <button type="button" className="pc-day" aria-pressed={recur.daily} onClick={() => onRecur({ ...recur, daily: !recur.daily })}>
          每天
        </button>
        <span className="pc-day-group">
          {WEEKDAYS.map((name, i) => (
            <button key={name} type="button" className="pc-day" aria-pressed={recur.weekdays.includes(i + 1)} onClick={() => toggleWeekday(i + 1)}>
              {name}
            </button>
          ))}
        </span>
      </div>

      <div className="pc-schedule-row">
        <span className="pc-label" aria-hidden />
        <span className="pl-hint">每隔</span>
        <input
          key={`every-${recur.everyDays}`}
          className="pl-input"
          type="number"
          min={2}
          max={MAX_EVERY_DAYS}
          style={{ width: 64 }}
          defaultValue={recur.everyDays ?? ''}
          placeholder="—"
          aria-label="每隔几天一次"
          onBlur={(e) => {
            const n = numberOrNull(e.target.value, 2, MAX_EVERY_DAYS)
            if (n !== recur.everyDays) onRecur({ ...recur, everyDays: n })
          }}
        />
        <span className="pl-hint">天一次</span>
        <span className="pl-hint" style={{ marginLeft: 12 }}>每月</span>
        <input
          key={`month-${recur.monthDays.join(',')}`}
          className="pl-input"
          style={{ width: 110 }}
          defaultValue={recur.monthDays.join(', ')}
          placeholder="1, 15"
          aria-label="每月几号"
          onBlur={(e) => {
            const days = parseMonthDays(e.target.value)
            if (days.join(',') !== recur.monthDays.join(',')) onRecur({ ...recur, monthDays: days })
          }}
        />
        <span className="pl-hint">号</span>
        <span className="pl-hint" style={{ marginLeft: 12 }}>一周</span>
        <input
          key={`week-${recur.perWeek}`}
          className="pl-input"
          type="number"
          min={1}
          max={7}
          style={{ width: 56 }}
          defaultValue={recur.perWeek ?? ''}
          placeholder="—"
          aria-label="一周几次"
          onBlur={(e) => {
            const n = numberOrNull(e.target.value, 1, 7)
            if (n !== recur.perWeek) onRecur({ ...recur, perWeek: n })
          }}
        />
        <span className="pl-hint">次（哪几天当天商量）</span>
      </div>
    </div>
  )
}
