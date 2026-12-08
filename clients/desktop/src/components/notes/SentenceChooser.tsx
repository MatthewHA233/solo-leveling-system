// ══════════════════════════════════════════════
// 从一个锚点底下已有的锚点句里挑一句：给原文里的锚点词、给锚点意图挂上那一句。
//   主人的话（2026-12-09）：「我们不管是锚点意图创建的锚点联系，还是锚点词，都要可以选择锚点句」。
//   一个贴着按钮的小浮层，列出这个锚点的全部锚点句（类别的颜色 + 全文），点一句就挂上；
//   已经挂着一句的，最上面多一项「不挂句子」。
// ══════════════════════════════════════════════

import { useEffect, useState, type CSSProperties } from 'react'
import { Check, X } from 'lucide-react'
import { fetchAnchorSentences, type AnchorSentence } from '../../lib/notes-api'
import Floating, { type FloatingAnchor } from './Floating'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR, SENTENCE_CATEGORY_LABEL } from './note-visuals'

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export default function SentenceChooser({ anchorId, at, current, onPick, onClose }: {
  readonly anchorId: string
  /** 贴着哪里弹出来 */
  readonly at: FloatingAnchor
  /** 现在挂着的那一句（没有是 ''） */
  readonly current: string
  /** 挑了一句；sentenceId 是 '' = 不挂句子 */
  readonly onPick: (sentenceId: string, text: string) => void
  readonly onClose: () => void
}) {
  const [list, setList] = useState<readonly AnchorSentence[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    fetchAnchorSentences(anchorId)
      .then((rows) => { if (alive) setList(rows.filter((s) => s.text.trim() !== '')) })
      .catch((e: unknown) => { if (alive) setError(errorText(e)) })
    return () => { alive = false }
  }, [anchorId])

  const pick = (sentenceId: string, text: string) => {
    onPick(sentenceId, text)
    onClose()
  }

  return (
    <Floating anchor={at} onClose={onClose} placement="bottom-start" width={320} className="nt-sent-chooser">
      <div className="nt-sent-chooser-title">挑一句锚点句</div>
      {error && <div className="nt-sent-chooser-empty">{error}</div>}
      {!error && list == null && <div className="nt-sent-chooser-empty">正在读…</div>}
      {list != null && list.length === 0 && <div className="nt-sent-chooser-empty">这个锚点底下还没有锚点句</div>}
      {current && (
        <button type="button" className="nt-sent-chooser-row" onClick={() => pick('', '')}>
          <X size={12} /><span className="nt-sent-chooser-text">不挂句子</span>
        </button>
      )}
      {list?.map((s) => {
        const cat = asSentenceCategory(s.category)
        return (
          <button key={s.blockId} type="button" className="nt-sent-chooser-row" data-on={s.blockId === current ? '1' : undefined}
            style={{ '--sent-color': SENTENCE_CATEGORY_COLOR[cat] } as CSSProperties}
            onClick={() => pick(s.blockId, s.text)}>
            <span className="nt-sent-chooser-cat">{SENTENCE_CATEGORY_LABEL[cat]}</span>
            <span className="nt-sent-chooser-text">{s.text}</span>
            {s.blockId === current && <Check size={12} />}
          </button>
        )
      })}
    </Floating>
  )
}
