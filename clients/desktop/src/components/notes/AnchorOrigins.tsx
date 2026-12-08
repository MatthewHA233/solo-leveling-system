// 锚点页标题下面的「来自」：这个词是由哪一句锚点句产生的（那一句上标了「产生了这个词」，见 SentenceYields.tsx）。
//   点了回到那一句所在的锚点页。一句都没有就不显示这一行。

import { useEffect, useState } from 'react'
import { fetchAnchorOrigins, type Origin } from '../../lib/notes-api'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR } from './note-visuals'
import { pageTitle } from './note-model'
import { NOTES_INDEX_CHANGED_EVENT, openNotePage } from './notes-store'

const RELOAD_DELAY_MS = 400

export default function AnchorOrigins({ anchorId }: { readonly anchorId: string }) {
  const [origins, setOrigins] = useState<readonly Origin[]>([])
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
    let alive = true
    fetchAnchorOrigins(anchorId)
      .then((list) => { if (alive) setOrigins(list) })
      .catch((e: unknown) => console.error('[Notes] 读这个锚点的来处失败', e))
    return () => { alive = false }
  }, [anchorId, tick])

  if (origins.length === 0) return null
  return (
    <div className="nt-kin nt-origins">
      <div className="nt-kin-row">
        <span className="nt-kin-label">来自</span>
        <div className="nt-origin-list">
          {origins.map((o) => (
            <button key={`${o.anchorId}:${o.blockId}`} type="button" className="nt-origin"
              style={{ ['--cat' as string]: SENTENCE_CATEGORY_COLOR[asSentenceCategory(o.category)] }}
              onClick={() => openNotePage(o.anchorId, o.blockId)}>
              <span className="nt-origin-from">{pageTitle({ title: o.anchorTitle })}</span>
              <span className="nt-origin-text">{o.text}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}
