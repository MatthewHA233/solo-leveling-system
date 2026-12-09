// ══════════════════════════════════════════════
// 协议志 · 监督规则和预设：本地 API 客户端 + 共用的文字规则（后端 src-tauri/src/watch_rules.rs）
//   两张全局的单子，不属于任何一份协议。协议的条文调用监督规则，规则调用预设。设计见 docs/协议志梳理/02、03、10。
//   预设：一套黑名单或白名单，条目是应用 / 网站 / 应用分类，每项可以带限制。
//   监督规则：名字 + 开关 + 时段 + 循环 + 监控强度 + 用哪个预设。
//   应用条目分平台（platform：windows / mac / android，不写 = windows），和浮岛的锁同一套：电脑只执行自己平台的，
//   安卓的由手机执行（手机经局域网读写同一份单子）。label = 显示用的名字（安卓包名不好认）。
// ══════════════════════════════════════════════

import { API_BASE } from './local-api'

export type PresetMode = 'block' | 'allow'
export type EntryKind = 'app' | 'site' | 'tag'
export type WatchStrength = 'light' | 'normal' | 'lock'
export type EntryPlatform = 'windows' | 'mac' | 'android'

export const PRESET_MODES: readonly PresetMode[] = ['block', 'allow']
export const ENTRY_KINDS: readonly EntryKind[] = ['app', 'site', 'tag']
export const WATCH_STRENGTHS: readonly WatchStrength[] = ['light', 'normal', 'lock']
export const ENTRY_PLATFORMS: readonly EntryPlatform[] = ['windows', 'mac', 'android']

export const MODE_META: Readonly<Record<PresetMode, { label: string; desc: string }>> = {
  block: { label: '黑名单', desc: '只管名单里的，别的不管' },
  allow: { label: '白名单', desc: '名单之外的都拦' },
}

export const KIND_META: Readonly<Record<EntryKind, { label: string; placeholder: string }>> = {
  app: { label: '应用', placeholder: '应用 exe 名，例如 game.exe' },
  site: { label: '网站', placeholder: '域名，例如 example.com' },
  tag: { label: '分类', placeholder: '' },
}

export const STRENGTH_META: Readonly<Record<WatchStrength, { label: string; desc: string }>> = {
  light: { label: '轻度', desc: '只提醒，不拦' },
  normal: { label: '普通', desc: '最快把违规的应用最小化' },
  lock: { label: '锁屏', desc: '盖满屏幕，只能用 Solevup 和白名单里的应用' },
}

/** 智能弹性 AI 管控：放不放交给判断模型，标准是这句初衷 */
export interface SmartLimit {
  readonly intent: string
  readonly maxMinutes: number | null
}

/** 一项的限制，可以同时带几样；全空 = 黑名单里就是禁止、白名单里就是随便用 */
export interface EntryLimits {
  readonly streakUseMin: number | null
  readonly streakRestMin: number | null
  readonly sessionTimes: number | null
  readonly dayMinutes: number | null
  readonly dayTimes: number | null
  readonly smart: SmartLimit | null
}

export interface PresetEntry {
  readonly kind: EntryKind
  /** 应用 = exe 名（安卓是包名）/ 网站 = 域名 / 分类 = 活动标签 id（字符串） */
  readonly target: string
  /** 只有应用条目有；null = windows（老数据） */
  readonly platform: EntryPlatform | null
  /** 显示用的名字；null = 显示 target */
  readonly label: string | null
  readonly limits: EntryLimits
  /** 硬：这一项不许开小道（Fairy 也不能放）。默认可以商量 */
  readonly hard: boolean
}

export interface WatchPreset {
  readonly id: string
  readonly name: string
  readonly mode: PresetMode
  readonly entries: readonly PresetEntry[]
  /** 哪些监督规则在用它（规则名） */
  readonly usedBy: readonly string[]
  readonly updatedAt: string
}

/** 哪些天生效：几样可以同时选，全空 = 每天 */
export interface RuleRecur {
  readonly weekdays: readonly number[]
  readonly everyDays: number | null
  readonly monthDays: readonly number[]
}

export interface WatchRule {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  /** 一天里的第几分钟；end 小于等于 start = 跨过半夜；两个都是 0 = 全天 */
  readonly startMin: number
  readonly endMin: number
  readonly recur: RuleRecur
  readonly strength: WatchStrength
  readonly presetId: string | null
  /** 锁屏强度时用的白名单预设 */
  readonly allowPresetId: string | null
  /** 哪些协议的条文在调用它（协议名） */
  readonly usedBy: readonly string[]
  /** 「每隔几天」从这天数起 */
  readonly createdAt: string
  readonly updatedAt: string
}

export interface PresetPatch {
  readonly name?: string
  readonly mode?: PresetMode
  readonly entries?: readonly PresetEntry[]
}

/** presetId / allowPresetId 传 '' = 取消 */
export interface RulePatch {
  readonly name?: string
  readonly enabled?: boolean
  readonly startMin?: number
  readonly endMin?: number
  readonly recur?: RuleRecur
  readonly strength?: WatchStrength
  readonly presetId?: string
  readonly allowPresetId?: string
}

