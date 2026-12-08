// 点一句锚点句后面的小数字弹出来的浮层：哪些原文引用了这一句（像 wolai 的引用列表）。
//   每一条是那一页的名字加上那一段原文（整段都给，不截断、不加省略号；长了这个浮层自己能滚），原文里的这个锚点词照正文里的样子高亮；点了跳回原处。

import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { fetchAnchorBacklinks, type Backlink } from '../../lib/notes-api'
import AnchorWordText from './AnchorWordText'
import Floating from './Floating'
import { UnlinkKey } from './SentenceRefList'
import { pageTitle } from './note-model'
import { openNotePage } from './notes-store'

export default function SentenceRefs({ anchorId, sentenceId, word, anchor, onClose }: {
  readonly anchorId: string
  /** 只看点到这一句的；不给 = 这个锚点的全部引用 */
  readonly sentenceId?: string
  /** 锚点的名字（在摘录里要高亮的那个词） */
  readonly word: string
  readonly anchor: HTMLElement
  readonly onClose: () => void
}) {
  const [links, setLinks] = useState<readonly Backlink[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetchAnchorBacklinks(anchorId)
      .then((list) => { if (alive) setLinks(sentenceId === undefined ? list : list.filter((b) => b.sentenceId === sentenceId)) })
      .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [anchorId, sentenceId])

  return (
    <Floating anchor={anchor} onClose={onClose} placement="bottom-start" width={420} className="nt-refs-pop">
      <div className="nt-refs-head">{sentenceId === undefined ? '引用这个锚点的原文' : '引用这一句的原文'}{links ? ` · ${links.length}` : ''}</div>
      {error && <div className="nt-float-error">{error}</div>}
      {links && links.length === 0 && <div className="nt-search-empty">{sentenceId === undefined ? '还没有原文引用这个锚点' : '还没有原文引用这一句'}</div>}
      <div className="nt-refs-list">
        {(links ?? []).map((b) => (
          <div key={`${b.pageId}:${b.blockId}:${b.thoughtId}`} className="nt-unlink-row">
          <button type="button" className="nt-refs-item"
            onClick={() => { openNotePage(b.pageId, b.blockId); onClose() }}>
            <span className="nt-refs-page">
              <span className="nt-crumb-icon">{b.pageIcon ?? <FileText size={12} />}</span>
              {pageTitle({ title: b.pageTitle })}
            </span>
            <span className="nt-refs-text"><AnchorWordText text={b.blockText} word={b.word || word} /></span>
          </button>
          {!b.thoughtId && <span onClick={onClose}><UnlinkKey link={b} anchorId={anchorId} word={word} /></span>}
          </div>
        ))}
      </div>
    </Floating>
  )
}
