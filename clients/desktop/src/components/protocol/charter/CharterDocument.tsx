// ══════════════════════════════════════════════
// 协议志 · 协议的呈现：这份协议本身，只读。改它去「制定」（CharterSection）。
//   名字 → 来路（来源愿景 / 支持观点 / 行动指南，句子连着编号）→ 编号的条文（前面是执行方式的图标，
//   电子设备监督的条文后面带着它调用的监督规则）→ 一行期限、循环、磨合期。
//   来路的字取笔记里现在的那句，取不到才用关联时存下的。
// ══════════════════════════════════════════════

import { useEffect, useState } from 'react'
import { formatNoteTime } from '../../notes/note-model'
import { findSentences } from '../../../lib/notes-api'
import {
  clauseOrdinal, recurText, ROLE_META, SOURCE_ROLES, termText, TOOL_META, type CharterView,
} from '../../../lib/protocol-charter-api'
import { rangeText, ruleRecurText, STRENGTH_META, type WatchRule } from '../../../lib/watch-rules-api'
import ProtocolNow from './ProtocolNow'
import ToolIcon from './ToolIcon'
import BoundIslands from './BoundIslands'
import './charter.css'

const ICON_SIZE = 16

function footLine(view: CharterView): string {
  const parts = [recurText(view.charter.recur), termText(view)]
  if (view.since !== null) parts.push(view.open ? `磨合期到 ${formatNoteTime(view.trialUntil)}` : '磨合期已过')
  return parts.join(' · ')
}

export default function CharterDocument({ name, view, rules }: {
  name: string
  view: CharterView
  rules: readonly WatchRule[]
}) {
  const { charter } = view
  /** 笔记里这些句子现在的字：句子 id → 字 */
  const [live, setLive] = useState<ReadonlyMap<string, string>>(new Map())

  const idsKey = charter.sources.map((s) => s.sentenceId).join(',')
  useEffect(() => {
    if (!idsKey) return
    let alive = true
    findSentences({ limit: 200 })
      .then((list) => { if (alive) setLive(new Map(list.map((h) => [h.blockId, h.text]))) })
      .catch(() => { /* 取不到就用关联时存下的字 */ })
    return () => { alive = false }
  }, [idsKey])

  // 来路的句子跨三栏连着编号（1、2 是愿景，3 是观点……）
  let sourceNo = 0
  const empty = charter.sources.length === 0 && charter.clauses.length === 0

  return (
    <article>
      <h2 className="pd-title">{name}</h2>
      <ProtocolNow view={view} rules={rules} />

      {empty && <div className="pl-hint" style={{ marginTop: 14 }}>还是空的。跟 Fairy 说你想立什么，它来起草；或者点右上角「制定」自己写。</div>}

      {charter.sources.length > 0 && (
        <div className="pd-sources">
          {SOURCE_ROLES.map((role) => {
            const list = charter.sources.filter((s) => s.role === role)
            if (list.length === 0) return null
            return (
              <div key={role} className="pd-source-row">
                <span className="pd-source-role">{ROLE_META[role].label}</span>
                <div className="pd-source-body">
                  {list.map((s) => {
                    sourceNo += 1
                    return (
                      <div key={s.sentenceId} className="pd-source-item">
                        <span className="pd-source-no">{sourceNo}.</span>
                        <span className="pd-source-text">{live.get(s.sentenceId) ?? s.text}</span>
                      </div>
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      )}

      {charter.clauses.length > 0 && (
        <div className="pd-clauses">
          {charter.clauses.map((c, i) => {
            const called = c.ruleIds.map((id) => rules.find((r) => r.id === id)).filter((r): r is WatchRule => r !== undefined)
            return (
              <div key={c.id} className="pd-clause">
                <span className="pd-clause-no">{clauseOrdinal(i)}、</span>
                <span className="pd-clause-tool" data-tool={c.tool} title={c.tool === 'none' ? undefined : TOOL_META[c.tool].label}>
                  <ToolIcon tool={c.tool} size={ICON_SIZE} />
                </span>
                <div className="pd-clause-body">
                  <div className="pd-clause-text">{c.text}</div>
                  {c.tool === 'device' && called.length === 0 && <div className="pd-rule pd-rule-missing">还没选用监督规则，电脑不会管</div>}
                  {called.map((r) => (
                    <div key={r.id} className="pd-rule" data-off={r.enabled ? undefined : '1'}>
                      <span className="pd-rule-name">{r.name}</span>
                      <span>{rangeText(r)} · {ruleRecurText(r.recur)} · {STRENGTH_META[r.strength].label}{r.enabled ? '' : ' · 关着'}</span>
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <BoundIslands protocolId={view.protocolId} editable={false} />

      {!empty && <div className="pd-foot">{footLine(view)}</div>}
    </article>
  )
}
