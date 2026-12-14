// ══════════════════════════════════════════════
// 同步冲突的记录（主人 2026-12-14：「要有详细的同步冲突管理」；不要横幅、不弹窗，笔记里一个「同步冲突」页）
//   两端各一份、逐字一致：电脑 clients/desktop/src/components/notes/notes-conflicts.ts、
//   手机 clients/mobile/src/lib/notes/notes-conflicts.ts。改要两份一起改（手机端 jest 里有一条比对两份的测试）。
//
//   三种记录：
//   · merge     笔记合并时真撞上了：同一块两边都改了、一边删了一边改了、标题 / 图标 / 别的说法这类字段两边都改了。
//               一处一个 spot：两边各是什么（读得懂的字 + 原样的块 / 值）、谁赢了、为什么（谁的时刻晚）。
//               合并时输掉的那一版放在页尾「另一边的版本」那几块里，tailIds 记着它们。
//               手机上合（notes-sync.ts、notes-db.ts）、电脑上合（page-sync.ts 撞上 409、NotePageView 重读别处的改动）都记。
//   · dropped   手机上没推上去、作废了的改动（电脑拒收三次、电脑上那一页已经彻底删了）：lost 里是手机上丢掉的那一整版。
//   · overwrite 昼夜表计划层、协议志按行同步（updated_at 新的赢）时，对面新的一行盖掉了本机还没推过去的改动：
//               rows 里是被盖掉的本机那一版和盖上来的那一版（同步线上的格式）。由后端记（电脑 sync_conflicts.rs、
//               手机 SyncConflicts.kt），这里只负责显示。
//
//   处理（ConflictsView.tsx，两端同一个界面；页面怎么改用这里的纯函数）：
//   · merge：保留现在这版（拿掉页尾那几块）/ 换成另一版（输的那一版放回那一块，字段改回去，再拿掉页尾）/ 两版都留（页尾那几块
//     拆开变成普通内容）
//   · dropped：重新推（照丢掉那一版的基线三方合到电脑现在的那一页上）/ 恢复成一页 / 丢弃
//   · overwrite：恢复成我这版（电脑把本机那一版当成一次新的改动重新写进去，再同步出去）/ 不用了
//   处理过的进「已处理」，留 CONFLICT_KEEP_DAYS 天。
//
//   两端都存一份（电脑表 sync_conflicts，手机笔记库里的 sync_conflicts），经 /api/notes/conflicts 对齐：
//   按记录 id 合并，updatedAt 新的赢（一样时处理过的赢）。处理也是改记录，所以一边处理了另一边跟着变。
// ══════════════════════════════════════════════

import { fieldLine, type MergeResult, type MergeSide, type MetaField, type MetaMerge, type SideNames } from './notes-merge'

/** 处理过的记录留几天 */
export const CONFLICT_KEEP_DAYS = 30

export type ConflictKind = 'merge' | 'dropped' | 'overwrite'
export type ConflictResolution = 'kept' | 'swapped' | 'both' | 'repushed' | 'restored' | 'discarded' | 'reapplied' | 'dismissed'

/** 一处冲突 */
export interface ConflictSpot {
  /** 块 id；字段冲突是 null */
  readonly blockId: string | null
  /** 字段冲突：title / icon / aliases…；块冲突是 null */
  readonly field: string | null
  /** both-changed 两边都改了 / deleted 一边删了一边改了 / field 字段两边都改了 */
  readonly reason: 'both-changed' | 'deleted' | 'field'
  readonly winner: MergeSide
  /** 两边各是什么（读得懂的字）；null = 那一边删了 */
  readonly localText: string | null
  readonly remoteText: string | null
  /** 原样的块（不带子块）或字段的值；块是 null = 那一边删了 */
  readonly localValue: unknown
  readonly remoteValue: unknown
  /** 为什么这一边赢 */
  readonly why: string
}

/** 被盖掉的一行（overwrite） */
export interface ConflictRow {
  readonly table: string
  readonly key: string
  /** 「任务「写周报」」这样读得懂的一句 */
  readonly label: string
  readonly beforeText: string
  readonly afterText: string
  /** 同步线上格式的整行：被盖掉的本机那一版、盖上来的那一版 */
  readonly before: unknown
  readonly after: unknown
}

/** 没推上去的那一版（dropped） */
export interface LostPage {
  readonly title: string
  readonly content: readonly unknown[]
  /** 手机上改之前、和电脑对齐过的那一版；重新推时当三方合并的基线（没有就按整页时刻比） */
  readonly base: readonly unknown[] | null
  /** 没推上去的是什么、为什么 */
  readonly what: string
}