export const NO_LIMITS: EntryLimits = {
  streakUseMin: null, streakRestMin: null, sessionTimes: null, dayMinutes: null, dayTimes: null, smart: null,
}

/** 规则或预设改过了：开着的协议页收到后重拉（条文上显示的规则名、规则里显示的预设名） */
export const WATCH_LIBRARY_CHANGED_EVENT = 'solevup:watch-library-changed'

function announceLibraryChanged(): void {
  window.dispatchEvent(new CustomEvent(WATCH_LIBRARY_CHANGED_EVENT))
}

// ── 线上格式 ──

interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
}

interface RawLimits {
  streak_use_min?: number | null
  streak_rest_min?: number | null
  session_times?: number | null
  day_minutes?: number | null
  day_times?: number | null
  smart?: { intent: string; max_minutes?: number | null } | null
}

interface RawEntry {
  kind: string
  target: string
  platform?: string | null
  label?: string | null
  limits?: RawLimits
  hard?: boolean
}

interface RawPreset {
  id: string
  name: string
  mode: string
  entries: RawEntry[]
  used_by: string[]
  updated_at: string
}

interface RawRule {
  id: string
  name: string
  enabled: boolean
  start_min: number
  end_min: number
  recur: { weekdays?: number[]; every_days?: number | null; month_days?: number[] }
  strength: string
  preset_id: string | null
  allow_preset_id: string | null
  used_by: string[]
  created_at?: string
  updated_at: string
}

const pick = <T extends string>(value: string, allowed: readonly T[], fallback: T): T =>
  allowed.find((a) => a === value) ?? fallback

function mapLimits(r: RawLimits | undefined): EntryLimits {
  return {
    streakUseMin: r?.streak_use_min ?? null,
    streakRestMin: r?.streak_rest_min ?? null,
    sessionTimes: r?.session_times ?? null,
    dayMinutes: r?.day_minutes ?? null,
    dayTimes: r?.day_times ?? null,
    smart: r?.smart ? { intent: r.smart.intent, maxMinutes: r.smart.max_minutes ?? null } : null,
  }
}

function limitsBody(l: EntryLimits): RawLimits {
  return {
    streak_use_min: l.streakUseMin,
    streak_rest_min: l.streakRestMin,
    session_times: l.sessionTimes,
    day_minutes: l.dayMinutes,
    day_times: l.dayTimes,
    smart: l.smart ? { intent: l.smart.intent, max_minutes: l.smart.maxMinutes } : null,
  }
}

function entryBody(e: PresetEntry): RawEntry {
  return {
    kind: e.kind,
    target: e.target,
    platform: e.kind === 'app' && e.platform && e.platform !== 'windows' ? e.platform : undefined,
    label: e.label ?? undefined,
    limits: limitsBody(e.limits),
    hard: e.hard,
  }
}

function mapPreset(r: RawPreset): WatchPreset {
  return {
    id: r.id,
    name: r.name,
    mode: pick(r.mode, PRESET_MODES, 'block'),
    entries: r.entries.map((e) => {
      const kind = pick(e.kind, ENTRY_KINDS, 'app')
      const platform = kind === 'app' && e.platform ? pick(e.platform, ENTRY_PLATFORMS, 'windows') : null
      return { kind, target: e.target, platform, label: e.label ?? null, limits: mapLimits(e.limits), hard: e.hard === true }
    }),
    usedBy: r.used_by,
    updatedAt: r.updated_at,
  }
}

function mapRule(r: RawRule): WatchRule {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    startMin: r.start_min,
    endMin: r.end_min,
    recur: { weekdays: r.recur.weekdays ?? [], everyDays: r.recur.every_days ?? null, monthDays: r.recur.month_days ?? [] },
    strength: pick(r.strength, WATCH_STRENGTHS, 'normal'),
    presetId: r.preset_id,
    allowPresetId: r.allow_preset_id,
    usedBy: r.used_by,
    createdAt: r.created_at ?? '',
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

const jsonInit = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
})

const presetPath = (id: string) => `/api/watch-presets/${encodeURIComponent(id)}`
const rulePath = (id: string) => `/api/watch-rules/${encodeURIComponent(id)}`

/** 写操作做完广播一声 */
async function changed<T>(work: Promise<T>): Promise<T> {
  const result = await work
  announceLibraryChanged()
  return result
}

// ── 预设 ──

export async function fetchPresets(): Promise<WatchPreset[]> {
  return (await call<RawPreset[]>('/api/watch-presets')).map(mapPreset)
}

export function createPreset(name: string, mode: PresetMode): Promise<WatchPreset> {
  return changed(call<RawPreset>('/api/watch-presets', jsonInit('POST', { name, mode })).then(mapPreset))
}

export function updatePreset(id: string, patch: PresetPatch): Promise<WatchPreset> {
  const body = {
    name: patch.name,
    mode: patch.mode,
    entries: patch.entries?.map(entryBody),
  }
  return changed(call<RawPreset>(presetPath(id), jsonInit('PATCH', body)).then(mapPreset))
}

