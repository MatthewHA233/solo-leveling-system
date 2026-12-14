// ══════════════════════════════════════════════
// 协议志 · 协议和「这一局」（对应 desktop lib/protocol-api.ts，后端 src-tauri/src/protocols_api.rs）
//   协议现在只用名字，内容在章程里（protocol-charter-api.ts）。一局 = 电脑上正在执行的那份名单
//   （手动开的、浮岛带的 island:<id>、监督规则开的 rule:<ids>）。
//   差异：协议读写手机本机的协议志（原生 solevupdb/ProtocolStore.kt，跟着局域网同步和电脑互推，删协议的把关
//   两端各一份），「这一局」、拦截记录、应用用时只在电脑上，经局域网调电脑（都走 protocol-call.ts）；
//   事件走 DeviceEventEmitter；旧白名单锁的开局（/start）、灰色判断模型的配置手机端不做。
// ══════════════════════════════════════════════

import { DeviceEventEmitter } from 'react-native'
import { toLocalDateStr } from '../time'
import { protocolCall } from './protocol-call'

export type LockStrength = 'soft' | 'firm' | 'hard'

/** 名单一项：应用写 exe 名，网站写域名（可带路径和 *）；gray = 灰色地带（交给判断模型），intent = 判断标准 */
export interface AllowEntry {
  readonly rule: string
  readonly gray: boolean
  readonly intent?: string
}

export interface LockProtocol {
  readonly id: string
  readonly name: string
  readonly intent: string
  readonly apps: readonly AllowEntry[]
  readonly sites: readonly AllowEntry[]
  readonly strength: LockStrength
  readonly dailyTargetMin: number
  readonly createdAt: string
  readonly updatedAt: string
}

export interface LockSession {
  readonly id: string
  /** 手动开的协议 = 协议 id；浮岛 / 日程带的锁 = "island:<浮岛 id>"；监督规则开的 = "rule:<规则 id+…>" */
  readonly protocolId: string
  readonly protocolName: string
  /** allow = 白名单（名单之外都拦）/ block = 锁名单（只拦名单里的） */
  readonly mode: 'allow' | 'block'
  readonly apps: readonly AllowEntry[]
  readonly sites: readonly AllowEntry[]
  readonly strength: LockStrength
  /** 本地时间 YYYY-MM-DD HH:MM:SS */
  readonly startedAt: string
  readonly plannedEndAt: string | null
  readonly endedAt: string | null
  /** done = 到点 / stopped = 自己结束 / replaced = 被别的局顶掉 */
  readonly endReason: string | null
  readonly stopRequestedAt: string | null
  /** 最早能结束的时刻：软 / 中 = 申请结束 + 冷却；硬 = 定好的结束时刻 */
  readonly canStopAt: string | null
  readonly interceptCount: number
}

export interface LockIntercept {
  readonly at: string
  readonly kind: string
  readonly target: string
  readonly title: string
}

export interface AppUsage {
  /** 电脑上的 exe 名 */
  readonly app: string
  readonly seconds: number
}

/** 新建、改名、删了协议：协议页收到后重拉列表 */
export const PROTOCOLS_CHANGED_EVENT = 'solevup:protocols-changed'

export function announceProtocolsChanged(): void {
  DeviceEventEmitter.emit(PROTOCOLS_CHANGED_EVENT)
}

/** Fairy 刚立了或改了某份协议：协议志切过去并选中它 */
export const PROTOCOL_FOCUS_EVENT = 'solevup:protocol-focus'

export function announceProtocolFocus(protocolId: string): void {
  DeviceEventEmitter.emit(PROTOCOL_FOCUS_EVENT, protocolId)
}

interface RawProtocol {
  id: string
  name: string
  intent: string
  apps: AllowEntry[]
  sites: AllowEntry[]
  strength: LockStrength
  daily_target_min: number
  created_at: string
  updated_at: string
}

