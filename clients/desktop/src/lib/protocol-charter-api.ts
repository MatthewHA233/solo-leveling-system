// ══════════════════════════════════════════════
// 协议志 · 协议的章程：本地 API 客户端 + 共用的文字规则（后端 src-tauri/src/protocol_charter.rs）
//   章程 = 来路（关联的锚点句）+ 条文 + 期限 + 循环。设计见 docs/协议志梳理/05。
//   协议页（components/protocol/lock/CharterSection.tsx）和 Fairy 的协议工具（lib/agent/agent-tools-protocol.ts）共用这一份。
// ══════════════════════════════════════════════

import { API_BASE } from './local-api'

/** 来路的三种角色，各对应一类锚点句 */
export type SourceRole = 'vision' | 'view' | 'guide'
/** 锚点句的三类 */
export type SentenceCategory = 'motive' | 'view' | 'practice'
/** 条文靠什么执行 */
export type ClauseTool = 'device' | 'ai' | 'none'

export const SOURCE_ROLES: readonly SourceRole[] = ['vision', 'view', 'guide']
export const CLAUSE_TOOLS: readonly ClauseTool[] = ['device', 'ai', 'none']

export const ROLE_META: Readonly<Record<SourceRole, { label: string; category: SentenceCategory; categoryLabel: string }>> = {
  vision: { label: '来源愿景', category: 'motive', categoryLabel: '动机' },
  view: { label: '支持观点', category: 'view', categoryLabel: '观点' },
  guide: { label: '行动指南', category: 'practice', categoryLabel: '实践' },
}

export const TOOL_META: Readonly<Record<ClauseTool, { label: string; desc: string }>> = {
  device: { label: '电子设备监督', desc: '靠应用和网站的监控规则执行' },
  ai: { label: 'AI 主动干预', desc: '到时候 Fairy 主动来提醒、来问' },
  none: { label: '靠自己', desc: '不检查，Fairy 聊天时顺口提醒' },
}

export interface CharterSource {
  readonly role: SourceRole
  readonly anchorId: string
  readonly sentenceId: string
  /** 关联那一刻这句话的字（笔记里那句没了的时候用它） */
  readonly text: string
}

export interface CharterClause {
  readonly id: string
  readonly text: string
  readonly tool: ClauseTool
  /** 调用哪几条监督规则（只有 device 的条文有；规则在 lib/watch-rules-api.ts） */
  readonly ruleIds: readonly string[]
}

/** 两样都是 null = 不设期限 */
export interface CharterTerm {
  readonly days: number | null
  /** YYYY-MM-DD */
  readonly until: string | null
}

export interface CharterRecur {
  readonly daily: boolean
  /** 1 = 周一 … 7 = 周日 */
  readonly weekdays: readonly number[]
  /** 每隔几天一次（2 = 隔一天） */
  readonly everyDays: number | null
  readonly monthDays: readonly number[]
  /** 一周几次；哪几天当天由 Fairy 来问 */
  readonly perWeek: number | null
}

export interface Charter {
  readonly sources: readonly CharterSource[]
  readonly clauses: readonly CharterClause[]
  readonly term: CharterTerm
  readonly recur: CharterRecur
}

export interface CharterView {
  readonly protocolId: string
  readonly charter: Charter
  /** 第一次写下条文的时刻；还没立是 null */
  readonly since: string | null
  readonly trialUntil: string | null
  /** 条文、期限、循环现在能不能直接改（还没立，或者还在磨合期） */
  readonly open: boolean
  readonly endsOn: string | null
  readonly updatedAt: string | null
}

export interface CharterVersion {
  readonly id: number
  readonly at: string
  readonly via: 'owner' | 'fairy'
  readonly reason: string
  readonly charter: Charter
}

export const EMPTY_RECUR: CharterRecur = { daily: false, weekdays: [], everyDays: null, monthDays: [], perWeek: null }
export const EMPTY_CHARTER: Charter = { sources: [], clauses: [], term: { days: null, until: null }, recur: EMPTY_RECUR }

/** 章程改过了（界面上别处、或 Fairy 改的）：开着的协议页收到后重拉 */
export const CHARTER_CHANGED_EVENT = 'solevup:protocol-charter-changed'

export function announceCharterChanged(protocolId: string): void {
  window.dispatchEvent(new CustomEvent(CHARTER_CHANGED_EVENT, { detail: protocolId }))
}

// ── 线上格式 ──

interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
}

interface RawCharter {
  sources?: { role: string; anchor_id: string; sentence_id: string; text?: string }[]
  clauses?: { id: string; text: string; tool?: string; rule_ids?: string[] }[]
  term?: { days?: number | null; until?: string | null }
  recur?: { daily?: boolean; weekdays?: number[]; every_days?: number | null; month_days?: number[]; per_week?: number | null }
}

interface RawView {
  protocol_id: string
  charter: RawCharter
  since: string | null
  trial_until: string | null
  open: boolean
  ends_on: string | null
  updated_at: string | null
}

const isRole = (v: string): v is SourceRole => (SOURCE_ROLES as readonly string[]).includes(v)
const isTool = (v: string | undefined): v is ClauseTool => v !== undefined && (CLAUSE_TOOLS as readonly string[]).includes(v)

function mapCharter(r: RawCharter): Charter {
  return {
    sources: (r.sources ?? []).filter((s) => isRole(s.role)).map((s) => ({
      role: s.role as SourceRole, anchorId: s.anchor_id, sentenceId: s.sentence_id, text: s.text ?? '',
    })),
    clauses: (r.clauses ?? []).map((c) => ({ id: c.id, text: c.text, tool: isTool(c.tool) ? c.tool : 'none', ruleIds: c.rule_ids ?? [] })),
    term: { days: r.term?.days ?? null, until: r.term?.until ?? null },
    recur: {
      daily: r.recur?.daily === true,
      weekdays: r.recur?.weekdays ?? [],
      everyDays: r.recur?.every_days ?? null,
      monthDays: r.recur?.month_days ?? [],
      perWeek: r.recur?.per_week ?? null,
    },
  }
}

