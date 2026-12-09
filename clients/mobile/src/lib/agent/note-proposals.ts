// ══════════════════════════════════════════════
// Fairy 提议往笔记里记一条：聊天面板里摆一道选择题，主人自己定（desktop src/lib/agent/note-proposals.ts 的手机端）。
//   三个去向：认下 Fairy 拟的那句 / 不记 / 自己写一句（以主人写的为准）。
//   写进笔记是主人点了以后由这里做的，不经模型：记成单独的想法卡片，或者某个锚点底下的一句锚点句。
//   结果用后台通知告诉 Fairy（message-queue 的 enqueueTaskNotice），它不用等着。
//   选择题只在界面上，不存库：应用重开就没了。界面在 components/fairy/NoteProposalCards.tsx。
//
// 和 desktop 的不同：
//   · 不带协议：桌面端的锚点句可以带一份协议，认下后顺手关联成协议的来路；手机端的 ProposeNote
//     没有 protocol 参数，这里不做关联（手机端的 SaveProtocol 让 Fairy 认下以后再用 FindAnchorSentences 找到句子关联）。
//   · 笔记在电脑上，经局域网写；写完让手机上的镜像拉一轮。连不上电脑（请求还没发出去）时：
//     想法卡片、挂到手机镜像里已有锚点底下的句子，先记在手机上排队，连上后推过去；锚点手机上还没有的记不了，报错，选择题留着。
// ══════════════════════════════════════════════

import { isDesktopUnreachable } from '../desktop-api'
import { createNotePage, createThought, fetchNotePage, fetchNotePages, updateNotePage } from '../notes-api'
import { ensureNotesLoaded, getNotesSnapshot, submitNoteOp, syncNotes } from '../notes/notes-sync'
import { anchorSentenceBlock, inlinePlainText } from '../../components/notes/block-ops'
import { blocksToText } from '../../components/notes/note-model'
import { enqueueTaskNotice } from './message-queue'

export type ProposalKind = 'thought' | 'sentence'
export type SentenceCategory = 'motive' | 'view' | 'practice'

export const CATEGORY_LABEL: Readonly<Record<SentenceCategory, string>> = {
  motive: '动机',
  view: '观点',
  practice: '实践',
}

export interface NoteProposal {
  readonly id: string
  readonly kind: ProposalKind
  /** Fairy 拟的那句 */
  readonly text: string
  /** 锚点句才有：哪一类、挂在哪个锚点（词）底下 */
  readonly category?: SentenceCategory
  readonly anchor?: string
}

/** 同时摆着的选择题上限：再多主人看不过来 */
export const MAX_PENDING = 6
const TEXT_MAX_CHARS = 300
const ANCHOR_MAX_CHARS = 30

let pending: readonly NoteProposal[] = []
let seq = 0
const listeners = new Set<() => void>()

function commit(next: readonly NoteProposal[]): void {
  pending = next
  for (const fn of [...listeners]) fn()
}

