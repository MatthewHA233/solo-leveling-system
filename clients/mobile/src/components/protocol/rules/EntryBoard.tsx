// ══════════════════════════════════════════════
// 监督规则 ·「管哪些」：一套名单里的条目（手机应用 / 电脑应用 / 网站 / 应用分类），直接摆在规则里改。
//   对应 desktop components/protocol/rules/EntryBoard.tsx。
//   条目是一块块小牌：点一块，下面展开它的限制（LimitsForm）；最后一块「＋」打开挑选面板（EntryPicker，底部弹层）。
//   一样限制都不定：黑名单里就是禁止，白名单里就是随便用。
//   差异：
//   - 每块小牌标出在哪台设备上管（手机 / 电脑 / Mac / 网站 / 电脑分类），名单里几样都有时按设备分组，免得主人把电脑的条目当成手机的。
//     电脑只执行自己平台的应用条目，手机只执行 android 的；对方平台的条目两边都原样留着，也能在这里改、删。
//   - 名字：手机应用显示 label（应用名），包名写在小字里；桌面端标「安」的小牌在手机上换成手机应用自己的图标。
//   - 挑选面板是底部弹层，分「手机应用」「电脑应用」「分类」三组；桌面端是小牌下面就地展开的一片。
//   黑名单里每一项还能标「不许开小道」（hard）：锁着时跟 Fairy 说什么理由都不放；新加的默认「可以商量」，和桌面端一样。
// ══════════════════════════════════════════════

import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { ActivityPalette } from '../../../types'
import {
  entryName, hasLimits, limitsText,
  type EntryLimits, type PresetEntry, type PresetMode,
} from '../../../lib/protocol/watch-rules-api'
import { alpha, theme } from '../../../theme'
import EntryPicker, { keyOf } from './EntryPicker'
import { Key } from '../../daynight/plan-ui'
import LimitsForm from './LimitsForm'
import { EntryMark, PlatformBadge, ruleTone, useDesktopIconSource, usePhoneIcons } from './rule-ui'

const isPhoneApp = (e: PresetEntry) => e.kind === 'app' && e.platform === 'android'

/** 名单里几样都有时分组摆：手机应用、电脑应用、网站、分类 */
const GROUPS: readonly { readonly title: string; readonly test: (e: PresetEntry) => boolean }[] = [
  { title: '手机应用', test: isPhoneApp },
  { title: '电脑应用', test: (e) => e.kind === 'app' && e.platform !== 'android' },
  { title: '网站', test: (e) => e.kind === 'site' },
  { title: '分类', test: (e) => e.kind === 'tag' },
]

