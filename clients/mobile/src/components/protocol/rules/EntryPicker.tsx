// ══════════════════════════════════════════════
// 监督规则 · 名单的挑选面板（底部弹层），名单小牌最后那块「＋」打开。
//   对应 desktop components/protocol/rules/EntryBoard.tsx 里 picking 那一块（桌面端是小牌下面就地展开的一片）。
//   分三组，顶上切换：
//     手机应用：这台手机上能从桌面打开的应用（watch-native.listInstalledApps），带图标，加进来是 platform = android、target = 包名、label = 应用名。
//     电脑应用：电脑近 7 天在前台用过的（protocol-api.fetchAppUsage，exe 名），加进来不写 platform（= windows），和桌面端加的一样。
//     分类：挂了应用的活动标签（app-tags-api.fetchAppTags）；管的是电脑上挂了它的那几个应用，手机不管。
//   搜索框里写的字列表里没有：能当网站、当电脑应用（exe 名）、当手机应用（包名）加进来。
//   差异：桌面端只有分类和电脑应用两样混在一张表里；手机端主要往名单里加手机上的应用，所以分组、手机应用排第一。
//         原生还没装进 APK 时 listInstalledApps 是空的，手机应用那组说明一句，仍能写包名加。
// ══════════════════════════════════════════════

import { useEffect, useMemo, useState } from 'react'
import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { ActivityPalette } from '../../../types'
import { isDesktopUnreachable } from '../../../lib/desktop-api'
import { fetchAppUsage, type AppUsage } from '../../../lib/protocol/protocol-api'
import { appsByTag, fetchAppTags } from '../../../lib/protocol/app-tags-api'
import { NO_LIMITS, type EntryKind, type EntryPlatform, type PresetEntry, type PresetMode } from '../../../lib/protocol/watch-rules-api'
import { isWatchAvailable, listInstalledApps, type InstalledApp } from '../../../lib/watch-native'
import { alpha, theme } from '../../../theme'
import { EntryMark, RuleSheetFrame, ruleStyles, useDesktopIconSource, usePhoneIcons } from './rule-ui'

const USAGE_DAYS = 7
const APPS_SHOWN = 30
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60

/** 名单里一项的身份：同一个应用在不同平台算两项（windows 不写平台，和桌面端一致） */
export const entryKey = (kind: EntryKind, target: string, platform: EntryPlatform | null = null) =>
  `${kind}:${kind === 'app' && platform && platform !== 'windows' ? `${platform}:` : ''}${target.toLowerCase()}`
export const keyOf = (e: Pick<PresetEntry, 'kind' | 'target' | 'platform'>) => entryKey(e.kind, e.target, e.platform)

function usageText(seconds: number): string {
  const minutes = Math.round(seconds / SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) return `${minutes} 分`
  return `${Math.floor(minutes / MINUTES_PER_HOUR)} 时 ${minutes % MINUTES_PER_HOUR} 分`
}

/** 「chrome.exe」「chrome.exe 等 3 个应用」 */
function appsText(apps: readonly string[]): string {
  return apps.length > 1 ? `${apps[0]} 等 ${apps.length} 个应用` : apps[0] ?? ''
}

/** 看起来像域名（有点、没有空格、不以 .exe 结尾） */
function looksLikeSite(text: string): boolean {
  return /^[^\s/]+\.[^\s]+$/.test(text) && !/\.exe$/i.test(text)
}

/** 看起来像安卓包名：com.tencent.mm */
function looksLikePackage(text: string): boolean {
  return /^[a-zA-Z][\w]*(\.[a-zA-Z_][\w]*)+$/.test(text)
}

type Group = 'phone' | 'desktop' | 'tag'

const GROUPS: readonly { readonly id: Group; readonly label: string }[] = [
  { id: 'phone', label: '手机应用' },
  { id: 'desktop', label: '电脑应用' },
  { id: 'tag', label: '分类' },
]

/** 列表里的一行：一个候选，或者「把搜的字加进来」 */
interface Row {
  readonly key: string
  readonly entry: PresetEntry
  readonly title: string
  readonly note: string
  /** 「把搜的字加进来」那几行 */
  readonly typed: boolean
}

const makeEntry = (kind: EntryKind, target: string, platform: EntryPlatform | null, label: string | null): PresetEntry =>
  ({ kind, target, platform, label, limits: NO_LIMITS, hard: false })

const errorText = (e: unknown) =>
  (isDesktopUnreachable(e) ? '电脑连不上' : e instanceof Error ? e.message : String(e))

