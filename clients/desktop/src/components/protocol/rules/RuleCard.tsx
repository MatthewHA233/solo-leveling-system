// 监督规则 · 一条规则的卡片：名字、时段（一行大读数 + 一条 24 小时的带子）、哪些天、强度、管几项。
//   右上角的开关 =「这份协议用不用这条规则」（打开就算这份协议调用了它，见 ../charter/ClauseRules.tsx）；
//   用着的写出此刻在不在管、下次几点开始。改规则本身按右下角的「设置」键，在弹窗里改（RuleDialog）。
//   规则是全局的：几份协议可以用同一条。

import { SlidersHorizontal } from 'lucide-react'
import {
  rangeText, ruleRecurText, STRENGTH_META, type WatchPreset, type WatchRule,
} from '../../../lib/watch-rules-api'
import { ruleNow, ruleNowText } from '../../../lib/watch-rule-time'

const MINUTES_PER_DAY = 24 * 60
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']

/** 时段在 24 小时带子上占的几段（跨半夜是两段），每段 [左边百分比, 宽度百分比] */
function barSegments(rule: Pick<WatchRule, 'startMin' | 'endMin'>): readonly (readonly [number, number])[] {
  const pct = (m: number) => (m / MINUTES_PER_DAY) * 100
  if (rule.startMin === 0 && rule.endMin === 0) return [[0, 100]]
  if (rule.endMin > rule.startMin) return [[pct(rule.startMin), pct(rule.endMin - rule.startMin)]]
  return [[0, pct(rule.endMin)], [pct(rule.startMin), 100 - pct(rule.startMin)]]
}

export function DayBar({ rule }: { rule: Pick<WatchRule, 'startMin' | 'endMin'> }) {
  return (
    <div className="wr-bar" aria-hidden>
      {barSegments(rule).map(([left, width]) => (
        <span key={left} className="wr-bar-seg" style={{ left: `${left}%`, width: `${width}%` }} />
      ))}
    </div>
  )
}

export function Switch({ on, label, disabled = false, onToggle }: { on: boolean; label: string; disabled?: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="wr-switch"
      role="switch"
      aria-checked={on}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => { e.stopPropagation(); onToggle() }}
    >
      <span className="wr-switch-knob" />
    </button>
  )
}

function entryCount(rule: WatchRule, presets: readonly WatchPreset[]): number {
  return [rule.presetId, rule.allowPresetId]
    .map((id) => presets.find((p) => p.id === id)?.entries.length ?? 0)
    .reduce((a, b) => a + b, 0)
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
  const count = entryCount(rule, presets)
  // 只按周几循环时把七天摆出来；带了「每隔几天」「每月几号」就写成一句
  const plainWeek = rule.recur.everyDays === null && rule.recur.monthDays.length === 0
  const everyDay = rule.recur.weekdays.length === 0
  return (
    <div className="wr-card" data-off={used ? undefined : '1'}>
      <div className="wr-card-top">
        <span className="wr-card-name">{rule.name}</span>
        <span className="wr-card-use">{used ? '本协议在用' : '本协议没用'}</span>
        <Switch
          on={used}
          disabled={!canUse}
          label={used ? `这份协议不再用「${rule.name}」` : `这份协议用「${rule.name}」`}
          onToggle={onUse}
        />
      </div>
      <div className="wr-card-time">{rangeText(rule)}</div>
      <DayBar rule={rule} />
      <div className="wr-card-foot">
        {plainWeek ? (
          <span className="wr-days">
            {WEEKDAYS.map((d, i) => <i key={d} data-on={everyDay || rule.recur.weekdays.includes(i + 1) ? '1' : undefined}>{d}</i>)}
          </span>
        ) : (
          <span className="wr-card-note">{ruleRecurText(rule.recur)}</span>
        )}
        <span className="wr-card-note">{STRENGTH_META[rule.strength].label} · {count > 0 ? `管 ${count} 项` : '还没定管哪些'}</span>
      </div>
      <div className="wr-card-bottom">
        {used
          ? <span className="wr-card-status" data-live={ruleNow(rule, now).active ? '1' : undefined}>{ruleNowText(rule, now)}</span>
          : <span className="wr-card-note">打开右上角的开关，这份协议就用它</span>}
        <button type="button" className="ti-key wr-small wr-card-settings" aria-label={`设置「${rule.name}」`} onClick={onSettings}>
          <SlidersHorizontal size={12} /> 设置
        </button>
      </div>
    </div>
  )
}