export interface ConflictRecord {
  readonly id: string
  readonly kind: ConflictKind
  readonly pageId: string | null
  readonly pageTitle: string
  /** 在哪一端发生的 */
  readonly device: 'phone' | 'desktop'
  /** local / remote 两边怎么叫（「手机上」「电脑上」…） */
  readonly sides: SideNames
  readonly createdAt: string
  readonly updatedAt: string
  readonly spots: readonly ConflictSpot[]
  /** 页尾「另一边的版本」那几块的 id（merge） */
  readonly tailIds: readonly string[]
  readonly lost: LostPage | null
  readonly rows: readonly ConflictRow[] | null
  /** 一句话说清楚（列表里显示） */
  readonly summary: string
  readonly resolution: ConflictResolution | null
  readonly resolvedAt: string | null
}

type Loose = Record<string, unknown>
const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)

// ── 读得懂的字 ──

const BLOCK_LABEL: Readonly<Record<string, string>> = {
  heading: '标题', bulletListItem: '•', numberedListItem: '1.', checkListItem: '☐', toggleListItem: '▸', quote: '引用',
  codeBlock: '代码', anchorSentence: '锚点句', topic: '问题', callout: '提示',
}

function inlineText(content: unknown): string {
  if (typeof content === 'string') return content
  if (isObj(content) && content.type === 'tableContent' && Array.isArray(content.rows)) {
    return content.rows.map((row) => (isObj(row) && Array.isArray(row.cells) ? row.cells.map((c) => inlineText(isObj(c) ? c.content : c)).join(' | ') : '')).join('\n')
  }
  if (!Array.isArray(content)) return ''
  return content.map((item) => {
    if (typeof item === 'string') return item
    if (!isObj(item)) return ''
    if (item.type === 'text') return typeof item.text === 'string' ? item.text : ''
    if (item.type === 'link') return inlineText(item.content)
    if (item.type === 'pageMention') return '@页面'
    if (item.type === 'anchorRef') return '#锚点'
    return ''
  }).join('')
}

/** 一块（不看子块）写成读得懂的一行：「标题 · 周计划」「☑ 买菜」「[图片] a.png」 */
export function blockText(block: unknown): string {
  if (!isObj(block)) return ''
  const type = typeof block.type === 'string' ? block.type : 'paragraph'
  const props = isObj(block.props) ? block.props : {}
  if (type === 'image' || type === 'file' || type === 'video' || type === 'audio') {
    const name = typeof props.name === 'string' && props.name ? props.name : typeof props.url === 'string' ? props.url : ''
    return `[${type === 'image' ? '图片' : '文件'}] ${name}`.trim()
  }
  const text = inlineText(block.content)
  if (type === 'checkListItem') return `${props.checked === true ? '☑' : '☐'} ${text}`
  const label = BLOCK_LABEL[type]
  return label ? `${label} · ${text}` : text
}

/** 一块连同子块写成几行（没推上去的整页、页尾那几块用） */
export function blocksText(blocks: readonly unknown[], depth = 0): string[] {
  const out: string[] = []
  for (const b of blocks) {
    out.push(`${'  '.repeat(depth)}${blockText(b)}`)
    if (isObj(b) && Array.isArray(b.children)) out.push(...blocksText(b.children, depth + 1))
  }
  return out
}

/** 时刻怎么写给人看：没有 = 不知道；9999 开头 = 合并时用来表示「正在编辑的这一版」 */
function showAt(at: string): string {
  if (!at) return '不知道什么时候'
  if (at.startsWith('9999')) return '正在编辑的这一版'
  return at
}

function whyText(winner: MergeSide, localAt: string, remoteAt: string, names: SideNames): string {
  const loser: MergeSide = winner === 'local' ? 'remote' : 'local'
  const at = { local: localAt, remote: remoteAt }
  if (localAt === remoteAt) return `两边时刻一样（${showAt(localAt)}），算${names[winner]}的`
  if (!at[loser]) return `拿不到${names[loser]}的修改时刻，用了${names[winner]}的（${showAt(at[winner])}）`
  return `${names[winner]}改得更晚：${showAt(at[winner])}，${names[loser]}是 ${showAt(at[loser])}`
}

// ── 生成记录 ──

/** 合并前后比，页尾新加的「另一边的版本」那几块的 id */
export function tailIdsOf(merged: readonly unknown[], withTail: readonly unknown[]): string[] {
  return withTail.slice(merged.length).map((b) => (isObj(b) && typeof b.id === 'string' ? b.id : '')).filter(Boolean)
}

