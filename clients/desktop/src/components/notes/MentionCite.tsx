// 一处「提到」点开以后的样子：先旁观（它前后说了什么），再把它引到这个锚点的某一句上。
//   上半：前后文。
//   下半一张清单：这个锚点已有的句子，按问题排着，每句前面一个小点是它的类别；点哪一句就是引到哪一句。
//   最下面一行是写新的一句：先点它属于哪一类（动机 / 观点 / 实践），可以挑挂在哪个问题底下，写完回车，建好并直接引过去。
//   数据动作在 anchor-cite.ts / anchor-outline.ts。

import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowUpRight } from 'lucide-react'
import type { Mention } from '../../lib/notes-api'
import { citeMention, fetchMentionContext, type MentionContext } from './anchor-cite'
import { addOutlineBlock, fetchOutline, type OutlineNode } from './anchor-outline'
import AnchorWordText from './AnchorWordText'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR, SENTENCE_CATEGORY_LABEL, type SentenceCategory } from './note-visuals'
import { openNotePage } from './notes-store'

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const SENTENCE_MAX_CHARS = 300
/** 写新句子时能选的三类（不选 = 未分类） */
const KINDS: readonly SentenceCategory[] = ['motive', 'view', 'practice']

interface TopicRef {
  readonly id: string
  readonly text: string
}

function topicsOf(nodes: readonly OutlineNode[], out: TopicRef[] = []): TopicRef[] {
  for (const n of nodes) {
    if (n.kind === 'topic') out.push({ id: n.id, text: n.text || '还没写的问题' })
    topicsOf(n.kids, out)
  }
  return out
}

export default function MentionCite({ anchorId, title, mention, readOnly, onCited }: {
  readonly anchorId: string
  readonly title: string
  readonly mention: Mention
  readonly readOnly: boolean
  /** 引过去了（或只标成了锚点）：外面把这一处收起来、重读 */
  readonly onCited: () => void
}) {
  const [context, setContext] = useState<MentionContext | null>(null)
  const [outline, setOutline] = useState<readonly OutlineNode[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  // 正在写的新句子：字、类别、挂在哪个问题底下（'' = 不挂）
  const [draft, setDraft] = useState('')
  const [kind, setKind] = useState<SentenceCategory>('')
  const [under, setUnder] = useState('')
  const word = mention.word || title

  useEffect(() => {
    let alive = true
    Promise.all([fetchMentionContext(mention.pageId, mention.blockId), fetchOutline(anchorId)])
      .then(([c, o]) => { if (alive) { setContext(c); setOutline(o) } })
      .catch((e: unknown) => { if (alive) setError(errorText(e)) })
    return () => { alive = false }
  }, [anchorId, mention.pageId, mention.blockId])

  const topics = useMemo(() => topicsOf(outline ?? []), [outline])

  const cite = (work: () => Promise<string>) => {
    if (busy) return
    setBusy(true)
    work()
      .then((sentenceId) => citeMention(mention.pageId, mention.blockId, word, anchorId, sentenceId))
      .then(() => { setError(null); onCited() })
      .catch((e: unknown) => setError(errorText(e)))
      .finally(() => setBusy(false))
  }

  const writeNew = () => {
    const text = draft.trim().slice(0, SENTENCE_MAX_CHARS)
    if (!text) return
    cite(() => addOutlineBlock(anchorId, under || null, 'sentence', text, kind))
  }

  const renderNode = (node: OutlineNode, depth: number): ReactNode => {
    if (node.kind === 'topic') {
      return (
        <div key={node.id} className="mc-group">
          <div className="mc-question" style={{ paddingLeft: depth * 14 }}>{node.text || '还没写的问题'}</div>
          {node.kids.map((k) => renderNode(k, depth + 1))}
        </div>
      )
    }
    if (!node.text) return null
    const category = asSentenceCategory(node.category)
    return (
      <button key={node.id} type="button" className="mc-row" disabled={busy || readOnly}
        style={{ paddingLeft: 8 + depth * 14, ['--cat' as string]: SENTENCE_CATEGORY_COLOR[category] }}
        onClick={() => cite(async () => node.id)}>
        <span className="mc-dot" data-tip={SENTENCE_CATEGORY_LABEL[category]} />
        <span className="mc-row-text">{node.text}</span>
      </button>
    )
  }

  const hasSentences = (outline ?? []).some(function has(n: OutlineNode): boolean { return (n.kind === 'sentence' && !!n.text) || n.kids.some(has) })

  return (
    <div className="mc-wrap">
      <div className="mc-context">
        {context?.before.map((t, i) => <p key={`b${i}`} className="mc-line">{t}</p>)}
        <p className="mc-line mc-line-self"><AnchorWordText text={context?.self ?? mention.blockText} word={word} /></p>
        {context?.after.map((t, i) => <p key={`a${i}`} className="mc-line">{t}</p>)}
      </div>
      {error && <div className="nt-float-error">{error}</div>}
      <div className="mc-actions">
        <span className="mc-ask">这里说的是「{title}」的哪一句</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="nt-ghost-key" onClick={() => openNotePage(mention.pageId, mention.blockId)}>
          <ArrowUpRight size={12} />去原文
        </button>
      </div>
      {outline == null && !error && <div className="nt-float-hint">正在读这个锚点的句子…</div>}
      {outline && (
        <>
          {hasSentences
            ? <div className="mc-list">{outline.map((n) => renderNode(n, 0))}</div>
            : <div className="mc-none">这个锚点还没有句子。在下面写第一句。</div>}
          {!readOnly && (
            <div className="mc-compose">
              <div className="mc-compose-line">
                <div className="mc-kinds" role="radiogroup" aria-label="这一句是哪一类">
                  {KINDS.map((k) => (
                    <button key={k} type="button" className="mc-kind" role="radio" aria-checked={kind === k}
                      data-on={kind === k ? '1' : undefined} style={{ ['--cat' as string]: SENTENCE_CATEGORY_COLOR[k] }}
                      onClick={() => setKind((cur) => (cur === k ? '' : k))}>
                      <span className="mc-dot" />{SENTENCE_CATEGORY_LABEL[k]}
                    </button>
                  ))}
                </div>
                <input
                  className="mc-input"
                  value={draft}
                  maxLength={SENTENCE_MAX_CHARS}
                  spellCheck={false}
                  disabled={busy}
                  placeholder="没有合适的：用你自己的话写一句，回车记下并引过去"
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing) return
                    if (e.key === 'Enter') { e.preventDefault(); writeNew() }
                  }}
                />
              </div>
              {topics.length > 0 && (
                <div className="mc-under">
                  <span className="mc-under-label">挂在</span>
                  <button type="button" className="mc-under-key" data-on={under === '' ? '1' : undefined} onClick={() => setUnder('')}>不挂问题</button>
                  {topics.map((t) => (
                    <button key={t.id} type="button" className="mc-under-key" data-on={under === t.id ? '1' : undefined} onClick={() => setUnder(t.id)}>
                      {t.text}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {!readOnly && (
            <button type="button" className="mc-only" disabled={busy} onClick={() => cite(async () => '')}>
              只标成这个锚点，不点到哪一句
            </button>
          )}
        </>
      )}
    </div>
  )
}
