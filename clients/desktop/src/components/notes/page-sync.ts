// ══════════════════════════════════════════════
// 电脑上整页存正文：带版本守卫，撞上别处的改动就三方合并再存（手机也能改同一页以后，2026-12-14）
//   · 编辑器（NotePageView）和各处「读出一页 → 改一块 → 整页存回去」的地方（树状图上写一句、引到某一句、
//     Fairy 建锚点、去掉批注、改原文里的字、截图进语境页……）存的时候都带 base_updated_at = 改之前读到的那一版。
//     库里在那之后又变了（手机推上来的、别处刚存的），后端回 409 和库里现在的整页，这里三方合并：
//     基线 = 改之前读到的那一版，local = 这边要存的，remote = 库里现在的（notes-merge.ts，和手机那份逐字一致），
//     合好再带着新的版本存，最多三遍；三遍都撞上就报错，编辑器那边把合好的留在屏幕上，下次接着存。
//   · 合并比时间：这边没有每一块的修改时刻，整页用一个（这次改动的时刻）；库里那边按块（GET 单页带的 blockTimes），
//     没有就用整页的 updatedAt。时间一样算这边（电脑）赢。输掉的那一版不丢，放到页尾「另一边的版本」里。
//   · 存成了就叫开着这一页的编辑器重读（它手里没存的改动会按块合到新正文上，见 NotePageView）。
//   · 合并真撞上了（同一块两边都改了、一边删了一边改了、标题两边都改了）记一条同步冲突（notes-conflicts.ts），
//     「同步冲突」那一页里能看两边各是什么、换成另一版。手机里的笔记网页也跑这一份，那边叫法换成手机的。
// ══════════════════════════════════════════════

import { fetchNotePage, isNoteConflict, saveSyncConflicts, updateNotePage, type NotePage, type NotePagePatch } from '../../lib/notes-api'
import { blocksToText } from './note-model'
import { announceConflictsChanged, announcePageReplaced, flushOpenPage } from './notes-store'
import {
  appendOtherSide, DESKTOP_SIDE_NAMES, mergeBlocks, mergeMeta, newId, sameContent,
  type MetaField, type MetaValues, type SideNames,
} from './notes-merge'
import { buildMergeRecord, tailIdsOf, type ConflictRecord } from './notes-conflicts'
import { TOUCH_NOTES } from './touch-notes'

/** 这一份跑在哪一端：电脑上，或者手机里的笔记网页（那边的「另一端」是手机上的库） */
const HERE: { readonly device: 'phone' | 'desktop'; readonly names: SideNames } = TOUCH_NOTES
  ? { device: 'phone', names: { local: '这台手机上正在编辑的', remote: '另一端' } }
  : { device: 'desktop', names: DESKTOP_SIDE_NAMES }

/** 记一条同步冲突（不等它，记不上只留日志：不能因为它耽误存正文） */
export function reportConflict(rec: ConflictRecord | null): void {
  if (!rec) return
  saveSyncConflicts([rec])
    .then(() => announceConflictsChanged())
    .catch((e: unknown) => console.warn('[Notes] 同步冲突没记上', e))
}

/** 撞上别处的改动最多重来几遍 */
export const SAVE_MAX_TRIES = 3

/** 这边的改动是照哪一版改的 */
export interface PageBase {
  readonly content: readonly unknown[]
  /** null = 不知道（旧后端、手机上的本地服务不回版本），这时存的时候不带守卫 */
  readonly updatedAt: string | null
  readonly title?: string
}

export function localStamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

export const baseOf = (page: NotePage): PageBase => ({ content: page.content, updatedAt: page.updatedAt, title: page.title })

/** 把正文抹成编辑器读进来的样子（补默认属性这类）；不给就原样比 */
export type BlockNormalizer = (blocks: readonly unknown[]) => readonly unknown[]

