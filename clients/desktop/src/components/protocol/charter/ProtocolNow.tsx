// 协议志 · 一份协议此刻的状态（呈现和制定都放在标题下面）。
//   主人：「完全不知道怎么触发，毫无引导」「协议制定本身的状态也没理清楚」。所以这里三行说死：
//     这份协议：没立 / 磨合期到几时 / 已立（改要跟 Fairy 说理由）
//     今天：算不算数，为什么（没有条文、期限过了、不在循环里）
//     电脑：在用哪几条监督规则、每条此刻在不在管、下次几点开始；电脑管的条文没选规则的直接点出来
//   今天算不算数和后端执行用同一套（protocol-brief.ts charterInForce / recurCountsOn，后端 protocol_charter.rs rules_called_on），
//   规则在不在时段里和 watch_schedule.rs 同一套（watch-rule-time.ts）。

import { useEffect, useState } from 'react'
import { formatNoteTime } from '../../notes/note-model'
import { clauseOrdinal, recurText, type CharterView } from '../../../lib/protocol-charter-api'
import { recurCountsOn } from '../../../lib/protocol-brief'
import type { WatchRule } from '../../../lib/watch-rules-api'
import { ruleNow, ruleNowText } from '../../../lib/watch-rule-time'

const TICK_MS = 30_000

const localDay = (d: Date): string =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

type Tone = 'ok' | 'live' | 'warn' | 'dim'

interface Line {
  readonly label: string
  readonly text: string
  readonly tone: Tone
}

function stageLine(view: CharterView): Line {
  if (view.since === null) return { label: '这份协议', text: '还没立。在「二」里写下第一条就算立了，之后 3 天是磨合期，随便改', tone: 'dim' }
  if (view.open) return { label: '这份协议', text: `磨合期，到 ${formatNoteTime(view.trialUntil)}。这之前条文和时间随便改`, tone: 'ok' }
  return { label: '这份协议', text: '已立。条文和时间要改，跟 Fairy 说理由', tone: 'ok' }
}

/** 今天算不算数；不算数时说为什么 */
function todayLine(view: CharterView, now: Date): { line: Line; counts: boolean } {
  const { charter } = view
  if (charter.clauses.length === 0) return { line: { label: '今天', text: '还没有条文，不算数', tone: 'dim' }, counts: false }
  if (view.endsOn && view.endsOn < localDay(now)) {
    return { line: { label: '今天', text: `期限到 ${view.endsOn}，已经过了，不再算数`, tone: 'warn' }, counts: false }
  }
  if (!recurCountsOn(charter.recur, now, view.since)) {
    return { line: { label: '今天', text: `不在循环里（${recurText(charter.recur)}），今天不算数`, tone: 'warn' }, counts: false }
  }
  const until = view.endsOn ? `，到 ${view.endsOn}` : ''
  return { line: { label: '今天', text: `算数 · ${recurText(charter.recur)}${until}`, tone: 'ok' }, counts: true }
}

function deviceLines(view: CharterView, rules: readonly WatchRule[], counts: boolean, now: Date): Line[] {
  const clauses = view.charter.clauses
  const device = clauses.map((c, i) => ({ c, no: clauseOrdinal(i) })).filter(({ c }) => c.tool === 'device')
  if (device.length === 0) {
    return [{ label: '电脑', text: '没有交给电脑管的条文。要电脑帮你拦，在「三」里打开一条规则的开关', tone: 'dim' }]
  }
  const lines: Line[] = []
  const usedIds = [...new Set(device.flatMap(({ c }) => c.ruleIds))]
  for (const id of usedIds) {
    const rule = rules.find((r) => r.id === id)
    if (!rule) continue
    if (!counts) {
      lines.push({ label: '电脑', text: `「${rule.name}」今天不管（这份协议今天不算数）`, tone: 'dim' })
      continue
    }
    const live = ruleNow(rule, now).active
    lines.push({ label: '电脑', text: `「${rule.name}」${ruleNowText(rule, now)}`, tone: live ? 'live' : 'ok' })
  }
  for (const { c, no } of device) {
    if (c.ruleIds.length === 0) {
      lines.push({ label: '电脑', text: `第${no}条「${c.text}」选了电脑管，但还没选用规则，不会管。在它下面按一条规则，或在「三」里打开规则的开关`, tone: 'warn' })
    }
  }
  return lines
}

export default function ProtocolNow({ view, rules }: { view: CharterView; rules: readonly WatchRule[] }) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), TICK_MS)
    return () => window.clearInterval(t)
  }, [])

  const today = todayLine(view, now)
  const lines = [stageLine(view), today.line, ...deviceLines(view, rules, today.counts, now)]
  return (
    <div className="pd-now" aria-label="这份协议现在的状态">
      {lines.map((l, i) => (
        <div key={i} className="pd-now-line" data-tone={l.tone}>
          <span className="pd-now-label">{lines[i - 1]?.label === l.label ? '' : l.label}</span>
          <span className="pd-now-text">{l.text}</span>
        </div>
      ))}
    </div>
  )
}
