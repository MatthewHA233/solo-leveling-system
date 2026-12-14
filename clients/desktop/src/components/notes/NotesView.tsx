// ══════════════════════════════════════════════
// 笔记（Notion 式）：左边页面树，右边单页编辑；全部存本地 SQLite + 本地附件目录
//   这里是所有文字的底座：普通页、锚点页、想法卡片、语境页都是它的页面（见 lib/notes-api.ts 的 NotePageKind）。
//   左栏顶上两个固定入口不是页面：想法卡片（全部批注 + 单独写的）和语境库（转录过的视频那张表）
// ══════════════════════════════════════════════

import { listen } from '@tauri-apps/api/event'
import { TipLayer } from '../Tooltip'
import './notes.css'
import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, ArrowRight, FilePlus2, GitCompareArrows, History, Library, Maximize2, MessageSquareQuote, PanelLeft, RotateCw, X } from 'lucide-react'
import { emptyNoteTrash, fetchAnchorBacklinks, fetchAnchorContexts, fetchAnchorSentences, fetchAnchorStats, purgeNotePage, type NotePageKind } from '../../lib/notes-api'
import { useConfirm } from '../../hooks/useConfirm'
import { ancestorsOf, subtreeIds } from './note-model'
import NotePageView from './NotePageView'
import AnchorTimelineView, { TIMELINE_VIEW } from './AnchorTimelineView'
import ContextLibraryView from './ContextLibraryView'
import ConflictsView, { CONFLICTS_VIEW } from './ConflictsView'
import DocLibraryView from './DocLibraryView'
import NoteSearch from './NoteSearch'
import NoteSidebar, { CONTEXTS_VIEW, DOCS_VIEW, THOUGHTS_VIEW } from './NoteSidebar'
import NoteTrash from './NoteTrash'
import { announceIndexChanged, announceRemoteChanged, NOTES_ANCHOR_UNUSED_EVENT, NOTES_INDEX_CHANGED_EVENT, NOTES_OPEN_EVENT, registerUnlinkAsker } from './notes-store'
import { fillMissingContextPages } from './context-autofill'
import { pageTitle } from './note-model'
import DomainView, { DOMAINS_VIEW } from './DomainView'
import { anchorOfMapView, REFS_NOT_LOADED, type AnchorRefs } from './anchor-domains'
import ThoughtsView from './ThoughtsView'
import { useNoteTree } from './use-note-tree'
import { NoteTreeContext } from './note-tree-context'

const SELECTED_KEY = 'slu.notes.selected'
const EXPANDED_KEY = 'slu.notes.expanded'

function loadSelected(): string | null {
  try { return localStorage.getItem(SELECTED_KEY) } catch { return null }
}

function loadExpanded(): Set<string> {
  try {
    const raw = localStorage.getItem(EXPANDED_KEY)
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [])
  } catch {
    return new Set()
  }
}

/** 按下鼠标到「打开页面」的请求到来，隔这么久以内算同一次点击 */
const CLICK_FRESH_MS = 600
/** 右边那一栏最窄、最宽各占几成 */
const SPLIT_MIN = 0.22
const SPLIT_MAX = 0.72

/** 这几张特殊页面在共用顶部栏里的名字（和左栏里的叫法、图标一致） */
const SPECIAL_TITLES: Readonly<Record<string, { readonly title: string; readonly icon: ReactNode }>> = {
  [THOUGHTS_VIEW]: { title: '想法卡片', icon: <MessageSquareQuote size={12} /> },
  [CONTEXTS_VIEW]: { title: '语境库·B站', icon: <Library size={12} /> },
  [DOCS_VIEW]: { title: '本地笔记', icon: <Library size={12} /> },
  [TIMELINE_VIEW]: { title: '锚点回溯', icon: <History size={12} /> },
  [CONFLICTS_VIEW]: { title: '同步冲突', icon: <GitCompareArrows size={12} /> },
}

