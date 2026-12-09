// ══════════════════════════════════════════════
// 监督规则几个界面共用的小件（桌面端没有单独的这个文件，对应的是 desktop rules/rules.css 里的那几样）：
//   RuleSheetFrame：底部弹层的壳（蒙版淡入、面板从底部滑上来、上面一根把手、标题和「完成」），和 daynight/PlanSheet 一个样子。
//   CommitInput：失焦或按回车才把字交出去（桌面端是 defaultValue + onBlur）；弹层关掉、框被收起时没交的字也照样交出去，
//                手机上点别处不一定会让输入框失焦，所以不能只靠 onBlur。
//   EntryMark / PlatformBadge：名单条目前面的图标和「手机 / 电脑 / 网站 / 分类」的标记，
//                手机应用用手机上的图标（perception.getAppIcons），电脑应用经局域网取电脑感知层存的 exe 图标。
//   差异：桌面端是深色钛合金，手机端走浅色克制主题（theme.ts）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Animated, Dimensions, Easing, Image, KeyboardAvoidingView, Modal, Platform, Pressable, StyleSheet, Text, TextInput, View,
  type DimensionValue, type TextInputProps,
} from 'react-native'
import { desktopAuthedSource } from '../../../lib/desktop-api'
import { getAppIcons } from '../../../lib/perception'
import { PLATFORM_META, type PresetEntry } from '../../../lib/protocol/watch-rules-api'
import { alpha, theme } from '../../../theme'

/** 规则这一套里用到的几种颜色（浅底上可读，不发光） */
export const ruleTone = {
  live: '#C2772E',
  tag: { bg: '#F3E7CC', ink: '#8A6416' },
  site: { bg: '#DCEFE8', ink: '#2C6E5A' },
  app: { bg: theme.sunk, ink: theme.inkSoft },
}

// ── 底部弹层 ──

const SLIDE_MS = 260