export default function EntryPicker({ entries, mode, palette, onToggle, onClose }: {
  entries: readonly PresetEntry[]
  mode: PresetMode
  palette: ActivityPalette
  /** 勾上（不在名单里）或去掉（已经在） */
  onToggle: (entry: PresetEntry) => void
  onClose: () => void
}) {
  const [group, setGroup] = useState<Group>('phone')
  const [query, setQuery] = useState('')
  const [phoneApps, setPhoneApps] = useState<readonly InstalledApp[] | null>(null)
  const [usage, setUsage] = useState<readonly AppUsage[] | null>(null)
  const [usageError, setUsageError] = useState<string | null>(null)
  const [tagApps, setTagApps] = useState<ReadonlyMap<number, readonly string[]> | null>(null)
  const [tagError, setTagError] = useState<string | null>(null)

  // 打开时把三组都拿一遍；拿不到的那组说明原因
  useEffect(() => {
    let alive = true
    listInstalledApps().then((list) => { if (alive) setPhoneApps(list) }).catch(() => { if (alive) setPhoneApps([]) })
    fetchAppUsage(USAGE_DAYS)
      .then((list) => { if (alive) setUsage(list) })
      .catch((e) => { if (alive) { setUsage([]); setUsageError(errorText(e)) } })
    fetchAppTags()
      .then((links) => { if (alive) setTagApps(appsByTag(links)) })
      .catch((e) => { if (alive) { setTagApps(new Map()); setTagError(errorText(e)) } })
    return () => { alive = false }
  }, [])

  const phoneIcons = usePhoneIcons(useMemo(() => (phoneApps ?? []).map((a) => a.pkg), [phoneApps]))
  const desktopIcon = useDesktopIconSource(true)
  const taken = useMemo(() => new Set(entries.map(keyOf)), [entries])

  const q = query.trim().toLowerCase()
  const typed = query.trim()

  const rows = useMemo((): Row[] => {
    const hit = (...texts: (string | null | undefined)[]) => !q || texts.some((t) => t?.toLowerCase().includes(q))
    let list: Row[] = []
    if (group === 'phone') {
      list = (phoneApps ?? []).filter((a) => hit(a.label, a.pkg)).map((a) => ({
        key: entryKey('app', a.pkg, 'android'), entry: makeEntry('app', a.pkg, 'android', a.label), title: a.label, note: a.pkg, typed: false,
      }))
    } else if (group === 'desktop') {
      list = (usage ?? []).slice(0, APPS_SHOWN).filter((u) => hit(u.app)).map((u) => ({
        key: entryKey('app', u.app), entry: makeEntry('app', u.app, null, null), title: u.app, note: `近 ${USAGE_DAYS} 天 ${usageText(u.seconds)}`, typed: false,
      }))
    } else {
      list = palette.tags
        .filter((t) => (tagApps?.get(t.id)?.length ?? 0) > 0 && hit(t.fullPath))
        .map((t) => ({
          key: entryKey('tag', String(t.id)), entry: makeEntry('tag', String(t.id), null, null), title: t.fullPath, note: appsText(tagApps?.get(t.id) ?? []), typed: false,
        }))
    }
    if (!typed) return list
    // 搜的东西列表里没有：让主人把它当网站、或当这一组的应用加进来
    const extra: Row[] = []
    const exact = list.some((r) => r.entry.target.toLowerCase() === q || r.title.toLowerCase() === q)
    const offer = (entry: PresetEntry, title: string, note: string) => {
      const key = keyOf(entry)
      if (!taken.has(key)) extra.push({ key: `typed:${key}`, entry, title, note, typed: true })
    }
    if (looksLikeSite(typed)) offer(makeEntry('site', typed, null, null), `把「${typed}」当网站加进来`, '电脑上管，手机这一版不管网站')
    if (!exact && group === 'phone' && looksLikePackage(typed)) offer(makeEntry('app', typed, 'android', null), `把「${typed}」当手机应用的包名加进来`, '只在手机上管')
    if (!exact && group === 'desktop' && !looksLikeSite(typed)) offer(makeEntry('app', typed, null, null), `把「${typed}」当电脑应用加进来`, '写 exe 名，只在电脑上管')
    return [...extra, ...list]
  }, [group, phoneApps, usage, tagApps, palette.tags, q, typed, taken])

  const groupHint = (): string | null => {
    if (group === 'phone') {
      if (phoneApps === null) return '读取手机上的应用…'
      if (phoneApps.length === 0) {
        return isWatchAvailable()
          ? '没读到手机上的应用。可以在上面写包名（例如 com.tencent.mm）加进来。'
          : '这个版本还读不到手机上装了哪些应用，更新以后就有。现在可以在上面写包名（例如 com.tencent.mm）加进来。'
      }
      return null
    }
    if (group === 'desktop') {
      if (usage === null) return '读取电脑上用过的应用…'
      if (usageError) return `${usageError}，列不出电脑上用过的应用。可以在上面写 exe 名加进来。`
      if (usage.length === 0) return `电脑近 ${USAGE_DAYS} 天没有记下用过的应用。可以在上面写 exe 名加进来。`
      return null
    }
    if (tagApps === null) return '读取应用分类…'
    if (tagError) return `${tagError}，读不到应用分类。`
    if (tagApps.size === 0) return '还没有给应用分过类。在电脑协议志的「应用」页给应用挂上活动标签，这里就能按类一起管。'
    return '分类管的是电脑上挂了这个标签的应用，手机不管。'
  }
  const hint = groupHint()
  const picked = entries.length

  return (
    <RuleSheetFrame
      title={mode === 'block' ? '挑要管的' : '挑锁屏时还能用的'}
      subtitle={picked > 0 ? `名单里有 ${picked} 项` : '一项都还没有'}
      height="86%"
      onClose={onClose}
    >
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="搜应用、分类；没出现过的网站、应用，写出来再点下面那一行"
        placeholderTextColor={theme.inkFaint}
        autoCapitalize="none"
        autoCorrect={false}
        style={ruleStyles.input}
      />
      <View style={styles.tabs}>
        {GROUPS.map((g) => {
          const active = g.id === group
          return (
            <Pressable key={g.id} onPress={() => setGroup(g.id)} style={[styles.tab, active && styles.tabActive]}>
              <Text style={[styles.tabText, active && styles.tabTextActive]}>{g.label}</Text>
            </Pressable>
          )
        })}
      </View>
      {hint !== null && <Text style={[ruleStyles.hint, styles.hint]}>{hint}</Text>}
      <FlatList
        data={rows}
        // 图标是陆续到的（同一份 Map），到了要让行重画
        extraData={`${phoneIcons.size}:${desktopIcon ? 1 : 0}`}
        keyExtractor={(r) => r.key}
        keyboardShouldPersistTaps="handled"
        initialNumToRender={20}
        contentContainerStyle={styles.list}
        renderItem={({ item }) => {
          const on = !item.typed && taken.has(keyOf(item.entry))
          return (
            <Pressable
              onPress={() => { onToggle(item.entry); if (item.typed) setQuery('') }}
              style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
              accessibilityRole="checkbox"
              accessibilityState={{ checked: on }}
            >
              <View style={[styles.check, on && styles.checkOn, item.typed && styles.checkTyped]}>
                <Text style={[styles.checkMark, item.typed && styles.checkMarkTyped]}>{item.typed ? '＋' : on ? '✓' : ''}</Text>
              </View>
              <EntryMark entry={item.entry} phoneIcons={phoneIcons} desktopIcon={desktopIcon} size={30} />
              <View style={styles.rowBody}>
                <Text style={[styles.rowTitle, item.typed && styles.rowTitleTyped]} numberOfLines={1}>{item.title}</Text>
                <Text style={styles.rowNote} numberOfLines={1}>{item.note}</Text>
              </View>
            </Pressable>
          )
        }}
        ListEmptyComponent={q !== '' && !hint ? <Text style={[ruleStyles.hint, styles.hint]}>没有找到</Text> : null}
      />
    </RuleSheetFrame>
  )
}

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', padding: 3, borderRadius: 10, backgroundColor: theme.sunk, marginTop: 10 },
  tab: { flex: 1, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  tabActive: { backgroundColor: theme.surface },
  tabText: { fontSize: 13, color: theme.inkSoft, fontWeight: '600' },
  tabTextActive: { color: theme.ink },
  hint: { paddingHorizontal: 2, paddingTop: 10 },
  list: { paddingTop: 6, paddingBottom: 24 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 9, paddingHorizontal: 4, borderRadius: 10 },
  rowPressed: { backgroundColor: theme.bg },
  rowBody: { flex: 1, minWidth: 0 },
  rowTitle: { fontSize: 14, color: theme.ink },
  rowTitleTyped: { color: theme.accent, fontWeight: '600' },
  rowNote: { fontSize: 11, color: theme.inkFaint, marginTop: 1 },
  check: {
    width: 20, height: 20, borderRadius: 6, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1.5, borderColor: theme.line, backgroundColor: theme.surface,
  },
  checkOn: { backgroundColor: theme.accent, borderColor: theme.accent },
  checkTyped: { borderColor: alpha(theme.accent, 0.35), backgroundColor: alpha(theme.accent, 0.06) },
  checkMark: { fontSize: 12, fontWeight: '800', color: '#FFFFFF', lineHeight: 15 },
  checkMarkTyped: { color: theme.accent },
})
