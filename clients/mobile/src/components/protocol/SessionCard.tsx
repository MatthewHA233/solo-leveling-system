// ══════════════════════════════════════════════
// 协议志（手机）· 电脑上进行中的这一局（对应桌面端 components/protocol/lock/SessionPanel.tsx）
//   名字、几点开局、进行多久、到几点还剩多久、强度。
//   结束按强度走：软 / 中先「结束这一局」= 申请，冷却倒计时里能撤回，冷却到了「确认结束」；
//   硬锁到点前没有结束键，只写几点之前不能结束。冷却由电脑把关，这里的倒计时只是照 can_stop_at 算给人看。
//   「今天」默认收起（不当记分牌）。
//   差异：桌面端在右边整块主舞台，手机上是协议列表上面的一张卡；
//     「今天」只有开了几局、拦下几次（专注时长要电脑的感知数据，手机拿不到）；
//     没有专注锁扩展在线检查（那是电脑上 Chrome 扩展的事）；
//     桌面端的「改白名单（下一局生效）」换成「看这份协议」（协议早就不带名单了）；
//     浮岛带的锁、监督规则开的局多写一句从哪来。
// ══════════════════════════════════════════════

import { useEffect, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { LockSession } from '../../lib/protocol/protocol-api'
import { fonts, theme } from '../../theme'
import { Key } from '../daynight/plan-ui'
import { formatClock, formatDuration, LOCK_STRENGTH_META, parseLocalTime, sessionOrigin } from './lock-model'
import { FoldButton, protocolStyles, pTone } from './protocol-ui'

const SLOW_TICK_MS = 30_000
const FAST_TICK_MS = 1_000

/** 「今天」展开没有：这一次打开应用里记住就够了 */
let tallyOpenMemo = false

export interface SessionCardProps {
  readonly session: LockSession
  readonly todaySessions: readonly LockSession[]
  readonly onStop: () => Promise<void>
  readonly onCancel: () => Promise<void>
  /** 这一局是某份协议开的、协议还在：去看它 */
  readonly onOpenProtocol?: () => void
}

export default function SessionCard({ session, todaySessions, onStop, onCancel, onOpenProtocol }: SessionCardProps) {
  const [open, setOpen] = useState(tallyOpenMemo)
  const [now, setNow] = useState(() => new Date())
  const [busy, setBusy] = useState(false)

  const canStopAt = session.canStopAt ? parseLocalTime(session.canStopAt) : null
  const cooling = session.strength !== 'hard' && session.stopRequestedAt !== null && canStopAt !== null && now < canStopAt

  // 冷却倒计时按秒走，平时半分钟走一格（已进行多久只显示到分钟）
  useEffect(() => {
    setNow(new Date())
    const timer = setInterval(() => setNow(new Date()), cooling ? FAST_TICK_MS : SLOW_TICK_MS)
    return () => clearInterval(timer)
  }, [cooling])

  const toggle = () => {
    tallyOpenMemo = !open
    setOpen(!open)
  }

  const act = async (fn: () => Promise<void>) => {
    setBusy(true)
    try { await fn() } finally { setBusy(false) }
  }

  const started = parseLocalTime(session.startedAt)
  const elapsed = (now.getTime() - started.getTime()) / 1000
  const plannedEnd = session.plannedEndAt ? parseLocalTime(session.plannedEndAt) : null
  const remaining = plannedEnd ? (plannedEnd.getTime() - now.getTime()) / 1000 : null
  const coolLeft = cooling && canStopAt ? Math.max(0, Math.ceil((canStopAt.getTime() - now.getTime()) / 1000)) : 0
  const intercepts = todaySessions.reduce((s, x) => s + x.interceptCount, 0)
  const origin = sessionOrigin(session)
  const originText = origin === 'island'
    ? '浮岛 / 日程带的锁：名单里的拦'
    : origin === 'rule'
      ? `监督规则开的${session.mode === 'allow' ? '，白名单：名单之外都拦' : '，名单里的拦'}`
      : null

  return (
    <View style={protocolStyles.card}>
      <View style={styles.labelRow}>
        <View style={styles.liveDot} />
        <Text style={styles.label}>这一局 · 电脑上</Text>
      </View>
      <Text style={styles.name}>{session.protocolName}</Text>
      {originText && <Text style={[protocolStyles.hint, styles.origin]}>{originText}</Text>}

      <View style={styles.meta}>
        <Text style={styles.metaLine}>
          <Text style={styles.num}>{formatClock(session.startedAt)}</Text> 开局 · 已进行 <Text style={styles.num}>{formatDuration(elapsed)}</Text>
        </Text>
        {plannedEnd && remaining !== null && (
          <Text style={styles.metaLine}>
            到 <Text style={styles.num}>{formatClock(session.plannedEndAt ?? '')}</Text> · 还剩 <Text style={styles.num}>{formatDuration(remaining)}</Text>
          </Text>
        )}
        <Text style={styles.metaLine}>
          强度 <Text style={styles.num}>{LOCK_STRENGTH_META[session.strength].label}</Text>
          <Text style={styles.metaSoft}>  {LOCK_STRENGTH_META[session.strength].desc}</Text>
        </Text>
      </View>

      <View style={styles.stop}>
        {session.strength === 'hard' ? (
          <Text style={styles.hardText}>硬锁：{formatClock(session.plannedEndAt ?? '')} 之前不能结束</Text>
        ) : session.stopRequestedAt === null ? (
          <Key label="结束这一局" disabled={busy} onPress={() => void act(onStop)} />
        ) : (
          <>
            {cooling ? (
              <Text style={styles.coolText}>
                冷却中，还要等 <Text style={styles.num}>{Math.floor(coolLeft / 60)}:{String(coolLeft % 60).padStart(2, '0')}</Text>
              </Text>
            ) : (
              <Pressable
                disabled={busy}
                onPress={() => void act(onStop)}
                style={({ pressed }) => [styles.dangerKey, (pressed || busy) && styles.pressed]}
              >
                <Text style={styles.dangerKeyText}>确认结束</Text>
              </Pressable>
            )}
            <Key label="撤回，接着做" disabled={busy} onPress={() => void act(onCancel)} />
          </>
        )}
      </View>

      <View style={styles.rule} />
      <View style={styles.foot}>
        <FoldButton open={open} label="今天" onPress={toggle} />
        {onOpenProtocol && (
          <Pressable hitSlop={8} onPress={onOpenProtocol}>
            <Text style={styles.link}>看这份协议</Text>
          </Pressable>
        )}
      </View>
      {open && (
        <View style={styles.tally}>
          <Text style={styles.metaLine}>开了 <Text style={styles.num}>{todaySessions.length}</Text> 局</Text>
          {intercepts > 0 && <Text style={styles.metaLine}>拦下 <Text style={styles.num}>{intercepts}</Text> 次</Text>}
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  labelRow: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: pTone.live },
  label: { fontSize: 12, fontWeight: '700', letterSpacing: 1.5, color: pTone.live },
  name: { fontSize: 22, fontWeight: '800', color: theme.ink, marginTop: 6, lineHeight: 29 },
  origin: { marginTop: 2 },
  meta: { marginTop: 10, gap: 3 },
  metaLine: { fontSize: 13.5, lineHeight: 20, color: theme.inkSoft },
  metaSoft: { fontSize: 12, color: theme.inkFaint },
  num: { fontFamily: fonts.mono, fontSize: 13, color: theme.ink, fontWeight: '600' },
  stop: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginTop: 14 },
  hardText: { fontSize: 13, color: theme.inkSoft },
  coolText: { fontSize: 13, color: pTone.warn },
  dangerKey: {
    minHeight: 36, paddingHorizontal: 14, borderRadius: 10,
    alignItems: 'center', justifyContent: 'center', backgroundColor: theme.danger,
  },
  dangerKeyText: { fontSize: 13, fontWeight: '700', color: '#FFFFFF' },
  pressed: { opacity: 0.7 },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line, marginTop: 14, marginBottom: 8 },
  foot: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  link: { fontSize: 13, fontWeight: '600', color: theme.accent },
  tally: { flexDirection: 'row', gap: 18, marginTop: 6 },
})
