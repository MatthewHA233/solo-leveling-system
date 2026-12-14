// ══════════════════════════════════════════════
// 手机上的笔记库和电脑上的笔记实时对齐（主人 2026-12-14：「实时同步到手机上，手机也存一份单独管理的数据库，类似昼夜表和 Fairy 聊天」）
//   手机里的笔记网页、Fairy 的笔记工具只读写手机上的库（notes-db.ts / notes-local-api.ts），在线离线一个样，
//   界面上不显示连没连上；这里在后台把两边对齐，不打扰界面，对完往网页推事件让它重读（notes-events.ts）。
//
//   推（手机上一写进库就推，攒 300 毫秒；连不上就等下次连上）：
//   1. 队列里的动作按先后推：新建页面（带上手机起的 id，电脑认了两边 id 一样；这个 id 电脑上已经有了 = 上次建成了、
//      回音没收到，直接用那一页；老版本的电脑不认就换成电脑给的，库里、正文里的旧 id 跟着换）、
//      挪、删进回收站、恢复、彻底删、清空回收站、附件上传（带上手机起的名字，电脑给了别的名字就换掉正文里的）、
//      原样补发（记练习、屏蔽一处提到、Fairy 记卡时挂的锚点句；地址和请求体里手机起的 id 发之前换掉）。
//      一条被电脑拒收：这一轮停在它这里（后面的可能要靠它），下次接着推；试三次还不行就作废，记一条「没推上去」。
//      手机上建了又彻底删掉、还没推上去的页，它的动作都不发。
//   2. 改过的页一页一页推，绝不拿手机上的旧副本整页盖电脑：
//      先拿电脑上这一页现在的样子（推之前再读一次，比 updated_at）——
//      · 电脑上还是手机上次对齐时那一版：直接推手机上的
//      · 电脑上已经变了：三方合并（notes-merge.ts），基线 = 上次对齐时那一版（存在库里），合好写进手机的库再推：
//        只有一边改了的块用改了的那边；两边改了不同的块都留；新加的块两边各自留，插在它原来前一块的后面；
//        同一块两边都改了 → 后改的赢：手机这边按这一块在手机上改的时刻，电脑那边按 GET 单页带的 block_times
//        （这一块在电脑上最后改内容的时刻；老版本的电脑不带、或索引没对上时按那一页的 updated_at），时间一样算电脑赢；
//        一边删了另一边改了也比时间。输的那一版不丢：放到页尾一个可以折起来的块里，标明「另一边的版本」、
//        是哪一边的、什么时候合的（锚点、批注这类记号去掉，免得多出引用）。标题、图标、别的说法这些按字段同样比，
//        输了的也写进那个块里。
//      · 推的时候带版本守卫（body 的 base_updated_at，请求头 If-Match 也带一份）：推的那一刻电脑上又变了，电脑回 409、不写，
//        这边重新拉、重新合、重新推，最多三遍。
//      · 推完再读一次电脑上的这一页，对齐到它；推的途中手机上又改了就留着手机上的，基线换成刚推上去的，接着排下一次推。
//      · 手机上新建、还没建到电脑上的页先不推正文，等第 1 步建好（基线 = 电脑上刚建出来的空页）再按上面推。
//      · 正文里有还没传上电脑的图：先不推，等图传上去、名字换好。
//      · 电脑上这一页已经彻底删了：手机上的改动推不上去，记一条「没推上去」（页面在手机上也跟着删）。
//      · 电脑拒收某一页（别的错）：跳过它推别的，下次再试。
//
//   拉（电脑推来 NotesChangedFromDesktop { pageIds } 时拉那几页，空数组 = 不知道哪几页、全量比一次；
//       在前台时每 15 秒比一次页面树的 updated_at；回到前台、每 5 分钟、手机上点同步时整轮）：
//   1. 页面树对一遍：手机上没有的整页拉；updated_at 变了的整页拉（手机上改过的那页走上面的合并再推）；
//      只是挪了位置、改了收藏的只换元信息；电脑上不在树里的：在回收站就跟着进回收站，彻底没了就删。
//      手机上新建、还没建到电脑上的不动。锚点页顺手拉它的锚点句（第几版、时间以电脑为准）。
//   2. 想法卡片拉一份（只拿来补时间和游离的锚点句，卡片本身从库里现算）；整轮时再拉一份电脑上屏蔽过的提到
//      （GET /api/notes/mention-mutes，以电脑为准，手机上还排着没发出去的那几个锚点留手机上的）。
//   3. 整轮时补语境页：电脑上转录过、还没生成语境页的视频，照电脑端 context-autofill.ts 当场生成（手机里的笔记网页
//      不再自己补，见 notes-mobile/shims/context-autofill.ts，只留这一边）。
//
//   事件：拉到新正文的页推 notes:page-replaced（网页先存掉开着那页攒着的、再重读，存的那一下按块合到新正文上）、
//   页面树变了推 notes:pages-changed、正文变了推 notes:index-changed；Fairy 和手机上的写入由 notes-db.ts 自己推。
//
//   电脑那一边（2026-12-14 起）：手机推上去的写入（带令牌）写成了，电脑端发 notes:remote-changed 给笔记界面，
//   开着那几页的编辑器把手里没存的按块合到新正文上再存、再显示（NotePageView.tsx applyLatest）；电脑端整页存正文
//   （编辑器、树状图、Fairy 建锚点这类读出来改完再存的）也带版本守卫，撞上了用同一份 notes-merge.ts 合并（page-sync.ts）。
//   所以电脑上开着同一页也不会拿旧正文盖掉手机推上去的。
//
//   同步冲突的记录（notes-conflicts.ts，两端逐字一致；手机上存在 notes-conflict-store.ts）：
//   合并真撞上了（同一块两边都改了、一边删一边改、字段两边都改了）记一条，推不上去作废了的（拒收三次、电脑上整页彻底删了）
//   连同手机上那一版整份记一条。每次推完把没推的记录 PUT 给电脑，整棵比的那几轮把电脑那张表整份拉回来合
//   （按 id，updatedAt 新的赢），所以一边处理了另一边跟着变。笔记里「同步冲突」那一页看、处理。
// ══════════════════════════════════════════════