function charterBody(c: Charter): RawCharter {
  return {
    sources: c.sources.map((s) => ({ role: s.role, anchor_id: s.anchorId, sentence_id: s.sentenceId, text: s.text })),
    clauses: c.clauses.map((x) => ({ id: x.id, text: x.text, tool: x.tool, rule_ids: [...x.ruleIds] })),
    term: { days: c.term.days, until: c.term.until },
    recur: {
      daily: c.recur.daily, weekdays: [...c.recur.weekdays], every_days: c.recur.everyDays,
      month_days: [...c.recur.monthDays], per_week: c.recur.perWeek,
    },
  }
}

function mapView(r: RawView): CharterView {
  return {
    protocolId: r.protocol_id,
    charter: mapCharter(r.charter),
    since: r.since,
    trialUntil: r.trial_until,
    open: r.open,
    endsOn: r.ends_on,
    updatedAt: r.updated_at,
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}${path}`, init)
  } catch {
    throw new Error('连不上本地服务（应用后端没在运行？）')
  }
  if (!res.ok) throw new Error(`协议服务出错（${res.status}）`)
  const json = (await res.json()) as ApiResponse<T>
  if (!json.success) throw new Error(json.error ?? '协议服务出错')
  return json.data as T
}

const charterPath = (protocolId: string) => `/api/protocols/${encodeURIComponent(protocolId)}/charter`

export async function fetchCharter(protocolId: string): Promise<CharterView> {
  return mapView(await call<RawView>(charterPath(protocolId)))
}

/** 整份换掉。磨合期过了以后改条文 / 期限 / 循环，要 via = 'fairy' 并带理由，否则后端拒绝 */
export async function saveCharter(
  protocolId: string,
  charter: Charter,
  opts: { via?: 'owner' | 'fairy'; reason?: string } = {},
): Promise<CharterView> {
  const view = mapView(await call<RawView>(charterPath(protocolId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ charter: charterBody(charter), via: opts.via ?? 'owner', reason: opts.reason ?? '' }),
  }))
  announceCharterChanged(protocolId)
  return view
}

export async function fetchCharterVersions(protocolId: string): Promise<CharterVersion[]> {
  const rows = await call<{ id: number; at: string; via: string; reason: string; charter: RawCharter }[]>(
    `${charterPath(protocolId)}/versions`,
  )
  return rows.map((r) => ({
    id: r.id, at: r.at, via: r.via === 'fairy' ? 'fairy' : 'owner', reason: r.reason, charter: mapCharter(r.charter),
  }))
}

// ── 文字 ──

const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日']
const CN_NUMBERS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二']

/** 条文的序号：一、二、三…（超过十二就用数字） */
export function clauseOrdinal(index: number): string {
  return CN_NUMBERS[index + 1] ?? String(index + 1)
}

export function recurText(r: CharterRecur): string {
  const parts: string[] = []
  if (r.daily) parts.push('每天')
  if (r.weekdays.length > 0) parts.push(`每周${r.weekdays.map((d) => WEEKDAY_NAMES[d - 1] ?? d).join('、')}`)
  if (r.everyDays !== null) parts.push(r.everyDays === 2 ? '每隔一天' : `每 ${r.everyDays} 天一次`)
  if (r.monthDays.length > 0) parts.push(`每月 ${r.monthDays.join('、')} 号`)
  if (r.perWeek !== null) parts.push(`一周 ${r.perWeek} 次（哪几天当天商量）`)
  return parts.length > 0 ? parts.join('，') : '每天（没设循环）'
}

export function termText(view: Pick<CharterView, 'charter' | 'endsOn'>): string {
  const { days, until } = view.charter.term
  if (until) return `到 ${until}`
  if (days !== null) return view.endsOn ? `${days} 天，到 ${view.endsOn}` : `${days} 天（写下条文那天起算）`
  return '不设期限'
}

/** 整份章程写成几行字（给 Fairy 看）。ruleNames = 监督规则 id → 名字，给了就把条文调用的规则写出来 */
export function charterText(view: CharterView, ruleNames: ReadonlyMap<string, string> = new Map()): string {
  const { charter } = view
  const lines: string[] = []
  for (const role of SOURCE_ROLES) {
    const list = charter.sources.filter((s) => s.role === role)
    if (list.length === 0) continue
    lines.push(`${ROLE_META[role].label}：`)
    for (const s of list) lines.push(`  - ${s.text}（sentence_id ${s.sentenceId}）`)
  }
  if (charter.clauses.length === 0) {
    lines.push('条文：还没写')
  } else {
    lines.push('条文：')
    charter.clauses.forEach((c, i) => {
      const rules = c.ruleIds.map((id) => ruleNames.get(id)).filter(Boolean)
      lines.push(`  ${clauseOrdinal(i)}、${c.text}〔${TOOL_META[c.tool].label}${rules.length > 0 ? `，调用监督规则：${rules.join('、')}` : ''}〕`)
    })
  }
  lines.push(`期限：${termText(view)}`, `循环：${recurText(charter.recur)}`)
  if (view.since) {
    lines.push(view.open
      ? `磨合期到 ${view.trialUntil}，这之前随便改`
      : `磨合期 ${view.trialUntil} 已过：改条文、期限、循环要主人说得出理由，你觉得有道理才改`)
  }
  return lines.join('\n')
}