/** 合并真撞上了才有记录（没有一处冲突返回 null） */
export function buildMergeRecord(input: {
  readonly id: string
  readonly pageId: string
  readonly pageTitle: string
  readonly device: 'phone' | 'desktop'
  readonly sides: SideNames
  readonly when: string
  readonly blocks?: Pick<MergeResult, 'spots'> | null
  readonly meta?: Pick<MetaMerge, 'spots'> | null
  readonly tailIds: readonly string[]
}): ConflictRecord | null {
  const spots: ConflictSpot[] = []
  for (const s of input.blocks?.spots ?? []) {
    spots.push({
      blockId: s.blockId, field: null, reason: s.reason, winner: s.winner,
      localText: s.local ? blockText(s.local) : null,
      remoteText: s.remote ? blockText(s.remote) : null,
      localValue: s.local, remoteValue: s.remote,
      why: whyText(s.winner, s.localAt, s.remoteAt, input.sides),
    })
  }
  for (const s of input.meta?.spots ?? []) {
    spots.push({
      blockId: null, field: s.field, reason: 'field', winner: s.winner,
      localText: fieldLine(s.field, s.local), remoteText: fieldLine(s.field, s.remote),
      localValue: s.local, remoteValue: s.remote,
      why: whyText(s.winner, s.localAt, s.remoteAt, input.sides),
    })
  }
  if (spots.length === 0) return null
  const fields = spots.filter((s) => s.field).length
  const blocks = spots.length - fields
  const parts = [blocks > 0 ? `${blocks} 块` : '', fields > 0 ? `${fields} 个字段` : ''].filter(Boolean).join('、')
  return {
    id: input.id, kind: 'merge', pageId: input.pageId, pageTitle: input.pageTitle, device: input.device, sides: input.sides,
    createdAt: input.when, updatedAt: input.when, spots, tailIds: [...input.tailIds], lost: null, rows: null,
    summary: `${input.sides.local}和${input.sides.remote}都改了 ${parts}`,
    resolution: null, resolvedAt: null,
  }
}

/** 没推上去、作废了的改动 */
export function buildDroppedRecord(input: {
  readonly id: string
  readonly pageId: string | null
  readonly pageTitle: string
  readonly device: 'phone' | 'desktop'
  readonly sides: SideNames
  readonly when: string
  readonly what: string
  readonly content: readonly unknown[]
  readonly base: readonly unknown[] | null
}): ConflictRecord {
  return {
    id: input.id, kind: 'dropped', pageId: input.pageId, pageTitle: input.pageTitle, device: input.device, sides: input.sides,
    createdAt: input.when, updatedAt: input.when, spots: [], tailIds: [],
    lost: { title: input.pageTitle, content: input.content, base: input.base, what: input.what },
    rows: null, summary: input.what, resolution: null, resolvedAt: null,
  }
}

// ── 处理：改页面正文（纯函数，拿当前正文进、返回改好的） ──

function mapTree(blocks: readonly unknown[], f: (b: Loose) => unknown[] | null): unknown[] {
  const out: unknown[] = []
  for (const b of blocks) {
    if (!isObj(b)) { out.push(b); continue }
    const hit = f(b)
    if (hit) { out.push(...hit); continue }
    out.push(Array.isArray(b.children) ? { ...b, children: mapTree(b.children, f) } : b)
  }
  return out
}

/** 保留现在这版：拿掉页尾「另一边的版本」那几块 */
export function resolveKeep(content: readonly unknown[], rec: Pick<ConflictRecord, 'tailIds'>): unknown[] {
  const tails = new Set(rec.tailIds)
  return content.filter((b) => !(isObj(b) && typeof b.id === 'string' && tails.has(b.id)))
}

/** 两版都留：页尾那几块拆开，里面的内容变成普通的块 */
export function resolveBoth(content: readonly unknown[], rec: Pick<ConflictRecord, 'tailIds'>): unknown[] {
  const tails = new Set(rec.tailIds)
  return content.flatMap((b) => (isObj(b) && typeof b.id === 'string' && tails.has(b.id) && Array.isArray(b.children) ? b.children : [b]))
}

/**
 * 换成另一版：每一处把输的那一版放回去（块：换掉那一块自己的内容，子块不动；赢的那边删了这一块就插回页尾那里；
 * 输的那边是删除就删掉这一块），字段改回输的那个值（meta 里返回，调用方一起存）；最后拿掉页尾那几块。
 */
