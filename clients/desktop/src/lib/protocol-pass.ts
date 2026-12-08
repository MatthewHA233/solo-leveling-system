// ══════════════════════════════════════════════
// 协议志 · 小道（后端 src-tauri/src/protocol_pass.rs，规则在它的文件头）和判断记录的取数
//   开小道只有 Fairy 的工具调（主人要开口说理由），界面上没有「开」的按钮；界面只在复盘页看记录
//   usePassEvents：判断模型看着小道跑偏了 / 把它收回了，给 Fairy 留一条后台通知，让它去问主人
// ══════════════════════════════════════════════

import { useEffect } from 'react'
import { listen } from '@tauri-apps/api/event'
import { enqueueTaskNotice } from './agent/message-queue'
import { API_BASE } from './local-api'

export type PassKind = 'app' | 'site'

export interface ProtocolPass {
  readonly id: string
  readonly sessionName: string
  readonly kind: PassKind
  readonly target: string
  readonly reason: string
  readonly openedAt: string
  readonly closedAt: string | null
  /** fairy = Fairy 收的 / drift = 连着跑偏自动收的 / session = 那一局结束 */
  readonly closeReason: string | null
  readonly driftCount: number
}

export interface DayJudgment {
  readonly at: string
  readonly app: string
  readonly host: string | null
  readonly title: string
  readonly choice: string
  readonly confidence: number
  /** on / adjacent / off = 有把握的判断；unsure = 没把握 */
  readonly verdict: string
  /** none / warn 提醒了 / squeeze 收起了窗口 / ask 小道跑偏、让 Fairy 去问 / close 小道收回 */
  readonly action: string
  readonly sessionName: string
}

interface RawPass {
  id: string
  session_name: string
  kind: string
  target: string
  reason: string
  opened_at: string
  closed_at: string | null
  close_reason: string | null
  drift_count: number
}

interface RawJudgment {
  at: string
  app: string
  host: string | null
  title: string
  choice: string
  confidence: number
  verdict: string
  action: string
  session_name: string
}

interface ApiResponse<T> {
  success: boolean
  data?: T
  error?: string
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

const mapPass = (r: RawPass): ProtocolPass => ({
  id: r.id,
  sessionName: r.session_name,
  kind: r.kind === 'site' ? 'site' : 'app',
  target: r.target,
  reason: r.reason,
  openedAt: r.opened_at,
  closedAt: r.closed_at,
  closeReason: r.close_reason,
  driftCount: r.drift_count,
})

export async function openPass(target: string, reason: string, kind?: PassKind): Promise<ProtocolPass> {
  return mapPass(await call<RawPass>('/api/protocol-passes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target, reason, kind }),
  }))
}

export async function closePass(id: string): Promise<ProtocolPass> {
  return mapPass(await call<RawPass>(`/api/protocol-passes/${encodeURIComponent(id)}/close`, { method: 'POST' }))
}

/** 某天开过的小道（YYYY-MM-DD）；不给 = 现在还开着的 */
export async function fetchPasses(day?: string): Promise<ProtocolPass[]> {
  return (await call<RawPass[]>(`/api/protocol-passes${day ? `?date=${day}` : ''}`)).map(mapPass)
}

export async function fetchDayJudgments(day: string): Promise<DayJudgment[]> {
  return (await call<RawJudgment[]>(`/api/protocol-judgments?date=${day}`)).map((r) => ({
    at: r.at, app: r.app, host: r.host, title: r.title, choice: r.choice, confidence: r.confidence,
    verdict: r.verdict, action: r.action, sessionName: r.session_name,
  }))
}

export const PASS_CLOSE_TEXT: Readonly<Record<string, string>> = {
  fairy: 'Fairy 收回',
  drift: '连着跑偏，自动收回',
  session: '那一局结束',
}

// ── 小道跑偏 / 被收回：让 Fairy 开口 ──

const PASS_EVENT = 'protocol:pass-event'

interface PassEvent {
  kind: 'drift' | 'closed'
  pass_id: string
  target: string
  reason: string
  title: string
}

/** 只在主窗口挂一份 */
export function usePassEvents(): void {
  useEffect(() => {
    let cancelled = false
    let unlisten: (() => void) | null = null
    listen<PassEvent>(PASS_EVENT, ({ payload: e }) => {
      const text = e.kind === 'closed'
        ? `给「${e.target}」开的小道（理由：${e.reason}）连着几次都被判断模型看成跑偏，已经自动收回，现在又锁上了。最后看到的是「${e.title}」。跟主人说一声；主人说确实还要用，问清理由再用 OpenSidePath 重开。`
        : `给「${e.target}」开的小道（理由：${e.reason}），判断模型看现在的内容「${e.title}」像是跑偏了。现在就问主人：是判断错了吗？这段内容和理由是什么关系？主人说得通，用 OpenSidePath 带上更准的理由再开一次（会把跑偏的计数清零）；说不通或主人认了，用 CloseSidePath 收回（小道 id ${e.pass_id}）。不问的话再跑偏几次会自动收回。`
      enqueueTaskNotice(`pass:${e.pass_id}`, text)
    })
      .then((off) => { if (cancelled) off(); else unlisten = off })
      .catch((err) => console.warn('[ProtocolPass] 监听小道事件失败', err))
    return () => {
      cancelled = true
      unlisten?.()
    }
  }, [])
}