/** 合并时用到的库里那一版：正文、版本、标题、每一块的时刻 */
export interface TheirPage {
  readonly content: readonly unknown[]
  readonly updatedAt: string
  readonly title: string
  readonly blockTimes?: Readonly<Record<string, string>> | null
}

export interface MergedPage {
  readonly content: unknown[]
  /** 合并时 local 的标题赢了、要存出去的（没有 = 不用存标题） */
  readonly title?: string
  /** 合出来的和 local 不一样（编辑器要换成它） */
  readonly changed: boolean
  /** 真撞上了的那几处（给了 pageId 才有；见 notes-conflicts.ts） */
  readonly record: ConflictRecord | null
}

/**
 * 三方合并：base = 改之前读到的那一版，mine = 这边要存的，theirs = 库里现在的。
 * localAt = 这边改动的时刻（整页一个）。title：这边的标题（编辑器里没存的），不给 = 这边没改标题。
 */
export function mergeIntoLatest(opts: {
  readonly base: PageBase
  readonly mine: readonly unknown[]
  readonly theirs: TheirPage
  readonly localAt: string
  readonly title?: string
  readonly normalize?: BlockNormalizer
  /** 给了就把撞上的那几处记成一条同步冲突（record），调用方存成了再 reportConflict */
  readonly pageId?: string
}): MergedPage {
  const { base, theirs, localAt } = opts
  const norm = opts.normalize ?? ((b: readonly unknown[]) => b)
  const baseContent = norm(base.content)
  const theirsContent = norm(theirs.content)
  const r = mergeBlocks(baseContent, opts.mine, theirsContent, {
    local: () => localAt,
    remote: (blockId) => theirs.blockTimes?.[blockId] ?? theirs.updatedAt,
    localPage: localAt,
    remotePage: theirs.updatedAt,
    tie: 'local',
  })
  let lostLocal: { [K in MetaField]?: unknown } = {}
  let lostRemote: { [K in MetaField]?: unknown } = {}
  let title: string | undefined
  let metaSpots: ReturnType<typeof mergeMeta> | null = null
  if (opts.title !== undefined) {
    const values = (t: string | undefined): MetaValues => ({ title: t ?? '' })
    const mm = mergeMeta(values(base.title ?? theirs.title), values(opts.title), values(theirs.title), () => localAt, theirs.updatedAt, 'local')
    lostLocal = mm.lostLocal
    lostRemote = mm.lostRemote
    metaSpots = mm
    if (typeof mm.patch.title === 'string') title = mm.patch.title
  }
  const when = localStamp()
  const content = appendOtherSide(r.content, r.lost, { local: lostLocal, remote: lostRemote }, when, HERE.names)
  const record = opts.pageId
    ? buildMergeRecord({
      id: newId(), pageId: opts.pageId, pageTitle: opts.title ?? theirs.title, device: HERE.device, sides: HERE.names, when,
      blocks: r, meta: metaSpots, tailIds: tailIdsOf(r.content, content),
    })
    : null
  return { content, title, changed: !sameContent(content, opts.mine), record }
}

export interface GuardedSave {
  /** 最后存进库的正文（撞上过就是合并后的） */
  readonly content: readonly unknown[]
  /** 存完以后这一页的版本；后端没给是 null */
  readonly updatedAt: string | null
  /** 最后一次撞上时库里的那一版（没撞上是 null）：编辑器拿它换基线里的标题这类 */
  readonly latest: NotePage | null
  /** 合并过（存进库的和调用方给的正文不一样） */
  readonly merged: boolean
  /** 合并时标题输给了库里的（编辑器要换成这个）；没输是 undefined */
  readonly titleLost?: string
}

/**
 * 带版本守卫整页存：content 是照 base 那一版改出来的。撞上了按上面的规则合并再存，最多 SAVE_MAX_TRIES 遍。
 * extra = 跟着一起存的别的字段（标题、别的说法……）；extra.title 也参与合并。
 * 三遍都撞上抛错（错误上挂着最后合好的正文 mergedContent 和那时库里的版本 latest，调用方可以留着下次再存）。
 */
