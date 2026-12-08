// 锚点句下面的「产生」：这一句产生了哪几个词（锚点）。比如一句「我的笔记系统要能在一个地方迭代最新版本」，
//   产生了「锚点」「锚点句」这些概念。存在句子块的 props.yields 里（逗号隔开的锚点 id）。
//   添的时候就地打字：对得上已有的锚点就挑它，对不上回车就新建一个（挂在这一句所在的锚点底下）。
//   反过来，被产生的那个锚点页上会写着它来自哪一句（AnchorOrigins.tsx）。

import { useEffect, useMemo, useRef, useState } from 'react'
import { Plus, Sprout, X } from 'lucide-react'
import { createNotePage } from '../../lib/notes-api'
import Floating from './Floating'
import { pageTitle } from './note-model'
import { announcePagesChanged, confirmUnlink, openNotePage, useNotePagesMap } from './notes-store'

const MAX_YIELDS = 12
const SUGGEST_LIMIT = 7
const TITLE_MAX_CHARS = 40

export const parseYields = (raw: string): string[] => raw.split(',').map((x) => x.trim()).filter(Boolean)

export default function SentenceYields({ homeAnchorId, yields, editable, onChange, pop }: {
  /** 这一句所在的锚点页 */
  readonly homeAnchorId: string
  readonly yields: readonly string[]
  readonly editable: boolean
  readonly onChange: (next: string[]) => void
  /** 树状图上用：添词的入口不长在这一行里，由外面的一个键来开，打字的框浮在 anchor 旁边。
   *  给了这个属性（哪怕 anchor 是 null）这一行就只显示已经标上的词，没有就整行不占地方 */
  readonly pop?: { readonly anchor: HTMLElement | null; readonly onClose: () => void }
}) {
  const pages = useNotePagesMap()
  const [draft, setDraft] = useState<string | null>(null)
  const [active, setActive] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const popAnchor = pop?.anchor ?? null
  // 外面的键按下了：开始打字；框关了：收起
  useEffect(() => {
    if (!pop) return
    setDraft(popAnchor ? '' : null)
    setActive(0)
  }, [popAnchor]) // eslint-disable-line react-hooks/exhaustive-deps
  const closeDraft = () => { setDraft(null); pop?.onClose() }

  const shown = yields.filter((id) => pages.get(id)?.kind === 'anchor')
  const query = (draft ?? '').trim().toLowerCase()
  const suggestions = useMemo(() => {
    if (!query) return []
    const taken = new Set([...yields, homeAnchorId])
    return [...pages.values()]
      .filter((p) => p.kind === 'anchor' && !taken.has(p.id) && p.title.toLowerCase().includes(query))
      .sort((a, b) => a.title.length - b.title.length)
      .slice(0, SUGGEST_LIMIT)
  }, [pages, query, yields, homeAnchorId])
  const exact = suggestions.find((p) => p.title.trim().toLowerCase() === query)

  const dropYield = async (id: string) => {
    const ok = await confirmUnlink({ title: '取消关联', question: `这一句不再算产生了「${pageTitle(pages.get(id))}」。那个锚点本身还在。` })
    if (ok) onChange(yields.filter((x) => x !== id))
  }

  const add = (id: string) => {
    closeDraft()
    if (!yields.includes(id) && yields.length < MAX_YIELDS) onChange([...yields, id])
  }
  const commit = async () => {
    const title = (draft ?? '').trim().slice(0, TITLE_MAX_CHARS)
    const picked = suggestions[active] ?? exact
    if (picked) { add(picked.id); return }
    if (!title) { closeDraft(); return }
    try {
      const made = await createNotePage(homeAnchorId, { title, kind: 'anchor' })
      announcePagesChanged()
      setError(null)
      add(made.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  if (shown.length === 0 && !editable) return null

  const suggestionList = (
    <>
      {suggestions.map((p, i) => (
        <button key={p.id} type="button" className="nt-refmenu-item" data-active={i === active ? '1' : undefined}
          onMouseDown={(e) => { e.preventDefault(); add(p.id) }}>
          <span className="nt-refmenu-mark" /><span className="nt-refmenu-text">{pageTitle(p)}</span>
        </button>
      ))}
      {query && !exact && (
        <div className="nt-float-hint">{suggestions.length > 0 ? '都不是：' : ''}回车新建锚点「{(draft ?? '').trim()}」</div>
      )}
    </>
  )
  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // 这里是在打字，不能漏给编辑器 / 画布
    e.stopPropagation()
    if (e.nativeEvent.isComposing) return
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, Math.max(0, suggestions.length - 1))) }
    if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(0, i - 1)) }
    if (e.key === 'Enter') { e.preventDefault(); void commit() }
    if (e.key === 'Escape') { e.preventDefault(); closeDraft() }
  }

  if (pop) {
    return (
      <>
        {shown.length > 0 && (
          <div className="nt-yields" contentEditable={false}>
            <span className="nt-yields-label"><Sprout size={12} />产生</span>
            {shown.map((id) => (
              <span key={id} className="nt-alias-chip nt-yield-chip">
                <button type="button" className="nt-yield-name" onClick={() => openNotePage(id)}>{pageTitle(pages.get(id))}</button>
                {editable && (
                  <button type="button" className="nt-alias-x" aria-label="不算它产生的" onClick={() => { void dropYield(id) }}>
                    <X size={11} />
                  </button>
                )}
              </span>
            ))}
          </div>
        )}
        {popAnchor && draft != null && (
          <Floating anchor={popAnchor} onClose={closeDraft} width={260} className="nt-yield-pop">
            <input className="nt-alias-input nt-yield-pop-input" autoFocus value={draft} maxLength={TITLE_MAX_CHARS} spellCheck={false}
              placeholder="这一句产生了哪个词" onChange={(e) => { setDraft(e.target.value); setActive(0) }} onKeyDown={onInputKey} />
            {suggestionList}
            {error && <span className="nt-float-error">{error}</span>}
          </Floating>
        )}
      </>
    )
  }

  // 还没标过词、也没在打字：不占一行（以前这里藏着一个透明的按钮，白白撑出一截空白）。
  // 只在句子那一行的末尾放一颗小键，悬停这一句才出现
  if (shown.length === 0 && draft == null) {
    return (
      <button type="button" className="nt-sentence-pic" contentEditable={false} aria-label="这一句产生了哪个词" data-tip="这一句产生了哪个词"
        onClick={() => { setDraft(''); setActive(0) }}>
        <Sprout size={13} />
      </button>
    )
  }

  return (
    <div className="nt-yields" contentEditable={false}>
      {(shown.length > 0 || draft != null) && <span className="nt-yields-label"><Sprout size={12} />产生</span>}
      {shown.map((id) => (
        <span key={id} className="nt-alias-chip nt-yield-chip">
          <button type="button" className="nt-yield-name" onClick={() => openNotePage(id)}>{pageTitle(pages.get(id))}</button>
          {editable && (
            <button type="button" className="nt-alias-x" aria-label="不算它产生的" onClick={() => { void dropYield(id) }}>
              <X size={11} />
            </button>
          )}
        </span>
      ))}
      {editable && (draft == null ? (
        <button type="button" className="nt-alias-add nt-yield-add" data-bare={shown.length === 0 ? '1' : undefined}
          onClick={() => { setDraft(''); setActive(0) }} data-tip="这一句产生了哪个词">
          {shown.length === 0 ? <><Sprout size={12} />产生了哪个词</> : <Plus size={12} />}
        </button>
      ) : (
        <>
          <input
            ref={inputRef}
            className="nt-alias-input"
            autoFocus
            value={draft}
            maxLength={TITLE_MAX_CHARS}
            spellCheck={false}
            placeholder="打一个词：有就挑，没有回车新建"
            onChange={(e) => { setDraft(e.target.value); setActive(0) }}
            onKeyDown={(e) => {
              // 这里是在打字，不能漏给编辑器
              e.stopPropagation()
              if (e.nativeEvent.isComposing) return
              if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, Math.max(0, suggestions.length - 1))) }
              if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(0, i - 1)) }
              if (e.key === 'Enter') { e.preventDefault(); void commit() }
              if (e.key === 'Escape') { e.preventDefault(); setDraft(null) }
            }}
          />
          {inputRef.current && query && (
            <Floating anchor={inputRef.current} onClose={() => setDraft(null)} width={260} className="nt-yield-pop">
              {suggestions.map((p, i) => (
                <button key={p.id} type="button" className="nt-refmenu-item" data-active={i === active ? '1' : undefined}
                  onMouseDown={(e) => { e.preventDefault(); add(p.id) }}>
                  <span className="nt-refmenu-mark" /><span className="nt-refmenu-text">{pageTitle(p)}</span>
                </button>
              ))}
              {!exact && (
                <div className="nt-float-hint">{suggestions.length > 0 ? '都不是：' : ''}回车新建锚点「{(draft ?? '').trim()}」</div>
              )}
            </Floating>
          )}
        </>
      ))}
      {error && <span className="nt-float-error">{error}</span>}
    </div>
  )
}