interface RawSession {
  id: string
  protocol_id: string
  protocol_name: string
  rules: { apps: AllowEntry[]; sites: AllowEntry[]; strength: LockStrength; mode?: 'allow' | 'block' }
  started_at: string
  planned_end_at: string | null
  ended_at: string | null
  end_reason: string | null
  stop_requested_at: string | null
  can_stop_at: string | null
  intercept_count: number
}

function mapProtocol(r: RawProtocol): LockProtocol {
  return {
    id: r.id,
    name: r.name,
    intent: r.intent ?? '',
    apps: r.apps ?? [],
    sites: r.sites ?? [],
    strength: r.strength,
    dailyTargetMin: r.daily_target_min ?? 0,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

function mapSession(r: RawSession): LockSession {
  return {
    id: r.id,
    protocolId: r.protocol_id,
    protocolName: r.protocol_name,
    mode: r.rules.mode === 'block' ? 'block' : 'allow',
    apps: r.rules.apps ?? [],
    sites: r.rules.sites ?? [],
    strength: r.rules.strength,
    startedAt: r.started_at,
    plannedEndAt: r.planned_end_at,
    endedAt: r.ended_at,
    endReason: r.end_reason,
    stopRequestedAt: r.stop_requested_at,
    canStopAt: r.can_stop_at,
    interceptCount: r.intercept_count ?? 0,
  }
}

const protocolPath = (id: string) => `/api/protocols/${encodeURIComponent(id)}`

/** 协议列表（删掉的不在里面） */
export async function fetchProtocols(): Promise<LockProtocol[]> {
  return (await protocolCall<RawProtocol[]>('GET', '/api/protocols', undefined, '读取协议失败')).map(mapProtocol)
}

export async function createProtocol(name: string): Promise<LockProtocol> {
  const p = mapProtocol(await protocolCall<RawProtocol>('POST', '/api/protocols', { name }, '新建协议失败'))
  announceProtocolsChanged()
  return p
}

export async function renameProtocol(id: string, name: string): Promise<LockProtocol> {
  const p = mapProtocol(await protocolCall<RawProtocol>('PATCH', protocolPath(id), { name }, '改名失败'))
  announceProtocolsChanged()
  return p
}

/** 删掉是藏起来，历史局还在。正在进行的那一份要先结束这一局（界面上拦） */
export async function deleteProtocol(id: string): Promise<void> {
  await protocolCall<null>('DELETE', protocolPath(id), undefined, '删除协议失败')
  announceProtocolsChanged()
}

/** 电脑上进行中的一局；没有是 null */
export async function fetchCurrentSession(): Promise<LockSession | null> {
  const r = await protocolCall<RawSession | null>('GET', '/api/protocol-session', undefined, '读取这一局失败')
  return r ? mapSession(r) : null
}

/** 软 / 中锁：第一次 = 申请结束（开始冷却），冷却到了再调 = 真结束；硬锁到点前会报错 */
export async function requestStop(): Promise<LockSession> {
  return mapSession(await protocolCall<RawSession>('POST', '/api/protocol-session/stop', undefined, '结束这一局失败'))
}

export async function cancelStop(): Promise<LockSession> {
  return mapSession(await protocolCall<RawSession>('POST', '/api/protocol-session/stop/cancel', undefined, '撤回失败'))
}

export async function fetchSessionsForDate(date: Date): Promise<LockSession[]> {
  const raw = await protocolCall<RawSession[]>('GET', `/api/protocol-sessions?date=${toLocalDateStr(date)}`, undefined, '读取这天的局失败')
  return raw.map(mapSession)
}

export async function fetchIntercepts(sessionId: string): Promise<LockIntercept[]> {
  return protocolCall<LockIntercept[]>('GET', `/api/protocol-sessions/${encodeURIComponent(sessionId)}/intercepts`, undefined, '读取拦截记录失败')
}

/** 电脑上近几天各应用用了多久（exe 名），名单挑选面板的候选 */
export async function fetchAppUsage(days: number): Promise<AppUsage[]> {
  return protocolCall<AppUsage[]>('GET', `/api/protocol-app-usage?days=${days}`, undefined, '读取电脑应用用时失败')
}