export function clonePreset(id: string): Promise<WatchPreset> {
  return changed(call<RawPreset>(`${presetPath(id)}/clone`, { method: 'POST' }).then(mapPreset))
}

export function deletePreset(id: string): Promise<void> {
  return changed(call<null>(presetPath(id), { method: 'DELETE' }).then(() => undefined))
}

// ── 监督规则 ──

export async function fetchRules(): Promise<WatchRule[]> {
  return (await call<RawRule[]>('/api/watch-rules')).map(mapRule)
}

export function createRule(name: string): Promise<WatchRule> {
  return changed(call<RawRule>('/api/watch-rules', jsonInit('POST', { name })).then(mapRule))
}

export function updateRule(id: string, patch: RulePatch): Promise<WatchRule> {
  const body = {
    name: patch.name,
    enabled: patch.enabled,
    start_min: patch.startMin,
    end_min: patch.endMin,
    recur: patch.recur && { weekdays: [...patch.recur.weekdays], every_days: patch.recur.everyDays, month_days: [...patch.recur.monthDays] },
    strength: patch.strength,
    preset_id: patch.presetId,
    allow_preset_id: patch.allowPresetId,
  }
  return changed(call<RawRule>(rulePath(id), jsonInit('PATCH', body)).then(mapRule))
}

export function cloneRule(id: string): Promise<WatchRule> {
  return changed(call<RawRule>(`${rulePath(id)}/clone`, { method: 'POST' }).then(mapRule))
}

export function deleteRule(id: string): Promise<void> {
  return changed(call<null>(rulePath(id), { method: 'DELETE' }).then(() => undefined))
}

// ── 文字 ──

const WEEKDAY_NAMES = ['一', '二', '三', '四', '五', '六', '日']
const MINUTES_PER_HOUR = 60

/** 第几分钟 → 「23:30」 */
export function clockText(minute: number): string {
  const h = Math.floor(minute / MINUTES_PER_HOUR)
  const m = minute % MINUTES_PER_HOUR
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/** 「23:30」→ 第几分钟；写得不对返回 null */
export function parseClock(text: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < MINUTES_PER_HOUR ? h * MINUTES_PER_HOUR + min : null
}

export function rangeText(rule: Pick<WatchRule, 'startMin' | 'endMin'>): string {
  if (rule.startMin === 0 && rule.endMin === 0) return '全天'
  const overnight = rule.endMin <= rule.startMin
  return `${clockText(rule.startMin)} – ${overnight ? '次日 ' : ''}${clockText(rule.endMin)}`
}

export function ruleRecurText(r: RuleRecur): string {
  const parts: string[] = []
  if (r.weekdays.length > 0) parts.push(r.weekdays.length === 7 ? '每天' : `周${r.weekdays.map((d) => WEEKDAY_NAMES[d - 1] ?? d).join('、')}`)
  if (r.everyDays !== null) parts.push(r.everyDays === 2 ? '每隔一天' : `每 ${r.everyDays} 天一次`)
  if (r.monthDays.length > 0) parts.push(`每月 ${r.monthDays.join('、')} 号`)
  return parts.length > 0 ? parts.join('，') : '每天'
}

function minutesText(min: number): string {
  if (min < MINUTES_PER_HOUR) return `${min} 分钟`
  const h = Math.floor(min / MINUTES_PER_HOUR)
  const rest = min % MINUTES_PER_HOUR
  return rest === 0 ? `${h} 小时` : `${h} 小时 ${rest} 分`
}

/** 一项的限制写成一句；没有限制时按名单种类说 */
export function limitsText(l: EntryLimits, mode: PresetMode): string {
  const parts: string[] = []
  if (l.smart) parts.push(`AI 管控${l.smart.maxMinutes !== null ? `，最长 ${minutesText(l.smart.maxMinutes)}` : ''}`)
  if (l.streakUseMin !== null && l.streakRestMin !== null) parts.push(`连续用 ${minutesText(l.streakUseMin)}歇 ${minutesText(l.streakRestMin)}`)
  if (l.sessionTimes !== null) parts.push(`这一段里 ${l.sessionTimes} 次`)
  if (l.dayMinutes !== null) parts.push(`当天累计 ${minutesText(l.dayMinutes)}`)
  if (l.dayTimes !== null) parts.push(`当天 ${l.dayTimes} 次`)
  if (parts.length > 0) return parts.join('，')
  return mode === 'block' ? '禁止使用' : '不限制'
}

export function hasLimits(l: EntryLimits): boolean {
  return l.smart !== null || l.streakUseMin !== null || l.sessionTimes !== null || l.dayMinutes !== null || l.dayTimes !== null
}

/** 一项显示成什么：有 label 用 label，否则用 target */
export function entryName(e: Pick<PresetEntry, 'target' | 'label'>): string {
  return e.label?.trim() || e.target
}

/** 这一项是不是给这个平台的应用（网站、分类不分平台，返回 false） */
export function isAppFor(e: Pick<PresetEntry, 'kind' | 'platform'>, platform: EntryPlatform): boolean {
  return e.kind === 'app' && (e.platform ?? 'windows') === platform
}
