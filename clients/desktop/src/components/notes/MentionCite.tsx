// 一处「提到」点开以后的样子：先旁观（它前后说了什么），再把它引到这个锚点的某一句上。
//   引到已有的一句：点那一句。还没有合适的句子：就地写一句新的（可以挂在某个问题底下），写完直接引过去。
//   数据动作在 anchor-cite.ts / anchor-outline.ts。

import { useEffect, useState } from 'react'
import { ArrowUpRight, CircleHelp, Plus } from 'lucide-react'
import type { Mention } from '../../lib/notes-api'
import { citeMention, fetchMentionContext, type MentionContext } from './anchor-cite'
import { addOutlineBlock, fetchOutline, type OutlineNode } from './anchor-outline'
import AnchorWordText from './AnchorWordText'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR } from './note-visuals'
import { openNotePage } from './notes-store'

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const SENTENCE_MAX_CHARS = 300

export default function MentionCite({ anchorId, title, mention, readOnly, onCited }: {
  readonly anchorId: string
  readonly title: string
  readonly mention: Mention
  readonly readOnly: boolean
  /** 引过去了（或只标成了锚点）：外面把这一处标成已引 */
  readonly onCited: () => void
}) {
  const [context, setContext] = useState<MentionContext | null>(null)
  const [outline, setOutline] = useState<readonly OutlineNode[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 正在哪个问题底下写新的一句：'' = 不挂在问题底下；null = 没在写
  const [writingUnder, setWritingUnder] = useState<string | null>(null)
  const word = mention.word || title

  useEffect(() => {
    let alive = true
    Promise.all([fetchMentionContext(mention.pageId, mention.blockId), fetchOutline(anchorId)])
      .then(([c, o]) => { if (alive) { setContext(c); setOutline(o) } })
      .catch((e: unknown) => { if (alive) setError(errorText(e)) })
    return () => { alive = false }
  }, [anchorId, mention.pageId, mention.blockId])

  const cite = (work: () => Promise<string>) => {
    if (busy) return
    setBusy(true)
    work()
      .then((sentenceId) => citeMention(mention.pageId, mention.blockId, word, anchorId, sentenceId))
      .then(() => { setError(null); onCited() })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  const writeNew = (text: string | null) => {
    const under = writingUnder
    setWritingUnder(null)
    if (under == null || !text || !text.trim()) return
    cite(() => addOutlineBlock(anchorId, under || null, 'sentence', text.trim().slice(0, SENTENCE_MAX_CHARS)))
  }

  const newRow = (under: string) => (writingUnder === under ? (
    <input
      key={`new:${under}`}
      autoFocus
      className="nt-alias-input mc-new-input"
      maxLength={SENTENCE_MAX_CHARS}
      spellCheck={false}
      placeholder="用你自己的话写这一句，回车记下并引过去"
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Enter') { e.preventDefault(); writeNew(e.currentTarget.value) }
        if (e.key === 'Escape') { e.preventDefault(); setWritingUnder(null) }
      }}
      onBlur={(e) => writeNew(e.currentTarget.value)}
    />
  ) : (
    <button key={`new:${under}`} type="button" className="mc-pick mc-pick-new" disabled={busy} onClick={() => setWritingUnder(under)}>
      <Plus size={12} />写成新的一句
    </button>
  ))

  const renderNode = (node: OutlineNode, depth: number): React.ReactNode => {
    if (node.kind === 'topic') {
      return (
        <div key={node.id} className="mc-topic" style={{ marginLeft: depth * 14 }}>
          <div className="mc-topic-head"><CircleHelp size={12} />{node.text || '还没写的问题'}</div>
          {node.kids.map((k) => renderNode(k, depth + 1))}
          {!readOnly && <div style={{ marginLeft: 14 }}>{newRow(node.id)}</div>}
        </div>
      )
    }
    if (!node.text) return null
    return (
      <button key={node.id} type="button" className="mc-pick" disabled={busy || readOnly}
        style={{ marginLeft: depth * 14, ['--cat' as string]: SENTENCE_CATEGORY_COLOR[asSentenceCategory(node.category)] }}
        onClick={() => cite(async () => node.id)}>
        {node.text}
      </button>
    )
  }

  return (
    <div className="mc-wrap">
      <div className="mc-context">
        {context?.before.map((t, i) => <p key={`b${i}`} className="mc-line">{t}</p>)}
        <p className="mc-line mc-line-self"><AnchorWordText text={context?.self ?? mention.blockText} word={word} /></p>
        {context?.after.map((t, i) => <p key={`a${i}`} className="mc-line">{t}</p>)}
      </div>
      {error && <div className="nt-float-error">{error}</div>}
      <div className="mc-actions">
        <span className="mc-ask">这里说的是「{title}」的哪一句？</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="nt-ghost-key" onClick={() => openNotePage(mention.pageId, mention.blockId)}>
          <ArrowUpRight size={12} />去原文
        </button>
      </div>
      {mention.marked ? (
        <div className="mc-done">这一处已经标成这个锚点了。</div>
      ) : (
        <div className="mc-picks">
          {outline == null && !error && <div className="nt-float-hint">正在读这个锚点的句子…</div>}
          {outline?.map((n) => renderNode(n, 0))}
          {outline && !readOnly && newRow('')}
          {outline && !readOnly && (
            <button type="button" className="mc-pick mc-pick-new" disabled={busy} onClick={() => cite(async () => '')}>
              只标成这个锚点，不点到哪一句
            </button>
          )}
        </div>
      )}
    </div>
  )
}
