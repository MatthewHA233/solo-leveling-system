// ══════════════════════════════════════════════
// 协议志 · 协议的制定：改这份协议的地方（只读的呈现在 CharterDocument）。
//   最上面「现在」（ProtocolNow）：这份协议在哪一步、今天算不算数、电脑此刻在管什么。
//   下面按顺序四步，每步一个标题和一句说明（主人：「我们现在的规律作息协议，完全不知道怎么写」）：
//     一、为什么：来路（每行末尾的「＋」挑锚点句）
//     二、约定哪几条：条文，每条后面三选一定靠什么执行，电脑管的条文下面选用规则
//     三、电子设备怎么管：全部监督规则的卡片（RuleShelf），开关 = 这份协议用不用它
//     四、什么时候算数：一行循环和期限，点开才展开来改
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
import ProtocolNow from './ProtocolNow'
import ScheduleEditor from './ScheduleEditor'
import SourceColumns from './SourceColumns'
import type { CharterData } from './use-charter'
import type { ActivityPalette } from '../../../types'
import type { WatchLibrary } from '../rules/use-watch-library'
import BoundIslands from './BoundIslands'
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

function StepHead({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="pd-step">
      <h3 className="pd-shelf-title">{title}</h3>
      <span className="pl-hint">{hint}</span>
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

      <ProtocolNow view={view} rules={lib.rules} />

      <StepHead title="一、为什么" hint="这份协议为了什么。从笔记里的锚点句挑，可以先空着" />
      <SourceColumns sources={charter.sources} onChange={(sources) => save({ ...charter, sources })} />

      <StepHead title="二、约定哪几条" hint="每条一句短话，后面选谁来管：电脑管 = 到点按监督规则拦；Fairy 管 = 到时候 Fairy 来提醒；靠自己 = 不检查" />
      <div className="pd-edit-clauses">
        <ClauseList clauses={charter.clauses} lib={lib} editable={view.open} onChange={(clauses) => save({ ...charter, clauses })} />
      </div>

      <RuleShelf lib={lib} palette={palette} clauses={charter.clauses} editable={view.open} onClauses={(clauses) => save({ ...charter, clauses })} />

      <StepHead title="这份协议的一天" hint="昼夜表上属于它的浮岛和日程。协议不算数的日子它们不出现；到点没做上，当天自动往后安排" />
      <BoundIslands protocolId={protocolId} editable />

      <StepHead title="四、什么时候算数" hint="没设循环 = 每天；不设期限 = 一直算。点下面这一行改" />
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

      {view.since !== null && <VersionList protocolId={protocolId} />}
    </>
  )
}
