// ══════════════════════════════════════════════
// 协议志（手机）几处共用的小件：语气色、线条小图标、提示条、底部弹层、栏目小标题。
//   对应桌面端 components/protocol/lock/lock.css、charter/charter.css 里的 pl-hint / pl-warn / pl-error / pl-fold 这些共用样式。
//   差异：桌面端是钛合金深色机体 + 橙色指示灯；手机端走浅色克制主题（theme.ts），选中和「正在管」用主强调蓝，
//   提醒用一道暗琥珀色，不用发光和渐变。图标路径取自桌面端在用的 lucide。
// ══════════════════════════════════════════════

import type { ReactNode } from 'react'
import { useEffect, useRef } from 'react'
import { Animated, Dimensions, Easing, Modal, Pressable, StyleSheet, Text, View } from 'react-native'
import Svg, { Line, Path } from 'react-native-svg'
import { alpha, theme } from '../../theme'

/** 状态语气：正在管 = 主强调蓝；要注意 = 暗琥珀；平常 = 次要字；不算数 = 弱字 */
export const pTone = {
  live: theme.accent,
  warn: '#A8640F',
  ok: theme.inkSoft,
  dim: theme.inkFaint,
}

// ── 图标 ──

interface IconProps {
  readonly size?: number
  readonly color?: string
}

function IconBase({ size = 16, color = theme.inkSoft, children }: IconProps & { children: ReactNode }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      {children}
    </Svg>
  )
}

export function IconPlus(p: IconProps) {
  return (
    <IconBase {...p}>
      <Line x1={12} y1={5} x2={12} y2={19} />
      <Line x1={5} y1={12} x2={19} y2={12} />
    </IconBase>
  )
}

export function IconX(p: IconProps) {
  return (
    <IconBase {...p}>
      <Line x1={18} y1={6} x2={6} y2={18} />
      <Line x1={6} y1={6} x2={18} y2={18} />
    </IconBase>
  )
}

export function IconChevron({ open = false, ...p }: IconProps & { open?: boolean }) {
  return (
    <IconBase {...p}>
      <Path d={open ? 'm6 9 6 6 6-6' : 'm9 18 6-6-6-6'} />
    </IconBase>
  )
}

export function IconTrash(p: IconProps) {
  return (
    <IconBase {...p}>
      <Path d="M3 6h18" />
      <Path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
      <Path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
    </IconBase>
  )
}

// ── 提示条 ──

/** 一行提示：error = 出错（红）；offline = 电脑连不上（灰底）。可带一个动作键（重试）和关闭 */
export function Banner({ text, tone = 'error', actionLabel, onAction, onClose }: {
  readonly text: string
  readonly tone?: 'error' | 'offline'
  readonly actionLabel?: string
  readonly onAction?: () => void
  readonly onClose?: () => void
}) {
  const offline = tone === 'offline'
  return (
    <View style={[styles.banner, offline ? styles.bannerOffline : styles.bannerError]}>
      <Text style={[styles.bannerText, { color: offline ? theme.ink : theme.danger }]}>{text}</Text>
      {actionLabel && onAction && (
        <Pressable hitSlop={8} onPress={onAction} style={styles.bannerAction}>
          <Text style={styles.bannerActionText}>{actionLabel}</Text>
        </Pressable>
      )}
      {onClose && (
        <Pressable hitSlop={10} onPress={onClose} accessibilityLabel="关闭提示">
          <IconX size={14} color={offline ? theme.inkSoft : theme.danger} />
        </Pressable>
      )}
    </View>
  )
}

/** 错误文字里看出是不是连不上电脑（hook 只交出字的时候用） */
export function looksOffline(text: string | null): boolean {
  return !!text && /不可达|没有配对|连不上|timeout|Network request failed|Aborted/i.test(text)
}

/** 连不上电脑时说的话：没配对单独说怎么办 */
export function offlineText(text: string | null): string {
  if (text && /没有配对/.test(text)) return '还没有配对电脑：协议存在电脑上，在感知层页面配对以后才能看和改'
  return `电脑连不上${text ? `：${text}` : ''}`
}

/** 读不到东西时占位：一句话 + 重试 */
export function LoadState({ error, onRetry }: { readonly error: string | null; readonly onRetry?: () => void }) {
  if (!error) return <Text style={styles.loading}>读取中…</Text>
  const offline = looksOffline(error)
  return (
    <Banner
      tone={offline ? 'offline' : 'error'}
      text={offline ? offlineText(error) : error}
      actionLabel={onRetry ? '重试' : undefined}
      onAction={onRetry}
    />
  )
}