import { AppState, DeviceEventEmitter } from 'react-native'
import type { NotePageMeta, ThoughtCard } from '../notes-api'
import { fetchContextFeed, isDesktopUnreachable, DesktopApiError } from '../desktop-api'
import { listLinkedDevices } from '../syncclient'
import { CONTEXT_UPDATED_EVENT } from '../ai/anchor-outbox'
import { fetchBiliTranscriptSentences } from '../bili-transcript'
import { transcriptToBlocks } from '../../components/notes/context-blocks'
import { blocksToText } from '../../components/notes/note-model'
import { applyPageOp, EMPTY_EXTRACT, type NoteOp, type PageOp } from '../../components/notes/block-ops'
import {
  assetAlias,
  assetGet,
  assetUnpin,
  isNotesMirrorAvailable,
  outboxFail,
  outboxList,
  outboxRemove,
  type OutboxEntry,
} from './notes-mirror'
import {
  addDropped,
  adoptDesktopMutes,
  adoptRemote,
  adoptRemoteTreeMeta,
  allMetas,
  clearDroppedNotes,
  commitPushed,
  createThoughtPage,
  dirtyIds,
  editPage,
  ensureNotesLoaded,
  getDirty,
  getMeta,
  getNotesSnapshot,
  isDiscarded,
  mapAsset,
  markCreatedOnDesktop,
  metaOf,
  nowStamp,
  onLocalWrite,
  readBase,
  readPage,
  removeRemotePurged,
  renamePage,
  resolveId,
  rewriteLocalIdsText,
  setDesktopThoughts,
  setLastSyncAt,
  setOutboxState,
  setSyncStatus,
  dropDirty,
  forgetLocalAsset,
  refsLocalAsset,
  useNotes,
  writeMerged,
  type MirrorMeta,
  type NotesSnapshot,
  type PendingThought,
} from './notes-db'
import { appendOtherSide, mergeBlocks, mergeMeta, newId, PHONE_SIDE_NAMES, sameContent, META_FIELDS, type MetaField, type MetaValues } from './notes-merge'
import { buildDroppedRecord, buildMergeRecord, tailIdsOf, type ConflictRecord } from './notes-conflicts'
import { conflictsPushed, onConflictsWrote, pendingConflicts, putConflicts, recordConflict } from './notes-conflict-store'
import { emitNotesEvent } from './notes-events'
import { base64ToBytes } from './notes-bytes'
import {
  isRemoteConflict,
  markDesktopOnline,
  remoteAnchorSentences,
  remoteCall,
  remoteConflicts,
  remoteContextPages,
  remoteCreatePage,
  remoteEmptyTrash,
  remoteEnsureContext,
  remoteGetPage,
  remoteListPages,
  remoteMentionMutes,
  remoteMove,
  remotePatchPage,
  remotePurge,
  remotePutConflicts,
  remoteRestore,
  remoteThoughts,
  remoteTrash,
  remoteTrashPage,
  remoteUploadAsset,
  type RemotePage,
} from './notes-remote'

export { clearDroppedNotes, ensureNotesLoaded, getNotesSnapshot, useNotes }
export type { MirrorMeta, NotesSnapshot, PendingThought }
export const NO_EXTRACT = EMPTY_EXTRACT

const PUSH_DELAY_MS = 300
const POLL_MS = 15_000
const FULL_MS = 5 * 60_000
const FETCH_CONCURRENCY = 4
/** 一条动作电脑拒收几次以后作废 */
const OP_MAX_ATTEMPTS = 3
/** 一页推的时候撞上电脑那边又变了，最多重来几遍 */
const PUSH_MAX_TRIES = 3
/** 电脑推来的「笔记变了」事件名（原生收到 POST /api/sync/notes-changed 后发） */
export const NOTES_CHANGED_FROM_DESKTOP = 'NotesChangedFromDesktop'

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

// ── 旧的原生笔记页、旧代码用的口子 ──

export async function getMirrorPage(id: string): Promise<{ meta: MirrorMeta; content: unknown[] } | null> {
  await ensureNotesLoaded()
  return readPage(id)
}

