// ══════════════════════════════════════════════
// 监督规则 · 一条规则的卡片：名字、「本协议在用」开关、时段（一行大读数 + 一条 24 小时的带子）、哪些天、强度 · 管几项、此刻状态、设置。
//   对应 desktop components/protocol/rules/RuleCard.tsx（DayBar 也从这里导出，编辑弹层里用）。
//   右上角的开关 =「这份协议用不用这条规则」（打开就算这份协议调用了它，见 ../charter/ClauseRules.tsx）；
//   用着的写出此刻在不在管、下次几点开始。改规则本身按「设置」或点卡片，在底部弹层里改（RuleSheet）。
//   规则是全局的：几份协议可以用同一条。
//   差异：开关用系统的 Switch；整张卡片点一下也能打开设置（手机上「设置」键小，不好点）；
//         「管几项」后面多写手机上有几个应用（手机只执行安卓的应用条目）。
// ══════════════════════════════════════════════

import { Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import {
  isAppFor, rangeText, ruleRecurText, STRENGTH_META, type WatchPreset, type WatchRule,
} from '../../../lib/protocol/watch-rules-api'
import { ruleNow, ruleNowText } from '../../../lib/protocol/watch-rule-time'
import { alpha, fonts, theme } from '../../../theme'
import { ruleTone } from './rule-ui'

const MINUTES_PER_DAY = 24 * 60
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

/** 时段在 24 小时带子上占的几段（跨半夜是两段），每段 [左边百分比, 宽度百分比] */
function barSegments(rule: Pick<WatchRule, 'startMin' | 'endMin'>): readonly (readonly [number, number])[] {
  const pct = (m: number) => (m / MINUTES_PER_DAY) * 100
  if (rule.startMin === 0 && rule.endMin === 0) return [[0, 100]]
  if (rule.endMin > rule.startMin) return [[pct(rule.startMin), pct(rule.endMin - rule.startMin)]]
  return [[0, pct(rule.endMin)], [pct(rule.startMin), 100 - pct(rule.startMin)]]
}

export function DayBar({ rule, dim = false, ticks = false }: {
  rule: Pick<WatchRule, 'startMin' | 'endMin'>
  dim?: boolean
  /** 下面标 0 6 12 18 24 */
  ticks?: boolean
}) {
  return (
    <View>
      <View style={styles.bar}>
        {barSegments(rule).map(([left, width]) => (
          <View key={left} style={[styles.barSeg, dim && styles.barSegDim, { left: `${left}%`, width: `${width}%` }]} />
        ))}
      </View>
      {ticks && (
        <View style={styles.ticks}>
          {[0, 6, 12, 18, 24].map((h) => <Text key={h} style={styles.tick}>{h}</Text>)}
        </View>
      )}
    </View>
  )
}

/** 规则用的名单里一共几项、其中几个是手机应用 */
function entryCounts(rule: WatchRule, presets: readonly WatchPreset[]): { readonly all: number; readonly phone: number } {
  const lists = [rule.presetId, rule.allowPresetId].map((id) => presets.find((p) => p.id === id)?.entries ?? [])
  return {
    all: lists.reduce((n, l) => n + l.length, 0),
    phone: lists.reduce((n, l) => n + l.filter((e) => isAppFor(e, 'android')).length, 0),
  }
}

export default function RuleCard({ rule, presets, used, canUse, now, onUse, onSettings }: {
  rule: WatchRule
  presets: readonly WatchPreset[]
  /** 这份协议在用它 */
  used: boolean
  /** 这份协议的条文现在能不能改（磨合期过了就不能） */
  canUse: boolean
  now: Date
  onUse: () => void
  onSettings: () => void
}) {
  const count = entryCounts(rule, presets)
  // 只按周几循环时把七天摆出来；带了「每隔几天」「每月几号」就写成一句
  const plainWeek = rule.recur.everyDays === null && rule.recur.monthDays.length === 0
  const everyDay = rule.recur.weekdays.length === 0
  const live = used && ruleNow(rule, now).active
  const countText = count.all === 0 ? '还没定管哪些' : `管 ${count.all} 项${count.phone > 0 ? `，手机上 ${count.phone} 个` : ''}`

  return (
    <Pressable
      onPress={onSettings}
      style={({ pressed }) => [styles.card, pressed && styles.cardPressed]}
      accessibilityLabel={`设置「${rule.name}」`}
    >
      <View style={styles.top}>
        <Text style={styles.name} numberOfLines={1}>{rule.name}</Text>
        <Text style={styles.use}>{used ? '本协议在用' : '本协议没用'}</Text>
        <Switch
          value={used}
          disabled={!canUse}
          onValueChange={onUse}
          trackColor={{ false: theme.line, true: alpha(theme.accent, 0.45) }}
          thumbColor={used ? theme.accent : '#FFFFFF'}
          accessibilityLabel={used ? `这份协议不再用「${rule.name}」` : `这份协议用「${rule.name}」`}
        />
      </View>

      <Text style={[styles.time, !used && styles.timeOff]}>{rangeText(rule)}</Text>
      <DayBar rule={rule} dim={!used} />

      <View style={styles.foot}>
        {plainWeek ? (
          <View style={styles.days}>
            {WEEKDAYS.map((d, i) => {
              const on = everyDay || rule.recur.weekdays.includes(i + 1)
              return (
                <View key={d} style={[styles.day, on && (used ? styles.dayOn : styles.dayOnDim)]}>
                  <Text style={[styles.dayText, on && styles.dayTextOn]}>{d}</Text>
                </View>
              )
            })}
          </View>
        ) : (
          <Text style={styles.note}>{ruleRecurText(rule.recur)}</Text>
        )}
        <Text style={styles.note}>{STRENGTH_META[rule.strength].label} · {countText}</Text>
      </View>

      <View style={styles.bottom}>
        {used ? (
          <View style={styles.statusWrap}>
            {live && <View style={styles.liveDot} />}
            <Text style={[styles.status, live && styles.statusLive]} numberOfLines={1}>{ruleNowText(rule, now)}</Text>
          </View>
        ) : (
          <Text style={[styles.note, styles.flex]} numberOfLines={2}>打开右上角的开关，这份协议就用它</Text>
        )}
        <View style={styles.settings}>
          <Text style={styles.settingsText}>设置</Text>
        </View>
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  card: {
    paddingHorizontal: 15, paddingTop: 12, paddingBottom: 12, borderRadius: 14,
    backgroundColor: theme.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
  },
  cardPressed: { backgroundColor: '#FAFAF8' },
  top: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  name: { flex: 1, minWidth: 0, fontSize: 15.5, fontWeight: '700', color: theme.ink },
  use: { fontSize: 11.5, color: theme.inkFaint },
  time: { marginTop: 6, fontFamily: fonts.mono, fontSize: 22, color: theme.ink, fontVariant: ['tabular-nums'] },
  timeOff: { color: theme.inkFaint },

  bar: { height: 6, marginTop: 9, borderRadius: 3, backgroundColor: theme.sunk, overflow: 'hidden' },
  barSeg: { position: 'absolute', top: 0, bottom: 0, backgroundColor: theme.accent },
  barSegDim: { backgroundColor: '#C9C8C2' },
  ticks: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 4 },
  tick: { fontFamily: fonts.mono, fontSize: 10, color: theme.inkFaint },

  foot: { marginTop: 10, gap: 7 },
  days: { flexDirection: 'row', gap: 4 },
  day: { width: 20, height: 20, borderRadius: 5, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.sunk },
  dayOn: { backgroundColor: theme.ink },
  dayOnDim: { backgroundColor: theme.inkFaint },
  dayText: { fontSize: 10.5, color: theme.inkFaint },
  dayTextOn: { color: '#FFFFFF', fontWeight: '700' },
  note: { fontSize: 12, color: theme.inkSoft },

  bottom: {
    marginTop: 10, paddingTop: 10, flexDirection: 'row', alignItems: 'center', gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.lineSoft,
  },
  statusWrap: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: ruleTone.live },
  status: { flexShrink: 1, fontSize: 12.5, fontWeight: '600', color: theme.inkSoft },
  statusLive: { color: ruleTone.live },
  settings: { height: 28, paddingHorizontal: 11, borderRadius: 8, justifyContent: 'center', backgroundColor: theme.sunk },
  settingsText: { fontSize: 12, fontWeight: '600', color: theme.ink },
})
