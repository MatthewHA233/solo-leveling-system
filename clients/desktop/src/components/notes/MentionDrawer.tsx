// 领域树状图右边的一栏：选中的那个锚点在全部页面里被提到的地方。
//   就是锚点页最下面那一节（AnchorMentions），搬到图旁边：不用离开这张图，就能旁观一处提到、把它引到某一句上。

import { useEffect, useState } from 'react'
import { X } from 'lucide-react'
import { fetchNotePage } from '../../lib/notes-api'
import AnchorMentions from './AnchorMentions'

export default function MentionDrawer({ anchorId, title, onClose }: {
  readonly anchorId: string
  readonly title: string
  readonly onClose: () => void
}) {
  const [aliases, setAliases] = useState<readonly string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    setAliases(null)
    fetchNotePage(anchorId)
      .then((p) => { if (alive) { setAliases(p.aliases); setError(null) } })
      .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [anchorId])
  return (
    <aside className="dm-drawer">
      <div className="dm-drawer-head">
        <span className="dm-drawer-title">{title}</span>
        <button type="button" className="nt-row-key" style={{ opacity: 1 }} aria-label="关上这一栏" onClick={onClose}><X size={13} /></button>
      </div>
      <div className="dm-drawer-body">
        {error && <div className="nt-float-error">{error}</div>}
        {aliases && <AnchorMentions anchorId={anchorId} title={title} aliases={aliases} readOnly={false} refreshKey={0} />}
      </div>
    </aside>
  )
}