export function resolveSwap(content: readonly unknown[], rec: Pick<ConflictRecord, 'tailIds' | 'spots'>): { content: unknown[]; meta: { [K in MetaField]?: unknown } } {
  let next: unknown[] = [...content]
  const meta: { [K in MetaField]?: unknown } = {}
  const reinsert: unknown[] = []
  for (const s of rec.spots) {
    const loser = s.winner === 'local' ? s.remoteValue : s.localValue
    if (s.field) {
      meta[s.field as MetaField] = loser
      continue
    }
    if (!s.blockId) continue
    const id = s.blockId
    let found = false
    next = mapTree(next, (b) => {
      if (b.id !== id) return null
      found = true
      if (!isObj(loser)) return []
      return [{ ...b, type: loser.type ?? b.type, props: loser.props ?? b.props, content: loser.content ?? b.content }]
    })
    if (!found && isObj(loser)) reinsert.push({ ...loser, children: [] })
  }
  const tails = new Set(rec.tailIds)
  const at = next.findIndex((b) => isObj(b) && typeof b.id === 'string' && tails.has(b.id))
  next = resolveKeep(next, rec)
  if (reinsert.length > 0) next.splice(at >= 0 ? at : next.length, 0, ...reinsert)
  return { content: next, meta }
}

export function markResolved(rec: ConflictRecord, resolution: ConflictResolution, when: string): ConflictRecord {
  const updatedAt = when > rec.updatedAt ? when : rec.updatedAt
  return { ...rec, resolution, resolvedAt: when, updatedAt }
}

// ── 两端对齐 ──

/** b 比 a 新（updatedAt 晚；一样时处理过的算新） */
export function newerRecord(a: ConflictRecord, b: ConflictRecord): boolean {
  if (b.updatedAt !== a.updatedAt) return b.updatedAt > a.updatedAt
  return a.resolution == null && b.resolution != null
}

/** 处理过、超过 CONFLICT_KEEP_DAYS 天的不留 */
export function expiredRecord(rec: Pick<ConflictRecord, 'resolvedAt'>, now: string): boolean {
  if (!rec.resolvedAt) return false
  const t = Date.parse(rec.resolvedAt.replace(' ', 'T'))
  const n = Date.parse(now.replace(' ', 'T'))
  return Number.isFinite(t) && Number.isFinite(n) && n - t > CONFLICT_KEEP_DAYS * 86_400_000
}

/** 收到的一批合进本地：返回合并后的列表（新的在前）和本地真的变了的那几条 */
export function mergeRecords(mine: readonly ConflictRecord[], incoming: readonly unknown[], now: string): { list: ConflictRecord[]; changed: ConflictRecord[] } {
  const byId = new Map(mine.map((r) => [r.id, r]))
  const changed: ConflictRecord[] = []
  for (const raw of incoming) {
    const rec = asRecord(raw)
    if (!rec || expiredRecord(rec, now)) continue
    const cur = byId.get(rec.id)
    if (cur && !newerRecord(cur, rec)) continue
    byId.set(rec.id, rec)
    changed.push(rec)
  }
  const list = [...byId.values()].filter((r) => !expiredRecord(r, now)).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  return { list, changed }
}

const KINDS: readonly ConflictKind[] = ['merge', 'dropped', 'overwrite']

/** 收到的东西像不像一条记录（字段缺了的补上默认值，认不出来的返回 null） */
export function asRecord(raw: unknown): ConflictRecord | null {
  if (!isObj(raw) || typeof raw.id !== 'string' || !raw.id) return null
  if (typeof raw.kind !== 'string' || !KINDS.includes(raw.kind as ConflictKind)) return null
  if (typeof raw.createdAt !== 'string' || typeof raw.updatedAt !== 'string') return null
  const sides = isObj(raw.sides) && typeof raw.sides.local === 'string' && typeof raw.sides.remote === 'string'
    ? { local: raw.sides.local, remote: raw.sides.remote } : { local: '这一边', remote: '另一边' }
  return {
    id: raw.id,
    kind: raw.kind as ConflictKind,
    pageId: typeof raw.pageId === 'string' ? raw.pageId : null,
    pageTitle: typeof raw.pageTitle === 'string' ? raw.pageTitle : '',
    device: raw.device === 'phone' ? 'phone' : 'desktop',
    sides,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    spots: Array.isArray(raw.spots) ? (raw.spots as ConflictSpot[]) : [],
    tailIds: Array.isArray(raw.tailIds) ? raw.tailIds.filter((x): x is string => typeof x === 'string') : [],
    lost: isObj(raw.lost) ? (raw.lost as unknown as LostPage) : null,
    rows: Array.isArray(raw.rows) ? (raw.rows as ConflictRow[]) : null,
    summary: typeof raw.summary === 'string' ? raw.summary : '',
    resolution: typeof raw.resolution === 'string' ? (raw.resolution as ConflictResolution) : null,
    resolvedAt: typeof raw.resolvedAt === 'string' ? raw.resolvedAt : null,
  }
}
