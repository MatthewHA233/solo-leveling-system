// 章程 · 条文（制定时用）：编号的短句，每条前面一个图标说明靠什么执行（电子设备监督 / AI 主动干预 / 靠自己没有图标）。
//   电子设备监督的条文下面一排小键：每条监督规则一个，按下去 = 这一条调用它（规则在下面「监督规则」一节里新建和改）。
//   能改的时候（还没立，或者在磨合期里）：点图标换执行方式，字在失焦时保存，清空一条 = 删掉它，最下面一行加新的。
//   磨合期过了：只读，要改跟 Fairy 说理由。

import { useState } from 'react'
import { X } from 'lucide-react'
import Tooltip from '../../Tooltip'
import {
  CLAUSE_TOOLS, TOOL_META, clauseOrdinal, type CharterClause, type ClauseTool,
} from '../../../lib/protocol-charter-api'
import type { WatchLibrary } from '../rules/use-watch-library'
import { ClauseRuleChips } from './ClauseRules'
import ToolIcon from './ToolIcon'

function nextTool(tool: ClauseTool): ClauseTool {
  return CLAUSE_TOOLS[(CLAUSE_TOOLS.indexOf(tool) + 1) % CLAUSE_TOOLS.length]
}

export default function ClauseList({ clauses, lib, editable, onChange }: {
  clauses: readonly CharterClause[]
  lib: WatchLibrary
  editable: boolean
  onChange: (next: readonly CharterClause[]) => void
}) {
  const [draft, setDraft] = useState('')

  const patch = (id: string, change: Partial<CharterClause>) =>
    onChange(clauses.map((c) => (c.id === id ? { ...c, ...change } : c)))

  const commitText = (clause: CharterClause, raw: string) => {
    const text = raw.trim()
    if (text === clause.text) return
    // 清空 = 删掉这一条
    onChange(text ? clauses.map((c) => (c.id === clause.id ? { ...c, text } : c)) : clauses.filter((c) => c.id !== clause.id))
  }

  const switchTool = (clause: CharterClause) => {
    const tool = nextTool(clause.tool)
    // 只有电子设备监督的条文能调用规则
    patch(clause.id, { tool, ruleIds: tool === 'device' ? clause.ruleIds : [] })
  }

  const addDraft = () => {
    const text = draft.trim()
    if (!text) return
    onChange([...clauses, { id: crypto.randomUUID(), text, tool: 'none', ruleIds: [] }])
    setDraft('')
  }

  return (
    <div className="pc-clauses">
      {clauses.length === 0 && !editable && <div className="pl-hint">还没有条文</div>}
      {clauses.map((c, i) => (
        <div key={c.id}>
          <div className="pc-clause">
            <span className="pc-clause-no">{clauseOrdinal(i)}、</span>
            <Tooltip content={`${TOOL_META[c.tool].label}：${TOOL_META[c.tool].desc}${editable ? '（点一下换）' : ''}`}>
              <button
                type="button"
                className="pc-tool"
                data-tool={c.tool}
                disabled={!editable}
                aria-label={`执行方式：${TOOL_META[c.tool].label}`}
                onClick={() => switchTool(c)}
              >
                <ToolIcon tool={c.tool} />
              </button>
            </Tooltip>
            {editable ? (
              <>
                <input
                  key={`${c.id}:${c.text}`}
                  className="pc-clause-input"
                  defaultValue={c.text}
                  aria-label={`第${clauseOrdinal(i)}条`}
                  onBlur={(e) => commitText(c, e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur() }}
                />
                <button type="button" className="pl-chip-btn" aria-label="删掉这一条" onClick={() => onChange(clauses.filter((x) => x.id !== c.id))}>
                  <X size={11} />
                </button>
              </>
            ) : (
              <span className="pc-clause-text">{c.text}</span>
            )}
          </div>
          {c.tool === 'device' && (
            <ClauseRuleChips clause={c} lib={lib} editable={editable} onChange={(ruleIds) => patch(c.id, { ruleIds })} />
          )}
        </div>
      ))}
      {editable && (
        <div className="pc-clause">
          <span className="pc-clause-no">{clauseOrdinal(clauses.length)}、</span>
          <span className="pc-tool" data-tool="none" aria-hidden><ToolIcon tool="none" /></span>
          <input
            className="pc-clause-input"
            value={draft}
            placeholder="加一条：一句短话"
            aria-label="新的一条条文"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={addDraft}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) addDraft() }}
          />
        </div>
      )}
    </div>
  )
}
