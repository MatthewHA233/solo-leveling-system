// ══════════════════════════════════════════════
// 锚点目录的两种页面
//   没有「结点」这个种类：领域就是顶层的锚点，归拢别的锚点的也是锚点。还没写锚点句的锚点画成空心的。
//   · 一个领域：一张从左往右长的树状图。根是领域，往右是下级锚点，一层一层挂下去。
//     锚点后面排着它底下的每一句锚点句；句子后面的小数字 = 几处原文引用了这一句，点它看那些原文。
//     每个结点上标着它连着几个语境：自己的加上底下每一层的，子结点连上了哪个语境，父结点就跟着连上。
//     像思维导图那样操作：点一下选中，双击改名，Tab 加下一级，回车加同级，Delete 删掉，按住拖到别处。
//     锚点右边的小箭头 = 打开它的页面。
//   · 全部领域：最上面一行是还没归领域的锚点（拖到下面某张卡片上 = 归进那个领域；拖到另一个上 = 挂到它底下），
//     下面每个领域一张卡片（最近添过锚点的排前面）。
//   锚点会非常多，所以左栏不再一行一个地列，全貌在这里看。
// ══════════════════════════════════════════════

import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { ArrowUpRight, CopyPlus, FolderInput, FolderPlus, Hash, Library, MoreHorizontal, Network, PenLine, Plus, Trash2 } from 'lucide-react'
import { fetchAnchorSentences, type AnchorSentence, type NotePageKind, type NotePageMeta } from '../../lib/notes-api'
import { anchorsUnder, contextsUnder, domainsByRecency, looseAnchors, mapViewId, type AnchorRefs } from './anchor-domains'
import LoosePlacement from './LoosePlacement'
import MoveToPicker from './MoveToPicker'
import SentenceRefs from './SentenceRefs'
import { NOTES_INDEX_CHANGED_EVENT } from './notes-store'
import { pageTitle, resolveDrop, subtreeIds, zoneFromOffset, type DropZone } from './note-model'
import PopMenu, { type PopMenuEntry } from './PopMenu'
import type { NoteTree } from './use-note-tree'

/** 「全部领域」那一页的选中值 */
export const DOMAINS_VIEW = '@domains'

interface DomainViewProps {
  readonly tree: NoteTree
  readonly anchorRefs: AnchorRefs
  /** 锚点 id → 连着的语境页 id */
  readonly anchorContexts: ReadonlyMap<string, readonly string[]>
  /** 看哪个领域；null = 全部领域 */
  readonly domainId: string | null
  readonly onOpen: (id: string) => void
  readonly onCreate: (parentId: string | null, kind?: NotePageKind) => Promise<string | null>
  readonly onTrash: (id: string) => void
}

type Picking = { readonly mode: 'alias' | 'move'; readonly pageId: string; readonly rect: DOMRect }

