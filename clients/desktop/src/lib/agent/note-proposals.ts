// ══════════════════════════════════════════════
// Fairy 提议往笔记里记一条：聊天栏里摆一道选择题，主人自己定（设计见 docs/协议志梳理/05 问题一）。
//   三个去向：认下 Fairy 拟的那句 / 不记 / 自己写一句（以主人写的为准）。
//   写进笔记是主人点了以后由这里做的，不经模型：记成单独的想法卡片，或者某个锚点底下的一句锚点句。
//   结果用后台通知告诉 Fairy（message-queue 的 enqueueTaskNotice），它不用等着。
//   锚点句可以带着一份协议来：主人认下以后，这一句顺手关联成那份协议的来路（动机 → 来源愿景、观点 → 支持观点、实践 → 行动指南）。
//   选择题只在界面上，不存库：应用重开就没了。手机端是 mobile lib/agent/note-proposals.ts（不带协议）。
// ══════════════════════════════════════════════

import { createNotePage, createThought, fetchNotePages } from '../notes-api'
import { fetchCharter, ROLE_META, saveCharter, SOURCE_ROLES, type SourceRole } from '../protocol-charter-api'
import { writeAnchorSentence } from '../../components/notes/editor/anchor-sentence-store'
import { announceIndexChanged, announcePagesChanged } from '../../components/notes/notes-store'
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
  /** 认下以后顺手关联成哪份协议的来路（只有锚点句可以带） */
  readonly protocolId?: string
  readonly protocolName?: string
}

/** 这一类锚点句在协议里担什么角色 */
export function roleOf(category: SentenceCategory): SourceRole {
  return SOURCE_ROLES.find((r) => ROLE_META[r].category === category) ?? 'vision'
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
  const item: NoteProposal = {
    id: `np${++seq}`, kind: input.kind, text, category: input.category, anchor,
    ...(input.kind === 'sentence' && input.protocolId ? { protocolId: input.protocolId, protocolName: input.protocolName } : {}),
  }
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

/** 把刚记下的这一句关联成协议的来路；协议没了、或者存不进去，返回原因（句子已经记下，不算失败） */
async function linkToProtocol(p: NoteProposal, anchorId: string, sentenceId: string, text: string): Promise<string> {
  if (!p.protocolId || !p.category) return ''
  const role = roleOf(p.category)
  try {
    const { charter } = await fetchCharter(p.protocolId)
    await saveCharter(p.protocolId, { ...charter, sources: [...charter.sources, { role, anchorId, sentenceId, text }] })
    return `，并关联成《${p.protocolName ?? '协议'}》的${ROLE_META[role].label}`
  } catch (e) {
    return `；但没能关联到《${p.protocolName ?? '协议'}》（${e instanceof Error ? e.message : String(e)}），用 SaveProtocol 补上`
  }
}

async function writeToNotes(p: NoteProposal, text: string): Promise<string> {
  if (p.kind === 'thought') {
    await createThought(text)
    announceIndexChanged()
    return ''
  }
  const anchor = await ensureAnchor(p.anchor ?? '')
  const sentenceId = await writeAnchorSentence(anchor.id, '', text, p.category ?? '')
  if (anchor.created) announcePagesChanged()
  announceIndexChanged()
  const linked = await linkToProtocol(p, anchor.id, sentenceId, text)
  return `（anchor_id ${anchor.id}，sentence_id ${sentenceId}）${linked}`
}

/** 主人选了。ownText 有字 = 用主人自己写的那句。写笔记失败会抛出来，选择题留着 */
export async function acceptProposal(id: string, ownText = ''): Promise<void> {
  const p = pending.find((x) => x.id === id)
  if (!p) return
  const own = ownText.trim().slice(0, TEXT_MAX_CHARS)
  const text = own || p.text
  const ids = await writeToNotes(p, text)
  commit(pending.filter((x) => x.id !== id))
  enqueueTaskNotice(`note-proposal:${id}`, own
    ? `主人没用你拟的那句，自己写了一句，已经记下：${describe(p, text)}${ids}。以后提到它用主人的原话。`
    : `主人认下了，已经记下：${describe(p, text)}${ids}。`)
}

export function rejectProposal(id: string): void {
  const p = pending.find((x) => x.id === id)
  if (!p) return
  commit(pending.filter((x) => x.id !== id))
  enqueueTaskNotice(`note-proposal:${id}`, `主人选了不记：${describe(p, p.text)}。同一个意思不要再提第二遍。`)
}
