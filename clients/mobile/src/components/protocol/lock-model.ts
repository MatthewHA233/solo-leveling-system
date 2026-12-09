// ══════════════════════════════════════════════
// 协议志 · 这一局的纯函数（对应桌面端 components/protocol/lock/lock-model.ts）
//   一局的强度说明（软 / 中 / 硬）、本地时间解析、几点、多久。
//   差异：只搬了「这一局」卡片用得到的几样；有效时长（tallyFocus）要电脑的感知数据，手机拿不到，没搬；
//   网站写法、判断模型显示名是旧白名单锁和灰色判断用的，手机不做。
//   多一个 sessionOrigin：这一局是协议开的、浮岛带的、还是监督规则开的（桌面端靠左栏看得出来，手机上写一句）。
// ══════════════════════════════════════════════

import type { LockSession, LockStrength } from '../../lib/protocol/protocol-api'

export const LOCK_STRENGTH_META: Readonly<Record<LockStrength, { readonly label: string; readonly desc: string }>> = {
  soft: { label: '软', desc: '想结束要先申请，等 1 分钟冷却' },
  firm: { label: '中', desc: '想结束要先申请，等 10 分钟冷却' },
  hard: { label: '硬', desc: '定好的时间到之前结束不了（必须定时）' },
}

/** 「YYYY-MM-DD HH:MM:SS」→ Date（Hermes 不认中间的空格，换成 T） */
export function parseLocalTime(s: string): Date {
  return new Date(s.slice(0, 19).replace(' ', 'T'))
}

export function formatClock(s: string): string {
  return s.slice(11, 16)
}

export function formatDuration(totalSeconds: number): string {
  const mins = Math.max(0, Math.floor(totalSeconds / 60))
  const h = Math.floor(mins / 60)
  const m = mins % 60
  if (h === 0) return `${m} 分`
  return m === 0 ? `${h} 小时` : `${h} 小时 ${m} 分`
}

/** 这一局从哪来：协议 / 浮岛带的锁（island:<id>）/ 监督规则开的（rule:<ids>） */
export function sessionOrigin(session: Pick<LockSession, 'protocolId'>): 'protocol' | 'island' | 'rule' {
  if (session.protocolId.startsWith('island:')) return 'island'
  if (session.protocolId.startsWith('rule:')) return 'rule'
  return 'protocol'
}
