// ══════════════════════════════════════════════
// 锚点目录的两种页面
//   没有「结点」这个种类：领域就是顶层的锚点，归拢别的锚点的也是锚点。还没写锚点句的锚点画成空心的。
//   · 一个领域：一张从左往右长的树状图。根是领域，往右是下级锚点，一层一层挂下去。
//     锚点后面排着它底下的每一句锚点句；句子后面的小数字 = 几处原文引用了这一句，点它看那些原文。
//     每个结点上标着它连着几个语境：自己的加上底下每一层的，子结点连上了哪个语境，父结点就跟着连上。
//     像思维导图那样操作：点一下选中，双击改名，Tab 加下一级，回车加同级，Delete 删掉，按住拖到别处；
//     方向键在结点之间走，空格收起 / 展开；画布能拖着挪、滚轮滚、Ctrl + 滚轮缩放（use-map-stage.ts），连线是曲线。
//     锚点右边的小箭头 = 打开它的页面。
//   · 树状锚点域：最上面一行是还没归领域的锚点（拖到下面某张卡片上 = 归进那个领域；拖到另一个上 = 挂到它底下），
//     下面每个领域一张卡片（最近添过锚点的排前面）。
//   锚点会非常多，所以左栏不再一行一个地列，全貌在这里看。
// ══════════════════════════════════════════════

import { useEffect, useMemo, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpRight, ChevronRight, ChevronsDownUp, ChevronsUpDown, CircleHelp, CopyPlus, CornerDownRight, FolderInput, FolderPlus, Hash, Minus, Network, PenLine, Plus, Scan, Search, Sprout, TextSearch, Trash2 } from 'lucide-react'
import PageIcon from './PageIcon'
import { fetchAnchorSentences, type AnchorSentence, type NotePageKind, type NotePageMeta } from '../../lib/notes-api'
import { anchorsUnder, domainsByRecency, looseAnchors, mapViewId, type AnchorRefs } from './anchor-domains'
import LoosePlacement from './LoosePlacement'
import MentionDrawer from './MentionDrawer'
import { beginMapDrag } from './map-drag'
import { addOutlineBlock, fetchOutline, moveOutlineBlock, removeOutlineBlock, retitleOutlineBlock, setOutlineYields, type OutlineKind, type OutlineNode } from './anchor-outline'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR } from './note-visuals'
import MoveToPicker from './MoveToPicker'
import SentenceRefs from './SentenceRefs'
import SentenceYields from './SentenceYields'
import { NOTES_INDEX_CHANGED_EVENT, openNotePage } from './notes-store'
import { pageTitle, resolveDrop, subtreeIds, type DropZone } from './note-model'
import PopMenu, { type PopMenuEntry } from './PopMenu'
import type { NoteTree } from './use-note-tree'
import { MAX_ZOOM, MIN_ZOOM, useMapStage } from './use-map-stage'
import { keyHint, TOUCH_NOTES } from './touch-notes'

/** 收起来的结点记在这台电脑上 */
const COLLAPSED_KEY = 'notes.domain-map.collapsed'

function loadCollapsed(): ReadonlySet<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as unknown
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

const isAnchorish = (p: NotePageMeta) => p.kind === 'anchor' || p.kind === 'alias'

// 图上一个话题 / 一条锚点句的选中值：b|锚点 id|块 id（锚点自己的选中值就是它的页面 id）
const blockKey = (anchorId: string, blockId: string) => `b|${anchorId}|${blockId}`
function parseBlockKey(key: string | null): { anchorId: string; blockId: string } | null {
  const parts = (key ?? '').split('|')
  return parts.length === 3 && parts[0] === 'b' ? { anchorId: parts[1], blockId: parts[2] } : null
}
/** 结点头上的四个点：点它出这个结点的菜单 */
function FourDots() {
  return (
    <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
      <circle cx="2" cy="2" r="1.1" fill="currentColor" /><circle cx="6" cy="2" r="1.1" fill="currentColor" />
      <circle cx="2" cy="6" r="1.1" fill="currentColor" /><circle cx="6" cy="6" r="1.1" fill="currentColor" />
    </svg>
  )
}

function findOutline(nodes: readonly OutlineNode[], id: string): OutlineNode | null {
  for (const n of nodes) {
    if (n.id === id) return n
    const inner = findOutline(n.kids, id)
    if (inner) return inner
  }
  return null
}

/** 正在图上写的新一项：挂在哪个锚点的哪一块底下（parent 是 null = 直接挂在锚点上） */
interface Draft {
  readonly anchorId: string
  readonly parent: string | null
  readonly kind: OutlineKind
}

const DRAFT_PLACEHOLDER: Readonly<Record<OutlineKind, string>> = { topic: '问一个问题，回车记下', sentence: '写一句，回车记下' }

