// ══════════════════════════════════════════════
// 协议志（手机）· 手机这边：这台手机自己执行监督规则的状态（lib/watch-native.ts）
//   桌面端没有对应的界面（电脑执行时「这一局」面板 SessionPanel 和 ProtocolNow 的「电脑」几行就是它的状态）。
//   一张小卡：
//     总开关「在这台手机上执行」（默认关，打开前先确认一次）；
//     关着只显示开关和说明；开着显示此刻在管哪几条、今天拦了几次、最近一次拦下了什么、
//     规则多久前从本机协议志读到（和电脑互相同步）；无障碍没开时提示去开（拦截靠感知层那个无障碍服务）。
//   原生模块还没装进 APK（available=false）时只写一句这个版本还不能在手机上执行。
//   状态靠原生广播 + 回到前台时重读（从系统设置开完无障碍回来要马上看到）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react'
import { AppState, Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import { openAccessibilitySettings } from '../../lib/perception'
import { STRENGTH_META } from '../../lib/protocol/watch-rules-api'
import { whenText } from '../../lib/protocol/watch-rule-time'
import { getWatchStatus, setWatchEnabled, subscribeWatchStatus, type WatchStatus } from '../../lib/watch-native'
import { alpha, theme } from '../../theme'
import ConfirmDialog from '../ConfirmDialog'
import { parseLocalTime } from './lock-model'
import { protocolStyles, pTone } from './protocol-ui'

const TICK_MS = 30_000
const ENABLE_DESC = '打开后，规则名单里的手机应用到点会被拦；锁屏强度的规则到点会盖上锁屏，只能用 Solevup、电话和白名单里的应用'

function agoText(at: string, now: Date): string {
  const min = Math.floor((now.getTime() - parseLocalTime(at).getTime()) / 60_000)
  if (min < 1) return '刚刚'
  if (min < 60) return `${min} 分钟前`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h} 小时前` : `${Math.floor(h / 24)} 天前`
}

export default function PhoneWatchCard() {
  const [status, setStatus] = useState<WatchStatus | null>(null)
  const [now, setNow] = useState(() => new Date())
  const [confirmOn, setConfirmOn] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const read = useCallback(() => {
    getWatchStatus().then((s) => { setStatus(s); setNow(new Date()) }).catch(() => { /* 读不到就留着上一次的 */ })
  }, [])

  useEffect(() => {
    read()
    const unsub = subscribeWatchStatus(read)
    const app = AppState.addEventListener('change', (s) => { if (s === 'active') read() })
    const timer = setInterval(() => setNow(new Date()), TICK_MS)
    return () => {
      unsub()
      app.remove()
      clearInterval(timer)
    }
  }, [read])

  const apply = async (on: boolean) => {
    setSwitching(true)
    setError(null)
    try {
      await setWatchEnabled(on)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSwitching(false)
      read()
    }
  }

  const onToggle = (on: boolean) => {
    if (on) setConfirmOn(true)
    else void apply(false)
  }

  if (!status) return null

  if (!status.available) {
    return (
      <View style={protocolStyles.card}>
        <Text style={styles.title}>手机这边</Text>
        <Text style={[protocolStyles.hint, styles.gap]}>这个版本还不能在手机上执行监督规则。更新以后，规则名单里的安卓应用到点也会被拦。</Text>
      </View>
    )
  }

  const pausedUntil = status.pausedUntil ? parseLocalTime(status.pausedUntil) : null
  const paused = pausedUntil !== null && pausedUntil > now

  return (
    <View style={protocolStyles.card}>
      <View style={styles.head}>
        <View style={styles.headText}>
          <Text style={styles.title}>在这台手机上执行</Text>
          {!status.enabled && <Text style={[protocolStyles.hint, styles.gap]}>{ENABLE_DESC}</Text>}
        </View>
        <Switch
          value={status.enabled}
          disabled={switching}
          onValueChange={onToggle}
          trackColor={{ false: theme.line, true: alpha(theme.accent, 0.45) }}
          thumbColor={status.enabled ? theme.accent : '#FFFFFF'}
          accessibilityLabel="在这台手机上执行"
        />
      </View>
      {error && <Text style={[styles.errorText, styles.gap]}>{error}</Text>}

      {status.enabled && (
        <View style={styles.body}>
          {!status.accessibility && (
            <View style={styles.warnRow}>
              <Text style={[protocolStyles.warn, styles.flex]}>无障碍没开，手机拦不了</Text>
              <Pressable hitSlop={8} onPress={() => void openAccessibilitySettings()} style={styles.warnBtn}>
                <Text style={styles.warnBtnText}>去打开</Text>
              </Pressable>
            </View>
          )}

          {paused && pausedUntil && (
            <Text style={styles.line}>手机上暂停了，到 {whenText(pausedUntil, now)} 再接着管</Text>
          )}

          {status.active.length === 0 ? (
            <Text style={styles.lineSoft}>此刻手机上没有在管的规则</Text>
          ) : (
            status.active.map((r) => (
              <View key={r.ruleId} style={styles.ruleRow}>
                <View style={[styles.dot, { backgroundColor: paused ? theme.inkFaint : pTone.live }]} />
                <Text style={styles.ruleName} numberOfLines={1}>{r.ruleName}</Text>
                <Text style={styles.ruleMeta} numberOfLines={1}>
                  {STRENGTH_META[r.strength].label} · 到{whenText(parseLocalTime(r.until), now)} · {r.apps} 个应用
                </Text>
              </View>
            ))
          )}

          <View style={styles.statRow}>
            <Text style={styles.line}>今天拦了 <Text style={styles.num}>{status.blockedToday}</Text> 次</Text>
            {status.lastBlock && (
              <Text style={styles.lineSoft} numberOfLines={1}>
                {`最近 ${status.lastBlock.at.slice(11, 16)} 拦下 ${status.lastBlock.label || status.lastBlock.pkg}`}
              </Text>
            )}
          </View>

          <Text style={protocolStyles.hint}>
            {status.snapshotAt ? `规则 ${agoText(status.snapshotAt, now)}从本机协议志读到` : '还没读到过规则'}
            {status.snapshotError ? `；上次没读到（${status.snapshotError}），照最后一份执行` : ''}
          </Text>
        </View>
      )}

      <ConfirmDialog
        open={confirmOn}
        title="在这台手机上执行？"
        body={`${ENABLE_DESC}。拦截靠无障碍服务，要先开着它。`}
        confirmText="打开"
        cancelText="先不开"
        onCancel={() => setConfirmOn(false)}
        onConfirm={() => {
          setConfirmOn(false)
          void apply(true)
        }}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  headText: { flex: 1 },
  title: { fontSize: 15, fontWeight: '700', color: theme.ink },
  gap: { marginTop: 4 },
  flex: { flex: 1 },
  errorText: { fontSize: 12, color: theme.danger },
  body: { marginTop: 12, paddingTop: 12, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line, gap: 8 },
  warnRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10, backgroundColor: alpha(pTone.warn, 0.08),
  },
  warnBtn: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, backgroundColor: theme.surface },
  warnBtnText: { fontSize: 12.5, fontWeight: '700', color: pTone.warn },
  ruleRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  ruleName: { flexShrink: 1, fontSize: 14, fontWeight: '700', color: theme.ink },
  ruleMeta: { flex: 1, fontSize: 12.5, color: theme.inkSoft },
  statRow: { gap: 2 },
  line: { fontSize: 13, lineHeight: 19, color: theme.inkSoft },
  lineSoft: { fontSize: 12.5, lineHeight: 18, color: theme.inkFaint },
  num: { fontSize: 13, fontWeight: '700', color: theme.ink },
})
