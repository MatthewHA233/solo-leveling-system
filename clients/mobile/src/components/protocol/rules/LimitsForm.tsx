// ══════════════════════════════════════════════
// 监督规则 · 一个条目的限制（可以同时定几样）：连续用多久歇多久、这一段里几次、当天累计多久、当天几次、交给 AI 管控。
//   对应 desktop components/protocol/rules/LimitsForm.tsx。数字在失焦（或收起、关掉弹层）时交出去，空 = 不限。
//   差异：
//   - 桌面端「交给 AI 管控」下面接着判断模型（SmartJudge：Key、渠道、试判），手机端不做，只写一行「判断模型在电脑上设置」。
//   - 手机应用的条目多写两句手机上怎么算：次数、时长按这台手机自己的用量算；交给 AI 的手机上先放行，定了最长几分钟的用满了拦
//     （照 lib/watch-native.ts 文件头说的原生执行层）。
// ══════════════════════════════════════════════

import { useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import type { EntryLimits } from '../../../lib/protocol/watch-rules-api'
import { theme } from '../../../theme'
import { CommitInput, ruleStyles } from './rule-ui'

const MINUTES_MAX = 24 * 60
const TIMES_MAX = 200

function numberOrNull(raw: string, max: number): number | null {
  const n = Math.floor(Number(raw))
  return raw.trim() !== '' && Number.isFinite(n) && n >= 1 && n <= max ? n : null
}

/** 一个小数字框：失焦时把值交出去（空 = 不限；写得不对退回原值） */
function NumberBox({ value, max, label, onCommit }: {
  value: number | null
  max: number
  label: string
  onCommit: (n: number | null) => void
}) {
  return (
    <CommitInput
      value={value === null ? '' : String(value)}
      onCommit={(raw) => {
        if (raw.trim() === '') { if (value !== null) onCommit(null); return '' }
        const n = numberOrNull(raw, max)
        if (n === null) return null
        if (n !== value) onCommit(n)
        return String(n)
      }}
      keyboardType="number-pad"
      maxLength={4}
      placeholder="—"
      accessibilityLabel={label}
      style={ruleStyles.numberBox}
    />
  )
}

function Words({ children }: { children: string }) {
  return <Text style={styles.words}>{children}</Text>
}

export default function LimitsForm({ limits, forPhone, onChange }: {
  limits: EntryLimits
  /** 这一项是手机应用：多写两句手机上怎么算 */
  forPhone: boolean
  onChange: (next: EntryLimits) => void
}) {
  // 「连续用」要两个数都有才算数：只填了一个先放在这里，不往外交
  const [streakUse, setStreakUse] = useState(limits.streakUseMin)
  const [streakRest, setStreakRest] = useState(limits.streakRestMin)
  const commitStreak = (use: number | null, rest: number | null) => {
    setStreakUse(use)
    setStreakRest(rest)
    if (use !== null && rest !== null) onChange({ ...limits, streakUseMin: use, streakRestMin: rest })
    else if (use === null && rest === null && limits.streakUseMin !== null) onChange({ ...limits, streakUseMin: null, streakRestMin: null })
  }
  const streakHalf = (streakUse === null) !== (streakRest === null)

  return (
    <View style={styles.wrap}>
      <View style={ruleStyles.row}>
        <Words>连续用</Words>
        <NumberBox value={streakUse} max={MINUTES_MAX} label="连续用几分钟" onCommit={(n) => commitStreak(n, streakRest)} />
        <Words>分钟，歇</Words>
        <NumberBox value={streakRest} max={MINUTES_MAX} label="歇几分钟" onCommit={(n) => commitStreak(streakUse, n)} />
        <Words>分钟</Words>
      </View>
      {streakHalf && <Text style={ruleStyles.warn}>两个数都填了才算数</Text>}

      <View style={ruleStyles.row}>
        <Words>规则生效的这一段里，最多</Words>
        <NumberBox value={limits.sessionTimes} max={TIMES_MAX} label="这一段里几次" onCommit={(n) => onChange({ ...limits, sessionTimes: n })} />
        <Words>次</Words>
      </View>

      <View style={ruleStyles.row}>
        <Words>当天累计</Words>
        <NumberBox value={limits.dayMinutes} max={MINUTES_MAX} label="当天累计几分钟" onCommit={(n) => onChange({ ...limits, dayMinutes: n })} />
        <Words>分钟；当天最多</Words>
        <NumberBox value={limits.dayTimes} max={TIMES_MAX} label="当天几次" onCommit={(n) => onChange({ ...limits, dayTimes: n })} />
        <Words>次</Words>
      </View>

      <View style={styles.smart}>
        <Text style={styles.smartTitle}>交给 AI 管控</Text>
        <CommitInput
          value={limits.smart?.intent ?? ''}
          onCommit={(raw) => {
            const intent = raw.trim()
            if (intent !== (limits.smart?.intent ?? '')) {
              onChange({ ...limits, smart: intent ? { intent, maxMinutes: limits.smart?.maxMinutes ?? null } : null })
            }
            return intent
          }}
          multiline
          placeholder="写一句初衷，放不放交给 AI 照它判（留空 = 不用）"
          accessibilityLabel="AI 管控的初衷"
          style={[ruleStyles.input, styles.intent]}
        />
        {limits.smart && (
          <View style={ruleStyles.row}>
            <Words>最长</Words>
            <NumberBox
              value={limits.smart.maxMinutes}
              max={MINUTES_MAX}
              label="AI 管控最长几分钟"
              onCommit={(n) => onChange({ ...limits, smart: { intent: limits.smart?.intent ?? '', maxMinutes: n } })}
            />
            <Words>分钟，当天用满就不再问 AI、直接拦</Words>
          </View>
        )}
        {limits.smart && <Text style={ruleStyles.faint}>判断模型（Key、渠道、试判）在电脑上设置：协议页里这一项的下面。</Text>}
      </View>

      {forPhone && (
        <Text style={ruleStyles.faint}>
          手机上：次数、时长按这台手机自己的用量算，不和电脑合起来；交给 AI 的先放行，定了最长几分钟的用满了拦。
        </Text>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { gap: 12 },
  words: { fontSize: 13, color: theme.inkSoft },
  smart: { gap: 8, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
  smartTitle: { fontSize: 13, fontWeight: '600', color: theme.ink },
  intent: { height: undefined, minHeight: 64, paddingTop: 10, paddingBottom: 10, textAlignVertical: 'top', lineHeight: 19 },
})
