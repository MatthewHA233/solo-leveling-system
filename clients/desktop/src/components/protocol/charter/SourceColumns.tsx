// 章程 · 来路（制定时用）：和呈现时同一个版式，一行一种角色（来源愿景 / 支持观点 / 行动指南），后面是关联过来的锚点句。
//   句子住在笔记里，这里只记它的 id：显示时取笔记里现在的字，取不到（那句被删了）才用关联时存下的字。
//   每行末尾一个「＋」，点开在这一行下面从对应类别的锚点句里挑（可以按字找）。随时能加能去，不受磨合期限制。

import { useEffect, useMemo, useState } from 'react'
import { Plus, X } from 'lucide-react'
import { findSentences, type SentenceHit } from '../../../lib/notes-api'
import { ROLE_META, SOURCE_ROLES, type CharterSource, type SourceRole } from '../../../lib/protocol-charter-api'

const PICK_LIMIT = 80

function SentencePicker({ role, taken, onPick, onClose }: {
  role: SourceRole
  taken: ReadonlySet<string>
  onPick: (hit: SentenceHit) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<readonly SentenceHit[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const meta = ROLE_META[role]

  useEffect(() => {
    let alive = true
    findSentences({ category: meta.category, query: query.trim() || undefined, limit: PICK_LIMIT })
      .then((list) => { if (alive) { setHits(list); setError(null) } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [meta.category, query])

  const free = (hits ?? []).filter((h) => !taken.has(h.blockId))

  return (
    <div className="pd-picker">
      <input
        className="pl-input"
        autoFocus
        value={query}
        placeholder={`在你的${meta.categoryLabel}锚点句里找`}
        aria-label={`找${meta.categoryLabel}锚点句`}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') onClose() }}
      />
      {error && <div className="pl-warn" style={{ marginTop: 6 }}>{error}</div>}
      <div className="pd-picker-list">
        {hits !== null && free.length === 0 && (
          <div className="pl-hint" style={{ padding: '8px 4px' }}>
            {query.trim() ? '没有找到' : `笔记里还没有${meta.categoryLabel}锚点句。跟 Fairy 说出来，它会帮你记下`}
          </div>
        )}
        {free.map((h) => (
          <button key={h.blockId} type="button" className="pd-pick" onClick={() => onPick(h)}>
            <span>{h.text}</span>
            <span className="pd-pick-anchor">#{h.anchorTitle}</span>
          </button>
        ))}
      </div>
    </div>
  )
}

export default function SourceColumns({ sources, onChange }: {
  sources: readonly CharterSource[]
  onChange: (next: readonly CharterSource[]) => void
}) {
  const [picking, setPicking] = useState<SourceRole | null>(null)
  /** 笔记里这些句子现在的字：句子 id → 字 */
  const [live, setLive] = useState<ReadonlyMap<string, string>>(new Map())

  const idsKey = sources.map((s) => s.sentenceId).join(',')
  useEffect(() => {
    if (!idsKey) return
    let alive = true
    findSentences({ limit: 200 })
      .then((list) => { if (alive) setLive(new Map(list.map((h) => [h.blockId, h.text]))) })
      .catch(() => { /* 取不到就用关联时存下的字 */ })
    return () => { alive = false }
  }, [idsKey])

  const taken = useMemo(() => new Set(sources.map((s) => s.sentenceId)), [sources])

  const add = (role: SourceRole, hit: SentenceHit) => {
    onChange([...sources, { role, anchorId: hit.anchorId, sentenceId: hit.blockId, text: hit.text }])
    setPicking(null)
  }

  // 句子跨三行连着编号，和呈现时一样
  let no = 0
  return (
    <div className="pd-sources">
      {SOURCE_ROLES.map((role) => {
        const list = sources.filter((s) => s.role === role)
        return (
          <div key={role}>
            <div className="pd-source-row">
              <span className="pd-source-role">{ROLE_META[role].label}</span>
              <div className="pd-source-body">
                {list.map((s) => {
                  no += 1
                  return (
                    <div key={s.sentenceId} className="pd-source-item">
                      <span className="pd-source-no">{no}.</span>
                      <span className="pd-source-text">{live.get(s.sentenceId) ?? s.text}</span>
                      <button
                        type="button"
                        className="pl-chip-btn pd-hover-btn"
                        aria-label="去掉这一句"
                        onClick={() => onChange(sources.filter((x) => x.sentenceId !== s.sentenceId))}
                      >
                        <X size={11} />
                      </button>
                    </div>
                  )
                })}
                {list.length === 0 && picking !== role && (
                  <span className="pd-source-empty">{role === 'vision' ? '这份协议为了什么？从你的动机里挑一句' : '没有'}</span>
                )}
              </div>
              <button
                type="button"
                className="pd-plus"
                aria-label={`加一句${ROLE_META[role].label}`}
                aria-pressed={picking === role}
                onClick={() => setPicking(picking === role ? null : role)}
              >
                <Plus size={14} />
              </button>
            </div>
            {picking === role && (
              <SentencePicker role={role} taken={taken} onPick={(hit) => add(role, hit)} onClose={() => setPicking(null)} />
            )}
          </div>
        )
      })}
    </div>
  )
}
