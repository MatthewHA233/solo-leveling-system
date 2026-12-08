// 锚点句下面排着的引用：哪些原文说的就是这一句。每条是来源页面 + 那一段原文，点了跳回原处。
//   引用跟着它那一句走，不再统一堆在锚点页最下面（那里只剩还没点到哪一句的）。
//   一个锚点的引用只读一次，各句自己挑属于它的；哪一页存了正文就重读。

import { useEffect, useState } from 'react'
import { FileText, X } from 'lucide-react'
import { fetchAnchorBacklinks, type Backlink } from '../../lib/notes-api'
import AnchorWordText from './AnchorWordText'
import { clipAround, pageTitle } from './note-model'
import { unciteMention } from './anchor-cite'
import { confirmUnlink, NOTES_INDEX_CHANGED_EVENT, openNotePage, useNotePagesMap } from './notes-store'

const EXCERPT_MAX = 160
const RELOAD_DELAY_MS = 400

// 同一个锚点页上的几条句子共用一次请求
const pending = new Map<string, Promise<readonly Backlink[]>>()
function loadBacklinks(anchorId: string): Promise<readonly Backlink[]> {
  const cached = pending.get(anchorId)
  if (cached) return cached
  const made = fetchAnchorBacklinks(anchorId)
  pending.set(anchorId, made)
  // 这一批用完就放掉，下次再读是新的
  const drop = () => { if (pending.get(anchorId) === made) pending.delete(anchorId) }
  made.then(() => window.setTimeout(drop, RELOAD_DELAY_MS), drop)
  return made
}

export function useSentenceBacklinks(anchorId: string, sentenceId: string): readonly Backlink[] {
  const [links, setLinks] = useState<readonly Backlink[]>([])
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let timer: number | null = null
    const onChanged = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => setTick((t) => t + 1), RELOAD_DELAY_MS)
    }
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    return () => {
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    }
  }, [])
  useEffect(() => {
    if (!anchorId) return
    let alive = true
    loadBacklinks(anchorId)
      .then((list) => { if (alive) setLinks(list.filter((b) => b.sentenceId === sentenceId)) })
      .catch((e: unknown) => console.error('[Notes] 读这一句的引用失败', e))
    return () => { alive = false }
  }, [anchorId, sentenceId, tick])
  return links
}

export default function SentenceRefList({ anchorId, sentenceId }: { readonly anchorId: string; readonly sentenceId: string }) {
  const links = useSentenceBacklinks(anchorId, sentenceId)
  const word = pageTitle(useNotePagesMap().get(anchorId))
  if (links.length === 0) return null
  return (
    <div className="nt-sentence-refs" contentEditable={false}>
      {links.map((b) => (
        <div key={`${b.pageId}:${b.blockId}:${b.thoughtId}`} className="nt-unlink-row">
        <button type="button" className="nt-sentence-ref"
          onClick={() => openNotePage(b.pageId, b.blockId)}>
          <span className="nt-sentence-ref-page">
            <span className="nt-crumb-icon">{b.pageIcon ?? <FileText size={11} />}</span>
            {pageTitle({ title: b.pageTitle })}
          </span>
          <span className="nt-sentence-ref-text">
            {b.thoughtId
              ? b.thoughtText
              : <AnchorWordText text={clipAround(b.blockText, b.word || word, EXCERPT_MAX)} word={b.word || word} />}
          </span>
        </button>
        {/* 批注里的引用跟着批注走，不在这里取消 */}
        {!b.thoughtId && <UnlinkKey link={b} anchorId={anchorId} word={word} />}
        </div>
      ))}
    </div>
  )
}

/** 一条引用右边的「×」：这段原文不再算在这一句名下。先弹确认框 */
export function UnlinkKey({ link, anchorId, word }: { readonly link: Backlink; readonly anchorId: string; readonly word: string }) {
  const pinned = link.sentenceId !== ''
  const unlink = async () => {
    const ok = await confirmUnlink(pinned
      ? {
          title: '取消关联',
          question: `「${pageTitle({ title: link.pageTitle })}」里的这一段不再算在这一句名下。那个词仍然标成「${word}」，会回到「还没点到哪一句的引用」里。`,
        }
      : {
          title: '取消关联',
          question: `去掉「${pageTitle({ title: link.pageTitle })}」里这一处「${link.word || word}」的锚点标记。原文的字不会变，这一处会回到「提到」里。`,
        })
    if (!ok) return
    try {
      await unciteMention(link.pageId, link.blockId, anchorId, link.sentenceId, pinned ? 'unpin' : 'remove')
    } catch (e) {
      console.error('[Notes] 取消关联失败', e)
      await confirmUnlink({ title: '没取消成', question: e instanceof Error ? e.message : String(e), confirmLabel: '知道了' })
    }
  }
  return (
    <button type="button" className="nt-unlink-key" aria-label="取消关联" data-tip="取消关联" onClick={(e) => { e.stopPropagation(); void unlink() }}>
      <X size={12} />
    </button>
  )
}