export default function DomainView(props: DomainViewProps) {
  const { tree, domainId } = props
  const [menu, setMenu] = useState<{ page: NotePageMeta; anchor: HTMLElement } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [picking, setPicking] = useState<Picking | null>(null)
  // 正在看哪个结点连着的语境
  const [ctxMenu, setCtxMenu] = useState<{ ids: readonly string[]; anchor: HTMLElement } | null>(null)
  // 全部领域那一页：正在拖哪个还没归领域的锚点、悬在哪张卡片上
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropId, setDropId] = useState<string | null>(null)

  // 正在看哪一句的引用原文
  const [refsPop, setRefsPop] = useState<{ anchorId: string; sentenceId: string; word: string; el: HTMLElement } | null>(null)

  // 这个领域里每个锚点底下写了哪些锚点句（树状图上排在锚点后面）。进来读一次，哪一页存了正文再读
  const anchorIds = useMemo(() => {
    if (!domainId) return ''
    // 领域自己也是一个锚点，它底下也可以写锚点句
    const ids = [domainId, ...anchorsUnder(domainId, tree.index).map((a) => (a.kind === 'alias' ? a.aliasOf ?? '' : a.id))].filter(Boolean)
    return [...new Set(ids)].sort().join('|')
  }, [domainId, tree.index])
  const [sentences, setSentences] = useState<ReadonlyMap<string, readonly AnchorSentence[]>>(new Map())
  // 句子读回来之前不画空心，免得整张图先空心再变实
  const [sentencesReady, setSentencesReady] = useState(false)
  useEffect(() => {
    if (!anchorIds) return
    let alive = true
    let timer: number | null = null
    const load = async () => {
      const out = new Map<string, readonly AnchorSentence[]>()
      await Promise.all(anchorIds.split('|').map(async (id) => {
        try {
          out.set(id, (await fetchAnchorSentences(id)).filter((x) => x.text.trim() !== ''))
        } catch (e) {
          console.error('[Notes] 读锚点句失败', id, e)
        }
      }))
      if (alive) { setSentences(out); setSentencesReady(true) }
    }
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => { void load() }, 500)
    }
    void load()
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, schedule)
    return () => {
      alive = false
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, schedule)
    }
  }, [anchorIds])

  /** 新建一个领域（就是一个顶层的锚点）：建完打开它的树状图，根上直接改名 */
  const createDomain = async () => {
    const made = await tree.create(null, { kind: 'anchor', title: '' })
    if (!made) return
    props.onOpen(mapViewId(made.id))
    setSelected(made.id)
    setRenaming(made.id)
  }

  // ── 像思维导图那样操作 ──
  //   点一下 = 选中；双击或 F2 = 改名；Tab = 在它底下加一个；回车 = 在它后面加一个同级的；Delete = 移到回收站；
  //   按住拖：拖到另一个结点上 = 挂到它底下，拖到它的上沿 / 下沿 = 排到它前面 / 后面。
    const [selected, setSelected] = useState<string | null>(null)
  const [nodeDrag, setNodeDrag] = useState<string | null>(null)
  const [nodeDrop, setNodeDrop] = useState<{ id: string; zone: DropZone } | null>(null)
  const canvasRef = useRef<HTMLDivElement>(null)

  const addChild = async (parent: NotePageMeta) => {
    if (parent.kind === 'alias') return
    const made = await tree.create(parent.id, { kind: 'anchor', title: '' })
    if (!made) return
    setSelected(made.id)
    setRenaming(made.id)
  }
  const addSibling = async (node: NotePageMeta) => {
    const parentId = node.parentId
    if (parentId == null) return
    const siblings = tree.index.children.get(parentId) ?? []
    const at = siblings.findIndex((x) => x.id === node.id)
    const made = await tree.create(parentId, { kind: 'anchor', title: '' })
    if (!made) return
    if (at >= 0 && at + 1 < siblings.length) await tree.move(made.id, parentId, at + 1)
    setSelected(made.id)
    setRenaming(made.id)
  }

  const onCanvasKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (renaming || e.nativeEvent.isComposing) return
    const node = selected ? tree.index.byId.get(selected) : undefined
    if (!node) return
    const isRoot = node.id === domainId
    if (e.key === 'Tab') { e.preventDefault(); void addChild(node) }
    else if (e.key === 'Enter') { e.preventDefault(); void (isRoot ? addChild(node) : addSibling(node)) }
    else if (e.key === 'F2') { e.preventDefault(); if (node.kind !== 'alias') setRenaming(node.id) }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && !isRoot) {
      e.preventDefault()
      setSelected(node.parentId)
      if (node.kind === 'alias') void tree.removeAlias(node.id)
      else props.onTrash(node.id)
    }
  }

  const onNodeDragOver = (e: DragEvent<HTMLDivElement>, page: NotePageMeta, isRoot: boolean) => {
    if (!nodeDrag || nodeDrag === page.id) return
    const rect = e.currentTarget.getBoundingClientRect()
    // 领域自己只能往里放；分身只是一格，不能往里放
    let zone: DropZone = isRoot ? 'inside' : zoneFromOffset(e.clientY - rect.top, rect.height)
    if (page.kind === 'alias' && zone === 'inside') zone = 'after'
    if (!resolveDrop(nodeDrag, page, zone, tree.index)) { setNodeDrop(null); return }
    e.preventDefault()
    e.dataTransfer.dropEffect = 'move'
    if (nodeDrop?.id !== page.id || nodeDrop.zone !== zone) setNodeDrop({ id: page.id, zone })
  }
  const onNodeDrop = (e: DragEvent<HTMLDivElement>, page: NotePageMeta) => {
    e.preventDefault()
    const id = nodeDrag
    const hint = nodeDrop
    setNodeDrag(null)
    setNodeDrop(null)
    if (!id || !hint || hint.id !== page.id) return
    const to = resolveDrop(id, page, hint.zone, tree.index)
    if (to) void tree.move(id, to.parentId, to.index)
  }

  const menuItems = (page: NotePageMeta, anchor: HTMLElement): PopMenuEntry[] => {
    if (page.kind === 'alias') {
      return [
        { key: 'open', label: '打开这个锚点', icon: Hash, onSelect: () => { if (page.aliasOf) props.onOpen(page.aliasOf) } },
        'sep',
        { key: 'drop', label: '去掉这个分身（锚点还在）', icon: Trash2, danger: true, onSelect: () => { void tree.removeAlias(page.id) } },
      ]
    }
    const kidCount = (tree.index.children.get(page.id) ?? []).length
    return [
      { key: 'open', label: '打开这个锚点的页面', icon: Hash, onSelect: () => props.onOpen(page.id) },
      ...(page.id !== domainId ? [{ key: 'map', label: '把它当根，看它的树状图', icon: Network, onSelect: () => props.onOpen(mapViewId(page.id)) }] : []),
      { key: 'rename', label: '重命名', icon: PenLine, onSelect: () => setRenaming(page.id) },
      { key: 'child', label: '新建下级锚点', icon: Plus, onSelect: () => { void addChild(page) } },
      { key: 'move', label: '挪到别的锚点底下…', icon: FolderInput, onSelect: () => setPicking({ mode: 'move', pageId: page.id, rect: anchor.getBoundingClientRect() }) },
      { key: 'alias', label: '在别的锚点底下放一个分身…', icon: CopyPlus, onSelect: () => setPicking({ mode: 'alias', pageId: page.id, rect: anchor.getBoundingClientRect() }) },
      'sep',
      { key: 'trash', label: kidCount > 0 ? '连同底下的锚点移到回收站' : '移到回收站', icon: Trash2, danger: true, onSelect: () => props.onTrash(page.id) },
    ]
  }

  const renderNode = (page: NotePageMeta, isRoot: boolean): ReactNode => {
    // 分身：画成它指向的那个锚点；锚点不在了这一格就不画
    const target = page.kind === 'alias' ? tree.index.byId.get(page.aliasOf ?? '') : undefined
    if (page.kind === 'alias' && !target) return null
    const shown = target ?? page
    const kids = target ? [] : (tree.index.children.get(page.id) ?? [])
      .filter((k) => k.kind === 'anchor' || k.kind === 'alias')
    const refs = shown.kind === 'anchor' ? props.anchorRefs.get(shown.id) ?? 0 : 0
    // 连着的语境：自己的加上底下每一层的（子结点连上了，父结点跟着连上）
    const contexts = contextsUnder(page, tree.index, props.anchorContexts).filter((id) => tree.index.byId.has(id))
    const untitled = !shown.title.trim()
    // 这个锚点底下的锚点句：排在它后面，和下级锚点并排
    const own = shown.kind === 'anchor' ? sentences.get(shown.id) ?? [] : []
    return (
      <div key={page.id} className="dm-branch">
        <div
          className="dm-node"
          data-hollow={sentencesReady && own.length === 0 ? '1' : undefined}
          data-root={isRoot ? '1' : undefined}
          data-has-kids={kids.length + own.length > 0 ? '1' : undefined}
          data-selected={selected === page.id ? '1' : undefined}
          data-drop={nodeDrop?.id === page.id ? nodeDrop.zone : undefined}
          data-dragging={nodeDrag === page.id ? '1' : undefined}
          draggable={!isRoot && renaming !== page.id}
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', pageTitle(shown))
            setNodeDrag(page.id)
            setSelected(page.id)
          }}
          onDragEnd={() => { setNodeDrag(null); setNodeDrop(null) }}
          onDragOver={(e) => onNodeDragOver(e, page, isRoot)}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null) && nodeDrop?.id === page.id) setNodeDrop(null)
          }}
          onDrop={(e) => onNodeDrop(e, page)}
          onClick={() => { setSelected(page.id); canvasRef.current?.focus() }}
          onDoubleClick={() => { if (page.kind !== 'alias') setRenaming(page.id) }}
          onContextMenu={(e) => { e.preventDefault(); setSelected(page.id); setMenu({ page, anchor: e.currentTarget }) }}
        >
          <span className="dm-node-icon">{shown.icon ?? (isRoot ? <Network size={13} /> : <Hash size={12} />)}</span>
          {renaming === page.id ? (
            <input
              autoFocus
              className="nt-inline-input dm-rename"
              defaultValue={page.title}
              placeholder={isRoot ? '领域的名字' : '锚点的词'}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                // 这里的按键是在打字，不能漏到画布上去触发「加一个」「删掉」
                e.stopPropagation()
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape') { setRenaming(null); canvasRef.current?.focus() }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); e.currentTarget.blur() }
              }}
              onBlur={(e) => {
                const v = e.currentTarget.value
                setRenaming(null)
                if (v !== page.title) void tree.rename(page.id, v)
                canvasRef.current?.focus()
              }}
            />
          ) : (
            <span className="dm-node-title" data-untitled={untitled ? '1' : undefined}>
              {isRoot && untitled ? '未命名领域' : pageTitle(shown)}
            </span>
          )}
          {target && <span className="nt-alias-mark">分身</span>}
          {refs > 0 && <span className="nt-count">{refs}</span>}
          {contexts.length > 0 && (
            <button type="button" className="dm-ctx" aria-label={`连着 ${contexts.length} 个语境`}
              onClick={(e) => { e.stopPropagation(); setCtxMenu({ ids: contexts, anchor: e.currentTarget }) }}>
              <Library size={11} />{contexts.length}
            </button>
          )}
          <button type="button" className="nt-row-key dm-node-key" aria-label="打开这个锚点的页面"
            data-tip={own.length === 0 ? '还没写锚点句。打开它的页面去写' : '打开这个锚点的页面'}
            onClick={(e) => { e.stopPropagation(); props.onOpen(shown.id) }}>
            <ArrowUpRight size={12} />
          </button>
          <button type="button" className="nt-row-key dm-node-key" aria-label="更多"
            onClick={(e) => { e.stopPropagation(); setMenu({ page, anchor: e.currentTarget }) }}>
            <MoreHorizontal size={12} />
          </button>
        </div>
        {kids.length + own.length > 0 && (
          <div className="dm-kids">
            {own.map((sentence) => (
              <div key={`s:${page.id}:${sentence.blockId}`} className="dm-kid">
                <div className="dm-sentence">
                  <button type="button" className="dm-sentence-text" data-tip="打开这一句所在的锚点页"
                    onClick={() => props.onOpen(shown.id)}>
                    {sentence.text}
                  </button>
                  {sentence.refs > 0 && (
                    <button type="button" className="dm-sentence-refs" aria-label={`${sentence.refs} 处原文引用了这一句`}
                      data-tip="看引用这一句的原文"
                      onClick={(e) => setRefsPop({ anchorId: shown.id, sentenceId: sentence.blockId, word: pageTitle(shown), el: e.currentTarget })}>
                      {sentence.refs}
                    </button>
                  )}
                </div>
              </div>
            ))}
            {kids.map((k) => <div key={k.id} className="dm-kid">{renderNode(k, false)}</div>)}
          </div>
        )}
      </div>
    )
  }

  const overlays = (
    <>
      {menu && (
        <PopMenu anchor={menu.anchor} placement="bottom-start" onClose={() => setMenu(null)} items={menuItems(menu.page, menu.anchor)} />
      )}
      {ctxMenu && (
        <PopMenu anchor={ctxMenu.anchor} placement="bottom-start" onClose={() => setCtxMenu(null)}
          items={ctxMenu.ids.slice(0, 30).map((id) => ({
            key: id,
            label: pageTitle(tree.index.byId.get(id)),
            icon: Library,
            onSelect: () => props.onOpen(id),
          }))} />
      )}
      {refsPop && (
        <SentenceRefs anchorId={refsPop.anchorId} sentenceId={refsPop.sentenceId} word={refsPop.word}
          anchor={refsPop.el} onClose={() => setRefsPop(null)} />
      )}
      {picking && (
        <MoveToPicker
          anchor={picking.rect}
          excludeId={picking.pageId}
          title={picking.mode === 'alias' ? '分身放到哪个锚点底下' : '挪到哪个锚点底下'}
          accept={(p) => p.kind === 'anchor' && (picking.mode === 'alias' || !subtreeIds(picking.pageId, tree.index).has(p.id))}
          emptyText="还没有别的锚点。先新建一个领域"
          onPick={(nodeId) => {
            if (picking.mode === 'alias') void tree.create(nodeId, { kind: 'alias', aliasOf: picking.pageId })
            else void tree.move(picking.pageId, nodeId, (tree.index.children.get(nodeId) ?? []).length)
          }}
          onClose={() => setPicking(null)}
        />
      )}
    </>
  )

  // ── 一个领域：树状图 ──
  const domain = domainId ? tree.index.byId.get(domainId) : undefined
  if (domain) {
    const all = anchorsUnder(domain.id, tree.index)
    const own = all.filter((a) => a.kind === 'anchor').length
    const aliases = all.length - own
    return (
      <div className="dm-page">
        <header className="nt-library-head">
          <button type="button" className="dm-back" onClick={() => props.onOpen(DOMAINS_VIEW)}>全部领域</button>
          <div className="nt-thoughts-title">{domain.title.trim() || '未命名领域'}</div>
          <span className="nt-kind-note">{own} 个锚点{aliases > 0 ? ` · ${aliases} 个分身` : ''}</span>
          <span style={{ flex: 1 }} />
          <button type="button" className="ti-key nt-foot-key" onClick={() => props.onOpen(domain.id)}>
            <ArrowUpRight size={13} />它自己的锚点页
          </button>
          <button type="button" className="ti-key ti-key-primary nt-foot-key" onClick={() => { void addChild(domain) }}>
            <Plus size={13} />新建锚点
          </button>
        </header>
        <div className="dm-canvas" ref={canvasRef} tabIndex={0} onKeyDown={onCanvasKey}
          onClick={(e) => { if (e.target === e.currentTarget) setSelected(null) }}>
          <div className="dm-hint">点一下选中 · 双击改名 · Tab 加下一级 · 回车加同级 · Delete 删掉 · 按住拖动</div>
          {renderNode(domain, true)}
          {all.length === 0 && (tree.index.children.get(domain.id) ?? []).length === 0 && (
            <div className="nt-thoughts-empty">这个领域里还没有锚点。点右上角新建，或者在别的锚点上选「挪到别的领域」。</div>
          )}
        </div>
        {overlays}
      </div>
    )
  }

  // ── 全部领域 ──
  const domains = domainsByRecency(tree.index, props.anchorRefs)
  const loose = looseAnchors(tree.index, props.anchorRefs)
  return (
    <div className="dm-page">
      <header className="nt-library-head">
        <div className="nt-thoughts-title">锚点目录</div>
        <span className="nt-kind-note">{domains.length} 个领域 · {tree.pages.filter((p) => p.kind === 'anchor').length} 个锚点</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="ti-key ti-key-primary nt-foot-key" onClick={() => { void createDomain() }}>
          <FolderPlus size={13} />新建领域
        </button>
      </header>
      {loose.length > 0 && (
        <div className="dm-loose">
          <div className="dm-loose-head">
            <span className="dm-loose-title">还没归领域</span>
            <span className="nt-count">{loose.length}</span>
            <span className="nt-kind-note">{domains.length > 0 ? '拖到下面的领域上就归进去；拖到另一个上面 = 挂到它底下' : '把一个拖到另一个上面，底下那个就成了领域'}</span>
          </div>
          <div className="dm-card-chips">
            {loose.map((a) => (
              <button key={a.id} type="button" className="dm-chip dm-chip-btn" draggable
                data-dragging={dragId === a.id ? '1' : undefined}
                data-drop={dropId === a.id ? '1' : undefined}
                onDragOver={(e) => {
                  if (!dragId || dragId === a.id) return
                  e.preventDefault()
                  e.dataTransfer.dropEffect = 'move'
                  if (dropId !== a.id) setDropId(a.id)
                }}
                onDragLeave={() => { if (dropId === a.id) setDropId(null) }}
                onDrop={(e) => {
                  e.preventDefault()
                  const id = dragId
                  setDragId(null)
                  setDropId(null)
                  if (id && id !== a.id) void tree.move(id, a.id, (tree.index.children.get(a.id) ?? []).length)
                }}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = 'move'
                  e.dataTransfer.setData('text/plain', pageTitle(a))
                  setDragId(a.id)
                }}
                onDragEnd={() => { setDragId(null); setDropId(null) }}
                onClick={() => props.onOpen(a.id)}
                onContextMenu={(e) => { e.preventDefault(); setMenu({ page: a, anchor: e.currentTarget }) }}>
                #{pageTitle(a)}
              </button>
            ))}
          </div>
          <LoosePlacement tree={tree} anchorRefs={props.anchorRefs} />
        </div>
      )}
      <div className="dm-grid">
        {domains.map((d) => {
          const all = anchorsUnder(d.id, tree.index)
          const names = all
            .map((a) => (a.kind === 'alias' ? tree.index.byId.get(a.aliasOf ?? '') : a))
            .filter((a): a is NotePageMeta => a != null)
          return (
            <div key={d.id} className="dm-card" data-drop={dropId === d.id ? '1' : undefined}
              onDragOver={(e) => {
                if (!dragId) return
                e.preventDefault()
                e.dataTransfer.dropEffect = 'move'
                if (dropId !== d.id) setDropId(d.id)
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropId === d.id) setDropId(null)
              }}
              onDrop={(e) => {
                e.preventDefault()
                const id = dragId
                setDragId(null)
                setDropId(null)
                if (id) void tree.move(id, d.id, (tree.index.children.get(d.id) ?? []).length)
              }}
              onClick={() => { if (renaming !== d.id) props.onOpen(mapViewId(d.id)) }}
              onContextMenu={(e) => { e.preventDefault(); setMenu({ page: d, anchor: e.currentTarget }) }}>
              <div className="dm-card-head">
                <Network size={14} />
                {renaming === d.id ? (
                  <input
                    autoFocus
                    className="nt-inline-input"
                    defaultValue={d.title}
                    placeholder="领域的名字"
                    onClick={(e) => e.stopPropagation()}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing) return
                      if (e.key === 'Escape') setRenaming(null)
                      if (e.key === 'Enter') e.currentTarget.blur()
                    }}
                    onBlur={(e) => {
                      const v = e.currentTarget.value
                      setRenaming(null)
                      if (v !== d.title) void tree.rename(d.id, v)
                    }}
                  />
                ) : (
                  <span className="dm-card-title">{d.title.trim() || '未命名领域'}</span>
                )}
                <span className="nt-count">{names.length}</span>
              </div>
              <div className="dm-card-chips">
                {names.slice(0, 8).map((a) => <span key={a.id} className="dm-chip">#{pageTitle(a)}</span>)}
                {names.length > 8 && <span className="dm-chip dm-chip-more">还有 {names.length - 8} 个</span>}
                {names.length === 0 && <span className="nt-kind-note">还没有锚点</span>}
              </div>
            </div>
          )
        })}
        {domains.length === 0 && loose.length === 0 && (
          <div className="nt-thoughts-empty">还没有锚点。新建一个领域，或者在正文里选中一个词按 Ctrl+Shift+R。</div>
        )}
      </div>
      {overlays}
    </div>
  )
}
