// ══════════════════════════════════════════════
// 章程 · 期限和循环（对应桌面端 components/protocol/charter/ScheduleEditor.tsx，取值规则一致）
//   期限：不设 / 多少天（写下条文那天起算）/ 到哪天。
//   循环：每天、每周哪几天、每隔几天、每月几号可以同时选；一周几次是灵活的，哪几天当天由 Fairy 来问。
//   磨合期过了只读（要改跟 Fairy 说理由）。
//   差异：手机屏窄，每样各占一行；「到哪天」点开月历挑（components/CalendarPopover.tsx，不画当天的记录环），
//     桌面端是浏览器自带的日期框；数字框失焦时存（同桌面端）。
// ══════════════════════════════════════════════

import { useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  recurText, termText, type CharterRecur, type CharterTerm, type CharterView,
} from '../../../lib/protocol/protocol-charter-api'
import { toLocalDateStr } from '../../../lib/time'
import { theme } from '../../../theme'
import CalendarPopover from '../../CalendarPopover'
import { Segmented } from '../../models/parts'

type TermKind = 'none' | 'days' | 'until'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const DEFAULT_TERM_DAYS = 30
const MAX_TERM_DAYS = 3650
const MAX_EVERY_DAYS = 60
const NO_TAGS = new Map()
const NO_CATEGORIES = new Map()

const TERM_OPTIONS: { value: TermKind; label: string }[] = [
  { value: 'none', label: '不设' },
  { value: 'days', label: '多少天' },
  { value: 'until', label: '到哪天' },
]

const TERM_HINT: Readonly<Record<TermKind, string>> = {
  none: '一直做下去，你说停才停',
  days: '从写下条文那天起算',
  until: '做到某一天为止',
}

function termKind(term: CharterTerm): TermKind {
  if (term.until) return 'until'
  return term.days !== null ? 'days' : 'none'
}

function todayPlus(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() + days)
  return toLocalDateStr(d)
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

function NumberBox({ value, placeholder, width = 64, label, onCommit }: {
  value: number | null
  placeholder?: string
  width?: number
  label: string
  onCommit: (raw: string) => void
}) {
  return (
    <TextInput
      key={`${label}-${value}`}
      style={[styles.box, { width }]}
      defaultValue={value === null ? '' : String(value)}
      placeholder={placeholder}
      placeholderTextColor={theme.inkFaint}
      keyboardType="number-pad"
      returnKeyType="done"
      accessibilityLabel={label}
      onEndEditing={(e) => onCommit(e.nativeEvent.text)}
    />
  )
}