export function subscribeProposals(fn: () => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function pendingProposals(): readonly NoteProposal[] {
  return pending
}

/** 摆一道选择题。满了、或者同一句已经摆着，返回说明文字（给 Fairy 看）而不是加进去 */
export function proposeNote(input: Omit<NoteProposal, 'id'>): NoteProposal | string {
  const text = input.text.trim().slice(0, TEXT_MAX_CHARS)
  if (!text) return '没有给出要记的那句话'
  if (pending.some((p) => p.text === text)) return '这一句已经摆在主人面前了，等主人选'
  if (pending.length >= MAX_PENDING) return `已经有 ${MAX_PENDING} 道选择题等着主人了，等主人选完再提`
  const anchor = input.anchor?.trim().slice(0, ANCHOR_MAX_CHARS)
  if (input.kind === 'sentence' && (!anchor || !input.category)) return '锚点句要说明哪一类、挂在哪个锚点（词）底下'
  const item: NoteProposal = { id: `np${++seq}`, kind: input.kind, text, category: input.category, anchor }
  commit([...pending, item])
  return item
}

function describe(p: NoteProposal, text: string): string {
  return p.kind === 'thought'
    ? `想法卡片「${text}」`
    : `${CATEGORY_LABEL[p.category ?? 'motive']}锚点句「${text}」（锚点 #${p.anchor}）`
}

/** 找到叫这个名字的锚点，没有就在顶层新建一个 */
async function ensureAnchor(title: string): Promise<{ id: string; created: boolean }> {
  const wanted = title.toLowerCase()
  const pages = await fetchNotePages()
  const hit = pages.find((p) => p.kind === 'anchor' && p.deletedAt === null && p.title.trim().toLowerCase() === wanted)
  if (hit) return { id: hit.id, created: false }
  const made = await createNotePage(null, { title, kind: 'anchor' })
  return { id: made.id, created: true }
}

const isEmptySentence = (b: unknown) => (
  typeof b === 'object' && b !== null
  && (b as { type?: unknown }).type === 'anchorSentence'
  && inlinePlainText((b as { content?: unknown }).content).trim() === ''
)

/** 在锚点页末尾新写一句（自带的空句不留），返回这一句的块 id。照桌面端 editor/anchor-sentence-store.ts writeAnchorSentence 新建那一支 */
async function writeAnchorSentence(anchorId: string, text: string, category: string): Promise<string> {
  const page = await fetchNotePage(anchorId)
  // 桌面端新建的句子 props 只有 category
  const block: Record<string, unknown> = { ...anchorSentenceBlock(text, category), props: { category } }
  const content = [...page.content.filter((b) => !isEmptySentence(b)), block]
  await updateNotePage(anchorId, { content, contentText: blocksToText(content as Parameters<typeof blocksToText>[0]) })
  return String(block.id)
}

/** 经局域网写进电脑上的笔记；返回给 Fairy 的 id 说明 */
async function writeToDesktop(p: NoteProposal, text: string): Promise<string> {
  if (p.kind === 'thought') {
    await createThought(text)
    return ''
  }
  const anchor = await ensureAnchor(p.anchor ?? '')
  const sentenceId = await writeAnchorSentence(anchor.id, text, p.category ?? '')
  return `（anchor_id ${anchor.id}，sentence_id ${sentenceId}）`
}

/** 连不上电脑：先记在手机上排队。手机镜像里没有这个锚点就记不了 */
async function queueOnPhone(p: NoteProposal, text: string): Promise<string> {
  if (p.kind === 'thought') {
    await submitNoteOp({ kind: 'createThought', tempId: `local-${Date.now()}`, text, createdAt: new Date().toISOString() })
    return ''
  }
  await ensureNotesLoaded()
  const wanted = (p.anchor ?? '').toLowerCase()
  const anchor = getNotesSnapshot().metas.find((m) => m.kind === 'anchor' && m.title.trim().toLowerCase() === wanted)
  if (!anchor) throw new Error(`连不上电脑，手机上也还没有「${p.anchor}」这个锚点，没记成`)
  const block = anchorSentenceBlock(text, p.category ?? '')
  await submitNoteOp({ kind: 'appendBlock', pageId: anchor.id, block })
  return `（anchor_id ${anchor.id}，sentence_id ${String(block.id)}）`
}

/** 写进笔记；queued = 只是先记在手机上，电脑连上后才推过去 */
async function writeToNotes(p: NoteProposal, text: string): Promise<{ ids: string; queued: boolean }> {
  try {
    const ids = await writeToDesktop(p, text)
    void syncNotes()
    return { ids, queued: false }
  } catch (e) {
    // 请求发出去才断的：电脑上可能已经写进去了，不能再排一份
    if (!isDesktopUnreachable(e) || e.requestSent) throw e
    return { ids: await queueOnPhone(p, text), queued: true }
  }
}

/** 主人选了。ownText 有字 = 用主人自己写的那句。写笔记失败会抛出来，选择题留着 */
export async function acceptProposal(id: string, ownText = ''): Promise<void> {
  const p = pending.find((x) => x.id === id)
  if (!p) return
  const own = ownText.trim().slice(0, TEXT_MAX_CHARS)
  const text = own || p.text
  const { ids, queued } = await writeToNotes(p, text)
  commit(pending.filter((x) => x.id !== id))
  const where = queued ? '（电脑这会儿连不上，先记在手机上，连上后自动推过去）' : ''
  enqueueTaskNotice(`note-proposal:${id}`, own
    ? `主人没用你拟的那句，自己写了一句，已经记下：${describe(p, text)}${ids}${where}。以后提到它用主人的原话。`
    : `主人认下了，已经记下：${describe(p, text)}${ids}${where}。`)
}

export function rejectProposal(id: string): void {
  const p = pending.find((x) => x.id === id)
  if (!p) return
  commit(pending.filter((x) => x.id !== id))
  enqueueTaskNotice(`note-proposal:${id}`, `主人选了不记：${describe(p, p.text)}。同一个意思不要再提第二遍。`)
}