export default function NotesView({ active = true, compact = false }: {
  /** 笔记面板此刻是不是主舞台上显示的那一块（不是的时候不抢全局快捷键） */
  readonly active?: boolean
  /** 窄屏（手机里的笔记网页传进来，src/notes-mobile）：左栏是盖在正文上的抽屉，默认收着、打开页面就收；右边那一栏不分开。电脑端不传 */
  readonly compact?: boolean
}) {
  const tree = useNoteTree()
  const [selectedId, setSelectedId] = useState<string | null>(loadSelected)
  // 左栏收起来：正文和树状图占满整块。记在这台电脑上
  const [sideHidden, setSideHidden] = useState<boolean>(() => {
    if (compact) return true
    try { return localStorage.getItem('notes.sideHidden') === '1' } catch { return false }
  })
  const toggleSide = () => setSideHidden((cur) => {
    if (!compact) {
      try { localStorage.setItem('notes.sideHidden', cur ? '0' : '1') } catch { /* 记不下来就这次有效 */ }
    }
    return !cur
  })
  // 窄屏的抽屉：在左栏里点一下就收（点的就是正开着的那一页也收；换了页的情况见下面的 useEffect）
  const closeDrawer = () => { if (compact) setSideHidden(true) }
  const [expanded, setExpanded] = useState<Set<string>>(loadExpanded)
  const [searchOpen, setSearchOpen] = useState(false)
  const [trashAnchor, setTrashAnchor] = useState<HTMLElement | null>(null)
  const [trashKey, setTrashKey] = useState(0)
  const [confirm, confirmDialog] = useConfirm()
  // 笔记里各处的「×」取消关联，都来这个确认框问一句
  useEffect(() => registerUnlinkAsker((ask) => confirm({ ...ask, danger: true, confirmLabel: ask.confirmLabel ?? '取消关联' })), [confirm])
  // 从回收站点开的页面不在页面树里，别被「选中项无效 → 落到第一页」的兜底踢走
  const [viewingTrashed, setViewingTrashed] = useState<string | null>(null)

  // 跳到某一页的某一块（从引用、想法卡片点回原处）；tick 让同一块再点一次也会再跳
  const [focus, setFocus] = useState<{ pageId: string; blockId: string; tick: number } | null>(null)
  // 看着领域的树状图时，打开的页面不把图换走，而是在右边分出一栏来放（图还在左边）
  const [split, setSplit] = useState<{ pageId: string; blockId?: string; tick: number } | null>(null)
  const inMapRef = useRef(false)
  const splitTrail = useRef<{ list: string[]; at: number }>({ list: [], at: -1 })
  // 最近一次鼠标按下：按没按着 Ctrl。打开页面时拿它决定放哪边
  //（打开的请求是从各处发过来的一个事件，带不上这些，所以在这里统一记）
  const lastClick = useRef({ at: 0, ctrl: false })
  // 主人这会儿在哪一边操作：最近一次在笔记里按鼠标是不是按在右边那一栏里。
  //   主人的话（2026-12-09）：「右侧栏的任何页面打开行为都要在右侧栏再次更替式打开」。
  //   所以不看「刚刚点的」，看「在哪边」：那一栏里弹出来的菜单、悬浮面板、引用列表都挂在页面最外层（不在那一栏里面），
  //   在它们里面点不改这个记号，从它们打开的页面照样换掉右边那一栏；等了一会儿才打开的（先存再开）也一样。
  const paneActive = useRef(false)
  const splitOpen = useRef(false)
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      lastClick.current = { at: performance.now(), ctrl: e.ctrlKey || e.metaKey }
      const el = e.target instanceof Element ? e.target : null
      if (el?.closest('.nt-split-pane')) paneActive.current = true
      else if (el?.closest('.nt-root')) paneActive.current = false
    }
    window.addEventListener('mousedown', onDown, true)
    return () => window.removeEventListener('mousedown', onDown, true)
  }, [])
  const splitTravel = (step: -1 | 1) => {
    const t = splitTrail.current
    const next = t.list[t.at + step]
    if (!next) return
    t.at += step
    setSplit((prev) => ({ pageId: next, tick: (prev?.tick ?? 0) + 1 }))
  }
  // 领域这些页没有自己的顶条，用的是这一条：它们把标题和键送进来
  const [barHost, setBarHost] = useState<HTMLDivElement | null>(null)
  // 右边那一栏占多宽（占整块的几成）：拖中间那条线来调，记在这台电脑上
  const [splitRatio, setSplitRatio] = useState<number>(() => {
    try {
      const v = Number(localStorage.getItem('notes.splitRatio'))
      return v >= SPLIT_MIN && v <= SPLIT_MAX ? v : 0.46
    } catch { return 0.46 }
  })
  const startSplitDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const grip = e.currentTarget
    const box = grip.closest<HTMLElement>('.nt-main-row')
    if (!box) return
    try { grip.setPointerCapture(e.pointerId) } catch { /* 抓不住也能拖 */ }
    let latest = splitRatio
    const onMove = (ev: PointerEvent) => {
      const r = box.getBoundingClientRect()
      latest = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, (r.right - ev.clientX) / r.width))
      setSplitRatio(latest)
    }
    const onUp = (ev: PointerEvent) => {
      try { grip.releasePointerCapture(ev.pointerId) } catch { /* 没抓住过 */ }
      grip.removeEventListener('pointermove', onMove)
      grip.removeEventListener('pointerup', onUp)
      grip.removeEventListener('pointercancel', onUp)
      try { localStorage.setItem('notes.splitRatio', String(latest)) } catch { /* 记不下来就这次有效 */ }
    }
    grip.addEventListener('pointermove', onMove)
    grip.addEventListener('pointerup', onUp)
    grip.addEventListener('pointercancel', onUp)
  }
  // 看过的地方排成一串，左上角的「上一个 / 下一个」在这一串上走。只记在这次打开应用期间
  const trail = useRef<{ list: string[]; at: number; silent: boolean }>({ list: [], at: -1, silent: false })
  const [, setTrailTick] = useState(0)
  const [refreshTick, setRefreshTick] = useState(0)
  useEffect(() => {
    if (!selectedId) return
    const t = trail.current
    if (t.silent) { t.silent = false; return }
    if (t.list[t.at] === selectedId) return
    t.list = [...t.list.slice(0, t.at + 1), selectedId].slice(-60)
    t.at = t.list.length - 1
    setTrailTick((n) => n + 1)
  }, [selectedId])
  const canBack = trail.current.at > 0
  const canForward = trail.current.at < trail.current.list.length - 1
  const travel = (step: -1 | 1) => {
    const t = trail.current
    const next = t.list[t.at + step]
    if (!next) return
    t.at += step
    t.silent = true
    setViewingTrashed(null)
    setSelectedId(next)
    setTrailTick((n) => n + 1)
  }
  /** 刷新：页面树、索引都重读，现在看的这一页重新装一遍 */
  const refresh = () => {
    void tree.reload()
    announceIndexChanged()
    setRefreshTick((n) => n + 1)
  }
  const [anchorRefs, setAnchorRefs] = useState<AnchorRefs>(REFS_NOT_LOADED)
  // 每个锚点连着哪些语境（领域的树状图上用：子结点连上的，父结点跟着连上）
  const [anchorContexts, setAnchorContexts] = useState<ReadonlyMap<string, readonly string[]>>(new Map())

  const { index } = tree
  // 兜底落到的第一页：只在树里看得见的页面里挑（想法卡片、语境页不进树）
  const roots = useMemo(
    () => (index.children.get(null) ?? []).filter((p) => p.kind === 'page' || p.kind === 'anchor'),
    [index],
  )

  // 正在看哪个领域的树状图（那个锚点没了就落回「树状锚点域」）
  const mapAnchor = anchorOfMapView(selectedId)
  const mapMissing = mapAnchor != null && !tree.loading && index.byId.get(mapAnchor)?.kind !== 'anchor'
  const isSpecial = selectedId === THOUGHTS_VIEW || selectedId === CONTEXTS_VIEW || selectedId === DOCS_VIEW || selectedId === TIMELINE_VIEW || selectedId === CONFLICTS_VIEW || selectedId === DOMAINS_VIEW || mapAnchor != null
  // 实际显示的：两个固定入口照用；页面还在（或是从回收站点开的）就用它，否则落到第一个顶层页面
  //（首次进来 / 被删 / 本机记的 id 失效都走这条）
  const currentId = mapMissing ? DOMAINS_VIEW : tree.loading || isSpecial || (selectedId != null && (index.byId.has(selectedId) || viewingTrashed === selectedId))
    ? selectedId
    : roots[0]?.id ?? null

  // 每个锚点被引用了几处（侧栏锚点行右边的数字）：进来拉一次，之后哪一页存了正文就重拉
  useEffect(() => {
    let alive = true
    let timer: number | null = null
    const load = () => {
      fetchAnchorStats()
        .then((stats) => { if (alive) setAnchorRefs(new Map(stats.map((s) => [s.anchorId, s.refs]))) })
        .catch((e: unknown) => console.error('[Notes] 读取锚点统计失败', e))
      fetchAnchorContexts()
        .then((links) => { if (alive) setAnchorContexts(links) })
        .catch((e: unknown) => console.error('[Notes] 读取锚点连着的语境失败', e))
    }
    const onChanged = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(load, 400)
    }
    load()
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    // 后端自己往笔记里写了东西（Fairy 记想法卡片走的旧入口）：照样通知一遍
    const unlisten = listen('notes:index-changed', () => announceIndexChanged())
    // 手机改了笔记（api.rs access_guard 发的）：页面树、索引重拉，开着那几页的编辑器重读（没存的先合上去）
    const unlistenRemote = listen<{ page_ids?: unknown }>('notes:remote-changed', (e) => {
      const ids = Array.isArray(e.payload?.page_ids) ? e.payload.page_ids.filter((x): x is string => typeof x === 'string') : []
      announceRemoteChanged(ids)
    })
    return () => {
      alive = false
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
      void unlisten.then((off) => off())
      void unlistenRemote.then((off) => off())
    }
  }, [])

  // 转录过的视频自动补成语境页：进来跑一趟，窗口回到前台再看一眼有没有新转录的
  useEffect(() => {
    const run = () => { void fillMissingContextPages() }
    run()
    // 一个视频刚转录完（你点的或 Fairy 转的）：任务面板会发这个事件，当场补上它的那一页
    window.addEventListener('focus', run)
    window.addEventListener('solevup:context-updated', run)
    return () => {
      window.removeEventListener('focus', run)
      window.removeEventListener('solevup:context-updated', run)
    }
  }, [])

  useEffect(() => {
    if (tree.loading) return
    try {
      if (currentId) localStorage.setItem(SELECTED_KEY, currentId)
      else localStorage.removeItem(SELECTED_KEY)
    } catch { /* 本机存不了就算了 */ }
  }, [currentId, tree.loading])

  useEffect(() => {
    try { localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded])) } catch { /* 同上 */ }
  }, [expanded])

  const expandMany = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return
    setExpanded((prev) => {
      if (ids.every((id) => prev.has(id))) return prev
      const next = new Set(prev)
      ids.forEach((id) => next.add(id))
      return next
    })
  }, [])

  /** 整页打开一个页面（换掉现在看的） */
  const openFull = useCallback((id: string, blockId?: string) => {
    setViewingTrashed(index.byId.has(id) ? null : id)
    setSelectedId(id)
    if (blockId) setFocus((prev) => ({ pageId: id, blockId, tick: (prev?.tick ?? 0) + 1 }))
    expandMany(ancestorsOf(id, index.byId).map((a) => a.id))
  }, [index, expandMany])

  const open = useCallback((id: string, blockId?: string, side = false) => {
    if (id === THOUGHTS_VIEW || id === CONTEXTS_VIEW || id === DOCS_VIEW || id === TIMELINE_VIEW || id === CONFLICTS_VIEW || id === DOMAINS_VIEW || anchorOfMapView(id) != null) {
      setViewingTrashed(null)
      setSelectedId(id)
      return
    }
    // 放到右边那一栏的三种情况：正看着树状图；按着 Ctrl 点的；主人正在右边那一栏里操作（那一栏里打开什么都换掉那一栏）
    const click = lastClick.current
    const fresh = performance.now() - click.at < CLICK_FRESH_MS
    if (!compact && (side || inMapRef.current || (fresh && click.ctrl) || (splitOpen.current && paneActive.current))) {
      // 右边那一栏也有自己的「上一个 / 下一个」：在它里面看过的页面排成一串
      const t = splitTrail.current
      if (t.list[t.at] !== id) {
        t.list = [...t.list.slice(0, t.at + 1), id].slice(-40)
        t.at = t.list.length - 1
      }
      setSplit((prev) => ({ pageId: id, blockId, tick: (prev?.tick ?? 0) + 1 }))
      return
    }
    openFull(id, blockId)
  }, [openFull, compact])

  // 编辑器里的链接块 / @页面 / # 引用 / 面包屑点了：切过去（带着块 id 就再跳到那一块）
  useEffect(() => {
    const onOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ id?: string; blockId?: string; side?: boolean }>).detail
      if (detail?.id) open(detail.id, detail.blockId, detail.side === true)
    }
    window.addEventListener(NOTES_OPEN_EVENT, onOpen)
    return () => window.removeEventListener(NOTES_OPEN_EVENT, onOpen)
  }, [open])

  // 从原文里去掉了一个锚点词的标记，而且那一页上再没有这个锚点了：
  //   别的页也没有用到它，就问一句要不要把这个锚点也清掉（进回收站，能恢复）。别处还在用，就什么都不问。
  //   领域里的、还没归领域的锚点都一样。
  useEffect(() => {
    const onUnused = (e: Event) => {
      const detail = (e as CustomEvent<{ anchorId?: string; pageId?: string; quiet?: boolean }>).detail
      const anchorId = detail?.anchorId
      const meta = anchorId ? index.byId.get(anchorId) : undefined
      if (!anchorId || !meta || meta.kind !== 'anchor') return
      void (async () => {
        try {
          // 那一页的正文可能还没存，索引里它的引用还在：把它自己的排除掉再看
          const elsewhere = (await fetchAnchorBacklinks(anchorId)).filter((b) => b.pageId !== detail.pageId)
          if (elsewhere.length > 0) return
          const sentences = (await fetchAnchorSentences(anchorId)).filter((x) => x.text.trim() !== '').length
          const kids = (index.children.get(anchorId) ?? []).length
          // 改挂带出来的、里面什么都没有的老锚点（就是按 Ctrl+Shift+R 时默认建的那个）：直接收进回收站，不问
          if (detail.quiet && sentences === 0 && kids === 0) {
            await tree.trash(anchorId)
            setTrashKey((k) => k + 1)
            announceIndexChanged()
            return
          }
          const ok = await confirm({
            title: '清掉这个锚点？',
            question: `「${pageTitle(meta)}」已经没有任何地方用到了。要把这个锚点也清掉吗？`,
            details: [
              sentences > 0 ? `它底下写着 ${sentences} 句锚点句，会跟着一起进回收站。` : '它底下还没有写过锚点句。',
              ...(kids > 0 ? [`它底下还挂着 ${kids} 个下级锚点，也会一起进回收站。`] : []),
              '进回收站以后可以恢复。选「留着」就只是去掉了原文里的标记。',
            ],
            confirmLabel: '清掉锚点',
            danger: true,
          })
          if (!ok) return
          await tree.trash(anchorId)
          setTrashKey((k) => k + 1)
          announceIndexChanged()
        } catch (err) {
          console.error('[Notes] 查这个锚点还在哪用着失败', err)
        }
      })()
    }
    window.addEventListener(NOTES_ANCHOR_UNUSED_EVENT, onUnused)
    return () => window.removeEventListener(NOTES_ANCHOR_UNUSED_EVENT, onUnused)
  }, [index, confirm, tree])

  // Ctrl+P 快速查找（顺手挡住 WebView 的打印对话框）；面板没显示时不接
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'p') {
        e.preventDefault()
        setSearchOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active])

  const revealChildren = useCallback((id: string) => {
    expandMany([id, ...ancestorsOf(id, index.byId).map((a) => a.id)])
  }, [index, expandMany])

  const toggleExpand = useCallback((id: string, force?: boolean) => {
    setExpanded((prev) => {
      const isOpen = prev.has(id)
      const want = force ?? !isOpen
      if (want === isOpen) return prev
      const next = new Set(prev)
      if (want) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const create = useCallback(async (parentId: string | null, kind?: NotePageKind) => {
    const page = await tree.create(parentId, kind ? { kind } : undefined)
    if (!page) return null
    if (parentId) expandMany([parentId, ...ancestorsOf(parentId, index.byId).map((a) => a.id)])
    setViewingTrashed(null)
    setSelectedId(page.id)
    return page.id
  }, [tree, index, expandMany])

  const trash = useCallback(async (id: string) => {
    // 正在看的页面在被删的子树里：先挪到父页面 / 相邻页面
    const viewedMap = anchorOfMapView(currentId)
    if (viewedMap && subtreeIds(id, index).has(viewedMap)) {
      // 正在看的那张树状图的根在被删的子树里：回到树状锚点域
      setSelectedId(DOMAINS_VIEW)
    } else if (currentId && subtreeIds(id, index).has(currentId)) {
      const meta = index.byId.get(id)
      const siblings = index.children.get(meta?.parentId ?? null) ?? []
      const at = siblings.findIndex((s) => s.id === id)
      const fallback = meta?.parentId ?? siblings[at - 1]?.id ?? siblings[at + 1]?.id ?? null
      setSelectedId(fallback)
    }
    await tree.trash(id)
    setTrashKey((k) => k + 1)
  }, [tree, index, currentId])

  const restore = useCallback(async (id: string) => {
    const meta = await tree.restore(id)
    setTrashKey((k) => k + 1)
    if (meta) {
      setViewingTrashed(null)
      setSelectedId(meta.id)
    }
  }, [tree])

  const purge = useCallback(async (id: string) => {
    const ok = await confirm({
      title: '彻底删除',
      question: '彻底删除这个页面？',
      details: ['它的子页面、插进去的图片和文件会一起删掉，不能恢复。'],
      confirmLabel: '彻底删除',
      danger: true,
    })
    if (!ok) return
    try {
      await purgeNotePage(id)
    } catch (e) {
      console.error('[Notes] 彻底删除失败', e)
    }
    if (currentId === id) {
      setViewingTrashed(null)
      setSelectedId(null)
    }
    setTrashKey((k) => k + 1)
  }, [confirm, currentId])

  const emptyTrash = useCallback(async () => {
    const ok = await confirm({
      title: '清空回收站',
      question: '清空回收站里的全部页面？',
      details: ['这些页面和它们的附件会被永久删除，不能恢复。'],
      confirmLabel: '清空',
      danger: true,
    })
    if (!ok) return
    try {
      await emptyNoteTrash()
    } catch (e) {
      console.error('[Notes] 清空回收站失败', e)
    }
    if (viewingTrashed) {
      setViewingTrashed(null)
      setSelectedId(null)
    }
    setTrashKey((k) => k + 1)
  }, [confirm, viewingTrashed])

  const openFromTrash = useCallback((id: string) => {
    setViewingTrashed(id)
    setSelectedId(id)
  }, [])

  // 窄屏的抽屉：不管从哪儿（左栏、搜索、回收站、正文里的链接）换了一页，都收起来
  useEffect(() => { if (compact) setSideHidden(true) }, [compact, currentId])

  // 现在是不是在看某个领域的树状图（open 里要用：在图里打开的页面放到右边那一栏）
  inMapRef.current = anchorOfMapView(currentId) != null
  splitOpen.current = split != null
  if (!split) paneActive.current = false

  return (
    <NoteTreeContext.Provider value={tree}>
    <div className="nt-root" data-side-hidden={sideHidden ? '1' : undefined} data-compact={compact ? '1' : undefined}>
      {compact && !sideHidden && <div className="nt-side-mask" onClick={toggleSide} />}
      <NoteSidebar
        tree={tree}
        anchorRefs={anchorRefs}
        selectedId={currentId}
        expanded={expanded}
        onToggleExpand={toggleExpand}
        onSelect={(id) => { open(id); closeDrawer() }}
        onCreate={create}
        onTrash={(id) => { void trash(id) }}
        onOpenSearch={() => setSearchOpen(true)}
        trashOpen={trashAnchor != null}
        onToggleTrash={(anchor) => setTrashAnchor((cur) => (cur ? null : anchor))}
        onClose={compact ? () => setSideHidden(true) : undefined}
      />

      <main className="nt-main">
        {/* 一行两块：左边是顶条 + 现在看的东西；右边是在树状图里打开的那一页（有的话），它从最上面一直到底，有自己的顶条 */}
        <div className="nt-main-row">
        <div className="nt-main-col">
        {/* 左上角四颗键，跟在标题前面（照 wolai）：左栏开合、回到上一个看的、去下一个、刷新 */}
        <div className="nt-nav">
          <button type="button" className="nt-nav-key" onClick={toggleSide} aria-label={sideHidden ? '展开左栏' : '收起左栏'} data-tip={sideHidden ? '展开左栏' : '收起左栏'}>
            <PanelLeft size={15} />
          </button>
          <button type="button" className="nt-nav-key" onClick={() => travel(-1)} disabled={!canBack} aria-label="上一个" data-tip="回到上一个看的">
            <ArrowLeft size={15} />
          </button>
          <button type="button" className="nt-nav-key" onClick={() => travel(1)} disabled={!canForward} aria-label="下一个" data-tip="去下一个">
            <ArrowRight size={15} />
          </button>
          <button type="button" className="nt-nav-key" onClick={refresh} aria-label="刷新" data-tip="重新读一遍">
            <RotateCw size={14} />
          </button>
        </div>
        {/* 领域、想法卡片、语境库这些页没有自己的顶条：共用这一条。页面的名字一律写在这里（和普通页面的面包屑同一个样子），
            页面里面不再另写大标题。树状锚点域自己把面包屑送进来（DomainView 的 topbarHost） */}
        {(isSpecial || !currentId) && (
          <div className="nt-topbar nt-topbar-bare" ref={setBarHost}>
            {currentId && SPECIAL_TITLES[currentId] && (
              <div className="nt-crumbs nt-crumbs-tight">
                <span className="nt-crumb" data-current="1">
                  <span className="nt-crumb-icon">{SPECIAL_TITLES[currentId].icon}</span>
                  <span className="nt-crumb-title">{SPECIAL_TITLES[currentId].title}</span>
                </span>
              </div>
            )}
          </div>
        )}
        <Fragment key={refreshTick}>
        {tree.error && (
          <div className="nt-error">
            <span>{tree.error}</span>
            <span style={{ flex: 1 }} />
            <button type="button" className="nt-row-key" style={{ opacity: 1 }} aria-label="知道了" onClick={tree.clearError}>
              <X size={12} />
            </button>
          </div>
        )}
        {currentId === THOUGHTS_VIEW ? (
          <ThoughtsView tree={tree} />
        ) : currentId === CONTEXTS_VIEW ? (
          <ContextLibraryView />
        ) : currentId === DOCS_VIEW ? (
          <DocLibraryView />
        ) : currentId === CONFLICTS_VIEW ? (
          <ConflictsView />
        ) : currentId === TIMELINE_VIEW ? (
          <AnchorTimelineView index={index} topbarHost={barHost} active={active} />
        ) : currentId === DOMAINS_VIEW || anchorOfMapView(currentId) != null ? (
          <div className="nt-split">
            <DomainView
              tree={tree}
              anchorRefs={anchorRefs}
              anchorContexts={anchorContexts}
              domainId={anchorOfMapView(currentId)}
              topbarHost={barHost}
              onOpen={(id) => open(id)}
              onCreate={create}
              onTrash={(id) => { void trash(id) }}
            />
          </div>
        ) : currentId ? (
          <NotePageView
            key={currentId}
            pageId={currentId}
            focus={focus && focus.pageId === currentId ? focus : null}
            tree={tree}
            onRestore={(id) => { void restore(id) }}
            onPurge={(id) => { void purge(id) }}
            onTrash={(id) => { void trash(id) }}
            onRevealChildren={revealChildren}
          />
        ) : (
          <div className="nt-page-empty" data-loading={tree.loading ? '1' : undefined}>
            {tree.loading ? '正在读取笔记…' : (
              <div className="nt-empty-card">
                <div className="nt-empty-title">还没有笔记</div>
                <div className="nt-empty-sub">页面可以无限嵌套；正文里按 / 插入标题、待办、折叠块、代码、图片……</div>
                <button type="button" className="ti-key ti-key-primary nt-foot-key" onClick={() => { void create(null) }}>
                  <FilePlus2 size={14} />新建第一个页面
                </button>
              </div>
            )}
          </div>
        )}
        </Fragment>
        </div>
            {split && (
              <aside className="nt-split-pane" style={{ flexBasis: `${(splitRatio * 100).toFixed(2)}%` }}>
                {/* 中间这条线能拖：调左右两边各占多宽；双击回到默认 */}
                <div className="nt-split-grip" onPointerDown={startSplitDrag} aria-hidden
                  onDoubleClick={() => { setSplitRatio(0.46); try { localStorage.setItem('notes.splitRatio', '0.46') } catch { /* 不要紧 */ } }} />
                {/* 右栏自己的一排键（照 wolai 的分栏）：关上、上一个、下一个、整页打开 */}
                <div className="nt-split-keys">
                  <button type="button" className="nt-nav-key" onClick={() => setSplit(null)} aria-label="关上这一栏" data-tip="关上这一栏">
                    <X size={15} />
                  </button>
                  <button type="button" className="nt-nav-key" onClick={() => splitTravel(-1)} disabled={splitTrail.current.at <= 0}
                    aria-label="上一个" data-tip="这一栏里上一个看的">
                    <ArrowLeft size={15} />
                  </button>
                  <button type="button" className="nt-nav-key" onClick={() => splitTravel(1)}
                    disabled={splitTrail.current.at >= splitTrail.current.list.length - 1} aria-label="下一个" data-tip="这一栏里下一个">
                    <ArrowRight size={15} />
                  </button>
                  <button type="button" className="nt-nav-key" onClick={() => { const at = split; setSplit(null); openFull(at.pageId, at.blockId) }}
                    aria-label="整页打开" data-tip="整页打开：换到左边去看，这一栏关上">
                    <Maximize2 size={14} />
                  </button>
                </div>
                <NotePageView
                  key={split.pageId}
                  pageId={split.pageId}
                  focus={split.blockId ? { blockId: split.blockId, tick: split.tick } : null}
                  tree={tree}
                  onRestore={(id) => { void restore(id) }}
                  onPurge={(id) => { void purge(id) }}
                  onTrash={(id) => { setSplit(null); void trash(id) }}
                  onRevealChildren={revealChildren}
                />
              </aside>
            )}
        </div>
      </main>
      <TipLayer />

      {searchOpen && (
        <NoteSearch index={index} onOpen={open} onClose={() => setSearchOpen(false)} />
      )}
      {trashAnchor && (
        <NoteTrash
          anchor={trashAnchor}
          refreshKey={trashKey}
          onOpen={openFromTrash}
          onRestore={(id) => { void restore(id) }}
          onPurge={(id) => { void purge(id) }}
          onEmpty={() => { void emptyTrash() }}
          onClose={() => setTrashAnchor(null)}
        />
      )}
      {confirmDialog}
    </div>
    </NoteTreeContext.Provider>
  )
}
