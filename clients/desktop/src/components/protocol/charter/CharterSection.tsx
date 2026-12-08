// ══════════════════════════════════════════════
// 协议志 · 协议的制定：改这份协议的地方（只读的呈现在 CharterDocument）。
//   和呈现同一个版式，直接在上面改：来路（每行末尾的「＋」挑锚点句）、条文（点图标换执行方式，设备条文下面是它调用的监督规则）、
//   一行「什么时候做」点开才展开期限和循环；再下面是「监督规则」一节（RuleShelf），一直都在：全部规则的卡片，新建和改都在这里。
//   设计见 docs/协议志梳理/05；数据在 lib/protocol-charter-api.ts（后端 protocol_charter.rs）。
//   磨合期：写下第一条条文起 3 天，这里随便改；过了以后条文、期限、循环只读，要改跟 Fairy 说理由（来路随时能改）。
//   每次改动后端留一版，最下面「改动记录」能翻。
// ══════════════════════════════════════════════

import { useState } from 'react'
import { ChevronDown, ChevronRight, X } from 'lucide-react'
import { formatNoteTime } from '../../notes/note-model'
import {
  clauseOrdinal, fetchCharterVersions, recurText, termText, TOOL_META, type CharterVersion,
} from '../../../lib/protocol-charter-api'
import ClauseList from './ClauseList'
import { RuleShelf } from './ClauseRules'
import ScheduleEditor from './ScheduleEditor'
import SourceColumns from './SourceColumns'
import type { CharterData } from './use-charter'
import type { ActivityPalette } from '../../../types'
import type { WatchLibrary } from '../rules/use-watch-library'
import './charter.css'

function VersionList({ protocolId }: { protocolId: string }) {
  const [open, setOpen] = useState(false)
  const [versions, setVersions] = useState<readonly CharterVersion[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next) {
      fetchCharterVersions(protocolId)
        .then((list) => { setVersions(list); setError(null) })
        .catch((e) => setError(e instanceof Error ? e.message : String(e)))
    }
  }

  return (
    <div className="pl-section">
      <button type="button" className="pl-fold" onClick={toggle}>
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} 改动记录
      </button>
      {open && error && <div className="pl-warn" style={{ marginTop: 8 }}>{error}</div>}
      {open && versions !== null && versions.length === 0 && <div className="pl-hint" style={{ marginTop: 8 }}>还没有改动</div>}
      {open && versions?.map((v) => (
        <div key={v.id} className="pc-version">
          <div className="pc-version-head">
            <span>{formatNoteTime(v.at)}</span>
            <span>{v.via === 'fairy' ? '经 Fairy 改' : '你改的'}</span>
            {v.reason && <span className="pc-version-reason">理由：{v.reason}</span>}
          </div>
          {v.charter.clauses.length === 0
            ? <div className="pl-hint">没有条文</div>
            : v.charter.clauses.map((c, i) => (
              <div key={c.id} className="pc-version-clause">
                {clauseOrdinal(i)}、{c.text}<span className="pl-hint">〔{TOOL_META[c.tool].label}〕</span>
              </div>
            ))}
          <div className="pl-hint">{recurText(v.charter.recur)}</div>
        </div>
      ))}
    </div>
  )
}

export default function CharterSection({ protocolId, data, lib, palette }: {
  protocolId: string
  data: CharterData
  /** 全局的监督规则和名单：设备条文在这里调用、新建、改 */
  lib: WatchLibrary
  palette: ActivityPalette
}) {
  const { view, error, clearError, save } = data
  const [scheduleOpen, setScheduleOpen] = useState(false)

  if (!view) {
    return <div className="pl-hint" style={{ marginTop: 14 }}>{error ?? '读取章程…'}</div>
  }
  const { charter } = view
  const trialNote = view.since === null
    ? '写下第一条起有 3 天磨合期，随便改'
    : view.open
      ? `磨合期到 ${formatNoteTime(view.trialUntil)}，这之前随便改`
      : '磨合期已过：条文和时间要改，跟 Fairy 说理由'

  return (
    <>
      {error && (
        <div className="pl-error" style={{ marginTop: 14 }}>
          <span style={{ flex: 1 }}>{error}</span>
          <button type="button" className="pl-chip-btn" aria-label="关闭提示" onClick={clearError}><X size={12} /></button>
        </div>
      )}

      <SourceColumns sources={charter.sources} onChange={(sources) => save({ ...charter, sources })} />

      <div className="pd-edit-clauses">
        <ClauseList clauses={charter.clauses} lib={lib} editable={view.open} onChange={(clauses) => save({ ...charter, clauses })} />
      </div>

      {/* 什么时候做：平时就是一行字，点它才展开来改 */}
      <button type="button" className="pd-foot pd-foot-btn" aria-expanded={scheduleOpen} disabled={!view.open} onClick={() => setScheduleOpen((v) => !v)}>
        {recurText(charter.recur)} · {termText(view)}
        <span className="pd-foot-note">{trialNote}</span>
      </button>
      {scheduleOpen && view.open && (
        <div className="pd-schedule">
          <ScheduleEditor
            view={view}
            editable
            onTerm={(term) => save({ ...charter, term })}
            onRecur={(recur) => save({ ...charter, recur })}
          />
        </div>
      )}

      <RuleShelf lib={lib} palette={palette} />

      {view.since !== null && <VersionList protocolId={protocolId} />}
    </>
  )
}
