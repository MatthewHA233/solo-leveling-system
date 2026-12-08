// 监督规则 · 一条规则的卡片：名字、时段（一行大读数 + 一条 24 小时的带子）、哪些天、强度、管几项，右上角是开关。
//   点卡片展开来改（RulePanel）。规则是全局的：几份协议可以调用同一条。

import {
  rangeText, ruleRecurText, STRENGTH_META, type WatchPreset, type WatchRule,
} from '../../../lib/watch-rules-api'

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

export function Switch({ on, label, onToggle }: { on: boolean; label: string; onToggle: () => void }) {
  return (
    <button
      type="button"
      className="wr-switch"
      role="switch"
      aria-checked={on}
      aria-label={label}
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

export default function RuleCard({ rule, presets, open, onOpen, onToggle }: {
  rule: WatchRule
  presets: readonly WatchPreset[]
  open: boolean
  onOpen: () => void
  onToggle: () => void
}) {
  const count = entryCount(rule, presets)
  // 只按周几循环时把七天摆出来；带了「每隔几天」「每月几号」就写成一句
  const plainWeek = rule.recur.everyDays === null && rule.recur.monthDays.length === 0
  const everyDay = rule.recur.weekdays.length === 0
  return (
    <div
      role="button"
      tabIndex={0}
      className="wr-card"
      data-off={rule.enabled ? undefined : '1'}
      data-open={open ? '1' : undefined}
      aria-expanded={open}
      onClick={onOpen}
      onKeyDown={(e) => { if (e.key === 'Enter') onOpen() }}
    >
      <div className="wr-card-top">
        <span className="wr-card-name">{rule.name}</span>
        <Switch on={rule.enabled} label={rule.enabled ? `关掉「${rule.name}」` : `打开「${rule.name}」`} onToggle={onToggle} />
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
    </div>
  )
}
