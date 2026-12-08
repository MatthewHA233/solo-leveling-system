// ══════════════════════════════════════════════
// 协议志 · 复盘：顶栏选的那一天，安排换过几版（A → B → C）、开过哪些小道、判断模型都判了什么
//   （主人：「每次放行都记一笔，写明理由，晚上复盘能看到」）
//   只看不改。数据：当天的方案 lib/islands/day-plan-api.ts，小道和判断 lib/protocol-pass.ts
// ══════════════════════════════════════════════

import { useEffect, useState } from 'react'
import { useSelectedDay } from '../../../lib/selected-day'
import { minuteToHHmm } from '../../../lib/islands/island-model'
import { EMPTY_DAY_PLAN, planLabel } from '../../../lib/islands/day-plan'
import type { DayPlan } from '../../../lib/islands/day-plan'
import { fetchDayPlan } from '../../../lib/islands/day-plan-api'
import { PASS_CLOSE_TEXT, fetchDayJudgments, fetchPasses } from '../../../lib/protocol-pass'
import type { DayJudgment, ProtocolPass } from '../../../lib/protocol-pass'
import '../lock/lock.css'
import './review.css'

const AUTHOR_TEXT = { auto: '自动换的', fairy: 'Fairy 调的', user: '自己调的' } as const
const VERDICT_TEXT: Readonly<Record<string, string>> = { on: '符合', adjacent: '沾边', off: '无关', unsure: '没把握' }
const ACTION_TEXT: Readonly<Record<string, string>> = { warn: '提醒了', squeeze: '收起了窗口', ask: '让 Fairy 去问', close: '收回了小道' }
const VERDICT_ORDER = ['on', 'adjacent', 'off', 'unsure'] as const
/** 判断记录先只列这么多条，其余点开再看 */
const JUDGMENTS_SHOWN = 30

const clock = (at: string) => at.slice(11, 16)

interface Loaded {
  readonly day: string
  readonly plan: DayPlan
  readonly passes: readonly ProtocolPass[]
  readonly judgments: readonly DayJudgment[]
}

export default function ReviewView() {
  const day = useSelectedDay()
  const [data, setData] = useState<Loaded | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [showAll, setShowAll] = useState(false)

  useEffect(() => {
    let alive = true
    setShowAll(false)
    Promise.all([
      fetchDayPlan(new Date(`${day}T00:00:00`)).catch(() => EMPTY_DAY_PLAN),
      fetchPasses(day),
      fetchDayJudgments(day),
    ])
      .then(([plan, passes, judgments]) => { if (alive) { setData({ day, plan, passes, judgments }); setError(null) } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [day])

  const loaded = data?.day === day ? data : null
  const counts = new Map<string, number>()
  for (const j of loaded?.judgments ?? []) counts.set(j.verdict, (counts.get(j.verdict) ?? 0) + 1)
  // 有动作的（提醒、收窗口、问、收回）排在前面看得到，其余按时间
  const judgments = loaded ? (showAll ? loaded.judgments : loaded.judgments.slice(0, JUDGMENTS_SHOWN)) : []

  return (
    <div className="pl-main rv-root">
      <div className="pl-live-label">复盘</div>
      <div className="pl-live-name" style={{ fontSize: 22 }}>{day}</div>
      <div className="pl-hint" style={{ marginTop: 6 }}>换一天用顶栏的日历。这里只看，不能改</div>
      {error && <div className="pl-error" style={{ marginTop: 12 }}>{error}</div>}

      <div className="pl-section">
        <div className="pl-section-head">
          <span className="pl-section-title">安排换过几版</span>
          <span className="pl-hint">浮岛和日程哪一条到点没做上，会自动往后安排</span>
        </div>
        {loaded && loaded.plan.versions.length === 0 && (
          <div className="rv-empty">{loaded.plan.autoOff ? '这一天关了自动换方案，一直是 A' : '一直是 A：没有哪条到点没做上，或者这一天没有安排'}</div>
        )}
        {loaded?.plan.versions.map((v) => (
          <div key={v.seq} className="rv-row">
            <span className="rv-time">{minuteToHHmm(v.atMinute)}</span>
            <span className="rv-mark">{planLabel(v.seq)}</span>
            <span className="rv-body">{v.reason || '没写原因'}<span className="pl-hint">　{AUTHOR_TEXT[v.by]}</span></span>
          </div>
        ))}
      </div>

      <div className="pl-section">
        <div className="pl-section-head">
          <span className="pl-section-title">开过的小道</span>
          <span className="pl-hint">锁着的时候你说了理由、Fairy 临时放行的</span>
        </div>
        {loaded && loaded.passes.length === 0 && <div className="rv-empty">这一天没开过小道</div>}
        {loaded?.passes.map((p) => (
          <div key={p.id} className="rv-row">
            <span className="rv-time">{clock(p.openedAt)}{p.closedAt ? `–${clock(p.closedAt)}` : ''}</span>
            <span className="rv-body">
              <b>{p.target}</b>
              <span className="pl-hint">　{p.sessionName ? `「${p.sessionName}」期间　` : ''}{p.closedAt ? PASS_CLOSE_TEXT[p.closeReason ?? ''] ?? '已收回' : '还开着'}{p.driftCount > 0 ? `　被看成跑偏 ${p.driftCount} 次` : ''}</span>
              <div className="rv-reason">理由：{p.reason}</div>
            </span>
          </div>
        ))}
      </div>

      <div className="pl-section">
        <div className="pl-section-head">
          <span className="pl-section-title">判断模型判了什么</span>
          <span className="pl-hint">交给 AI 管控的项和开着的小道在前台时，每次判断一条</span>
        </div>
        {loaded && loaded.judgments.length === 0 && <div className="rv-empty">这一天没有判断记录</div>}
        {loaded && loaded.judgments.length > 0 && (
          <div className="pl-tally" style={{ marginTop: 0, marginBottom: 8 }}>
            <span>共 <b>{loaded.judgments.length}</b> 次</span>
            {VERDICT_ORDER.filter((v) => counts.has(v)).map((v) => <span key={v}>{VERDICT_TEXT[v]} <b>{counts.get(v)}</b></span>)}
          </div>
        )}
        {judgments.map((j, i) => (
          <div key={`${j.at}-${i}`} className="rv-row" data-quiet={j.action === 'none' ? '1' : undefined}>
            <span className="rv-time">{clock(j.at)}</span>
            <span className="rv-mark" data-verdict={j.verdict}>{VERDICT_TEXT[j.verdict] ?? j.verdict}</span>
            <span className="rv-body">
              {j.title || j.app}
              <span className="pl-hint">　{j.host ?? j.app}{ACTION_TEXT[j.action] ? `　${ACTION_TEXT[j.action]}` : ''}</span>
            </span>
          </div>
        ))}
        {loaded && !showAll && loaded.judgments.length > JUDGMENTS_SHOWN && (
          <button type="button" className="pl-fold" style={{ marginTop: 8 }} onClick={() => setShowAll(true)}>
            还有 {loaded.judgments.length - JUDGMENTS_SHOWN} 条，全部列出来
          </button>
        )}
      </div>
    </div>
  )
}