export function RuleSheetFrame({ visible = true, title, subtitle, closeLabel = '完成', height = '88%', onClose, children }: {
  visible?: boolean
  title: string
  subtitle?: string
  closeLabel?: string
  height?: DimensionValue
  onClose: () => void
  children: ReactNode
}) {
  const slide = useRef(new Animated.Value(0)).current
  useEffect(() => {
    if (!visible) return
    slide.setValue(0)
    Animated.timing(slide, { toValue: 1, duration: SLIDE_MS, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start()
  }, [visible, slide])
  const offset = Dimensions.get('window').height * 0.3

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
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
            <View style={styles.head}>
              <View style={styles.headText}>
                <Text style={styles.title} numberOfLines={1}>{title}</Text>
                {subtitle ? <Text style={styles.subtitle} numberOfLines={1}>{subtitle}</Text> : null}
              </View>
              <Pressable hitSlop={10} onPress={onClose} style={({ pressed }) => [styles.close, pressed && styles.pressed]}>
                <Text style={styles.closeText}>{closeLabel}</Text>
              </Pressable>
            </View>
            <View style={styles.flex}>{children}</View>
          </Animated.View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  )
}

// ── 失焦才交出去的输入框 ──

type CommitInputProps = Omit<TextInputProps, 'value' | 'defaultValue' | 'onChangeText' | 'onBlur' | 'onSubmitEditing'> & {
  value: string
  /** 把框里的字交出去：返回之后框里留着显示的字（比如「0730」→「07:30」）；返回 null = 不收，退回原来的值 */
  onCommit: (text: string) => string | null
}

export function CommitInput({ value, onCommit, ...rest }: CommitInputProps) {
  const [text, setText] = useState(value)
  const textRef = useRef(value)
  /** 最近一次从外面拿到的值 */
  const synced = useRef(value)
  /** 最近一次交出去的字：回车和失焦会接连触发，同一份不交两次 */
  const committed = useRef<string | null>(null)
  const commitRef = useRef(onCommit)
  useEffect(() => { commitRef.current = onCommit })

  useEffect(() => {
    if (value === synced.current) return
    synced.current = value
    committed.current = null
    textRef.current = value
    setText(value)
  }, [value])

  const commit = useCallback(() => {
    const raw = textRef.current
    if (raw === synced.current || raw === committed.current) return
    const kept = commitRef.current(raw)
    const shown = kept ?? synced.current
    committed.current = kept
    textRef.current = shown
    setText(shown)
  }, [])

  // 弹层关掉、限制面板收起：框没失焦就被拿走了，没交的字照样交出去
  useEffect(() => () => commit(), [commit])

  return (
    <TextInput
      placeholderTextColor={theme.inkFaint}
      {...rest}
      value={text}
      onChangeText={(t) => { textRef.current = t; setText(t) }}
      onBlur={commit}
      onSubmitEditing={commit}
    />
  )
}

// ── 条目的图标和平台标记 ──

/** 手机应用的图标（包名 → base64 PNG，空串 = 取不到），整个应用里共用一份 */
const phoneIconCache = new Map<string, string>()

export function usePhoneIcons(pkgs: readonly string[]): ReadonlyMap<string, string> {
  const [, bump] = useState(0)
  const key = pkgs.join('\n')
  useEffect(() => {
    const missing = key ? key.split('\n').filter((p) => !phoneIconCache.has(p)) : []
    if (missing.length === 0) return
    let alive = true
    getAppIcons(missing)
      .then((icons) => {
        for (const p of missing) phoneIconCache.set(p, icons[p] ?? '')
        if (alive) bump((n) => n + 1)
      })
      .catch(() => { for (const p of missing) phoneIconCache.set(p, '') })
    return () => { alive = false }
  }, [key])
  return phoneIconCache
}

export interface DesktopIconSource {
  readonly uri: string
  readonly headers: Record<string, string>
}

/** 电脑应用的图标从电脑感知层取（GET /api/perception/app-icon?name=<exe 名>，要令牌）；连不上是 null，图标退回字牌 */
export function useDesktopIconSource(enabled: boolean): DesktopIconSource | null {
  const [src, setSrc] = useState<DesktopIconSource | null>(null)
  useEffect(() => {
    if (!enabled) return
    let alive = true
    desktopAuthedSource('/api/perception/app-icon')
      .then((s) => { if (alive) setSrc(s) })
      .catch(() => { /* 连不上：用字牌 */ })
    return () => { alive = false }
  }, [enabled])
  return src
}

type MarkEntry = Pick<PresetEntry, 'kind' | 'target' | 'platform' | 'label'>

const MARK_TEXT = { tag: '类', site: '网' } as const

function firstChar(text: string): string {
  return Array.from(text.trim())[0]?.toUpperCase() ?? '?'
}

/** 条目前面的标记：应用用它自己的图标，取不到、或是分类和网站，用写着字的小牌 */
export function EntryMark({ entry, phoneIcons, desktopIcon, size = 28 }: {
  entry: MarkEntry
  phoneIcons: ReadonlyMap<string, string>
  desktopIcon: DesktopIconSource | null
  size?: number
}) {
  const [failed, setFailed] = useState(false)
  const box = { width: size, height: size, borderRadius: entry.kind === 'tag' ? size / 2 : size * 0.24 }
  if (entry.kind === 'app') {
    const phone = entry.platform === 'android'
    const b64 = phone ? phoneIcons.get(entry.target) : undefined
    if (b64) return <Image source={{ uri: `data:image/png;base64,${b64}` }} style={{ width: size, height: size }} />
    if (!phone && desktopIcon && !failed) {
      return (
        <Image
          source={{ uri: `${desktopIcon.uri}?name=${encodeURIComponent(entry.target)}`, headers: desktopIcon.headers }}
          style={{ width: size, height: size }}
          onError={() => setFailed(true)}
        />
      )
    }
    return (
      <View style={[styles.mark, box, { backgroundColor: ruleTone.app.bg }]}>
        <Text style={[styles.markText, { color: ruleTone.app.ink }]}>{firstChar(entry.label || entry.target)}</Text>
      </View>
    )
  }
  const t = entry.kind === 'tag' ? ruleTone.tag : ruleTone.site
  return (
    <View style={[styles.mark, box, { backgroundColor: t.bg }]}>
      <Text style={[styles.markText, { color: t.ink }]}>{MARK_TEXT[entry.kind]}</Text>
    </View>
  )
}

/** 这一项在哪台设备上管：手机应用 =「手机」，电脑应用 =「电脑」/「Mac」，网站、分类照写 */
export function entryWhere(e: Pick<PresetEntry, 'kind' | 'platform'>): { readonly text: string; readonly phone: boolean } {
  if (e.kind === 'site') return { text: '网站', phone: false }
  if (e.kind === 'tag') return { text: '电脑分类', phone: false }
  const p = e.platform ?? 'windows'
  return { text: PLATFORM_META[p].short, phone: p === 'android' }
}

export function PlatformBadge({ entry }: { entry: Pick<PresetEntry, 'kind' | 'platform'> }) {
  const where = entryWhere(entry)
  return (
    <View style={[styles.badge, where.phone ? styles.badgePhone : null]}>
      <Text style={[styles.badgeText, where.phone ? styles.badgeTextPhone : null]}>{where.text}</Text>
    </View>
  )
}

/** 一段的小标题：一行粗字 + 后面一句灰字 */
export function BlockHead({ title, hint }: { title: string; hint?: string }) {
  return (
    <View style={styles.blockHead}>
      <Text style={styles.blockTitle}>{title}</Text>
      {hint ? <Text style={styles.blockHint}>{hint}</Text> : null}
    </View>
  )
}

export const ruleStyles = StyleSheet.create({
  hint: { fontSize: 12, lineHeight: 18, color: theme.inkSoft },
  faint: { fontSize: 11.5, lineHeight: 17, color: theme.inkFaint },
  warn: { fontSize: 12, lineHeight: 18, color: ruleTone.live },
  error: { fontSize: 12, lineHeight: 18, color: theme.danger },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  numberBox: {
    width: 58, height: 36, paddingHorizontal: 8, paddingVertical: 0, borderRadius: 9,
    backgroundColor: theme.sunk, fontSize: 14, color: theme.ink, textAlign: 'center',
  },
  input: {
    height: 40, paddingHorizontal: 12, paddingVertical: 0, borderRadius: 10,
    backgroundColor: theme.sunk, fontSize: 13.5, color: theme.ink,
  },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line, marginVertical: 18 },
})