/** 旧的原生笔记页的改动：直接改手机上的库（之后照常推） */
export async function submitNoteOp(op: NoteOp): Promise<void> {
  await ensureNotesLoaded()
  if (op.kind === 'createThought') {
    await createThoughtPage(op.text)
    return
  }
  const page = await readPage(op.pageId)
  if (!page) throw new Error('手机上没有这一页')
  const r = applyPageOp(page.content, op)
  if (!r.applied) throw new Error('这一段已经变了，重新打开再改')
  await editPage(op.pageId, { content: r.content }, page.content)
}

// ── 排着做：一次只做一件，推在拉前面 ──

interface Wants {
  push: boolean
  pullAll: boolean
  pullIds: Set<string>
  full: boolean
}

const wants: Wants = { push: false, pullAll: false, pullIds: new Set(), full: false }
let runner: Promise<void> | null = null
let pushTimer: ReturnType<typeof setTimeout> | null = null
const fullWaiters: (() => void)[] = []

function kick(): Promise<void> {
  runner ??= (async () => {
    try {
      for (;;) {
        if (wants.full) {
          wants.full = false
          wants.push = false
          wants.pullAll = false
          wants.pullIds.clear()
          await fullRound()
          fullWaiters.splice(0).forEach((fn) => fn())
          continue
        }
        if (wants.push) {
          wants.push = false
          await guarded(pushAll)
          continue
        }
        if (wants.pullAll || wants.pullIds.size > 0) {
          const ids = wants.pullAll ? null : [...wants.pullIds]
          wants.pullAll = false
          wants.pullIds.clear()
          await guarded(() => pullRound(ids))
          continue
        }
        break
      }
    } finally {
      runner = null
    }
  })()
  return runner
}

/** 连不上就算了（下次再来），别的错记下来 */
async function guarded(fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
    setSyncStatus({ offline: false, error: null })
  } catch (e) {
    if (isDesktopUnreachable(e)) setSyncStatus({ offline: true, error: null })
    else {
      console.warn('[NotesSync]', e)
      setSyncStatus({ error: errorText(e) })
    }
  }
}

/** 手机上写了东西：攒一下马上推 */
export function requestPush(): void {
  if (pushTimer != null) return
  pushTimer = setTimeout(() => {
    pushTimer = null
    wants.push = true
    void kick()
  }, PUSH_DELAY_MS)
}

/** 拉几页（空 / 不给 = 全量比一次页面树） */
export function requestPull(ids?: readonly string[] | null): Promise<void> {
  if (!ids || ids.length === 0) wants.pullAll = true
  else for (const id of ids) wants.pullIds.add(id)
  return kick()
}

/** 整轮：推、拉、想法卡片、补语境页。调用方可以等它跑完 */
export function syncNotes(): Promise<void> {
  if (!isNotesMirrorAvailable()) return Promise.resolve()
  wants.full = true
  return new Promise((resolve) => {
    fullWaiters.push(resolve)
    void kick()
  })
}

async function hasLinkedDesktop(): Promise<boolean> {
  const links = await listLinkedDevices().catch(() => [])
  return links.length > 0
}

async function fullRound(): Promise<void> {
  await ensureNotesLoaded()
  if (!(await hasLinkedDesktop())) {
    markDesktopOnline(false)
    setSyncStatus({ offline: true, running: false, step: '', error: null })
    return
  }
  setSyncStatus({ running: true, step: '推送手机上的改动', done: 0, total: 0, error: null })
  try {
    await pushAll()
    await pullRound(null)
    setSyncStatus({ step: '拉想法卡片' })
    await refreshThoughts()
    await refreshMutes()
    await autofillContexts()
    await setLastSyncAt(Date.now())
    setSyncStatus({ running: false, step: '', offline: false, done: 0, total: 0 })
  } catch (e) {
    const offline = isDesktopUnreachable(e)
    if (!offline) console.warn('[NotesSync]', e)
    setSyncStatus({ running: false, step: '', offline, error: offline ? null : errorText(e), done: 0, total: 0 })
  }
}

// ── 推 ──

interface CreateOp { kind: 'create'; pageId: string; parentId: string | null; pageKind: string; title: string; icon: string | null; aliasOf: string | null }
interface PageIdOp { kind: 'trash' | 'restore' | 'purge'; pageId: string }
interface MoveOp { kind: 'move'; pageId: string; parentId: string | null; index: number }
interface EmptyOp { kind: 'emptyTrash' }
interface AssetOp { kind: 'asset'; name: string; pageId: string | null; originalName: string; mime: string }
interface ReplayOp { kind: 'replay'; method: string; path: string; body: string | null }
type QueuedOp = CreateOp | PageIdOp | MoveOp | EmptyOp | AssetOp | ReplayOp | NoteOp

export const assetKey = (name: string) => `/api/notes/assets/${name}`

let pushing = false

