// 锚点页正文下面的「引用」：别的页面里指向了这个锚点、但还没点到哪一句的地方，按来源页面分组。
//   点到了某一句的引用不在这里：它排在那一句的下面（SentenceRefList.tsx）。
//   引用在批注里：列你的批注和它涂上的那片原文；不在批注里：列那一块的文字。点一条跳回原处。

import AnchorWordText from './AnchorWordText'
import { UnlinkKey } from './SentenceRefList'
import { useEffect, useMemo, useState } from 'react'
import { FileText } from 'lucide-react'
import PageIcon from './PageIcon'
import { fetchAnchorBacklinks, type AnchorSentence, type Backlink } from '../../lib/notes-api'
import { formatNoteTime, pageTitle, clipAround } from './note-model'
import { NOTES_INDEX_CHANGED_EVENT, openNotePage, useNotePagesMap } from './notes-store'
import { keyHint } from './touch-notes'

/** 不在批注里的引用，那一块的文字最多显示多少字 */
const BLOCK_TEXT_MAX = 220
/** 「点到了哪一句」的提示里，句子最多显示多少字 */
const SENTENCE_HINT_MAX = 18
const RELOAD_DELAY_MS = 300

interface Group {
  readonly pageId: string
  readonly title: string
  readonly icon: string | null
  readonly items: readonly Backlink[]
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

export default function AnchorBacklinks({ anchorId, refreshKey, sentences }: {
  readonly anchorId: string
  /** 这一页自己存了一次就变（锚点句改了，「点到哪一句」的提示要跟着变） */
  readonly refreshKey: number
  readonly sentences: readonly AnchorSentence[]
}) {
  const [links, setLinks] = useState<readonly Backlink[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  // 别的页面存了也可能多出 / 少掉引用：收到「索引变了」就重拉
  const [externalTick, setExternalTick] = useState(0)

  useEffect(() => {
    let timer: number | null = null
    const onChanged = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => setExternalTick((t) => t + 1), RELOAD_DELAY_MS)
    }
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    return () => {
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    }
  }, [])

  useEffect(() => {
    let alive = true
    fetchAnchorBacklinks(anchorId)
      .then((list) => {
        if (!alive) return
        setLinks(list)
        setError(null)
      })
      .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [anchorId, refreshKey, externalTick])

  // 点到了一条还在的句子的：排在那一句下面，这里不重复列
  const live = useMemo(() => new Set(sentences.map((s) => s.blockId)), [sentences])
  const loose = useMemo(() => (links ?? []).filter((l) => !l.sentenceId || !live.has(l.sentenceId)), [links, live])
  const pinned = (links?.length ?? 0) - loose.length

  const groups = useMemo<Group[]>(() => {
    const out: Group[] = []
    const at = new Map<string, number>()
    for (const link of loose) {
      const i = at.get(link.pageId)
      if (i === undefined) {
        at.set(link.pageId, out.length)
        out.push({ pageId: link.pageId, title: link.pageTitle, icon: link.pageIcon, items: [link] })
      } else {
        out[i] = { ...out[i], items: [...out[i].items, link] }
      }
    }
    return out
  }, [loose])

  // 引用的原文里，这个锚点的词照正文里的样子高亮
  const word = pageTitle(useNotePagesMap().get(anchorId))
  const sentenceText = useMemo(() => new Map(sentences.map((s) => [s.blockId, s.text])), [sentences])

  return (
    <section className="nt-backlinks">
      <div className="nt-section nt-backlinks-head">
        <span className="nt-section-label">还没点到哪一句的引用</span>
        {loose.length > 0 && <span className="nt-count">{loose.length}</span>}
        <span className="pt-section-rule" />
      </div>
      {error && <div className="nt-float-error">{error}</div>}
      {links && links.length === 0 && (
        <div className="nt-backlinks-empty">还没有地方用到这个锚点。在别的页面里选中这个词{keyHint('按 Ctrl+Shift+R', '设成锚点')}，或者从下面的「提到」里引过来。</div>
      )}
      {links && loose.length === 0 && pinned > 0 && (
        <div className="nt-backlinks-empty">{pinned} 处引用都点到了具体的一句，排在各自那一句的下面。</div>
      )}
      {groups.map((g) => (
        <div key={g.pageId} className="nt-bl-group">
          <button type="button" className="nt-bl-page" onClick={() => openNotePage(g.pageId)}>
            <span className="nt-crumb-icon"><PageIcon icon={g.icon} fallback={<FileText size={12} />} /></span>
            <span className="nt-bl-page-title">{pageTitle({ title: g.title })}</span>
            <span className="nt-count">{g.items.length}</span>
          </button>
          {g.items.map((it) => {
            const pinned = it.sentenceId ? sentenceText.get(it.sentenceId) : undefined
            return (
              <div key={`${it.blockId}:${it.sentenceId}:${it.thoughtId}`} className="nt-unlink-row">
              <button
                type="button"
                className="nt-bl-item"
                onClick={() => openNotePage(it.pageId, it.blockId)}
              >
                {it.thoughtId ? (
                  <>
                    {it.thoughtQuote && <span className="nt-bl-quote">{it.thoughtQuote}</span>}
                    <span className="nt-bl-thought">{it.thoughtText}</span>
                  </>
                ) : (
                  <span className="nt-bl-text"><AnchorWordText text={clipAround(it.blockText, it.word || word, BLOCK_TEXT_MAX)} word={it.word || word} /></span>
                )}
                <span className="nt-bl-meta">
                  {it.sentenceId && <span className="nt-bl-pin">点到：{pinned ? clip(pinned, SENTENCE_HINT_MAX) : '一条已不在的句子'}</span>}
                  <span>{formatNoteTime(it.createdAt)}</span>
                </span>
              </button>
              {!it.thoughtId && <UnlinkKey link={it} anchorId={anchorId} word={word} />}
              </div>
            )
          })}
        </div>
      ))}
    </section>
  )
}