const styles = StyleSheet.create({
  flex: { flex: 1 },
  backdrop: { flex: 1, backgroundColor: 'rgba(20, 21, 26, 0.35)', justifyContent: 'flex-end' },
  sheet: { backgroundColor: theme.surface, borderTopLeftRadius: 20, borderTopRightRadius: 20, paddingHorizontal: 18 },
  handle: { alignSelf: 'center', width: 36, height: 4, borderRadius: 2, backgroundColor: theme.line, marginTop: 10, marginBottom: 8 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingBottom: 10 },
  headText: { flex: 1, minWidth: 0 },
  title: { fontSize: 15, fontWeight: '700', color: theme.ink },
  subtitle: { fontSize: 11.5, color: theme.inkFaint, marginTop: 1 },
  close: { paddingHorizontal: 4, paddingVertical: 4 },
  closeText: { fontSize: 14, fontWeight: '700', color: theme.accent },
  pressed: { opacity: 0.6 },
  mark: { alignItems: 'center', justifyContent: 'center' },
  markText: { fontSize: 12, fontWeight: '800' },
  badge: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: theme.sunk },
  badgePhone: { backgroundColor: alpha(theme.accent, 0.1) },
  badgeText: { fontSize: 10, fontWeight: '700', color: theme.inkSoft },
  badgeTextPhone: { color: theme.accent },
  blockHead: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  blockTitle: { fontSize: 14, fontWeight: '700', color: theme.ink },
  blockHint: { fontSize: 11.5, color: theme.inkFaint },
})