export async function saveGuarded(
  pageId: string,
  base: PageBase,
  content: readonly unknown[] | null,
  extra: NotePagePatch = {},
  opts: { readonly localAt?: string; readonly normalize?: BlockNormalizer; readonly keepalive?: boolean } = {},
): Promise<GuardedSave> {
  const localAt = opts.localAt ?? localStamp()
  let curBase = base
  let mine = content
  let patch: NotePagePatch = extra
  let latest: NotePage | null = null
  let merged = false
  let titleLost: string | undefined
  // 撞上过的那几次记下的冲突：存成了才记（没存上的，下次合的时候还会撞上）
  const records: ConflictRecord[] = []
  for (let attempt = 0; attempt < SAVE_MAX_TRIES; attempt += 1) {
    const body: NotePagePatch = mine ? { ...patch, content: mine, contentText: blocksToText(mine as Parameters<typeof blocksToText>[0]) } : patch
    // 只存别的说法、梗概这类字段的不用守卫（不会盖掉正文）
    const guarded = mine != null || patch.title !== undefined
    try {
      const r = await updateNotePage(pageId, body, { baseUpdatedAt: guarded ? curBase.updatedAt : null, keepalive: opts.keepalive })
      records.forEach(reportConflict)
      return { content: mine ?? curBase.content, updatedAt: r.updatedAt, latest, merged, titleLost }
    } catch (e) {
      if (!isNoteConflict(e)) throw e
      const theirs = e.page ?? await fetchNotePage(pageId)
      latest = theirs
      if (mine) {
        const m = mergeIntoLatest({ base: curBase, mine, theirs, localAt, title: patch.title, normalize: opts.normalize, pageId })
        if (m.record) records.push(m.record)
        if (m.changed) merged = true
        mine = m.content
        if (patch.title !== undefined && m.title === undefined) {
          // 标题输给了库里的：不再存标题，输的那一个已经写进页尾
          titleLost = theirs.title
          patch = { ...patch, title: undefined }
        }
      }
      // 只存标题（没带正文）撞上了：这边刚改的赢，换上新版本再存
      curBase = baseOf(theirs)
    }
  }
  const err = new Error('这一页一直在被别处改，没存上：合好的留着，等一下再存') as Error & {
    mergedContent?: readonly unknown[]
    latest?: NotePage | null
  }
  err.mergedContent = mine ?? undefined
  err.latest = latest
  throw err
}

/**
 * 「读出一页 → 改 → 整页存回去」：先让开着它的编辑器把没存的存掉，读出最新的，edit 返回改好的正文（null = 不用存），
 * 带守卫存回去（撞上就合并，见 saveGuarded），存成了叫开着它的编辑器重读。返回 edit 的结果和存进去的正文。
 */
export async function rewritePage<T>(
  pageId: string,
  edit: (page: NotePage) => { readonly content: readonly unknown[] | null; readonly extra?: NotePagePatch; readonly result: T },
  opts: { readonly flush?: boolean } = {},
): Promise<{ result: T; saved: GuardedSave | null }> {
  if (opts.flush !== false) await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  const change = edit(page)
  const extra = change.extra ?? {}
  if (!change.content && Object.keys(extra).length === 0) return { result: change.result, saved: null }
  const saved = await saveGuarded(pageId, baseOf(page), change.content, extra)
  announcePageReplaced(pageId)
  return { result: change.result, saved }
}

/** 已经读好一页、改好了正文：带守卫存回去，存成了叫开着它的编辑器重读 */
export async function saveEdited(pageId: string, page: PageBase, content: readonly unknown[] | null, extra: NotePagePatch = {}): Promise<GuardedSave> {
  const saved = await saveGuarded(pageId, page, content, extra)
  announcePageReplaced(pageId)
  return saved
}