export default function ScheduleEditor({ view, editable, onTerm, onRecur }: {
  view: CharterView
  editable: boolean
  onTerm: (term: CharterTerm) => void
  onRecur: (recur: CharterRecur) => void
}) {
  const { term, recur } = view.charter
  const [calendarOpen, setCalendarOpen] = useState(false)

  if (!editable) {
    return (
      <View style={styles.read}>
        <Text style={styles.readLine}><Text style={styles.label}>期限  </Text>{termText(view)}</Text>
        <Text style={styles.readLine}><Text style={styles.label}>循环  </Text>{recurText(recur)}</Text>
      </View>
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
  const untilDate = term.until ? new Date(`${term.until}T00:00:00`) : new Date()

  return (
    <View style={styles.wrap}>
      <View style={styles.block}>
        <Text style={styles.label}>期限</Text>
        <Segmented value={kind} options={TERM_OPTIONS} onChange={(v) => setKind(v as TermKind)} />
        <Text style={styles.hint}>{TERM_HINT[kind]}</Text>
        {kind === 'days' && (
          <View style={styles.row}>
            <NumberBox
              value={term.days ?? DEFAULT_TERM_DAYS}
              width={78}
              label="多少天"
              onCommit={(raw) => {
                const n = numberOrNull(raw, 1, MAX_TERM_DAYS)
                if (n !== null && n !== term.days) onTerm({ days: n, until: null })
              }}
            />
            <Text style={styles.unit}>天{view.endsOn ? `，到 ${view.endsOn}` : ''}</Text>
          </View>
        )}
        {kind === 'until' && (
          <View style={styles.row}>
            <Pressable style={styles.dateBtn} onPress={() => setCalendarOpen(true)} accessibilityLabel="到哪天">
              <Text style={styles.dateText}>{term.until ?? '挑一天'}</Text>
            </Pressable>
            <Text style={styles.unit}>为止</Text>
          </View>
        )}
      </View>

      <View style={styles.block}>
        <Text style={styles.label}>循环</Text>
        <View style={styles.row}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ selected: recur.daily }}
            style={[styles.day, styles.dayWide, recur.daily && styles.dayOn]}
            onPress={() => onRecur({ ...recur, daily: !recur.daily })}
          >
            <Text style={[styles.dayText, recur.daily && styles.dayTextOn]}>每天</Text>
          </Pressable>
        </View>
        <View style={styles.week}>
          {WEEKDAYS.map((name, i) => {
            const on = recur.weekdays.includes(i + 1)
            return (
              <Pressable
                key={name}
                accessibilityRole="button"
                accessibilityState={{ selected: on }}
                accessibilityLabel={`周${name}`}
                style={[styles.day, on && styles.dayOn]}
                onPress={() => toggleWeekday(i + 1)}
              >
                <Text style={[styles.dayText, on && styles.dayTextOn]}>{name}</Text>
              </Pressable>
            )
          })}
        </View>
        <View style={styles.row}>
          <Text style={styles.unit}>每隔</Text>
          <NumberBox
            value={recur.everyDays}
            placeholder="—"
            label="每隔几天一次"
            onCommit={(raw) => {
              const n = numberOrNull(raw, 2, MAX_EVERY_DAYS)
              if (n !== recur.everyDays) onRecur({ ...recur, everyDays: n })
            }}
          />
          <Text style={styles.unit}>天一次</Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.unit}>每月</Text>
          <TextInput
            key={`month-${recur.monthDays.join(',')}`}
            style={[styles.box, styles.monthBox]}
            defaultValue={recur.monthDays.join(', ')}
            placeholder="1, 15"
            placeholderTextColor={theme.inkFaint}
            keyboardType="numbers-and-punctuation"
            returnKeyType="done"
            accessibilityLabel="每月几号"
            onEndEditing={(e) => {
              const days = parseMonthDays(e.nativeEvent.text)
              if (days.join(',') !== recur.monthDays.join(',')) onRecur({ ...recur, monthDays: days })
            }}
          />
          <Text style={styles.unit}>号</Text>
        </View>
        <View style={styles.row}>
          <Text style={styles.unit}>一周</Text>
          <NumberBox
            value={recur.perWeek}
            placeholder="—"
            width={56}
            label="一周几次"
            onCommit={(raw) => {
              const n = numberOrNull(raw, 1, 7)
              if (n !== recur.perWeek) onRecur({ ...recur, perWeek: n })
            }}
          />
          <Text style={styles.unit}>次（哪几天当天商量）</Text>
        </View>
      </View>

      <CalendarPopover
        open={calendarOpen}
        selectedDate={untilDate}
        tagById={NO_TAGS}
        categoryById={NO_CATEGORIES}
        loadActivityRanges={false}
        onSelect={(d) => {
          setCalendarOpen(false)
          onTerm({ days: null, until: toLocalDateStr(d) })
        }}
        onClose={() => setCalendarOpen(false)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 18 },
  block: { gap: 8 },
  label: { fontSize: 12, letterSpacing: 2, color: theme.inkSoft },
  hint: { fontSize: 12, color: theme.inkFaint },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  unit: { fontSize: 13.5, color: theme.inkSoft },
  box: {
    height: 38, paddingHorizontal: 10, paddingVertical: 0, borderRadius: 9,
    backgroundColor: theme.surface, fontSize: 14, color: theme.ink, textAlign: 'center',
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
  },
  monthBox: { width: 110 },
  dateBtn: {
    height: 38, paddingHorizontal: 14, borderRadius: 9, justifyContent: 'center',
    backgroundColor: theme.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
  },
  dateText: { fontSize: 14, fontWeight: '600', color: theme.ink },
  week: { flexDirection: 'row', gap: 5 },
  day: {
    flex: 1, height: 36, borderRadius: 9, alignItems: 'center', justifyContent: 'center',
    backgroundColor: theme.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
  },
  dayWide: { flex: 0, paddingHorizontal: 16 },
  dayOn: { backgroundColor: theme.accent, borderColor: theme.accent },
  dayText: { fontSize: 13.5, fontWeight: '600', color: theme.inkSoft },
  dayTextOn: { color: '#FFFFFF', fontWeight: '700' },
  read: { gap: 6 },
  readLine: { fontSize: 13.5, lineHeight: 20, color: theme.ink },
})