/** 图上就地写字的那个框：回车 / 失焦记下，Esc 不要了 */
function MapInput({ initial, placeholder, wide, onDone }: {
  readonly initial: string
  readonly placeholder: string
  readonly wide?: boolean
  readonly onDone: (text: string | null) => void
}) {
  // Esc 之后还会来一次失焦，只认第一次
  let done = false
  const finish = (text: string | null) => { if (!done) { done = true; onDone(text) } }
  return (
    <input
      autoFocus
      className="nt-inline-input dm-rename"
      data-wide={wide ? '1' : undefined}
      defaultValue={initial}
      placeholder={placeholder}
      spellCheck={false}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.nativeEvent.isComposing) return
        if (e.key === 'Escape') finish(null)
        if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); finish(e.currentTarget.value) }
      }}
      onBlur={(e) => finish(e.currentTarget.value)}
    />
  )
}

/** 「树状锚点域」那一页的选中值 */
export const DOMAINS_VIEW = '@domains'

interface DomainViewProps {
  readonly tree: NoteTree
  readonly anchorRefs: AnchorRefs
  /** 锚点 id → 连着的语境页 id */
  readonly anchorContexts: ReadonlyMap<string, readonly string[]>
  /** 看哪个领域；null = 树状锚点域 */
  readonly domainId: string | null
  readonly onOpen: (id: string) => void
  readonly onCreate: (parentId: string | null, kind?: NotePageKind) => Promise<string | null>
  readonly onTrash: (id: string) => void
  /** 笔记最上面那条顶条：给了就把「树状锚点域 › 这个领域」和几颗键放进去，和别的页面共用同一条；没给就画在自己这一页里 */
  readonly topbarHost?: HTMLElement | null
}

type Picking = { readonly mode: 'alias' | 'move'; readonly pageId: string; readonly rect: DOMRect }