export default function EntryBoard({ entries, mode, palette, onChange }: {
  entries: readonly PresetEntry[]
  mode: PresetMode
  palette: ActivityPalette
  onChange: (next: readonly PresetEntry[]) => void
}) {
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)

  const phoneIcons = usePhoneIcons(useMemo(() => entries.filter(isPhoneApp).map((e) => e.target), [entries]))
  const desktopIcon = useDesktopIconSource(entries.some((e) => e.kind === 'app' && e.platform !== 'android'))

  const tagName = (id: string) => palette.tags.find((t) => String(t.id) === id)?.fullPath ?? `标签 ${id}（已经没有了）`
  const label = (e: PresetEntry) => (e.kind === 'tag' ? tagName(e.target) : entryName(e))

  const toggle = (entry: PresetEntry) => {
    const key = keyOf(entry)
    const has = entries.some((e) => keyOf(e) === key)
    if (has && openKey === key) setOpenKey(null)
    onChange(has ? entries.filter((e) => keyOf(e) !== key) : [...entries, entry])
  }
  const setLimits = (e: PresetEntry, limits: EntryLimits) =>
    onChange(entries.map((x) => (keyOf(x) === keyOf(e) ? { ...x, limits } : x)))
  const setHard = (e: PresetEntry, hard: boolean) =>
    onChange(entries.map((x) => (keyOf(x) === keyOf(e) ? { ...x, hard } : x)))

  const groups = GROUPS.map((g) => ({ title: g.title, items: entries.filter(g.test) })).filter((g) => g.items.length > 0)
  const showHeads = groups.length > 1

  const tile = (e: PresetEntry) => {
    const key = keyOf(e)
    const open = openKey === key
    const name = label(e)
    // 手机应用的小字写包名，方便认出是哪一个
    const sub = isPhoneApp(e) && e.label ? e.target : null
    return (
      <View key={key} style={[styles.tile, open && styles.tileOpen]}>
        <View style={styles.tileRow}>
          <Pressable
            style={({ pressed }) => [styles.tileMain, pressed && styles.pressed]}
            onPress={() => setOpenKey(open ? null : key)}
            accessibilityState={{ expanded: open }}
          >
            <EntryMark entry={e} phoneIcons={phoneIcons} desktopIcon={desktopIcon} />
            <View style={styles.tileBody}>
              <View style={styles.tileNameRow}>
                <Text style={styles.tileName} numberOfLines={1}>{name}</Text>
                <PlatformBadge entry={e} />
              </View>
              <Text style={[styles.tileLimit, hasLimits(e.limits) && styles.tileLimitSet]} numberOfLines={1}>
                {limitsText(e.limits, mode)}{e.hard ? ' · 不许开小道' : ''}{sub ? `  ·  ${sub}` : ''}
              </Text>
            </View>
            <Text style={styles.chevron}>{open ? '收起' : '限制'}</Text>
          </Pressable>
          <Pressable hitSlop={8} style={styles.remove} onPress={() => toggle(e)} accessibilityLabel={`去掉 ${name}`}>
            <Text style={styles.removeText}>×</Text>
          </Pressable>
        </View>
        {open && (
          <View style={styles.under}>
            <Text style={styles.underTitle}>
              {name} 的限制<Text style={styles.underHint}>　都不填 = {mode === 'block' ? '禁止使用' : '不限制'}</Text>
            </Text>
            <LimitsForm key={key} limits={e.limits} forPhone={isPhoneApp(e)} onChange={(limits) => setLimits(e, limits)} />
            {mode === 'block' && (
              <View style={styles.hard}>
                <Key label={e.hard ? '不许开小道' : '可以商量'} active={e.hard} onPress={() => setHard(e, !e.hard)} style={styles.hardKey} />
                <Text style={styles.hardHint}>
                  {e.hard
                    ? '锁着的时候，跟 Fairy 说什么理由它都不能放'
                    : '锁着的时候你跟 Fairy 说了理由，它可以临时放行；放行期间判断模型每分钟照理由看一次，跑偏了它会来问'}
                </Text>
              </View>
            )}
          </View>
        )}
      </View>
    )
  }

  return (
    <View>
      {groups.map((g) => (
        <View key={g.title} style={styles.group}>
          {showHeads && <Text style={styles.groupHead}>{g.title} · {g.items.length}</Text>}
          <View style={styles.tiles}>{g.items.map(tile)}</View>
        </View>
      ))}
      <Pressable style={({ pressed }) => [styles.add, pressed && styles.addPressed]} onPress={() => setPicking(true)}>
        <Text style={styles.addText}>＋ {entries.length === 0 ? '挑要管的应用、网站、分类' : '再挑几个'}</Text>
      </Pressable>
      {picking && (
        <EntryPicker entries={entries} mode={mode} palette={palette} onToggle={toggle} onClose={() => setPicking(false)} />
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  group: { marginBottom: 10 },
  groupHead: { fontSize: 11.5, fontWeight: '600', color: theme.inkFaint, marginBottom: 6, marginLeft: 2 },
  tiles: { gap: 6 },
  tile: {
    borderRadius: 12, backgroundColor: theme.surface,
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
  },
  tileOpen: { borderColor: alpha(theme.accent, 0.45), borderWidth: 1 },
  tileRow: { flexDirection: 'row', alignItems: 'center' },
  tileMain: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 11, paddingVertical: 9, paddingLeft: 11, paddingRight: 4 },
  pressed: { opacity: 0.6 },
  tileBody: { flex: 1, minWidth: 0, gap: 2 },
  tileNameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  tileName: { flexShrink: 1, fontSize: 14, color: theme.ink, fontWeight: '500' },
  tileLimit: { fontSize: 11.5, color: theme.inkFaint },
  tileLimitSet: { color: ruleTone.live },
  chevron: { fontSize: 11.5, color: theme.inkFaint, paddingHorizontal: 4 },
  remove: { width: 36, height: 44, alignItems: 'center', justifyContent: 'center' },
  removeText: { fontSize: 18, color: theme.inkFaint, lineHeight: 20 },
  under: {
    marginHorizontal: 10, marginBottom: 10, padding: 12, borderRadius: 10, backgroundColor: theme.bg,
  },
  underTitle: { fontSize: 12.5, fontWeight: '600', color: theme.ink, marginBottom: 12 },
  underHint: { fontWeight: '400', color: theme.inkFaint },
  hard: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginTop: 14, paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line,
  },
  hardKey: { minHeight: 32, paddingHorizontal: 12 },
  hardHint: { flex: 1, fontSize: 11.5, lineHeight: 17, color: theme.inkSoft },
  add: {
    height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderStyle: 'dashed', borderColor: alpha(theme.ink, 0.18),
  },
  addPressed: { backgroundColor: theme.bg },
  addText: { fontSize: 13, color: theme.inkSoft, fontWeight: '600' },
})