// ── 栏目小标题 ──

export function SectionLabel({ children, right }: { readonly children: ReactNode; readonly right?: ReactNode }) {
  return (
    <View style={styles.sectionRow}>
      <Text style={styles.sectionLabel}>{children}</Text>
      {right}
    </View>
  )
}

/** 折叠小标题（改动记录、今天）：箭头 + 字 */
export function FoldButton({ open, label, onPress }: { readonly open: boolean; readonly label: string; readonly onPress: () => void }) {
  return (
    <Pressable onPress={onPress} hitSlop={8} style={styles.fold} accessibilityState={{ expanded: open }}>
      <IconChevron open={open} size={13} color={theme.inkSoft} />
      <Text style={styles.foldText}>{label}</Text>
    </Pressable>
  )
}

// ── 底部弹层 ──

export function Sheet({ visible, onClose, title, hint, height = '78%', children }: {
  readonly visible: boolean
  readonly onClose: () => void
  readonly title: string
  readonly hint?: string
  readonly height?: `${number}%`
  readonly children: ReactNode
}) {
  // 蒙版原地淡入，面板从底部滑上来（同 daynight/PlanSheet）
  const slide = useRef(new Animated.Value(0)).current
  useEffect(() => {
    if (!visible) return
    slide.setValue(0)
    Animated.timing(slide, { toValue: 1, duration: 240, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start()
  }, [visible, slide])
  const offset = Dimensions.get('window').height * 0.3

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} onPress={onClose} />
        <Animated.View
          style={[
            styles.sheet,
            { height },
            { transform: [{ translateY: slide.interpolate({ inputRange: [0, 1], outputRange: [offset, 0] }) }] },
          ]}
        >
          <View style={styles.handle} />
          <View style={styles.sheetHead}>
            <Text style={styles.sheetTitle}>{title}</Text>
            <Pressable hitSlop={12} onPress={onClose} accessibilityLabel="关闭">
              <IconX size={18} color={theme.inkSoft} />
            </Pressable>
          </View>
          {hint ? <Text style={styles.sheetHint}>{hint}</Text> : null}
          <View style={styles.sheetBody}>{children}</View>
        </Animated.View>
      </View>
    </Modal>
  )
}

export const protocolStyles = StyleSheet.create({
  hint: { fontSize: 12, lineHeight: 18, color: theme.inkFaint },
  /** 一份协议的名字（呈现和制定一样大） */
  docTitle: { fontSize: 26, fontWeight: '800', lineHeight: 34, color: theme.ink, letterSpacing: 0.3 },
  /** 制定里每一步的标题（一、为什么 / 二、约定哪几条 …） */
  stepTitle: { fontSize: 18, fontWeight: '800', color: theme.ink },
  warn: { fontSize: 12.5, lineHeight: 19, color: pTone.warn },
  card: {
    backgroundColor: theme.surface, borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
    paddingHorizontal: 16, paddingVertical: 14,
  },
  input: {
    minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10,
    backgroundColor: theme.sunk, fontSize: 14, color: theme.ink,
  },
})

const styles = StyleSheet.create({
  banner: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10,
  },
  bannerError: { backgroundColor: alpha(theme.danger, 0.07) },
  bannerOffline: { backgroundColor: theme.sunk },
  bannerText: { flex: 1, fontSize: 12.5, lineHeight: 18 },
  bannerAction: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8, backgroundColor: theme.surface },
  bannerActionText: { fontSize: 12.5, fontWeight: '700', color: theme.accent },
  loading: { fontSize: 13, color: theme.inkFaint, paddingVertical: 12 },

  sectionRow: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 8, paddingHorizontal: 2 },
  sectionLabel: { fontSize: 12.5, fontWeight: '700', color: theme.inkSoft, letterSpacing: 0.5 },

  fold: { flexDirection: 'row', alignItems: 'center', gap: 4, alignSelf: 'flex-start', paddingVertical: 4 },
  foldText: { fontSize: 12.5, color: theme.inkSoft, fontWeight: '600', letterSpacing: 0.5 },

  backdrop: { flex: 1, backgroundColor: 'rgba(20, 21, 26, 0.35)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: theme.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingHorizontal: 16 },
  handle: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: theme.line, marginTop: 10, marginBottom: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12 },
  sheetTitle: { flex: 1, fontSize: 17, fontWeight: '700', color: theme.ink },
  sheetHint: { fontSize: 12, lineHeight: 18, color: theme.inkFaint, marginTop: 4 },
  sheetBody: { flex: 1, marginTop: 12, paddingBottom: 8 },
})
