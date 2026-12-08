// 「树状锚点域」页上，还没归领域的那一行底下：让模型提议每个词挂到哪，你一条一条认。
//   认 = 照它说的挂过去（要新开领域的，先建那个领域再挂）；不认 = 这一条划掉，什么都不动。
//   模型自己不动任何东西。提议不存，离开这一页就没了。

import { useState } from 'react'
import { Check, X } from 'lucide-react'
import { fetchAnchorSentences } from '../../lib/notes-api'
import { looseAnchors, type AnchorRefs } from './anchor-domains'
import { proposePlacements, type Placement } from './anchor-placement'
import { ancestorsOf, pageTitle } from './note-model'
import type { NoteTree } from './use-note-tree'

export default function LoosePlacement({ tree, anchorRefs }: {
  readonly tree: NoteTree
  readonly anchorRefs: AnchorRefs
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [proposals, setProposals] = useState<readonly Placement[] | null>(null)

  const ask = async () => {
    setBusy(true)
    setError(null)
    try {
      const loose = looseAnchors(tree.index, anchorRefs)
      const firstSentence = new Map<string, string>()
      await Promise.all(loose.map(async (a) => {
        try {
          const first = (await fetchAnchorSentences(a.id)).find((s) => s.text.trim() !== '')
          if (first) firstSentence.set(a.id, first.text.trim())
        } catch { /* 读不到句子就只带词 */ }
      }))
      setProposals(await proposePlacements({ index: tree.index, refs: anchorRefs, firstSentence }))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const drop = (anchorId: string) => setProposals((prev) => prev?.filter((p) => p.anchorId !== anchorId) ?? null)

  // made：这一趟里刚建出来的领域（名字 → id）。连着认几条时，同一个新领域只建一次
  const accept = async (p: Placement, made: Map<string, string> = new Map()) => {
    let parentId: string | null = p.to === 'node' ? p.parentId : null
    if (p.to === 'new') {
      const existing = made.get(p.domain)
        ?? (tree.index.children.get(null) ?? []).find((x) => x.kind === 'anchor' && x.title.trim() === p.domain)?.id
      parentId = existing ?? (await tree.create(null, { kind: 'anchor', title: p.domain }))?.id ?? null
      if (parentId) made.set(p.domain, parentId)
    }
    if (!parentId || !tree.index.byId.has(p.anchorId)) { drop(p.anchorId); return }
    await tree.move(p.anchorId, parentId, (tree.index.children.get(parentId) ?? []).length)
    drop(p.anchorId)
  }

  // 提议出来以后目录可能又变了：已经不在「没归领域」里的、要挂去的地方没了的，不再显示
  const loose = new Set(looseAnchors(tree.index, anchorRefs).map((a) => a.id))
  const shown = (proposals ?? []).filter((p) => loose.has(p.anchorId) && (p.to === 'new' || tree.index.byId.has(p.parentId)))

  const where = (p: Placement): string => {
    if (p.to === 'new') return `新开一个领域「${p.domain}」`
    const parent = tree.index.byId.get(p.parentId)
    return [...ancestorsOf(p.parentId, tree.index.byId).map((a) => pageTitle(a)), pageTitle(parent)].join(' › ')
  }

  return (
    <div className="dm-propose">
      <div className="dm-propose-head">
        <button type="button" className="nt-recall-key" disabled={busy} onClick={() => { void ask() }}>
          {busy ? '正在想…' : proposals ? '再提议一次' : '让模型提议挂到哪'}
        </button>
        {proposals && shown.length === 0 && !busy && <span className="nt-kind-note">{proposals.length === 0 ? '它拿不准，没有提议' : '都处理完了'}</span>}
        {shown.length > 1 && (
          <button type="button" className="nt-recall-key" data-quiet="1" onClick={() => { void (async () => { const made = new Map<string, string>(); for (const p of shown) await accept(p, made) })() }}>全都认</button>
        )}
        {error && <span className="dm-propose-error">没问成：{error}</span>}
      </div>
      {shown.map((p) => (
        <div key={p.anchorId} className="dm-propose-row">
          <span className="dm-chip">#{pageTitle(tree.index.byId.get(p.anchorId))}</span>
          <span className="dm-propose-arrow">→</span>
          <span className="dm-propose-to">{where(p)}</span>
          {p.why && <span className="dm-propose-why">{p.why}</span>}
          <span style={{ flex: 1 }} />
          <button type="button" className="nt-recall-key" onClick={() => { void accept(p) }}><Check size={11} />认</button>
          <button type="button" className="nt-recall-key" data-quiet="1" aria-label="不认" onClick={() => drop(p.anchorId)}><X size={11} />不认</button>
        </div>
      ))}
    </div>
  )
}