async function pushAll(): Promise<void> {
  if (pushing) return
  pushing = true
  try {
    await ensureNotesLoaded()
    await flushOutbox()
    for (const id of dirtyIds()) {
      const info = getDirty(id)
      if (!info || info.created) continue
      try {
        await pushPage(id)
      } catch (e) {
        // 连不上就整轮停下；电脑拒收这一页（别的错）先跳过，下次再推，别挡住别的页
        if (isDesktopUnreachable(e)) throw e
        console.warn('[NotesSync] 推这一页没成', id, e)
        setSyncStatus({ error: errorText(e) })
      }
    }
    await pushConflicts()
  } finally {
    pushing = false
  }
}

// ── 同步冲突的记录（notes-conflicts.ts、notes-conflict-store.ts）──

/** 手机上新记、处理过的记录推给电脑（老版本的电脑没有这个接口：留着，等电脑升级） */
async function pushConflicts(): Promise<void> {
  const out = await pendingConflicts()
  if (out.length === 0) return
  if (await remotePutConflicts(out)) await conflictsPushed(out)
}

/** 网页里在电脑上处理了一条（「恢复成我这版」交给电脑做）：先把电脑那张表拉回来 */
export async function pullConflictsNow(): Promise<void> {
  try {
    await pullConflicts()
  } catch (e) {
    if (!isDesktopUnreachable(e)) console.warn('[NotesSync] 拉同步冲突的记录没成', e)
  }
}

/** 电脑那张表整份拉回来合（电脑记的、手机原生层记了推上去的，都在里面） */
async function pullConflicts(): Promise<void> {
  const incoming = await remoteConflicts()
  if (incoming) await putConflicts(incoming, 'desktop')
}

/** 记一条「没推上去、作废了」（丢掉的那一版整份放进记录里） */
async function recordDropped(input: {
  readonly pageId: string | null
  readonly title: string
  readonly what: string
  readonly content: readonly unknown[]
  readonly base: readonly unknown[] | null
}): Promise<void> {
  await recordConflict(buildDroppedRecord({
    id: newId(), pageId: input.pageId, pageTitle: input.title, device: 'phone', sides: PHONE_SIDE_NAMES,
    when: nowStamp(), what: input.what, content: input.content, base: input.base,
  }))
}

async function flushOutbox(): Promise<void> {
  const entries = await outboxList<QueuedOp>()
  for (const entry of entries) {
    try {
      await pushOp(entry)
      await outboxRemove(entry.seq)
    } catch (e) {
      if (isDesktopUnreachable(e)) {
        await reportOutbox()
        throw e
      }
      if (entry.attempts + 1 >= OP_MAX_ATTEMPTS) {
        await outboxRemove(entry.seq)
        if (entry.op.kind === 'asset') await forgetLocalAsset(entry.op.name)
        const what = `${describeOp(entry.op)}（${errorText(e)}）`
        addDropped(what)
        await recordDroppedOp(entry.op, `电脑拒收了 ${OP_MAX_ATTEMPTS} 次，作废了：${what}`)
      } else {
        // 后面的动作可能要靠它（先建后挪、先建后删）：这一轮停在这里，下次从它接着推
        await outboxFail(entry.seq, errorText(e))
        break
      }
    }
  }
  await reportOutbox()
}

/** 作废的动作记一条：动作涉及的那一页在手机上现在的样子整份留着（新建的那一页电脑上没有，记录不指向页面） */
async function recordDroppedOp(op: QueuedOp, what: string): Promise<void> {
  const pageId = 'pageId' in op && typeof op.pageId === 'string' ? op.pageId : null
  const page = pageId ? await readPage(pageId).catch(() => null) : null
  await recordDropped({
    pageId: op.kind === 'create' ? null : pageId,
    title: page?.meta.title ?? ('title' in op && typeof op.title === 'string' ? op.title : ''),
    what,
    content: page?.content ?? [],
    base: null,
  })
}

async function reportOutbox(): Promise<void> {
  const left = await outboxList<QueuedOp>()
  const legacy: PendingThought[] = left.map((e) => e.op)
    .filter((op): op is Extract<NoteOp, { kind: 'createThought' }> => op.kind === 'createThought')
    .map((op) => ({ tempId: op.tempId, text: op.text, createdAt: op.createdAt }))
  setOutboxState(left.map((e) => e.op), legacy)
}

