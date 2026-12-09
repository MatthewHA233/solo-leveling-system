// ══════════════════════════════════════════════
// 协议志 · 一份协议此刻的状态（对应桌面端 components/protocol/charter/ProtocolNow.tsx，文字和判断一致）
//   呈现和制定都放在标题下面，三行说死：
//     这份协议：没立 / 磨合期到几时 / 已立（改要跟 Fairy 说理由）
//     今天：算不算数，为什么（没有条文、期限过了、不在循环里）
//     电脑：在用哪几条监督规则、每条此刻在不在管、下次几点开始；电脑管的条文没选规则的直接点出来
//   今天算不算数和后端执行同一套（lib/protocol/protocol-brief.ts recurCountsOn），
//   规则在不在时段里和 watch_schedule.rs 同一套（lib/protocol/watch-rule-time.ts）。
//   差异：只有样子不同（浅色底的一小块，标签一列放在左边，窄屏也能读）；手机这边执行的状态在协议志首页的「手机这边」卡片里。
// ══════════════════════════════════════════════

import { useEffect, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { formatNoteTime } from '../../notes/note-model'
import { clauseOrdinal, recurText, type CharterView } from '../../../lib/protocol/protocol-charter-api'
import { recurCountsOn } from '../../../lib/protocol/protocol-brief'
import type { WatchRule } from '../../../lib/protocol/watch-rules-api'
import { ruleNow, ruleNowText } from '../../../lib/protocol/watch-rule-time'
import { theme } from '../../../theme'
import { pTone } from '../protocol-ui'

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

const TONE_STYLE: Readonly<Record<Tone, { color: string; fontWeight?: '700' }>> = {
  ok: { color: theme.ink },
  live: { color: pTone.live, fontWeight: '700' },
  warn: { color: pTone.warn },
  dim: { color: theme.inkFaint },
}

export default function ProtocolNow({ view, rules }: { view: CharterView; rules: readonly WatchRule[] }) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), TICK_MS)
    return () => clearInterval(t)
  }, [])

  const today = todayLine(view, now)
  const lines = [stageLine(view), today.line, ...deviceLines(view, rules, today.counts, now)]
  return (
    <View style={styles.box} accessibilityLabel="这份协议现在的状态">
      {lines.map((l, i) => (
        <View key={i} style={styles.line}>
          <Text style={styles.label}>{lines[i - 1]?.label === l.label ? '' : l.label}</Text>
          <Text style={[styles.text, TONE_STYLE[l.tone]]}>{l.text}</Text>
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  box: { marginTop: 14, paddingHorizontal: 14, paddingVertical: 11, borderRadius: 12, backgroundColor: theme.bg, gap: 6 },
  line: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  label: { width: 56, fontSize: 12, lineHeight: 19, color: theme.inkFaint },
  text: { flex: 1, fontSize: 13, lineHeight: 19 },
})