export default function DomainView(props: DomainViewProps) {
  const { tree, domainId } = props
  // 结点的菜单（右键结点，或点结点头上的四个点）：锚点的，或者图上一块（问题 / 句子）的
  const [menu, setMenu] = useState<{ page: NotePageMeta; anchor: HTMLElement; block?: undefined } | { block: { anchorId: string; node: OutlineNode; key: string }; anchor: HTMLElement; page?: undefined } | null>(null)
  const [renaming, setRenaming] = useState<string | null>(null)
  const [picking, setPicking] = useState<Picking | null>(null)
  // 正在看哪个结点连着的语境
  // 树状锚点域那一页：正在拖哪个还没归领域的锚点、悬在哪张卡片上
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropId, setDropId] = useState<string | null>(null)

  // 正在看哪一句的引用原文
  const [refsPop, setRefsPop] = useState<{ anchorId: string; sentenceId?: string; word: string; el: HTMLElement } | null>(null)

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
  // 每个锚点底下的话题和锚点句（一棵小树），图上排在锚点后面
  const [outlines, setOutlines] = useState<ReadonlyMap<string, readonly OutlineNode[]>>(new Map())
  const [draft, setDraft] = useState<Draft | null>(null)
  const [editingBlock, setEditingBlock] = useState<string | null>(null)
  const [mapError, setMapError] = useState<string | null>(null)
  // 正在给哪一句添「产生了哪个词」：打字的框浮在那一格旁边
  const [yieldFor, setYieldFor] = useState<{ key: string; el: HTMLElement } | null>(null)
  // 右边那一栏在看哪个锚点被提到的地方
  const [mentionsFor, setMentionsFor] = useState<string | null>(null)
  useEffect(() => { setMentionsFor(null) }, [domainId])
  useEffect(() => {
    if (!anchorIds) return
    let alive = true
    let timer: number | null = null
    const load = async () => {
      const out = new Map<string, readonly AnchorSentence[]>()
      const trees = new Map<string, readonly OutlineNode[]>()
      await Promise.all(anchorIds.split('|').map(async (id) => {
        try {
          const [list, outline] = await Promise.all([fetchAnchorSentences(id), fetchOutline(id)])
          out.set(id, list.filter((x) => x.text.trim() !== ''))
          trees.set(id, outline)
        } catch (e) {
          console.error('[Notes] 读锚点句失败', id, e)
        }
      }))
      if (alive) { setSentences(out); setOutlines(trees); setSentencesReady(true) }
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
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(loadCollapsed)
  const toggleCollapsed = (id: string) => {
    setCollapsed((cur) => {
      const next = new Set(cur)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])) } catch { /* 记不下来就这次有效 */ }
      return next
    })
  }
  const expand = (id: string) => { if (collapsed.has(id)) toggleCollapsed(id) }
  // 空白处的菜单（右键画布上没有结点的地方）
  const [blankMenu, setBlankMenu] = useState<DOMRect | null>(null)
  const onBlank = (target: EventTarget | null): boolean =>
    !(target as HTMLElement | null)?.closest?.('.dm-node, .dm-zoom, button, input, textarea')
  const saveCollapsed = (next: ReadonlySet<string>) => {
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next])) } catch { /* 记不下来就这次有效 */ }
    setCollapsed(next)
  }
  const layoutKey = useMemo(() => ({}), [tree.index, sentences, sentencesReady, outlines, draft, editingBlock, collapsed, renaming, domainId])
  // 画布要等这棵树读到了才画出来：到那时再挂滚轮、再摆正（只看 domainId 的话，树还没读到时就挂过一次空的）
  const stage = useMapStage(layoutKey, domainId && tree.index.byId.has(domainId) ? domainId : null)
  const canvasRef = stage.canvasRef
  // 选中的结点要看得见（方向键走出画布时跟过去）
  useEffect(() => { if (selected) stage.reveal(selected) }, [selected, stage.reveal])

  const addChild = async (parent: NotePageMeta) => {
    if (parent.kind === 'alias') return
    const made = await tree.create(parent.id, { kind: 'anchor', title: '' })
    if (!made) return
    expand(parent.id)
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

  // ── 图上的话题和锚点句 ──
  const runOnMap = (work: () => Promise<void>) => {
    work().then(() => setMapError(null)).catch((e: unknown) => setMapError(e instanceof Error ? e.message : String(e)))
  }
  const startDraft = (next: Draft) => {
    expand(next.anchorId)
    setDraft(next)
  }
  const commitDraft = (text: string | null) => {
    const d = draft
    setDraft(null)
    canvasRef.current?.focus()
    if (!d || !text || !text.trim()) return
    runOnMap(async () => {
      const id = await addOutlineBlock(d.anchorId, d.parent, d.kind, text)
      setSelected(blockKey(d.anchorId, id))
    })
  }
  const commitBlockText = (key: string, before: string, text: string | null) => {
    setEditingBlock(null)
    canvasRef.current?.focus()
    const at = parseBlockKey(key)
    if (!at || text == null || text.trim() === before.trim() || !text.trim()) return
    runOnMap(() => retitleOutlineBlock(at.anchorId, at.blockId, text))
  }

  const onBlockKey = (e: KeyboardEvent<HTMLDivElement>, at: { anchorId: string; blockId: string }) => {
    const node = findOutline(outlines.get(at.anchorId) ?? [], at.blockId)
    if (!node) return
    const isTopic = node.kind === 'topic'
    if (e.key === 'Tab') { e.preventDefault(); if (isTopic) startDraft({ anchorId: at.anchorId, parent: at.blockId, kind: 'topic' }) }
    else if (e.key === 'Enter') { e.preventDefault(); if (isTopic) startDraft({ anchorId: at.anchorId, parent: at.blockId, kind: 'sentence' }) }
    else if (e.key === 'F2') { e.preventDefault(); setEditingBlock(blockKey(at.anchorId, at.blockId)) }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); setSelected(at.anchorId) }
    else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      setSelected(at.anchorId)
      runOnMap(() => removeOutlineBlock(at.anchorId, at.blockId))
    }
  }

  const onCanvasKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (renaming || draft || editingBlock || e.nativeEvent.isComposing) return
    const block = parseBlockKey(selected)
    if (block) { onBlockKey(e, block); return }
    const node = selected ? tree.index.byId.get(selected) : undefined
    if (!node) return
    if (e.key === 'm' || e.key === 'M') {
      e.preventDefault()
      const anchorId = node.kind === 'alias' ? node.aliasOf : node.id
      if (anchorId) setMentionsFor((cur) => (cur === anchorId ? null : anchorId))
      return
    }
    if ((e.key === 'q' || e.key === 'Q') && node.kind === 'anchor') {
      e.preventDefault()
      startDraft({ anchorId: node.id, parent: null, kind: 'topic' })
      return
    }
    const isRoot = node.id === domainId
    if (e.key === 'Tab') { e.preventDefault(); void addChild(node) }
    else if (e.key === 'Enter') { e.preventDefault(); void (isRoot ? addChild(node) : addSibling(node)) }
    else if (e.key === 'F2') { e.preventDefault(); if (node.kind !== 'alias') setRenaming(node.id) }
    else if (e.key === ' ') { e.preventDefault(); if (!isRoot) toggleCollapsed(node.id) }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); if (!isRoot && node.parentId) setSelected(node.parentId) }
    else if (e.key === 'ArrowRight') {
      e.preventDefault()
      const first = (tree.index.children.get(node.id) ?? []).find(isAnchorish)
      if (first) { expand(node.id); setSelected(first.id) }
    }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      if (isRoot) return
      const siblings = (tree.index.children.get(node.parentId) ?? []).filter(isAnchorish)
      const next = siblings[siblings.findIndex((x) => x.id === node.id) + (e.key === 'ArrowUp' ? -1 : 1)]
      if (next) setSelected(next.id)
    }
    else if ((e.key === 'Delete' || e.key === 'Backspace') && !isRoot) {
      e.preventDefault()
      setSelected(node.parentId)
      if (node.kind === 'alias') void tree.removeAlias(node.id)
      else props.onTrash(node.id)
    }
  }

  // 拖结点（map-drag.ts）：按住四个点或结点本身拖。落在哪、能不能落由这里说了算
  const canDropOn = (sourceNid: string, targetNid: string, zone: DropZone): boolean => {
    const srcBlock = parseBlockKey(sourceNid)
    const dstBlock = parseBlockKey(targetNid)
    if (!srcBlock) {
      // 拖的是锚点：只能落在锚点上。领域自己只能往里放；分身只是一格，不能往里放
      if (dstBlock) return false
      const target = tree.index.byId.get(targetNid)
      if (!target) return false
      if (targetNid === domainId && zone !== 'inside') return false
      if (target.kind === 'alias' && zone === 'inside') return false
      return resolveDrop(sourceNid, target, zone, tree.index) != null
    }
    // 拖的是问题 / 句子：可以挪到别的锚点里（2026-12-15 主人要的，12-09 定的是只在自己那个锚点里挪）
    //   句子：可以排到任何问题、句子的前后，也可以挂到某个问题底下；
    //   问题：只和问题打交道 —— 排到别的问题前后，或者挂到别的问题底下（拆细的那一层）。
    //   拖到一个锚点身上 = 挪到它最外层的最后（分身不接：它只是目录里的一格，不是那个锚点的页面）。
    //   挪到别的锚点时，原文里点到这几句的标记跟着改指过去（anchor-outline.ts moveOutlineBlock）。
    if (!dstBlock) return zone === 'inside' && tree.index.byId.get(targetNid)?.kind === 'anchor'
    const moving = findOutline(outlines.get(srcBlock.anchorId) ?? [], srcBlock.blockId)
    const node = findOutline(outlines.get(dstBlock.anchorId) ?? [], dstBlock.blockId)
    if (!moving || !node) return false
    if (moving.kind === 'topic' && node.kind !== 'topic') return false
    // 只有问题底下能挂东西
    return zone !== 'inside' || node.kind === 'topic'
  }
  const dropOn = (sourceNid: string, targetNid: string, zone: DropZone) => {
    const srcBlock = parseBlockKey(sourceNid)
    const dstBlock = parseBlockKey(targetNid)
    if (!srcBlock) {
      const target = tree.index.byId.get(targetNid)
      const to = target ? resolveDrop(sourceNid, target, zone, tree.index) : null
      if (to) void tree.move(sourceNid, to.parentId, to.index)
      return
    }
    const from = { anchorId: srcBlock.anchorId, blockId: srcBlock.blockId }
    if (!dstBlock) {
      expand(targetNid)
      runOnMap(() => moveOutlineBlock(from, { anchorId: targetNid }))
    } else if (zone === 'inside') {
      expand(targetNid)
      runOnMap(() => moveOutlineBlock(from, { anchorId: dstBlock.anchorId, parent: dstBlock.blockId }))
    } else {
      runOnMap(() => moveOutlineBlock(from, { anchorId: dstBlock.anchorId, beside: { blockId: dstBlock.blockId, place: zone } }))
    }
  }
  /** onHold：手机上按住结点不挪就松手（长按）时调，出这个结点的菜单 */
  const startDrag = (e: ReactPointerEvent<HTMLElement>, nid: string, onHold?: () => void) => {
    const stageEl = stage.stageRef.current
    if (!stageEl || renaming || editingBlock || draft) return
    if ((e.target as HTMLElement).closest('input, textarea, .dm-fold, .dm-num')) return
    beginMapDrag(e, {
      stage: stageEl,
      sourceNid: nid,
      canDrop: (target, zone) => canDropOn(nid, target, zone),
      onDrop: (target, zone) => { setSelected(nid); dropOn(nid, target, zone) },
      onHold,
    })
  }
  /** 手机上：收起 / 展开这个结点底下的（电脑上是空格，或者点结点右边那个小圆） */
  const foldItem = (id: string, below: number): PopMenuEntry[] => {
    if (!TOUCH_NOTES || below === 0) return []
    const folded = collapsed.has(id)
    return [{ key: 'fold', label: folded ? `展开底下的 ${below} 项` : '收起底下的', icon: folded ? ChevronsUpDown : ChevronsDownUp, onSelect: () => toggleCollapsed(id) }]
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
      { key: 'ask', label: '问一个问题', hint: 'Q', icon: CircleHelp, onSelect: () => { setSelected(page.id); startDraft({ anchorId: page.id, parent: null, kind: 'topic' }) } },
      { key: 'mentions', label: '看哪里提到了它', hint: 'M', icon: TextSearch, onSelect: () => { setSelected(page.id); setMentionsFor(page.id) } },
      { key: 'open', label: '打开这个锚点的页面', hint: 'Ctrl+点击', icon: Hash, onSelect: () => props.onOpen(page.id) },
      ...(page.id !== domainId ? [{ key: 'map', label: '把它当根，看它的树状图', icon: Network, onSelect: () => props.onOpen(mapViewId(page.id)) }] : []),
      { key: 'rename', label: '重命名', icon: PenLine, onSelect: () => setRenaming(page.id) },
      { key: 'child', label: '新建下级锚点', icon: Plus, onSelect: () => { void addChild(page) } },
      // 手机上没有键盘：回车（加同级）、空格（收起）也放进菜单
      ...(TOUCH_NOTES && page.id !== domainId ? [{ key: 'sibling', label: '新建同级锚点', icon: CornerDownRight, onSelect: () => { void addSibling(page) } }] : []),
      ...(page.id !== domainId ? foldItem(page.id, (tree.index.children.get(page.id) ?? []).length + (outlines.get(page.id) ?? []).length) : []),
      { key: 'move', label: '挪到别的锚点底下…', icon: FolderInput, onSelect: () => setPicking({ mode: 'move', pageId: page.id, rect: anchor.getBoundingClientRect() }) },
      { key: 'alias', label: '在别的锚点底下放一个分身…', icon: CopyPlus, onSelect: () => setPicking({ mode: 'alias', pageId: page.id, rect: anchor.getBoundingClientRect() }) },
      'sep',
      { key: 'trash', label: kidCount > 0 ? '连同底下的锚点移到回收站' : '移到回收站', icon: Trash2, danger: true, onSelect: () => props.onTrash(page.id) },
    ]
  }

  const blockMenuItems = (anchorId: string, node: OutlineNode, key: string, anchor: HTMLElement): PopMenuEntry[] => {
    const isTopic = node.kind === 'topic'
    return [
      ...(isTopic ? [
        { key: 'answer', label: '写一句回答它', hint: '回车', icon: Plus, onSelect: () => { setSelected(key); startDraft({ anchorId, parent: node.id, kind: 'sentence' }) } },
        { key: 'split', label: '拆细：再问一个更小的问题', hint: 'Tab', icon: CornerDownRight, onSelect: () => { setSelected(key); startDraft({ anchorId, parent: node.id, kind: 'topic' }) } },
      ] : [
        { key: 'yields', label: '这一句产生了哪个词', icon: Sprout, onSelect: () => {
          setSelected(key)
          const el = anchor.closest<HTMLElement>('.dm-node')
          if (el) setYieldFor({ key, el })
        } },
      ]),
      { key: 'edit', label: '改字', hint: 'F2', icon: PenLine, onSelect: () => setEditingBlock(key) },
      ...foldItem(key, node.kids.length),
      { key: 'open', label: '到锚点页里看这一块', hint: 'Ctrl+点击', icon: ArrowUpRight, onSelect: () => openNotePage(anchorId, node.id) },
      'sep',
      { key: 'remove', label: isTopic && node.kids.length > 0 ? '连同底下的一起删掉' : '删掉', hint: 'Delete', icon: Trash2, danger: true, onSelect: () => { setSelected(anchorId); runOnMap(() => removeOutlineBlock(anchorId, node.id)) } },
    ]
  }

  const renderDraft = (d: Draft, fromKey: string): ReactNode => (
    <div key="draft" className="dm-kid" data-from={fromKey}>
      <div className="dm-branch">
        <div className="dm-node" data-kind={d.kind} data-draft="1">
          {d.kind === 'topic' && <span className="dm-node-icon dm-topic-mark"><CircleHelp size={13} /></span>}
          <MapInput initial="" placeholder={DRAFT_PLACEHOLDER[d.kind]} wide={d.kind === 'sentence'} onDone={commitDraft} />
        </div>
      </div>
    </div>
  )

  // 一个话题 / 一条锚点句，连同它底下挂着的
  const renderOutline = (anchorId: string, node: OutlineNode, fromKey: string): ReactNode => {
    const key = blockKey(anchorId, node.id)
    const isTopic = node.kind === 'topic'
    const drafting = draft != null && draft.anchorId === anchorId && draft.parent === node.id
    const below = node.kids.length + (drafting ? 1 : 0)
    const folded = below > 0 && !drafting && collapsed.has(key)
    const refs = isTopic ? 0 : (sentences.get(anchorId) ?? []).find((x) => x.blockId === node.id)?.refs ?? 0
    return (
      <div key={key} className="dm-kid" data-from={fromKey}>
        <div className="dm-branch">
          <div
            className="dm-node"
            data-nid={key}
            data-kind={node.kind}
            data-yield-to={node.yields.length > 0 ? node.yields.join(',') : undefined}
            data-selected={selected === key ? '1' : undefined}
            style={isTopic ? undefined : { ['--cat' as string]: SENTENCE_CATEGORY_COLOR[asSentenceCategory(node.category)] }}
            onPointerDown={(e) => {
              if (e.ctrlKey || e.metaKey) return
              const el = e.currentTarget
              startDrag(e, key, () => { setSelected(key); setMenu({ block: { anchorId, node, key }, anchor: el }) })
            }}
            onClick={(e) => {
              // Ctrl+点击：直接到锚点页里看这一块（菜单里「到锚点页里看这一块」的快捷键）
              if (e.ctrlKey || e.metaKey) { openNotePage(anchorId, node.id); return }
              setSelected(key); canvasRef.current?.focus()
            }}
            onDoubleClick={() => setEditingBlock(key)}
            onContextMenu={(e) => { e.preventDefault(); setSelected(key); setMenu({ block: { anchorId, node, key }, anchor: e.currentTarget }) }}
          >
            {isTopic && <span className="dm-node-icon dm-topic-mark"><CircleHelp size={13} /></span>}
            {editingBlock === key ? (
              <MapInput initial={node.text} placeholder={DRAFT_PLACEHOLDER[node.kind]} wide={!isTopic}
                onDone={(text) => commitBlockText(key, node.text, text)} />
            ) : (
              <span className="dm-block-text" data-untitled={node.text ? undefined : '1'}>
                {node.text || (isTopic ? '还没写的问题' : '还没写的一句')}
              </span>
            )}
            {refs > 0 && (
              <button type="button" className="dm-num" aria-label={`${refs} 处原文引用了这一句`} data-tip="看引用这一句的原文"
                onClick={(e) => { e.stopPropagation(); setRefsPop({ anchorId, sentenceId: node.id, word: pageTitle(tree.index.byId.get(anchorId)), el: e.currentTarget }) }}>
                {refs}
              </button>
            )}
            <button type="button" className="dm-grip" aria-label="这一块能做的事"
              onClick={(e) => { e.stopPropagation(); setSelected(key); setMenu({ block: { anchorId, node, key }, anchor: e.currentTarget }) }}>
              <FourDots />
            </button>
            {!isTopic && editingBlock !== key && (
              <span className="dm-yields" onDoubleClick={(e) => e.stopPropagation()}>
                <SentenceYields homeAnchorId={anchorId} yields={node.yields} editable
                  pop={{ anchor: yieldFor?.key === key ? yieldFor.el : null, onClose: () => setYieldFor(null) }}
                  onChange={(ids) => runOnMap(() => setOutlineYields(anchorId, node.id, ids))} />
              </span>
            )}
            {below > 0 && !drafting && (
              <button type="button" className="dm-fold" data-folded={folded ? '1' : undefined}
                aria-label={folded ? `展开底下的 ${below} 项` : '收起底下的'}
                onClick={(e) => { e.stopPropagation(); toggleCollapsed(key) }}>
                {folded ? below : <Minus size={9} strokeWidth={3} />}
              </button>
            )}
          </div>
          {below > 0 && !folded && (
            <div className="dm-kids">
              {node.kids.map((k) => renderOutline(anchorId, k, key))}
              {drafting && draft && renderDraft(draft, key)}
            </div>
          )}
        </div>
      </div>
    )
  }

  const renderNode = (page: NotePageMeta, isRoot: boolean): ReactNode => {
    // 分身：画成它指向的那个锚点；锚点不在了这一格就不画
    const target = page.kind === 'alias' ? tree.index.byId.get(page.aliasOf ?? '') : undefined
    if (page.kind === 'alias' && !target) return null
    const shown = target ?? page
    const kids = target ? [] : (tree.index.children.get(page.id) ?? []).filter(isAnchorish)
    const refs = shown.kind === 'anchor' ? props.anchorRefs.get(shown.id) ?? 0 : 0
    // 连着的语境：自己的加上底下每一层的（子结点连上了，父结点跟着连上）
    const untitled = !shown.title.trim()
    // 这个锚点底下的锚点句：排在它后面，和下级锚点并排
    const own = shown.kind === 'anchor' ? sentences.get(shown.id) ?? [] : []
    // 话题和锚点句：只画在锚点自己那一格后面，分身那一格不重复画
    const outline = page.kind === 'anchor' ? outlines.get(page.id) ?? [] : []
    const drafting = draft != null && draft.anchorId === page.id && draft.parent == null
    const below = kids.length + outline.length + (drafting ? 1 : 0)
    const folded = !isRoot && below > 0 && !drafting && collapsed.has(page.id)
    return (
      <div key={page.id} className="dm-branch">
        <div
          className="dm-node"
          data-nid={page.id}
          data-hollow={sentencesReady && own.length === 0 ? '1' : undefined}
          data-root={isRoot ? '1' : undefined}
          data-has-kids={kids.length + own.length > 0 ? '1' : undefined}
          data-selected={selected === page.id ? '1' : undefined}
          onPointerDown={isRoot ? undefined : (e) => {
            if (e.ctrlKey || e.metaKey) return
            const el = e.currentTarget
            startDrag(e, page.id, () => { setSelected(page.id); setMenu({ page, anchor: el }) })
          }}
          onClick={(e) => {
            // Ctrl+点击：直接打开这个锚点的页面（分身打开它指向的那个）
            if ((e.ctrlKey || e.metaKey) && shown.kind === 'anchor') { props.onOpen(shown.id); return }
            setSelected(page.id); canvasRef.current?.focus()
          }}
          onDoubleClick={() => { if (page.kind !== 'alias') setRenaming(page.id) }}
          onContextMenu={(e) => { e.preventDefault(); setSelected(page.id); setMenu({ page, anchor: e.currentTarget }) }}
        >
          {/* 普通锚点前面不挂图标：整张图每个结点一个 # 只是噪音。自己起了图标的、根、分身才画 */}
          {(shown.icon || isRoot || page.kind === 'alias') && (
            <span className="dm-node-icon"><PageIcon icon={shown.icon} fallback={isRoot ? <Network size={13} /> : <Hash size={12} />} /></span>
          )}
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
          {refs > 0 && (
            <button type="button" className="dm-num" aria-label={`${refs} 处原文引用了这个锚点`} data-tip="看引用它的原文"
              onClick={(e) => { e.stopPropagation(); setRefsPop({ anchorId: shown.id, word: pageTitle(shown), el: e.currentTarget }) }}>
              {refs}
            </button>
          )}
          <button type="button" className="dm-grip" aria-label="这个锚点能做的事"
            onClick={(e) => { e.stopPropagation(); setSelected(page.id); setMenu({ page, anchor: e.currentTarget }) }}>
            <FourDots />
          </button>
          {!isRoot && below > 0 && (
            <button type="button" className="dm-fold" data-folded={folded ? '1' : undefined}
              aria-label={folded ? `展开底下的 ${below} 项` : '收起底下的'}
              onClick={(e) => { e.stopPropagation(); toggleCollapsed(page.id) }}>
              {folded ? below : <Minus size={9} strokeWidth={3} />}
            </button>
          )}
        </div>
        {below > 0 && !folded && (
          <div className="dm-kids">
            {outline.map((n) => renderOutline(page.id, n, page.id))}
            {drafting && draft && renderDraft(draft, page.id)}
            {kids.map((k) => <div key={k.id} className="dm-kid" data-from={page.id}>{renderNode(k, false)}</div>)}
          </div>
        )}
      </div>
    )
  }

  const domain = domainId ? tree.index.byId.get(domainId) : undefined
  const overlays = (
    <>
      {blankMenu && domain && (
        <PopMenu anchor={blankMenu} placement="bottom-start" onClose={() => setBlankMenu(null)} items={[
          { key: 'new', label: '新建锚点', hint: '双击空白处', icon: Plus, onSelect: () => { void addChild(domain) } },
          'sep',
          { key: 'fit', label: '整棵放进来', icon: Scan, onSelect: stage.fit },
          { key: 'one', label: '回到 100%', icon: Search, onSelect: () => stage.zoomBy(1 / stage.zoom) },
          { key: 'root', label: '回到根', icon: Network, onSelect: () => { setSelected(domain.id); stage.reveal(domain.id) } },
          'sep',
          { key: 'open-all', label: '全部展开', icon: ChevronsUpDown, onSelect: () => {
            const here = new Set([domain.id, ...anchorsUnder(domain.id, tree.index).map((a) => a.id)])
            saveCollapsed(new Set([...collapsed].filter((k) => !here.has(k) && ![...here].some((id) => k.includes(id)))))
          } },
          { key: 'fold-all', label: '全部收起到第一层', icon: ChevronsDownUp, onSelect: () => {
            saveCollapsed(new Set([...collapsed, ...(tree.index.children.get(domain.id) ?? []).map((a) => a.id)]))
          } },
        ]} />
      )}
      {menu && (
        <PopMenu anchor={menu.anchor} placement="bottom-start" onClose={() => setMenu(null)} items={menu.page ? menuItems(menu.page, menu.anchor) : blockMenuItems(menu.block.anchorId, menu.block.node, menu.block.key, menu.anchor)} />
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

  /** 标题和几颗键：放进笔记共用的顶条；没有顶条可放时画在这一页自己的最上面 */
  const inBar = (content: ReactNode): ReactNode => (props.topbarHost
    ? createPortal(content, props.topbarHost)
    : <header className="nt-library-head dm-own-head">{content}</header>)

  // ── 一个领域：树状图 ──
  if (domain) {
    const all = anchorsUnder(domain.id, tree.index)
    const own = all.filter((a) => a.kind === 'anchor').length
    const aliases = all.length - own
    return (
      <div className="dm-page">
        {inBar(
          <>
            <div className="nt-crumbs">
              <span className="nt-crumb-wrap">
                <button type="button" className="nt-crumb" onClick={() => props.onOpen(DOMAINS_VIEW)}>
                  <span className="nt-crumb-title">树状锚点域</span>
                </button>
                <ChevronRight size={12} className="nt-crumb-sep" />
              </span>
              <span className="nt-crumb" data-current="1">
                <span className="nt-crumb-icon"><Network size={12} /></span>
                <span className="nt-crumb-title">{domain.title.trim() || '未命名领域'}</span>
              </span>
              <span className="nt-kind-note nt-bar-note">{own} 个锚点{aliases > 0 ? ` · ${aliases} 个分身` : ''}</span>
            </div>
          </>,
        )}
        {TOUCH_NOTES ? (
          // 手机：没有键盘和滚轮，说的是手指怎么用
          <div className="dm-hint" data-touch="1">点结点选中 · 长按出菜单 · 按住拖动挪位置 · 两指缩放</div>
        ) : (
          <div className="dm-hint" data-tip="锚点：Tab 加下一级，回车加同级，Q 问一个问题，M 看哪里提到了它。问题：Tab 拆细，回车写一句。都能：双击改字，Delete 删掉，方向键走动，空格收起。拖空白处挪画布，Ctrl + 滚轮缩放。">Tab 下级 · 回车 同级 · Q 提问 · M 提到 · 双击改字</div>
        )}
        {mapError && <div className="nt-float-error">{mapError}</div>}
        <div className="dm-work">
        <div className="dm-canvas" ref={canvasRef} tabIndex={0} onKeyDown={onCanvasKey} onPointerDown={stage.onPanStart}
          onClick={(e) => { if (!(e.target as HTMLElement).closest('.dm-node, .dm-sentence, button')) setSelected(null) }}
          onDoubleClick={(e) => { if (onBlank(e.target)) void addChild(domain) }}
          onContextMenu={(e) => {
            if (!onBlank(e.target)) return
            e.preventDefault()
            setBlankMenu(new DOMRect(e.clientX, e.clientY, 0, 0))
          }}>
          <div className="dm-stage" ref={stage.stageRef}>
            <svg className="dm-links" width={stage.size.w} height={stage.size.h} aria-hidden>
              <defs>
                <marker id="dm-yield-tip" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                  <path d="M 0 0 L 8 4 L 0 8 z" className="dm-yield-tip" />
                </marker>
              </defs>
              {stage.links.map((l, i) => <path key={i} d={l.d} data-depth={Math.min(l.depth, 3)} />)}
              {stage.yieldLinks.map((d, i) => <path key={`y${i}`} d={d} className="dm-yield" markerEnd="url(#dm-yield-tip)" />)}
            </svg>
            {renderNode(domain, true)}
          </div>
          {all.length === 0 && (tree.index.children.get(domain.id) ?? []).length === 0 && (
            <div className="dm-canvas-empty">这个领域里还没有锚点。选中它按 Tab，在它底下加第一个。</div>
          )}
          <div className="dm-zoom">
            <button type="button" className="dm-zoom-key" aria-label="缩小" disabled={stage.zoom <= MIN_ZOOM} onClick={() => stage.zoomBy(1 / 1.25)}><Minus size={12} /></button>
            <canvas className="dm-zoom-read" aria-label={`缩放 ${Math.round(stage.zoom * 100)}%，点一下回到 100%`} data-tip="点一下回到 100%"
              onClick={() => stage.zoomBy(1 / stage.zoom)} />
            <button type="button" className="dm-zoom-key" aria-label="放大" disabled={stage.zoom >= MAX_ZOOM} onClick={() => stage.zoomBy(1.25)}><Plus size={12} /></button>
            <button type="button" className="dm-zoom-key" aria-label="整棵放进来" data-tip="整棵放进来" onClick={stage.fit}><Scan size={12} /></button>
          </div>
        </div>
        {mentionsFor && tree.index.byId.has(mentionsFor) && (
          <MentionDrawer anchorId={mentionsFor} title={pageTitle(tree.index.byId.get(mentionsFor))} onClose={() => setMentionsFor(null)} />
        )}
        </div>
        {overlays}
      </div>
    )
  }

  // ── 树状锚点域 ──
  const domains = domainsByRecency(tree.index, props.anchorRefs)
  const loose = looseAnchors(tree.index, props.anchorRefs)
  return (
    <div className="dm-page">
      {inBar(
        <>
          <div className="nt-crumbs">
            <span className="nt-crumb" data-current="1"><span className="nt-crumb-title">树状锚点域</span></span>
            <span className="nt-kind-note nt-bar-note">{domains.length} 个领域 · {tree.pages.filter((p) => p.kind === 'anchor').length} 个锚点</span>
          </div>
          <button type="button" className="ti-key ti-key-primary nt-foot-key nt-bar-key" onClick={() => { void createDomain() }}>
            <FolderPlus size={13} />新建领域
          </button>
        </>,
      )}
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
          <div className="nt-thoughts-empty">还没有锚点。新建一个领域，或者在正文里选中一个词{keyHint('按 Ctrl+Shift+R', '设成锚点')}。</div>
        )}
      </div>
      {overlays}
    </div>
  )
}
