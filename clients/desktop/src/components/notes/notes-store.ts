// ══════════════════════════════════════════════
// 笔记页面信息的模块级快照 + 「打开某页」广播
//   编辑器里的自定义块（子页面链接、@页面）由 BlockNote 自己挂载，不保证在我们的 React 上下文里，
//   所以页面标题 / 图标走这份外部快照（useSyncExternalStore），跳页走 window 事件。
// ══════════════════════════════════════════════

import { useSyncExternalStore } from 'react'
import type { AnchorSentence, NotePageMeta } from '../../lib/notes-api'

let snapshot: ReadonlyMap<string, NotePageMeta> = new Map()
const listeners = new Set<() => void>()

export function publishNotePages(pages: readonly NotePageMeta[]): void {
  snapshot = new Map(pages.map((p) => [p.id, p]))
  listeners.forEach((l) => l())
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useNotePagesMap(): ReadonlyMap<string, NotePageMeta> {
  return useSyncExternalStore(subscribe, () => snapshot)
}

export function getNotePagesMap(): ReadonlyMap<string, NotePageMeta> {
  return snapshot
}

// ── 把编辑器里正在拖的块丢到侧栏某个页面上 = 移到那一页 ──
//   侧栏收到落点后只知道目标页 id；拖的是哪些块、怎么搬，由当前打开的编辑器处理
type BlockDropHandler = (targetPageId: string) => void
let blockDropHandler: BlockDropHandler | null = null

export function setBlockDropHandler(handler: BlockDropHandler): () => void {
  blockDropHandler = handler
  return () => { if (blockDropHandler === handler) blockDropHandler = null }
}

export function dropDraggedBlocksOnPage(targetPageId: string): void {
  blockDropHandler?.(targetPageId)
}

/** 「打开某页」：笔记视图收到后切过去（编辑器里的链接块 / @页面 / 搜索结果都走这个）。
 *  带 blockId 就再跳到那一块（从引用、想法卡片点回原处用）；side = 一定放到右边那一栏（「右侧打开」） */
export const NOTES_OPEN_EVENT = 'solevup:notes-open'

export function openNotePage(id: string, blockId?: string, opts: { side?: boolean } = {}): void {
  window.dispatchEvent(new CustomEvent(NOTES_OPEN_EVENT, { detail: { id, blockId, side: opts.side === true } }))
}

// ── 不开编辑器就改一页的正文（树状图上问问题、写句子，「提到」里引到某一句）──
//   这种改法是：读出整页正文 → 动一块 → 整页存回去。同一页如果正开着编辑器，两边就会打架：
//   编辑器手里是旧正文，它一存就把刚写的东西盖掉。所以定两条规矩：
//   · 动手之前先让开着的那一页把攒着的改动存掉（flushOpenPage）
//   · 存回去以后告诉开着的那一页：正文被外面换过了，丢掉手里的、重读一遍（announcePageReplaced）
const pageFlushers = new Map<string, Set<() => Promise<void>>>()

/** 一页开着编辑器时登记它的「把改动存掉」；返回取消登记 */
export function registerPageFlusher(pageId: string, flush: () => Promise<void>): () => void {
  const set = pageFlushers.get(pageId) ?? new Set()
  set.add(flush)
  pageFlushers.set(pageId, set)
  return () => {
    set.delete(flush)
    if (set.size === 0) pageFlushers.delete(pageId)
  }
}

/** 这一页如果正开着，先让它把攒着的改动存掉 */
export async function flushOpenPage(pageId: string): Promise<void> {
  await Promise.all([...(pageFlushers.get(pageId) ?? [])].map((f) => f().catch(() => undefined)))
}

export const NOTES_PAGE_REPLACED_EVENT = 'solevup:notes-page-replaced'

/** 这一页的正文被外面整页换过了：开着它的编辑器丢掉手里的，重读一遍 */
export function announcePageReplaced(pageId: string): void {
  window.dispatchEvent(new CustomEvent(NOTES_PAGE_REPLACED_EVENT, { detail: pageId }))
}

/** 笔记外面的代码（比如 Fairy）新建了页面：页面树收到后重拉 */
export const NOTES_PAGES_CHANGED_EVENT = 'solevup:notes-pages-changed'

export function announcePagesChanged(): void {
  window.dispatchEvent(new CustomEvent(NOTES_PAGES_CHANGED_EVENT))
}

/** 语境页里点了某句转录前面的时间：页面收到后让播放器跳过去 */
export const NOTES_TRANSCRIPT_SEEK_EVENT = 'solevup:notes-transcript-seek'

/** 笔记里的索引数据（引用、批注、锚点句各版）刚变过：侧栏的锚点统计、想法卡片页收到后重拉 */
export const NOTES_INDEX_CHANGED_EVENT = 'solevup:notes-index-changed'

export function announceIndexChanged(): void {
  window.dispatchEvent(new CustomEvent(NOTES_INDEX_CHANGED_EVENT))
}

// ── 当前打开的锚点页里各条锚点句的信息（第几版、几处引用）──
//   锚点句块由编辑器自己挂载，和子页面链接一样读外部快照

interface SentenceSnapshot {
  readonly pageId: string
  readonly byBlock: ReadonlyMap<string, AnchorSentence>
}

let sentenceSnapshot: SentenceSnapshot = { pageId: '', byBlock: new Map() }
const sentenceListeners = new Set<() => void>()

export function publishAnchorSentences(pageId: string, sentences: readonly AnchorSentence[]): void {
  sentenceSnapshot = { pageId, byBlock: new Map(sentences.map((s) => [s.blockId, s])) }
  sentenceListeners.forEach((l) => l())
}

function subscribeSentences(listener: () => void): () => void {
  sentenceListeners.add(listener)
  return () => { sentenceListeners.delete(listener) }
}

export function useAnchorSentenceInfo(blockId: string): { pageId: string; info: AnchorSentence | undefined } {
  const snap = useSyncExternalStore(subscribeSentences, () => sentenceSnapshot)
  return { pageId: snap.pageId, info: snap.byBlock.get(blockId) }
}

// ── 从原文里去掉了一个锚点词的标记：这个锚点在这一页上已经没有别处了 ──
//   NotesView 接到以后去查别的页还有没有用它；哪儿都没有了，就问一句要不要把这个锚点也清掉。
export const NOTES_ANCHOR_UNUSED_EVENT = 'solevup:notes-anchor-unused'

/** quiet = 这是「改挂到别的锚点」带出来的：默认建出来、里面什么都没有的老锚点直接收掉，不用问 */
export function announceAnchorUnused(anchorId: string, pageId: string, quiet = false): void {
  window.dispatchEvent(new CustomEvent(NOTES_ANCHOR_UNUSED_EVENT, { detail: { anchorId, pageId, quiet } }))
}

// ── 取消关联之前的确认 ──
//   笔记里各处的「×」（取消一处引用、去掉一个「产生」的词、去掉一个别的说法……）都先弹全屏的确认框再动手。
//   弹窗只有一个，挂在 NotesView（用的是全站那个 ConfirmDialog）；各处通过 confirmUnlink 来问。
export interface UnlinkAsk {
  readonly title: string
  readonly question: string
  readonly confirmLabel?: string
}
let unlinkAsker: ((ask: UnlinkAsk) => Promise<boolean>) | null = null

/** NotesView 把它的确认框登记进来；返回取消登记 */
export function registerUnlinkAsker(asker: (ask: UnlinkAsk) => Promise<boolean>): () => void {
  unlinkAsker = asker
  return () => { if (unlinkAsker === asker) unlinkAsker = null }
}

/** 问一句「确定取消关联吗」。弹窗没挂上（不该发生）就当没同意，宁可不做也不误删 */
export function confirmUnlink(ask: UnlinkAsk): Promise<boolean> {
  return unlinkAsker ? unlinkAsker(ask) : Promise.resolve(false)
}
