// 锚点页标题下面的「上下级」：这个锚点挂在谁底下、它底下又挂着谁，点一个就过去。
//   上级 = 从领域一路到父锚点的那条链；这个锚点在别处还有分身的话，每个分身那边也是一条链。
//   下级 = 直接挂在它底下的锚点（分身算它指向的那个锚点），后面的数字是那个锚点底下还有几个。

import { useMemo, useState } from 'react'
import { ChevronRight, Plus } from 'lucide-react'
import type { NotePageMeta } from '../../lib/notes-api'
import { ancestorsOf, pageTitle, type PageIndex } from './note-model'
import { openNotePage } from './notes-store'

const isAnchorish = (p: NotePageMeta) => p.kind === 'anchor' || p.kind === 'alias'

/** 分身算它指向的那个锚点；指向的锚点没了就不算 */
function resolve(page: NotePageMeta, byId: ReadonlyMap<string, NotePageMeta>): NotePageMeta | null {
  if (page.kind !== 'alias') return page
  const target = page.aliasOf ? byId.get(page.aliasOf) : undefined
  return target?.kind === 'anchor' ? target : null
}

interface Kin {
  /** 每条是从最上面到父锚点的一条链；顶层锚点一条都没有 */
  readonly chains: readonly (readonly NotePageMeta[])[]
  readonly children: readonly { readonly page: NotePageMeta; readonly below: number }[]
}

function kinOf(anchorId: string, index: PageIndex): Kin {
  const anchorsOnly = (list: readonly NotePageMeta[]) => list.filter((p) => p.kind === 'anchor')
  // 自己这一格，加上每个分身那一格，各有一条上级链
  const spots = [anchorId, ...[...index.byId.values()].filter((p) => p.kind === 'alias' && p.aliasOf === anchorId).map((p) => p.id)]
  const chains = spots
    .map((id) => anchorsOnly(ancestorsOf(id, index.byId)))
    .filter((chain) => chain.length > 0)
  const seen = new Set<string>()
  const children = (index.children.get(anchorId) ?? [])
    .filter(isAnchorish)
    .map((c) => resolve(c, index.byId))
    .filter((p): p is NotePageMeta => p != null && !seen.has(p.id) && (seen.add(p.id), true))
    .map((page) => ({ page, below: (index.children.get(page.id) ?? []).filter(isAnchorish).length }))
  return { chains, children }
}

const CHILD_TITLE_MAX = 40

/** 下级那一行末尾的「＋」：点开就地写一个新的下级锚点的名字，回车建出来 */
function AddChild({ onCreate }: { readonly onCreate: (title: string) => Promise<void> }) {
  const [draft, setDraft] = useState<string | null>(null)
  const commit = () => {
    const title = (draft ?? '').trim()
    setDraft(null)
    if (title) void onCreate(title)
  }
  if (draft == null) {
    return (
      <button type="button" className="nt-kin-chip nt-kin-add" onClick={() => setDraft('')} aria-label="添一个下级锚点" data-tip="在它底下添一个锚点">
        <Plus size={12} />
      </button>
    )
  }
  return (
    <input
      className="nt-alias-input"
      autoFocus
      value={draft}
      maxLength={CHILD_TITLE_MAX}
      spellCheck={false}
      placeholder="下级锚点的名字，回车建"
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') { e.preventDefault(); commit() }
        if (e.key === 'Escape') { e.preventDefault(); setDraft(null) }
      }}
    />
  )
}

export default function AnchorKin({ anchorId, index, onCreateChild }: {
  readonly anchorId: string
  readonly index: PageIndex
  readonly onCreateChild: (title: string) => Promise<void>
}) {
  const kin = useMemo(() => kinOf(anchorId, index), [anchorId, index])
  return (
    <div className="nt-kin">
      <div className="nt-kin-row">
        <span className="nt-kin-label">上级</span>
        {kin.chains.length === 0 ? (
          <span className="nt-kin-none">没有，这是一个顶层锚点</span>
        ) : (
          <div className="nt-kin-chains">
            {kin.chains.map((chain, i) => (
              <div key={i} className="nt-kin-chain">
                {chain.map((p, at) => (
                  <span key={p.id} className="nt-kin-step">
                    {at > 0 && <ChevronRight size={12} className="nt-kin-sep" />}
                    <button type="button" className="nt-kin-chip" data-parent={at === chain.length - 1 ? '1' : undefined}
                      onClick={() => openNotePage(p.id)}>
                      {pageTitle(p)}
                    </button>
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="nt-kin-row">
        <span className="nt-kin-label">下级</span>
        <div className="nt-kin-children">
          {kin.children.map(({ page, below }) => (
            <button key={page.id} type="button" className="nt-kin-chip" onClick={() => openNotePage(page.id)}>
              {pageTitle(page)}
              {below > 0 && <span className="nt-count">{below}</span>}
            </button>
          ))}
          <AddChild onCreate={onCreateChild} />
        </div>
      </div>
    </div>
  )
}