async function pushOp(entry: OutboxEntry<QueuedOp>): Promise<void> {
  const op = entry.op
  switch (op.kind) {
    case 'create': {
      if (isDiscarded(op.pageId)) return
      const id = resolveId(op.pageId)
      // 上次发出去没等到回音：先看看电脑上是不是已经有了，免得建两页
      let created = entry.attempts > 0 ? await remoteGetPage(id) : null
      if (!created) {
        let meta: NotePageMeta | null = null
        try {
          meta = await remoteCreatePage({
            id,
            parentId: op.parentId ? resolveId(op.parentId) : null,
            kind: op.pageKind,
            title: op.title,
            icon: op.icon,
            aliasOf: op.aliasOf ? resolveId(op.aliasOf) : null,
          })
        } catch (e) {
          // 认手机起的 id 的电脑：这个 id 已经被占用 = 上次其实建成了、回音没收到，读那一页
          if (!(e instanceof DesktopApiError)) throw e
          created = await remoteGetPage(id)
          if (!created) throw e
        }
        if (meta) {
          // 老版本的电脑不认手机起的 id：换成电脑给的
          if (meta.id !== id) await renamePage(id, meta.id)
          created = await remoteGetPage(meta.id)
        }
      }
      if (created) await markCreatedOnDesktop(created.id, created)
      return
    }
    case 'trash':
    case 'restore':
    case 'purge': {
      if (isDiscarded(op.pageId) || getDirty(op.pageId)?.created) return
      const id = resolveId(op.pageId)
      if (op.kind === 'trash') await remoteTrashPage(id)
      else if (op.kind === 'restore') await remoteRestore(id)
      else await ignoreMissing(() => remotePurge(id))
      emitNotesEvent('notes:pages-changed')
      return
    }
    case 'move': {
      if (isDiscarded(op.pageId) || getDirty(op.pageId)?.created) return
      await remoteMove(resolveId(op.pageId), op.parentId ? resolveId(op.parentId) : null, op.index)
      return
    }
    case 'emptyTrash':
      await remoteEmptyTrash()
      return
    case 'asset': {
      const cached = await assetGet(assetKey(op.name))
      if (!cached) throw new DesktopApiError('手机上这张图的文件找不到了')
      const pageId = op.pageId ? resolveId(op.pageId) : null
      const r = await remoteUploadAsset(base64ToBytes(cached.data), op.mime || cached.mime, op.originalName, pageId, op.name)
      if (r.name !== op.name) await assetAlias(assetKey(op.name), assetKey(r.name))
      await assetUnpin(assetKey(op.name))
      await mapAsset(op.name, r.name)
      return
    }
    case 'replay': {
      // 手机上新建的页排着时还是手机起的 id：发之前换成电脑上的
      const path = rewriteLocalIdsText(op.path)
      const body = op.body != null && op.body.trim() ? rewriteLocalIdsText(op.body) : null
      await remoteCall<unknown>(op.method, path, body != null ? { json: JSON.parse(body) as unknown } : {})
      return
    }
    case 'createThought':
      // 旧版本排着的
      await remoteCall<unknown>('POST', '/api/notes/thoughts', { json: { text: op.text } })
      return
    default:
      await pushLegacyPageOp(op)
  }
}

async function ignoreMissing(fn: () => Promise<void>): Promise<void> {
  try {
    await fn()
  } catch (e) {
    if (e instanceof DesktopApiError && /不存在/.test(e.message)) return
    throw e
  }
}

/** 旧版本排着的页面改动：拿电脑上最新的正文，按块落上去再存 */
async function pushLegacyPageOp(op: PageOp): Promise<void> {
  const latest = await remoteGetPage(op.pageId)
  if (!latest) throw new DesktopApiError('电脑上这一页不存在了')
  const r = applyPageOp(latest.content, op)
  if (!r.applied) throw new DesktopApiError('这一块在电脑上已经变了')
  await remotePatchPage(op.pageId, { content: r.content, content_text: blocksToText(r.content) }, latest.updatedAt)
}

function describeOp(op: QueuedOp): string {
  const title = (id: string) => `「${getMeta(id)?.title || '无标题'}」`
  switch (op.kind) {
    case 'create': return `新建的一页${op.title ? `「${op.title}」` : ''}`
    case 'trash': return `${title(op.pageId)}移进回收站`
    case 'restore': return `${title(op.pageId)}从回收站恢复`
    case 'purge': return `${title(op.pageId)}彻底删除`
    case 'move': return `${title(op.pageId)}换位置`
    case 'emptyTrash': return '清空回收站'
    case 'asset': return `一张图「${op.originalName}」`
    case 'replay': return '一条记录'
    case 'editText': return `${title(op.pageId)}里改的一段字`
    case 'setChecked': return `${title(op.pageId)}里勾的一项`
    case 'appendBlock': return `${title(op.pageId)}末尾接的一段`
    case 'createThought': return `一张想法卡片「${op.text.slice(0, 12)}」`
  }
}

/** 正文、元信息里要推给电脑的那几个字段 → PATCH 的 body */
function patchBodyOf(fields: Partial<Record<MetaField, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [f, v] of Object.entries(fields) as [MetaField, unknown][]) {
    switch (f) {
      case 'title': out.title = v ?? ''; break
      case 'icon': out.icon = v ?? ''; break
      case 'cover': out.cover = v ?? ''; break
      case 'favorite': out.favorite = v === true; break
      case 'fullWidth': out.full_width = v === true; break
      case 'contextPageId': out.context_page_id = v ?? ''; break
      case 'authoredAt': out.authored = v != null; break
      case 'summary': out.summary = v ?? ''; break
      case 'aliases': out.aliases = Array.isArray(v) ? v : []; break
    }
  }
  return out
}

function metaValues(m: Partial<MirrorMeta> | null | undefined): MetaValues {
  const out: Record<string, unknown> = {}
  if (m) for (const f of META_FIELDS) out[f] = (m as Record<string, unknown>)[f]
  return out
}

