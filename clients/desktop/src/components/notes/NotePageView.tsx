// ══════════════════════════════════════════════
// 笔记 · 单页：顶条（路径 / 保存灯 / 收藏 / 更多）+ 封面 + 图标 + 标题 + 块编辑器
//   保存节奏：标题和正文改动攒 600ms 一起写；切页 / 卸载时立刻把没写的写掉（keepalive，页面走了请求也发完）
//   存正文带版本守卫，撞上别处的改动三方合并再存（page-sync.ts）；别处改了这一页（手机推上来的、别的编辑器、
//   树状图这类地方整页存的）就重读，手里没存的按块合到新正文上再存，光标和滚动留在原处（applyLatest）
//   回收站里的页面只读展示，顶上给「恢复 / 彻底删除」
//   按页面种类多出来的东西：锚点页 = 标题上方标「锚点」、正文下面列谁引用了它；
//   单独写的想法卡片 = 标题下一行「关联语境」；语境页 = 标出来源，点转录前面的时间跳播
// ══════════════════════════════════════════════

import { Component, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { mapViewId } from './anchor-domains'
import { ChevronRight, CornerLeftUp, FileText, Hash, ImagePlus, Link2, Maximize2, MoreHorizontal, Network, PanelRightClose, PanelRightOpen, PenLine, Plus, RotateCcw, Smile, Star, Trash2, Unlink, Upload, X } from 'lucide-react'
import PageIcon from './PageIcon'
import { fetchContextFeed } from '../../lib/local-api'
import {
  fetchAnchorSentences, fetchNotePage, updateNotePage, uploadNoteAsset,
  type AnchorSentence, type NotePage, type NotePagePatch,
} from '../../lib/notes-api'
import Tooltip from '../Tooltip'
import AnchorBacklinks from './AnchorBacklinks'
import AnchorKin from './AnchorKin'
import AnchorMentions from './AnchorMentions'
import AnchorOrigins from './AnchorOrigins'
import AnchorStarMap from './AnchorStarMap'
import EmojiPicker from './EmojiPicker'
import Floating from './Floating'
import NoteEditor from './editor/NoteEditor'
import type { NoteEditorInstance, NotePartialBlock } from './editor/note-schema'
import { normalizeNoteBlocks } from './editor/normalize-blocks'
import { TextSelection, type Transaction } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { sameContent } from './notes-merge'
import { localStamp, mergeIntoLatest, reportConflict, saveGuarded, type PageBase } from './page-sync'
import MoveToPicker from './MoveToPicker'
import { ancestorsOf, formatNoteTime, pageTitle } from './note-model'
import {
  announceIndexChanged, announcePageSaved, NOTES_PAGE_REPLACED_EVENT, NOTES_PAGE_SAVED_EVENT, NOTES_REMOTE_CHANGED_EVENT, NOTES_TRANSCRIPT_SEEK_EVENT,
  openNotePage, publishAnchorSentences, registerPageFlusher, useNotePagesMap,
} from './notes-store'
import { COVER_PRESETS, coverBackground } from './note-visuals'
import { AnchorMark } from './editor/anchor-mark'
import NoteSideColumn from './NoteSideColumn'
import { refreshArticleSummary } from './article-summary'
import { insertAnchorIntentAndPick } from './editor/anchor-intent'
import { CONTEXTS_VIEW, DOCS_VIEW, THOUGHTS_VIEW } from './NoteSidebar'
import { AI_DOC_SOURCE_KIND } from './DocLibraryView'
import PopMenu, { type PopMenuEntry } from './PopMenu'
import type { NoteTree } from './use-note-tree'
import { keyHint, TOUCH_NOTES } from './touch-notes'

const SAVE_DELAY_MS = 600
/** 跳到某一块后，那一块亮多久 */
const FOCUS_FLASH_MS = 1800

type SaveState = 'saved' | 'dirty' | 'saving' | 'error'

const SAVE_LABEL: Record<SaveState, string> = {
  saved: '已保存',
  dirty: '未保存',
  saving: '保存中',
  error: '保存失败',
}

export interface NotePageViewProps {
  readonly pageId: string
  readonly tree: NoteTree
  /** 恢复 / 彻底删除回收站里的这一页（交给外面，好弹确认、刷新回收站） */
  readonly onRestore: (id: string) => void
  readonly onPurge: (id: string) => void
  readonly onTrash: (id: string) => void
  /** 在这一页里建了子页面：侧栏把这一页展开，好看到新页面 */
  readonly onRevealChildren: (id: string) => void
  /** 打开后跳到这一块（从引用、想法卡片点回原处）；tick 每次请求都变，同一块再点一次也会再跳 */
  readonly focus: { readonly blockId: string; readonly tick: number } | null
  /** 嵌在别处（想法卡片总览里的一张卡）：只留正文，没有顶条、封面、标题、右边那一栏；锚点句照旧在悬浮面板里 */
  readonly embedded?: boolean
  /** 嵌着的时候，正文读出来之前先显示的字 */
  readonly placeholder?: string
}

const SIDE_OPEN_KEY = 'slu.notes.sideOpen'

export default function NotePageView({ pageId, tree, onRestore, onPurge, onTrash, onRevealChildren, focus, embedded = false, placeholder }: NotePageViewProps) {
  const [page, setPage] = useState<NotePage | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [title, setTitle] = useState('')
  const [cover, setCover] = useState<string | null>(null)
  const [fullWidth, setFullWidth] = useState(false)
  // 这一页是不是标成了「自己写的文章」（标了就出现在想法卡片里：标题 + 梗概）
  const [authored, setAuthored] = useState(false)
  const [sideEditor, setSideEditor] = useState<NoteEditorInstance | null>(null)
  // 右边你的那一栏开没开：记在这台电脑上，所有页面共用一个开关
  const [sideOpen, setSideOpen] = useState(() => {
    try { return localStorage.getItem(SIDE_OPEN_KEY) !== '0' } catch { return true }
  })
  const toggleSide = () => setSideOpen((cur) => {
    try { localStorage.setItem(SIDE_OPEN_KEY, cur ? '0' : '1') } catch { /* 记不住就算了，这次照样切 */ }
    return !cur
  })
  const [saveState, setSaveState] = useState<SaveState>('saved')
  const [contextId, setContextId] = useState<string | null>(null)
  const [sentences, setSentences] = useState<readonly AnchorSentence[]>([])
  // 正文每存一次加一：下面「谁引用了它」这类从正文里对出来的东西跟着重拉
  const [savedTick, setSavedTick] = useState(0)

  const editorRef = useRef<NoteEditorInstance | null>(null)
  // 编辑器活着（装好了、还没拆）：别处的改动只往活着的编辑器里放
  const editorLiveRef = useRef(false)
  const pendingRef = useRef<{ -readonly [K in keyof NotePagePatch]: NotePagePatch[K] }>({})
  const contentDirtyRef = useRef(false)
  const timerRef = useRef<number | null>(null)
  const treeRef = useRef(tree)
  useLayoutEffect(() => { treeRef.current = tree })
  // 编辑器里的正文是照哪一版改的（库里的版本 + 那时的正文、标题）：存的时候带上它当版本守卫，
  // 撞上别处的改动（手机推上来的、别处存的）按它三方合并（page-sync.ts）
  const baseRef = useRef<PageBase>({ content: [], updatedAt: null, title: '' })
  // 最近一次从库里读到的这一页（封面、全宽这类字段：库里变了才跟着换，免得盖掉这边刚点的）
  const serverPageRef = useRef<NotePage | null>(null)
  // 这边最后一次改正文 / 标题的时刻（合并时这边整页用一个时刻）
  const editAtRef = useRef('')
  // 存和「重读别处的改动」排成一队，一次一个：免得两次存拿着同一个版本互相撞
  const chainRef = useRef<Promise<void>>(Promise.resolve())
  const rebaseQueuedRef = useRef(false)
  // 正在把别处的改动放进编辑器：这时编辑器报的改动不算这边改的
  const applyingRef = useRef(false)
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])
  const [instanceId] = useState(() => Math.random().toString(36).slice(2))

  // 第一次读正文；编辑器还没装好时收到别处的改动，也走这里重读（reloadTick 加一，读回来以后 editorEpoch 跟上，编辑器照新正文重装）
  const [reloadTick, setReloadTick] = useState(0)
  const [editorEpoch, setEditorEpoch] = useState(0)
  useEffect(() => {
    let alive = true
    fetchNotePage(pageId)
      .then((p) => {
        if (!alive) return
        baseRef.current = { content: p.content, updatedAt: p.updatedAt, title: p.title }
        serverPageRef.current = p
        setPage(p)
        setEditorEpoch(reloadTick)
        setTitle(p.title)
        setCover(p.cover)
        setFullWidth(p.fullWidth)
        setAuthored(p.authoredAt != null)
        setContextId(p.contextPageId)
      })
      .catch((e: unknown) => { if (alive) setLoadError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [pageId, reloadTick])

  const enqueue = useCallback((step: () => Promise<void>): Promise<void> => {
    const next = chainRef.current.then(step)
    chainRef.current = next.catch(() => undefined)
    return next
  }, [])

  const schedule = useCallback(() => {
    setSaveState('dirty')
    if (timerRef.current != null) window.clearTimeout(timerRef.current)
    // 到点走 flush（下面定义）：经 ref 调，免得和 flush 互相引用
    timerRef.current = window.setTimeout(() => { void flushRef.current() }, SAVE_DELAY_MS)
  }, [])

  // 把别处来的正文放进编辑器（不进撤销记录、不算这边的改动），光标和滚动尽量留在原处
  const putIntoEditor = useCallback((next: readonly unknown[]) => {
    const ed = editorRef.current
    if (!ed || !editorLiveRef.current) return
    applyingRef.current = true
    try {
      replaceEditorContent(ed, next)
    } catch (e) {
      console.error('[Notes] 把别处的改动放进编辑器失败', e)
    } finally {
      applyingRef.current = false
    }
  }, [])

  // 存的过程中库里那一版被合并过（撞上了别处的改动）：合好的放进编辑器；存的时候又打的字合到它上面，再存一次
  const adoptMerged = useCallback((merged: readonly unknown[], sent: readonly unknown[], mergedAt: string | null) => {
    const ed = editorRef.current
    if (!ed || !editorLiveRef.current) return
    const now = ed.document
    let next = merged
    if (!sameContent(now, sent)) {
      const m = mergeIntoLatest({
        base: { content: sent, updatedAt: null },
        mine: now,
        theirs: { content: merged, updatedAt: mergedAt ?? '', title: '' },
        localAt: localStamp(),
      })
      next = m.content
    }
    if (!sameContent(now, next)) putIntoEditor(next)
    if (!sameContent(next, merged)) {
      contentDirtyRef.current = true
      schedule()
    }
  }, [putIntoEditor, schedule])

  // 取走攒着的改动：标题这类字段 + 正文（正文从编辑器里读）
  const takeChanges = useCallback((): SaveSnapshot | null => {
    if (timerRef.current != null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    const patch: NotePagePatch = { ...pendingRef.current }
    let content: readonly unknown[] | null = null
    if (contentDirtyRef.current && editorRef.current) {
      try {
        const blocks = editorRef.current.document
        content = blocks
        // 编辑器万一被重建（开发时热更新会这样），要从最新内容起步——
        // 退回进页时拿到的旧内容，下一次保存就会把正文冲掉
        setPage((p) => (p ? { ...p, content: blocks } : p))
      } catch (e) {
        console.error('[Notes] 读取编辑器内容失败', e)
      }
    }
    pendingRef.current = {}
    contentDirtyRef.current = false
    if (!content && Object.keys(patch).length === 0) return null
    return { patch, content, editAt: editAtRef.current || localStamp() }
  }, [])

  // 带版本守卫存一次。leaving = 这一页要走了：'unmount' 切页（JS 还活着，请求照样发完，只是不再更新界面），
  // 'unload' 关窗（要 keepalive 才能发出去）
  const save = useCallback(async (snap: SaveSnapshot, leaving: 'unmount' | 'unload' | null): Promise<void> => {
    const ui = !leaving && aliveRef.current
    if (ui) setSaveState('saving')
    const base = baseRef.current
    try {
      const saved = await saveGuarded(pageId, base, snap.content, snap.patch, {
        localAt: snap.editAt, normalize: normalizeNoteBlocks, keepalive: leaving === 'unload',
      })
      const titleNow = snap.patch.title !== undefined && saved.titleLost === undefined ? snap.patch.title : (saved.latest?.title ?? base.title)
      let rebase = false
      if (snap.content) {
        baseRef.current = { content: saved.content, updatedAt: saved.updatedAt, title: titleNow }
      } else if (saved.latest) {
        // 只存了标题、半路撞上别处改了正文：正文还照旧的基线，下面重读一遍把别处的正文合进编辑器
        baseRef.current = { ...base, title: titleNow }
        rebase = true
      } else {
        baseRef.current = { ...base, updatedAt: saved.updatedAt, title: titleNow }
      }
      // 正文存进去了：后端已经把引用、批注、锚点句各版重新对过，让用到它们的地方重拉；同一页开在别处的编辑器去重读
      if (snap.content) {
        announceIndexChanged()
        announcePageSaved(pageId, instanceId)
      }
      if (!ui) return
      if (saved.titleLost !== undefined && pendingRef.current.title === undefined) {
        setTitle(saved.titleLost)
        treeRef.current.patchLocal(pageId, { title: saved.titleLost })
      }
      if (saved.merged && snap.content) adoptMerged(saved.content, snap.content, saved.updatedAt)
      setSaveState((s) => (s === 'saving' ? 'saved' : s))
      treeRef.current.patchLocal(pageId, { updatedAt: localStamp() })
      if (snap.content) setSavedTick((t) => t + 1)
      if (rebase) queueRebaseRef.current()
    } catch (e) {
      console.error('[Notes] 保存失败', e)
      const ex = e as Error & { mergedContent?: readonly unknown[]; latest?: NotePage | null }
      // 没写进去的放回去，下次改动或手动重试时一起再写
      pendingRef.current = { ...snap.patch, ...pendingRef.current }
      if (snap.content) contentDirtyRef.current = true
      if (ex.latest && ex.mergedContent && snap.content) {
        // 一直撞上：合好的留在屏幕上，基线换成那时库里的那一版，下次接着存
        baseRef.current = { content: ex.latest.content, updatedAt: ex.latest.updatedAt, title: ex.latest.title }
        if (ui) adoptMerged(ex.mergedContent, snap.content, ex.latest.updatedAt)
        contentDirtyRef.current = true
      }
      if (ui) setSaveState('error')
    }
  }, [pageId, instanceId, adoptMerged])

  // 把攒着的改动写出去（排在队里，前一次存完再存）
  const flush = useCallback((leaving: 'unmount' | 'unload' | null = null): Promise<void> => {
    if (leaving) {
      // 要走了：编辑器马上就拆，正文现在就读出来
      const snap = takeChanges()
      if (!snap) return chainRef.current
      // 关窗等不了前面的那次存完，直接发（撞上了也照样合并）
      if (leaving === 'unload') return save(snap, leaving)
      return enqueue(() => save(snap, leaving))
    }
    return enqueue(async () => {
      const snap = takeChanges()
      if (snap) await save(snap, null)
    })
  }, [takeChanges, save, enqueue])
  const flushRef = useRef(flush)
  useLayoutEffect(() => { flushRef.current = flush })

  // 别处改了这一页（手机推上来的、别的编辑器存的、树状图这类地方整页存的）：读最新的一版，
  // 编辑器里没存的改动按块合上去（基线 = 编辑器照着改的那一版），放进编辑器，还有没存的就接着存
  const applyLatest = useCallback((latest: NotePage) => {
    const base = baseRef.current
    const prev = serverPageRef.current
    serverPageRef.current = latest
    // 封面、全宽这类字段：库里变了才跟着换
    if (!prev || latest.cover !== prev.cover) setCover(latest.cover)
    if (!prev || latest.fullWidth !== prev.fullWidth) setFullWidth(latest.fullWidth)
    if (!prev || latest.authoredAt !== prev.authoredAt) setAuthored(latest.authoredAt != null)
    if (!prev || latest.contextPageId !== prev.contextPageId) setContextId(latest.contextPageId)
    const sameVersion = base.updatedAt != null && latest.updatedAt === base.updatedAt
    if (sameVersion) {
      setPage((p) => (p ? { ...latest, content: p.content } : p))
      return
    }
    const ed = editorRef.current
    if (!ed || !editorLiveRef.current) {
      // 编辑器还没装好（正文还在读）：照最新的重读
      if (!contentDirtyRef.current) setReloadTick((t) => t + 1)
      return
    }
    const theirs = normalizeNoteBlocks(latest.content)
    const mine = ed.document
    const pendingTitle = pendingRef.current.title
    let next: readonly unknown[] = theirs
    let stillDirty = false
    if (contentDirtyRef.current || pendingTitle !== undefined) {
      const m = mergeIntoLatest({
        base, mine, theirs: { ...latest, content: theirs },
        localAt: editAtRef.current || localStamp(), title: pendingTitle, normalize: normalizeNoteBlocks, pageId,
      })
      reportConflict(m.record)
      next = m.content
      stillDirty = !sameContent(next, theirs)
      if (pendingTitle !== undefined && m.title === undefined) {
        // 标题输给了库里的（库里改得更晚）：这边的那一个写进了页尾「另一边的版本」
        delete pendingRef.current.title
        stillDirty = true
      }
    }
    baseRef.current = { content: theirs, updatedAt: latest.updatedAt, title: latest.title }
    if (!sameContent(mine, next)) putIntoEditor(next)
    setPage((p) => (p ? { ...latest, content: next } : p))
    if (pendingRef.current.title === undefined && (latest.title !== base.title || pendingTitle !== undefined)) {
      setTitle(latest.title)
      treeRef.current.patchLocal(pageId, { title: latest.title })
    }
    contentDirtyRef.current = stillDirty
    setSavedTick((t) => t + 1)
    if (stillDirty || Object.keys(pendingRef.current).length > 0) {
      schedule()
    } else {
      if (timerRef.current != null) {
        window.clearTimeout(timerRef.current)
        timerRef.current = null
      }
      setSaveState((s) => (s === 'error' ? s : 'saved'))
    }
  }, [pageId, putIntoEditor, schedule])

  const queueRebase = useCallback(() => {
    if (rebaseQueuedRef.current) return
    rebaseQueuedRef.current = true
    void enqueue(async () => {
      rebaseQueuedRef.current = false
      if (!aliveRef.current) return
      let latest: NotePage
      try {
        latest = await fetchNotePage(pageId)
      } catch (e) {
        console.error('[Notes] 重读这一页失败', e)
        return
      }
      // 正在用输入法拼字：等拼完再动编辑器（最多等 5 秒）
      await untilNotComposing(editorRef.current)
      if (!aliveRef.current) return
      applyLatest(latest)
    })
  }, [pageId, enqueue, applyLatest])
  const queueRebaseRef = useRef(queueRebase)
  useLayoutEffect(() => { queueRebaseRef.current = queueRebase })

  // 卸载（切页）时立刻存：放在 layout 清理里，赶在编辑器视图被拆掉之前读到正文
  useLayoutEffect(() => () => { void flush('unmount') }, [flush])

  // 关窗 / 刷新前也存一下
  useEffect(() => {
    const onUnload = () => { void flush('unload') }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [flush])

  // 别处要不开编辑器改这一页之前，会先叫这里把攒着的改动存掉
  useEffect(() => registerPageFlusher(pageId, () => flush()), [pageId, flush])

  // 这一页被别处改过：重读，手里没存的合上去（见 applyLatest）
  useEffect(() => {
    const onReplaced = (e: Event) => {
      if ((e as CustomEvent<string>).detail === pageId) queueRebase()
    }
    const onRemote = (e: Event) => {
      const ids = (e as CustomEvent<{ pageIds?: readonly string[] }>).detail?.pageIds ?? []
      if (ids.length === 0 || ids.includes(pageId)) queueRebase()
    }
    const onSaved = (e: Event) => {
      const d = (e as CustomEvent<{ pageId?: string; from?: string }>).detail
      if (d?.pageId === pageId && d.from !== instanceId) queueRebase()
    }
    window.addEventListener(NOTES_PAGE_REPLACED_EVENT, onReplaced)
    window.addEventListener(NOTES_REMOTE_CHANGED_EVENT, onRemote)
    window.addEventListener(NOTES_PAGE_SAVED_EVENT, onSaved)
    return () => {
      window.removeEventListener(NOTES_PAGE_REPLACED_EVENT, onReplaced)
      window.removeEventListener(NOTES_REMOTE_CHANGED_EVENT, onRemote)
      window.removeEventListener(NOTES_PAGE_SAVED_EVENT, onSaved)
    }
  }, [pageId, instanceId, queueRebase])

  const onEditorChange = useCallback(() => {
    if (applyingRef.current) return
    contentDirtyRef.current = true
    editAtRef.current = localStamp()
    schedule()
  }, [schedule])

  const onEditorReady = useCallback((ed: NoteEditorInstance | null) => {
    // 卸载时不清空：最后一次保存要读它（layout 清理比编辑器自己的清理早）
    if (ed) editorRef.current = ed
    editorLiveRef.current = ed != null
    // 右侧栏要跟着编辑器活：编辑器没了它也该放手，所以这里另记一份会清空的
    setSideEditor(ed)
  }, [])

  const changeTitle = (v: string) => {
    setTitle(v)
    pendingRef.current.title = v
    editAtRef.current = localStamp()
    tree.patchLocal(pageId, { title: v })
    schedule()
  }

  const focusEditorStart = () => {
    const ed = editorRef.current
    if (!ed) return
    const first = ed.document[0]
    if (first) ed.setTextCursorPosition(first, 'start')
    ed.focus()
  }

  const saveField = (patch: NotePagePatch) => {
    setSaveState('saving')
    updateNotePage(pageId, patch)
      .then(() => setSaveState('saved'))
      .catch((e: unknown) => {
        console.error('[Notes] 保存失败', e)
        setSaveState('error')
      })
  }

  const changeCover = (next: string | null) => {
    setCover(next)
    saveField({ cover: next ?? '' })
  }

  const toggleFullWidth = () => {
    const next = !fullWidth
    setFullWidth(next)
    saveField({ fullWidth: next })
  }

  const toggleAuthored = () => {
    const next = !authored
    setAuthored(next)
    // 先把正文写进去，再标、再让模型照最新的正文写梗概
    void flush()
      .then(() => updateNotePage(pageId, { authored: next }))
      .then(() => {
        announceIndexChanged()
        return next ? refreshArticleSummary(pageId) : ''
      })
      .catch((e: unknown) => tree.reportError(`文章梗概没写成：${e instanceof Error ? e.message : String(e)}`))
  }

  const createChildPage = useCallback(async (init?: { title?: string; icon?: string }) => {
    const child = await treeRef.current.create(pageId, init)
    if (child) onRevealChildren(pageId)
    return child
  }, [pageId, onRevealChildren])

  const createAnchor = useCallback((anchorTitle: string) => (
    treeRef.current.create(null, { title: anchorTitle, kind: 'anchor' })
  ), [])

  const kind = page?.kind ?? ''

  // 锚点页：各条锚点句现在是第几版、被点到几次（锚点句块读这份快照）
  useEffect(() => {
    if (kind !== 'anchor') return
    let alive = true
    fetchAnchorSentences(pageId)
      .then((list) => {
        if (!alive) return
        setSentences(list)
        publishAnchorSentences(pageId, list)
      })
      .catch((e: unknown) => console.error('[Notes] 读取锚点句失败', e))
    return () => { alive = false }
  }, [pageId, kind, savedTick])

  // 语境页：点了某句转录前面的时间，让洪流域那边的播放器从那里播
  const sourceId = page?.sourceId ?? null
  const sourceKind = page?.sourceKind ?? null
  useEffect(() => {
    if (kind !== 'context' || sourceKind !== 'bili' || !sourceId) return
    const onSeek = (e: Event) => {
      const sec = (e as CustomEvent<{ sec?: number }>).detail?.sec
      if (typeof sec !== 'number') return
      // 手机上的笔记网页拦下这个事件，交给 App 的原生播放器（notes-mobile/host.ts）；电脑上没人拦
      const handoff = new CustomEvent('solevup:transcript-play-video', { cancelable: true, detail: { sourceKind, sourceId, sec, pageId } })
      if (!window.dispatchEvent(handoff)) return
      fetchContextFeed()
        .then((feed) => {
          const video = feed.find((f) => f.kind === 'bili_transcript' && f.bvid === sourceId)
          if (!video?.ref_path) {
            treeRef.current.reportError('找不到这个视频的本地文件，播不了')
            return
          }
          window.dispatchEvent(new CustomEvent('solevup:transcript-play', {
            detail: { refPath: video.ref_path, title: video.title ?? '', sec, pageId },
          }))
        })
        .catch((err: unknown) => treeRef.current.reportError(`播放失败：${err instanceof Error ? err.message : String(err)}`))
    }
    window.addEventListener(NOTES_TRANSCRIPT_SEEK_EVENT, onSeek)
    return () => window.removeEventListener(NOTES_TRANSCRIPT_SEEK_EVENT, onSeek)
  }, [pageId, kind, sourceKind, sourceId])

  // 跳到某一块：等编辑器把那一块画出来（最多等 2 秒），滚过去，在它上面盖一层亮一下。
  // 不直接给那一块加标记：正文的 DOM 归编辑器管，加上去的属性会被它改回去
  const loaded = page != null
  const scrollRef = useRef<HTMLDivElement>(null)
  const [flash, setFlash] = useState<{ top: number; left: number; width: number; height: number; tick: number } | null>(null)
  useEffect(() => {
    if (!loaded || !focus) return
    let tries = 0
    let clearTimer: number | null = null
    const poll = window.setInterval(() => {
      tries += 1
      const target = document.querySelector(`.nt-editor [data-node-type="blockOuter"][data-id="${CSS.escape(focus.blockId)}"]`)
      if (!target && tries < 20) return
      window.clearInterval(poll)
      const scroller = scrollRef.current
      if (!target || !scroller) return
      target.scrollIntoView({ block: 'center' })
      const rect = target.getBoundingClientRect()
      const base = scroller.getBoundingClientRect()
      setFlash({
        top: rect.top - base.top + scroller.scrollTop,
        left: rect.left - base.left + scroller.scrollLeft,
        width: rect.width,
        height: rect.height,
        tick: focus.tick,
      })
      clearTimer = window.setTimeout(() => setFlash(null), FOCUS_FLASH_MS)
    }, 100)
    return () => {
      window.clearInterval(poll)
      if (clearTimer != null) window.clearTimeout(clearTimer)
    }
  }, [loaded, focus])

  const linkContext = (target: string | null) => {
    setContextId(target)
    setSaveState('saving')
    updateNotePage(pageId, { contextPageId: target ?? '' })
      .then(() => {
        setSaveState('saved')
        announceIndexChanged()
      })
      .catch((e: unknown) => {
        console.error('[Notes] 关联语境失败', e)
        setSaveState('error')
      })
  }

  // 在正文最后添一块（话题 / 锚点句），光标落进去
  const addAtEnd = (type: 'anchorSentence' | 'topic') => {
    const ed = editorRef.current
    if (!ed) return
    const last = ed.document[ed.document.length - 1]
    if (!last) return
    const [added] = ed.insertBlocks([{ type }], last, 'after')
    if (added) ed.setTextCursorPosition(added, 'end')
    ed.focus()
  }

  // 锚点页的两种看法：文档（能改）/ 星图（照块树画出来，只看）
  const [anchorMode, setAnchorMode] = useState<'doc' | 'map'>('doc')
  const [mapBlocks, setMapBlocks] = useState<readonly unknown[]>([])
  useEffect(() => { setAnchorMode('doc') }, [pageId])
  const showMap = () => {
    setMapBlocks(editorRef.current?.document ?? page?.content ?? [])
    setAnchorMode('map')
  }
  const backToBlock = (blockId: string) => {
    setAnchorMode('doc')
    if (blockId) window.setTimeout(() => openNotePage(pageId, blockId), 0)
  }

  if (loadError) {
    return <div className="nt-page-empty">这一页打不开：{loadError}</div>
  }
  if (!page) {
    if (embedded) return <div className="nt-card-text">{placeholder ?? ''}</div>
    return <div className="nt-page-empty" data-loading="1">正在打开…</div>
  }

  const live = tree.index.byId.get(pageId)
  const trashed = page.deletedAt != null && !live
  const icon = live ? live.icon : page.icon
  const favorite = live?.favorite ?? false
  const crumbs = live ? ancestorsOf(pageId, tree.index.byId) : []
  // 语境页、单独写的想法卡片不在页面树里，它们的上一级是那张表：顶条最前面放它，点了回去
  const homeCrumb = trashed ? null
    : kind === 'context' && sourceKind === AI_DOC_SOURCE_KIND ? { id: DOCS_VIEW, icon: null, title: '本地笔记' }
      : kind === 'context' ? { id: CONTEXTS_VIEW, icon: null, title: sourceKind === 'bili' ? '语境库·B站' : '语境库' }
      : kind === 'thought' ? { id: THOUGHTS_VIEW, icon: null, title: '想法卡片' }
        : null
  const coverBg = coverBackground(cover)
  // 右边你的那一栏：锚点页自己就是句子的家，不需要；别的页都可以开
  const sideAvailable = kind !== 'anchor'
  const sideShown = sideAvailable && !embedded && sideOpen

  return (
    <div className="nt-page" data-embedded={embedded ? '1' : undefined}>
      {!embedded && <PageTopBar
        crumbs={[...(homeCrumb ? [homeCrumb] : []), ...crumbs.map((c) => ({ id: c.id, icon: c.icon, title: pageTitle(c) }))]}
        current={{ icon, title: pageTitle({ title }) }}
        mapId={!trashed && kind === 'anchor' ? mapViewId(crumbs.find((c) => c.kind === 'anchor')?.id ?? pageId) : null}
        saveState={trashed ? null : saveState}
        editedAt={live?.updatedAt ?? page.updatedAt}
        favorite={favorite}
        authorable={kind === 'page'}
        authored={authored}
        onToggleAuthored={toggleAuthored}
        fullWidth={fullWidth}
        trashed={trashed}
        onRetrySave={() => { contentDirtyRef.current = true; void flush() }}
        onToggleFavorite={() => { void tree.setFavorite(pageId, !favorite) }}
        sideAvailable={sideAvailable}
        sideOpen={sideOpen}
        onToggleSide={toggleSide}
        onInsertIntent={() => { const ed = editorRef.current; if (ed?.prosemirrorView) insertAnchorIntentAndPick(ed.prosemirrorView) }}
        onToggleFullWidth={toggleFullWidth}
        // 先把最后的改动写进去再删，不然删完再写会被后端拒（回收站里的页不能改）
        onTrash={() => { void flush().then(() => onTrash(pageId)) }}
      />}

      {trashed && (
        <div className="nt-trash-banner">
          <Trash2 size={14} />
          <span>这一页在回收站里，只能看不能改。</span>
          <span style={{ flex: 1 }} />
          <button type="button" className="ti-key nt-mini-key" onClick={() => onRestore(pageId)}>
            <RotateCcw size={12} />恢复
          </button>
          <button type="button" className="ti-key nt-mini-key" data-danger="1" onClick={() => onPurge(pageId)}>
            <X size={12} />彻底删除
          </button>
        </div>
      )}

      <div className="nt-page-scroll" ref={scrollRef} data-side={sideShown ? '1' : undefined}>
        {flash && (
          <div key={flash.tick} className="nt-flash" aria-hidden
            style={{ top: flash.top, left: flash.left, width: flash.width, height: flash.height }} />
        )}
        {coverBg && !embedded && (
          <CoverBand background={coverBg} readOnly={trashed} pageId={pageId} onChange={changeCover} />
        )}
        <div className="nt-page-column" data-full={fullWidth ? '1' : undefined}>
          {!embedded && <PageHeading
            pageId={pageId}
            icon={icon}
            hasCover={coverBg != null}
            title={title}
            readOnly={trashed}
            onIcon={(e) => { void tree.setIcon(pageId, e) }}
            onAddCover={() => changeCover(`preset:${COVER_PRESETS[Math.floor(Math.random() * COVER_PRESETS.length)].key}`)}
            onTitle={changeTitle}
            onTitleEnter={focusEditorStart}
            kind={kind}
          />}
          {kind === 'thought' && !embedded && (
            <ThoughtContextRow pageId={pageId} contextId={contextId} readOnly={trashed} onLink={linkContext} />
          )}
          {kind === 'context' && sourceId && (
            <div className="nt-kind-row">
              <span className="nt-kind-tag">语境</span>
              <span className="nt-kind-note">来源：{sourceKind === 'bili' ? 'B 站视频' : sourceKind} · {sourceId}</span>
            </div>
          )}
          {kind === 'anchor' && !embedded && !trashed && (
            <>
              <AnchorKin
                anchorId={pageId}
                index={tree.index}
                onCreateChild={async (childTitle) => { await tree.create(pageId, { title: childTitle, kind: 'anchor' }) }}
              />
              <AnchorOrigins anchorId={pageId} />
              <div className="nt-anchor-modes">
                <button type="button" className="nt-mode-key" data-on={anchorMode === 'doc' ? '1' : undefined} onClick={() => setAnchorMode('doc')}>文档</button>
                <button type="button" className="nt-mode-key" data-on={anchorMode === 'map' ? '1' : undefined} onClick={showMap}>星图</button>
              </div>
              {anchorMode === 'map' && <AnchorStarMap title={title} blocks={mapBlocks} onOpen={backToBlock} />}
            </>
          )}
          <div className="nt-doc-part" style={{ display: kind === 'anchor' && anchorMode === 'map' ? 'none' : 'contents' }}>
          <EditorBoundary>
            <NoteEditor
              key={`${pageId}:${editorEpoch}`}
              pageId={pageId}
              pageKind={kind}
              initialContent={page.content}
              readOnly={trashed}
              onChange={onEditorChange}
              onReady={onEditorReady}
              onCreateChildPage={createChildPage}
              onCreateAnchor={createAnchor}
              onError={tree.reportError}
              sideOpen={sideShown}
            />
          </EditorBoundary>
          {sideShown && (
            <NoteSideColumn editor={sideEditor} pageId={pageId} scrollRef={scrollRef} readOnly={trashed} onError={tree.reportError} onCreateAnchor={createAnchor} />
          )}
          {kind === 'anchor' && !trashed && (
            <div className="nt-add-sentence">
              <button type="button" className="nt-ghost-key" onClick={() => addAtEnd('topic')}>
                <Plus size={13} />问一个问题
              </button>
              <button type="button" className="nt-ghost-key" onClick={() => addAtEnd('anchorSentence')}>
                <Plus size={13} />添一条锚点句
              </button>
            </div>
          )}
          </div>
          {kind === 'anchor' && (
            <>
              <AnchorBacklinks anchorId={pageId} refreshKey={savedTick} sentences={sentences} />
              {!embedded && <AnchorMentions anchorId={pageId} title={title} aliases={page.aliases} readOnly={trashed} refreshKey={savedTick} />}
            </>
          )}
        </div>
      </div>
    </div>
  )
}

/** 一次要存的改动：标题这类字段、正文（没改是 null）、这边改的时刻 */
interface SaveSnapshot {
  readonly patch: NotePagePatch
  readonly content: readonly unknown[] | null
  readonly editAt: string
}

/** 正在用输入法拼字时先别动编辑器，等拼完（最多等 5 秒） */
async function untilNotComposing(ed: NoteEditorInstance | null): Promise<void> {
  for (let i = 0; i < 50 && ed?.prosemirrorView?.composing; i += 1) {
    await new Promise((r) => window.setTimeout(r, 100))
  }
}

/**
 * 把编辑器里的正文换成 next：头尾一样的块不动，只换中间变了的那一段（编辑器会沿用没变的那些块的画面）；
 * 不进撤销记录；光标放回原来那一块的原来那个位置；滚动按屏幕最上面那一块对齐，不跳。
 */
function replaceEditorContent(ed: NoteEditorInstance, next: readonly unknown[]): void {
  const cur = ed.document
  const target = (next.length > 0 ? next : [{ type: 'paragraph' }]) as NotePartialBlock[]
  const same = (a: unknown, b: unknown) => (a as { id?: unknown }).id === (b as { id?: unknown }).id && sameContent([a], [b])
  let head = 0
  while (head < cur.length && head < target.length && same(cur[head], target[head])) head += 1
  let tail = 0
  while (tail < cur.length - head && tail < target.length - head && same(cur[cur.length - 1 - tail], target[target.length - 1 - tail])) tail += 1
  const removeIds = cur.slice(head, cur.length - tail).map((b) => b.id)
  const insert = target.slice(head, target.length - tail)
  if (removeIds.length === 0 && insert.length === 0) return
  const view = ed.prosemirrorView
  const caret = view ? caretOf(view) : null
  const scroll = scrollAnchorOf(ed.domElement ?? null)
  ed.transact((tr) => {
    tr.setMeta('addToHistory', false)
    if (removeIds.length > 0) ed.replaceBlocks(removeIds, insert)
    else if (head > 0) ed.insertBlocks(insert, cur[head - 1].id, 'after')
    else ed.insertBlocks(insert, cur[cur.length - tail].id, 'before')
    if (caret) restoreCaret(tr, caret)
  })
  restoreScroll(scroll)
  // 自定义块的画面晚一帧才出来，高度可能再变一次
  window.requestAnimationFrame(() => restoreScroll(scroll))
}

interface Caret { readonly blockId: string; readonly offset: number }

function caretOf(view: EditorView): Caret | null {
  const sel = view.state.selection
  if (!(sel instanceof TextSelection) || !view.hasFocus()) return null
  const $head = sel.$head
  for (let d = $head.depth; d > 0; d -= 1) {
    const node = $head.node(d)
    if (node.type.name === 'blockContainer' && typeof node.attrs.id === 'string') return { blockId: node.attrs.id, offset: $head.parentOffset }
  }
  return null
}

function restoreCaret(tr: Transaction, caret: Caret): void {
  let at = -1
  tr.doc.descendants((node, pos) => {
    if (at >= 0) return false
    if (node.type.name === 'blockContainer' && node.attrs.id === caret.blockId) {
      at = pos
      return false
    }
    return true
  })
  if (at < 0) return
  const body = tr.doc.nodeAt(at)?.firstChild
  if (!body || !body.isTextblock) return
  const pos = at + 2 + Math.min(caret.offset, body.content.size)
  tr.setSelection(TextSelection.create(tr.doc, pos))
}

interface ScrollAnchor { readonly root: HTMLElement; readonly scroller: HTMLElement; readonly blockId: string; readonly offset: number }

function scrollAnchorOf(root: HTMLElement | null): ScrollAnchor | null {
  if (!root) return null
  let scroller: HTMLElement | null = root.parentElement
  while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) {
    scroller = scroller.parentElement
  }
  if (!scroller) return null
  const top = scroller.getBoundingClientRect().top
  for (const el of root.querySelectorAll<HTMLElement>('[data-node-type="blockOuter"][data-id]')) {
    const r = el.getBoundingClientRect()
    if (r.bottom > top) return { root, scroller, blockId: el.dataset.id ?? '', offset: r.top - top }
  }
  return null
}

function restoreScroll(a: ScrollAnchor | null): void {
  if (!a) return
  const el = a.root.querySelector<HTMLElement>(`[data-node-type="blockOuter"][data-id="${CSS.escape(a.blockId)}"]`)
  if (!el) return
  const delta = el.getBoundingClientRect().top - a.scroller.getBoundingClientRect().top - a.offset
  if (Math.abs(delta) > 1) a.scroller.scrollTop += delta
}

// ── 顶条 ──

function PageTopBar(props: {
  readonly crumbs: readonly { id: string; icon: string | null; title: string }[]
  readonly current: { icon: string | null; title: string }
  /** 锚点页：它所在那个领域的树状图（点键回去）；别的页面是 null */
  readonly mapId: string | null
  readonly saveState: SaveState | null
  readonly editedAt: string
  readonly favorite: boolean
  /** 能不能标成自己写的文章（只有普通页面） */
  readonly authorable: boolean
  readonly authored: boolean
  readonly onToggleAuthored: () => void
  readonly fullWidth: boolean
  readonly trashed: boolean
  readonly onRetrySave: () => void
  readonly onToggleFavorite: () => void
  readonly onInsertIntent: () => void
  readonly sideAvailable: boolean
  readonly sideOpen: boolean
  readonly onToggleSide: () => void
  readonly onToggleFullWidth: () => void
  readonly onTrash: () => void
}) {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  // 手机上顶条放不下一排小键：路径只留当前这一页，上级、收藏、标成文章、锚点意图、右侧栏都收进「更多」
  const touchItems: PopMenuEntry[] = !TOUCH_NOTES ? [] : [
    ...[...props.crumbs].reverse().map((c, i): PopMenuEntry => ({
      key: `up-${c.id}`, label: i === 0 ? `上一级：${c.title}` : `回到：${c.title}`, icon: CornerLeftUp, onSelect: () => openNotePage(c.id),
    })),
    ...(props.crumbs.length > 0 ? ['sep' as const] : []),
    { key: 'fav', label: '收藏', icon: Star, checked: props.favorite, onSelect: props.onToggleFavorite },
    ...(props.authorable ? [{ key: 'authored', label: '标成我写的文章', icon: PenLine, checked: props.authored, onSelect: props.onToggleAuthored }] : []),
    { key: 'intent', label: '插入锚点意图', icon: AnchorMark, onSelect: props.onInsertIntent },
    ...(props.sideAvailable ? [{ key: 'side', label: '右边那一栏：锚点句和批注', icon: PanelRightOpen, checked: props.sideOpen, onSelect: props.onToggleSide }] : []),
  ]
  return (
    <div className="nt-topbar">
      <div className="nt-crumbs">
        {props.crumbs.map((c) => (
          <span key={c.id} className="nt-crumb-wrap">
            <button type="button" className="nt-crumb" onClick={() => openNotePage(c.id)}>
              <span className="nt-crumb-icon"><PageIcon icon={c.icon} fallback={<FileText size={12} />} /></span>
              <span className="nt-crumb-title">{c.title}</span>
            </button>
            <ChevronRight size={12} className="nt-crumb-sep" />
          </span>
        ))}
        <span className="nt-crumb" data-current="1">
          <span className="nt-crumb-icon"><PageIcon icon={props.current.icon} fallback={<FileText size={12} />} /></span>
          <span className="nt-crumb-title">{props.current.title}</span>
        </span>
        {props.mapId && (
          <Tooltip content="回到树状图">
            <button type="button" className="ti-key nt-icon-key nt-crumb-map" aria-label="回到树状图"
              onClick={() => { if (props.mapId) openNotePage(props.mapId) }}>
              <Network size={13} />
            </button>
          </Tooltip>
        )}
      </div>

      {props.saveState && (
        <Tooltip content={props.saveState === 'error' ? '点一下重试' : `编辑于 ${formatNoteTime(props.editedAt)}`}>
          <button
            type="button"
            className="nt-save"
            data-state={props.saveState}
            onClick={props.saveState === 'error' ? props.onRetrySave : undefined}
          >
            <span className="nt-save-dot" />
            {SAVE_LABEL[props.saveState]}
          </button>
        </Tooltip>
      )}

      {!props.trashed && (
        <>
          {!TOUCH_NOTES && props.authorable && (
            <Tooltip content={props.authored ? '这是我写的文章（在想法卡片里显示标题和梗概）。再点一下取消' : '标成我写的文章：它会出现在想法卡片里，显示标题和梗概'}>
              <button type="button" className="ti-key nt-icon-key" data-active={props.authored ? '1' : undefined}
                onClick={props.onToggleAuthored} aria-label="标成我写的文章">
                <PenLine size={13} />
              </button>
            </Tooltip>
          )}
          {!TOUCH_NOTES && (<>
          <Tooltip content={props.favorite ? '取消收藏' : '收藏（出现在侧栏「收藏」里）'}>
            <button type="button" className="ti-key nt-icon-key" data-active={props.favorite ? '1' : undefined}
              onClick={props.onToggleFavorite} aria-label="收藏">
              <Star size={13} />
            </button>
          </Tooltip>
          <Tooltip content="插入锚点意图：在光标处放一个紫色的锚点词，再把说它的句子画上波浪线">
            <button type="button" className="ti-key nt-icon-key" aria-label="插入锚点意图"
              // 不让它抢走正文里的光标
              onMouseDown={(e) => e.preventDefault()}
              onClick={props.onInsertIntent}>
              <AnchorMark size={14} />
            </button>
          </Tooltip>
          {props.sideAvailable && (
            <Tooltip content={props.sideOpen ? '收起右边你的那一栏' : '展开右边你的那一栏：这一页的锚点句和批注'}>
              <button type="button" className="ti-key nt-icon-key" data-active={props.sideOpen ? '1' : undefined}
                aria-label="右侧栏" onClick={props.onToggleSide}>
                {props.sideOpen ? <PanelRightClose size={14} /> : <PanelRightOpen size={14} />}
              </button>
            </Tooltip>
          )}
          </>)}
          <button type="button" className="ti-key nt-icon-key" aria-label="更多"
            onClick={(e) => { const el = e.currentTarget; setMenuAnchor((cur) => (cur ? null : el)) }}>
            <MoreHorizontal size={14} />
          </button>
          {menuAnchor && (
            <PopMenu
              anchor={menuAnchor}
              placement="bottom-end"
              onClose={() => setMenuAnchor(null)}
              items={[
                ...(TOUCH_NOTES ? touchItems : []),
                { key: 'full', label: '全宽显示', icon: Maximize2, checked: props.fullWidth, onSelect: props.onToggleFullWidth },
                'sep',
                { key: 'trash', label: '移到回收站', icon: Trash2, danger: true, onSelect: props.onTrash },
              ]}
            />
          )}
        </>
      )}
    </div>
  )
}

// ── 封面 ──

function CoverBand({ background, readOnly, pageId, onChange }: {
  readonly background: string
  readonly readOnly: boolean
  readonly pageId: string
  readonly onChange: (cover: string | null) => void
}) {
  const [pickerAnchor, setPickerAnchor] = useState<HTMLElement | null>(null)
  return (
    <div className="nt-cover" style={{ background }}>
      {!readOnly && (
        <div className="nt-cover-actions">
          <button type="button" className="ti-key nt-mini-key"
            onClick={(e) => { const el = e.currentTarget; setPickerAnchor((cur) => (cur ? null : el)) }}>
            <ImagePlus size={12} />更换封面
          </button>
          <button type="button" className="ti-key nt-mini-key" onClick={() => onChange(null)}>
            <X size={12} />移除
          </button>
        </div>
      )}
      {pickerAnchor && (
        <CoverPicker anchor={pickerAnchor} pageId={pageId} onPick={onChange} onClose={() => setPickerAnchor(null)} />
      )}
    </div>
  )
}

function CoverPicker({ anchor, pageId, onPick, onClose }: {
  readonly anchor: HTMLElement
  readonly pageId: string
  readonly onPick: (cover: string) => void
  readonly onClose: () => void
}) {
  const fileRef = useRef<HTMLInputElement>(null)
  const [uploading, setUploading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const upload = async (file: File | undefined) => {
    if (!file) return
    setUploading(true)
    setError(null)
    try {
      const asset = await uploadNoteAsset(file, pageId)
      onPick(asset.url)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setUploading(false)
    }
  }

  return (
    <Floating anchor={anchor} onClose={onClose} placement="bottom-end" width={320} className="nt-cover-picker">
      <div className="nt-emoji-head">
        <span className="nt-float-title">封面</span>
        <span style={{ flex: 1 }} />
        <button type="button" className="ti-key nt-mini-key" disabled={uploading} onClick={() => fileRef.current?.click()}>
          <Upload size={12} />{uploading ? '上传中…' : '上传图片'}
        </button>
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => { void upload(e.target.files?.[0]) }} />
      </div>
      {error && <div className="nt-float-error">{error}</div>}
      <div className="nt-cover-grid">
        {COVER_PRESETS.map((p) => (
          <button key={p.key} type="button" className="nt-cover-swatch" style={{ background: p.css }}
            onClick={() => { onPick(`preset:${p.key}`); onClose() }}>
            <span>{p.label}</span>
          </button>
        ))}
      </div>
    </Floating>
  )
}

// ── 图标 + 标题 ──

/** 单独写的想法卡片：关联到哪个语境（可以一直不关联，也可以随时改） */
function ThoughtContextRow({ pageId, contextId, readOnly, onLink }: {
  readonly pageId: string
  readonly contextId: string | null
  readonly readOnly: boolean
  readonly onLink: (target: string | null) => void
}) {
  const context = useNotePagesMap().get(contextId ?? '')
  const [picker, setPicker] = useState<DOMRect | null>(null)
  return (
    <div className="nt-kind-row">
      <span className="nt-kind-tag">想法卡片</span>
      {context ? (
        <>
          <button type="button" className="nt-context-chip" onClick={() => openNotePage(context.id)}>
            <span className="nt-crumb-icon"><PageIcon icon={context.icon} fallback={<FileText size={12} />} /></span>
            {pageTitle(context)}
          </button>
          {!readOnly && (
            <button type="button" className="nt-ghost-key" onClick={() => onLink(null)}>
              <Unlink size={12} />取消关联
            </button>
          )}
        </>
      ) : (
        <>
          <span className="nt-kind-note">未关联语境</span>
          {!readOnly && (
            <button type="button" className="nt-ghost-key" onClick={(e) => setPicker(e.currentTarget.getBoundingClientRect())}>
              <Link2 size={12} />关联语境
            </button>
          )}
        </>
      )}
      {picker && (
        <MoveToPicker
          anchor={picker}
          title="关联到哪个语境"
          excludeId={pageId}
          onPick={(target) => onLink(target)}
          onClose={() => setPicker(null)}
        />
      )}
    </div>
  )
}

function PageHeading({ pageId, icon, hasCover, title, readOnly, onIcon, onAddCover, onTitle, onTitleEnter, kind }: {
  readonly kind: string
  readonly pageId: string
  readonly icon: string | null
  readonly hasCover: boolean
  readonly title: string
  readonly readOnly: boolean
  readonly onIcon: (emoji: string | null) => void
  readonly onAddCover: () => void
  readonly onTitle: (v: string) => void
  readonly onTitleEnter: () => void
}) {
  const titleRef = useRef<HTMLTextAreaElement>(null)
  const [picker, setPicker] = useState<HTMLElement | null>(null)

  // 标题框跟着内容长高（长标题换行）
  useLayoutEffect(() => {
    const el = titleRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${el.scrollHeight}px`
  }, [title])

  // 新建的空页面：直接把光标放进标题
  useEffect(() => {
    if (!readOnly && !title) titleRef.current?.focus()
    // 只在进页面时判断一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pageId])

  return (
    <div className="nt-heading" data-cover={hasCover ? '1' : undefined}>
      {icon && (
        <button type="button" className="nt-page-icon" disabled={readOnly}
          onClick={(e) => setPicker(e.currentTarget)}>
          <PageIcon icon={icon} />
        </button>
      )}
      {!readOnly && (
        <div className="nt-heading-actions">
          {!icon && (
            <button type="button" className="nt-ghost-key" onClick={(e) => setPicker(e.currentTarget)}>
              <Smile size={13} />添加图标
            </button>
          )}
          {!hasCover && (
            <button type="button" className="nt-ghost-key" onClick={onAddCover}>
              <ImagePlus size={13} />添加封面
            </button>
          )}
        </div>
      )}
      {kind === 'anchor' && (
        <div className="nt-kind-row" data-tight="1">
          <span className="nt-kind-tag"><Hash size={11} />锚点</span>
          <span className="nt-kind-note">标题就是这个词；在别的页面里选中它{keyHint('按 Ctrl+Shift+R', '设成锚点')}，或者打 【【</span>
        </div>
      )}
      <textarea
        ref={titleRef}
        className="nt-title"
        rows={1}
        value={title}
        placeholder={kind === 'anchor' ? '这个锚点叫什么' : kind === 'thought' ? '标题（可以不写）' : '无标题'}
        readOnly={readOnly}
        spellCheck={false}
        onChange={(e) => onTitle(e.target.value.replace(/\n/g, ''))}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter' || e.key === 'ArrowDown') {
            e.preventDefault()
            onTitleEnter()
          }
        }}
      />
      {picker && (
        <EmojiPicker
          anchor={picker}
          onClose={() => setPicker(null)}
          onPick={(e) => onIcon(e)}
          onRemove={icon ? () => onIcon(null) : undefined}
          imagePageId={pageId}
          current={icon}
        />
      )}
    </div>
  )
}

// ── 编辑器出错兜底：某页内容解析失败时别把整个笔记区带崩 ──

class EditorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null }

  static getDerivedStateFromError(e: unknown) {
    return { error: e instanceof Error ? e.message : String(e) }
  }

  componentDidCatch(e: unknown) {
    console.error('[Notes] 编辑器出错', e)
  }

  render() {
    if (this.state.error) {
      return <div className="nt-page-empty" style={{ height: 'auto', padding: '24px 0' }}>这一页的内容读不出来：{this.state.error}</div>
    }
    return this.props.children
  }
}
