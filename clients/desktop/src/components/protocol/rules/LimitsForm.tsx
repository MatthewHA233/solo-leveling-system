// 监督规则 · 一个条目的限制（可以同时定几样）：连续用多久歇多久、这一段里几次、当天累计多久、当天几次、交给 AI 管控。
//   数字在失焦时交出去，空 = 不限。交给 AI 管控时，下面接着是判断模型（SmartJudge：Key、渠道、照这句初衷试判）。

import { useState } from 'react'
import type { EntryLimits } from '../../../lib/watch-rules-api'
import SmartJudge from './SmartJudge'

const MINUTES_MAX = 24 * 60
const TIMES_MAX = 200

function numberOrNull(raw: string, max: number): number | null {
  const n = Math.floor(Number(raw))
  return raw.trim() !== '' && Number.isFinite(n) && n >= 1 && n <= max ? n : null
}

/** 一个小数字框：失焦时把值交出去（空 = 不限） */
function NumberBox({ value, max, label, onCommit }: {
  value: number | null
  max: number
  label: string
  onCommit: (n: number | null) => void
}) {
  return (
    <input
      key={String(value)}
      className="pl-input"
      type="number"
      min={1}
      max={max}
      style={{ width: 70 }}
      defaultValue={value ?? ''}
      placeholder="—"
      aria-label={label}
      onBlur={(e) => { const n = numberOrNull(e.target.value, max); if (n !== value) onCommit(n) }}
    />
  )
}

export default function LimitsForm({ limits, app, onChange }: {
  limits: EntryLimits
  /** 这一项是应用时的 exe 名：试判时当前台应用 */
  app?: string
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

  return (
    <div className="wr-limits">
      <div className="wr-row">
        <span className="pl-hint">连续用</span>
        <NumberBox value={streakUse} max={MINUTES_MAX} label="连续用几分钟" onCommit={(n) => commitStreak(n, streakRest)} />
        <span className="pl-hint">分钟，歇</span>
        <NumberBox value={streakRest} max={MINUTES_MAX} label="歇几分钟" onCommit={(n) => commitStreak(streakUse, n)} />
        <span className="pl-hint">分钟</span>
      </div>
      <div className="wr-row">
        <span className="pl-hint">规则生效的这一段里，最多</span>
        <NumberBox value={limits.sessionTimes} max={TIMES_MAX} label="这一段里几次" onCommit={(n) => onChange({ ...limits, sessionTimes: n })} />
        <span className="pl-hint">次</span>
      </div>
      <div className="wr-row">
        <span className="pl-hint">当天累计</span>
        <NumberBox value={limits.dayMinutes} max={MINUTES_MAX} label="当天累计几分钟" onCommit={(n) => onChange({ ...limits, dayMinutes: n })} />
        <span className="pl-hint">分钟；当天最多</span>
        <NumberBox value={limits.dayTimes} max={TIMES_MAX} label="当天几次" onCommit={(n) => onChange({ ...limits, dayTimes: n })} />
        <span className="pl-hint">次</span>
      </div>
      <div className="wr-row">
        <span className="pl-hint">智能弹性 AI 管控</span>
        <input
          key={limits.smart?.intent ?? ''}
          className="pl-input"
          style={{ flex: 1, minWidth: 180 }}
          defaultValue={limits.smart?.intent ?? ''}
          placeholder="写一句初衷，放不放交给 AI 照它判（留空 = 不用）"
          aria-label="AI 管控的初衷"
          onBlur={(e) => {
            const intent = e.target.value.trim()
            if (intent === (limits.smart?.intent ?? '')) return
            onChange({ ...limits, smart: intent ? { intent, maxMinutes: limits.smart?.maxMinutes ?? null } : null })
          }}
        />
        {limits.smart && (
          <>
            <span className="pl-hint">最长</span>
            <NumberBox
              value={limits.smart.maxMinutes}
              max={MINUTES_MAX}
              label="AI 管控最长几分钟"
              onCommit={(n) => onChange({ ...limits, smart: { intent: limits.smart?.intent ?? '', maxMinutes: n } })}
            />
            <span className="pl-hint">分钟</span>
          </>
        )}
      </div>
      {limits.smart && <SmartJudge intent={limits.smart.intent} app={app} />}
    </div>
  )
}