/**
 * 把手机上改过的一页推给电脑（规则见文件头「推」第 2 条）。
 * 返回 true = 推完了（或者没什么可推），false = 电脑上这一页没了、改动作废。
 */
export async function pushPage(id: string): Promise<boolean> {
  for (let attempt = 0; attempt < PUSH_MAX_TRIES; attempt += 1) {
    const info = getDirty(id)
    if (!info || info.created) return true
    const rev = info.rev
    const [local, base] = [await readPage(id), await readBase(id)]
    if (!local) return true
    // 正文里有还没传上电脑的图：等图传上去、名字换好再推
    if (refsLocalAsset(local.content)) return true
    const remote = await remoteGetPage(id)
    if (!remote) {
      await dropDirty(id)
      const what = `「${local.meta.title || '无标题'}」的改动没推上去：电脑上这一页已经删掉了`
      addDropped(what)
      await recordDropped({ pageId: null, title: local.meta.title, what, content: local.content, base: base?.content ?? null })
      return false
    }
    let content = local.content
    let metaPatch: Partial<Record<MetaField, unknown>>
    if (remote.updatedAt === info.baseUpdatedAt && base) {
      metaPatch = mergeMeta(metaValues(base.meta), metaValues(local.meta), metaValues(remote), () => '9999', '').patch
    } else {
      const merged = mergeWithRemote(local, base, remote, info)
      const written = await writeMerged(id, rev, merged, remote)
      if (!written.written) continue
      await recordConflict(merged.record)
      if (written.contentChanged) {
        emitNotesEvent('notes:page-replaced', { pageId: id })
        emitNotesEvent('notes:index-changed')
      }
      content = merged.content
      metaPatch = merged.metaPatch
    }
    const contentChanged = !sameContent(content, remote.content)
    if (!contentChanged && Object.keys(metaPatch).length === 0) {
      const done = await commitPushed(id, rev, remote)
      if (done.contentChanged) emitNotesEvent('notes:page-replaced', { pageId: id })
      return true
    }
    const body = patchBodyOf(metaPatch)
    if (contentChanged) {
      body.content = content
      body.content_text = blocksToText(content)
    }
    try {
      await remotePatchPage(id, body, remote.updatedAt)
    } catch (e) {
      if (isRemoteConflict(e)) continue
      throw e
    }
    const fresh = await remoteGetPage(id)
    if (!fresh) return true
    const done = await commitPushed(id, rev, fresh)
    if (done.contentChanged) emitNotesEvent('notes:page-replaced', { pageId: id })
    emitNotesEvent('notes:index-changed')
    return true
  }
  return true
}

/** 手机上改过、电脑上也变了的一页：三方合并（规则见文件头） */
export function mergeWithRemote(
  local: { meta: MirrorMeta; content: unknown[] },
  base: { meta: MirrorMeta; content: unknown[] } | null,
  remote: RemotePage,
  info: { blockTimes: Readonly<Record<string, string>>; metaTimes: Readonly<Partial<Record<MetaField, string>>>; editedAt: string },
): { meta: MirrorMeta; content: unknown[]; metaPatch: Partial<Record<MetaField, unknown>>; record: ConflictRecord | null } {
  const baseContent = base?.content ?? []
  const remoteTime = (blockId: string) => remote.blockTimes?.[blockId] ?? remote.updatedAt
  const r = mergeBlocks(baseContent, local.content, remote.content, {
    local: (blockId) => info.blockTimes[blockId] ?? '',
    remote: remoteTime,
    localPage: info.editedAt,
    remotePage: remote.updatedAt,
  })
  const mm = mergeMeta(metaValues(base?.meta ?? local.meta), metaValues(local.meta), metaValues(remote), (f) => info.metaTimes[f] ?? '', remote.updatedAt)
  const when = nowStamp()
  const content = appendOtherSide(r.content, r.lost, { local: mm.lostLocal, remote: mm.lostRemote }, when)
  const remoteMeta = metaOf(remote)
  const meta: MirrorMeta = { ...remoteMeta, ...(mm.patch as Partial<MirrorMeta>), updatedAt: local.meta.updatedAt > remote.updatedAt ? local.meta.updatedAt : remote.updatedAt }
  // 真撞上了的那几处记一条同步冲突（同一块两边都改了、一边删一边改、字段两边都改了）
  const record = buildMergeRecord({
    id: newId(), pageId: local.meta.id, pageTitle: (mm.patch.title as string | undefined) ?? remote.title ?? local.meta.title,
    device: 'phone', sides: PHONE_SIDE_NAMES, when, blocks: r, meta: mm, tailIds: tailIdsOf(r.content, content),
  })
  return { meta, content, metaPatch: mm.patch, record }
}

// ── 拉 ──

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next
      next += 1
      if (i >= items.length) return
      out[i] = await fn(items[i])
    }
  }))
  return out
}

/** ids = null：整棵页面树比一遍；给了 ids：只拉那几页（加上整棵树的元信息） */
async function pullRound(ids: readonly string[] | null): Promise<void> {
  await ensureNotesLoaded()
  // 先把手机上排着的推掉：不然电脑上的旧状态会把刚做的（比如刚删进回收站的）盖回去
  await pushAll()
  const remote = await remoteListPages()
  const remoteById = new Map(remote.map((m) => [m.id, m]))
  let treeChanged = false
  let contentChanged = false
  const toFetch: NotePageMeta[] = []
  const toPush: string[] = []
  const wanted = ids ? new Set(ids.map(resolveId)) : null

  for (const r of remote) {
    const l = getMeta(r.id)
    const d = getDirty(r.id)
    if (!l) {
      toFetch.push(r)
      continue
    }
    if (d) {
      if (!d.created && r.updatedAt !== d.baseUpdatedAt) toPush.push(r.id)
      if (await adoptRemoteTreeMeta({ ...r, deletedAt: l.deletedAt == null ? r.deletedAt : l.deletedAt })) treeChanged = true
      continue
    }
    // 电脑点名的页整页拉（别的说法、梗概这些改了不动 updated_at）
    if (l.updatedAt !== r.updatedAt || l.deletedAt != null || (wanted?.has(r.id) ?? false)) {
      toFetch.push(r)
      continue
    }
    if (await adoptRemoteTreeMeta(r)) treeChanged = true
  }

  // 电脑上不在树里的：回收站里的跟着进回收站，彻底没了的删掉。手机上新建还没推上去的不动
  const missing = allMetas().filter((m) => !remoteById.has(m.id) && !getDirty(m.id)?.created && m.deletedAt == null)
  if (missing.length > 0) {
    const trashTop = await remoteTrash()
    const trashed = new Map(trashTop.map((m) => [m.id, m]))
    const gone: string[] = []
    for (const m of missing) {
      const top = trashed.get(m.id) ?? ancestorIn(m, trashed)
      if (top) {
        if (await adoptRemoteTreeMeta({ ...m, deletedAt: top.deletedAt })) treeChanged = true
        continue
      }
      const page = await remoteGetPage(m.id)
      if (page && page.deletedAt != null) {
        if (await adoptRemoteTreeMeta({ ...m, ...metaOf(page) })) treeChanged = true
      } else if (!page) {
        gone.push(m.id)
      }
    }
    if (gone.length > 0) {
      // 手机上改过、还没推上去的，电脑上整页彻底删了：改动作废，整份记一条，能恢复成一页
      for (const pid of gone) {
        if (!getDirty(pid)) continue
        const [lp, lb] = [await readPage(pid), await readBase(pid)]
        if (!lp) continue
        const what = `「${lp.meta.title || '无标题'}」的改动没推上去：电脑上这一页已经彻底删掉了`
        addDropped(what)
        await recordDropped({ pageId: null, title: lp.meta.title, what, content: lp.content, base: lb?.content ?? null })
      }
      await removeRemotePurged(gone)
      treeChanged = true
      contentChanged = true
    }
  }

  setSyncStatus({ step: '拉页面', done: 0, total: toFetch.length })
  let done = 0
  await mapLimit(toFetch, FETCH_CONCURRENCY, async (m) => {
    const page = await remoteGetPage(m.id)
    done += 1
    if (!page) return
    const sentences = page.kind === 'anchor' ? await remoteAnchorSentences(page.id).catch(() => undefined) : undefined
    const r = await adoptRemote(page, sentences)
    if (r.skipped) {
      toPush.push(page.id)
      return
    }
    if (r.tree) treeChanged = true
    if (r.content) {
      contentChanged = true
      emitNotesEvent('notes:page-replaced', { pageId: page.id })
    }
    if (done % 10 === 0) setSyncStatus({ done, total: toFetch.length })
  })

  for (const id of toPush) await pushPage(id)
  // 整棵比的那几轮（前台每 15 秒一次）顺手拉同步冲突的记录：电脑上处理了的，手机这边跟着变
  if (!ids) await pullConflicts()
  if (treeChanged || toFetch.length > 0) emitNotesEvent('notes:pages-changed')
  if (contentChanged) {
    emitNotesEvent('notes:index-changed')
    scheduleThoughtsRefresh()
  }
}

function ancestorIn(m: MirrorMeta, trashed: ReadonlyMap<string, NotePageMeta>): NotePageMeta | null {
  let cur = m.parentId
  for (let i = 0; cur && i < 64; i += 1) {
    const hit = trashed.get(cur)
    if (hit) return hit
    cur = getMeta(cur)?.parentId ?? null
  }
  return null
}

let thoughtsTimer: ReturnType<typeof setTimeout> | null = null

function scheduleThoughtsRefresh(): void {
  if (thoughtsTimer != null) return
  thoughtsTimer = setTimeout(() => {
    thoughtsTimer = null
    void guarded(refreshThoughts).then(() => emitNotesEvent('notes:index-changed'))
  }, 2_000)
}

async function refreshThoughts(): Promise<void> {
  const cards: ThoughtCard[] = await remoteThoughts()
  await setDesktopThoughts(cards)
}

/** 电脑上屏蔽过的提到对过来（老版本的电脑没有这个接口，跳过） */
async function refreshMutes(): Promise<void> {
  const rows = await remoteMentionMutes()
  if (rows && (await adoptDesktopMutes(rows))) emitNotesEvent('notes:index-changed')
}

// ── 补语境页（照电脑端 context-autofill.ts） ──

/** 读不到转录的视频这次运行里不再试 */
const autofillSkipped = new Set<string>()

async function autofillContexts(): Promise<void> {
  let feed
  try {
    feed = await fetchContextFeed()
  } catch (e) {
    if (isDesktopUnreachable(e)) throw e
    return
  }
  const made = await remoteContextPages()
  const have = new Set(made.map((p) => `${p.sourceKind}:${p.sourceId}`))
  const todo = feed.filter((v) => {
    if (v.kind !== 'bili_transcript' || !v.ref_path) return false
    const sourceId = v.bvid ?? v.id
    return !have.has(`bili:${sourceId}`) && !autofillSkipped.has(sourceId)
  })
  if (todo.length === 0) return
  setSyncStatus({ step: '补语境页', done: 0, total: todo.length })
  let changed = false
  for (let i = 0; i < todo.length; i += 1) {
    const v = todo[i]
    const sourceId = v.bvid ?? v.id
    try {
      const sentences = await fetchBiliTranscriptSentences(v.ref_path as string)
      if (!sentences) {
        autofillSkipped.add(sourceId)
      } else {
        const { blocks, text } = transcriptToBlocks(sentences)
        const meta = await remoteEnsureContext({ sourceKind: 'bili', sourceId, title: v.title ?? sourceId, icon: '🎬', content: blocks, contentText: text })
        if (v.cover_url) {
          const cover = `http://localhost:39733/api/bilibili/cover?url=${encodeURIComponent(v.cover_url)}`
          const page = await remoteGetPage(meta.id)
          if (page) await remotePatchPage(meta.id, { cover }, page.updatedAt)
        }
        const page = await remoteGetPage(meta.id)
        if (page) {
          await adoptRemote(page)
          changed = true
        }
      }
    } catch (e) {
      if (isDesktopUnreachable(e)) throw e
      autofillSkipped.add(sourceId)
    }
    setSyncStatus({ done: i + 1, total: todo.length })
  }
  if (changed) {
    emitNotesEvent('notes:pages-changed')
    emitNotesEvent('notes:index-changed')
  }
}

// ── 电脑上才有的写（notes-server.ts 转过去以后）：拉回来 ──

/** 立刻把电脑上这几页拉进手机的库（只在电脑上做的写成功了、网页马上要读它，比如刚建好的语境页） */
export async function pullPagesNow(ids: readonly string[]): Promise<void> {
  await ensureNotesLoaded()
  let tree = false
  let content = false
  for (const id of ids) {
    const page = await remoteGetPage(id)
    if (!page) continue
    const sentences = page.kind === 'anchor' ? await remoteAnchorSentences(page.id).catch(() => undefined) : undefined
    const r = await adoptRemote(page, sentences)
    if (r.skipped) {
      void requestPull([id])
      continue
    }
    if (r.tree) tree = true
    if (r.content) {
      content = true
      emitNotesEvent('notes:page-replaced', { pageId: page.id })
    }
  }
  if (tree) emitNotesEvent('notes:pages-changed')
  if (content) emitNotesEvent('notes:index-changed')
}

/** 某个只在电脑上做的写成功了：把受影响的页拉回来（不知道哪几页就整棵比一次） */
export function afterDesktopWrite(pageIds?: readonly string[]): void {
  void requestPull(pageIds && pageIds.length ? pageIds : null)
  scheduleThoughtsRefresh()
}

// ── 自动跑 ──

let autoStarted = false

/** 应用启动时调一次 */
export function startNotesAutoSync(): void {
  if (autoStarted || !isNotesMirrorAvailable()) return
  autoStarted = true
  void ensureNotesLoaded().then(() => {
    // 上次没推完的接着推
    if (getNotesSnapshot().pendingOps > 0) requestPush()
  })
  onLocalWrite(requestPush)
  onConflictsWrote(requestPush)
  setTimeout(() => { void syncNotes() }, 3_000)
  AppState.addEventListener('change', (state) => {
    if (state === 'active') void syncNotes()
  })
  // 电脑上的笔记变了（原生收到电脑推来的 POST /api/sync/notes-changed）：拉那几页，空数组 = 全量比一次
  DeviceEventEmitter.addListener(NOTES_CHANGED_FROM_DESKTOP, (e: { pageIds?: unknown } | null) => {
    const ids = Array.isArray(e?.pageIds) ? e.pageIds.filter((x): x is string => typeof x === 'string') : []
    void requestPull(ids)
    scheduleThoughtsRefresh()
  })
  // 想法卡片在电脑上变了（Fairy 记卡改卡、后台沉淀推上去了）
  DeviceEventEmitter.addListener(CONTEXT_UPDATED_EVENT, () => {
    void requestPull(null)
    scheduleThoughtsRefresh()
  })
  setInterval(() => {
    if (AppState.currentState === 'active') void requestPull(null)
  }, POLL_MS)
  setInterval(() => {
    if (AppState.currentState === 'active') void syncNotes()
  }, FULL_MS)
}
