// ══════════════════════════════════════════════
// 监督规则 · 改一条规则的那一片（放在底部弹层 RuleSheet 里）。所有东西就在这一片里定，不用先去别处建什么：
//   名字、复制、删除、谁在调用、什么时候管（全天 / 起止时刻、周几、每隔几天、每月几号）、碰了怎么办（三种强度）、
//   管哪些（名单直接摆在这里改）；锁屏时还多一块「锁屏时还能用的」白名单。
//   名单在库里是一个全局的预设，几条规则可以用同一套：第一次往里加东西时自动建一套「<规则名>的名单」；
//   这套名单还被别的规则用着时会说明，可以「复制一套单独改」或者换成现成的一套。
//   规则是全局的：这里改了，调用它的协议都跟着变。改动随手存，没有「保存」。
//   对应 desktop components/protocol/rules/RulePanel.tsx。
//   差异：
//   - 时刻是手打的（桌面端是时间控件）：「0730」「7:30」「7」都认，写不对的退回原值。
//   - 删除走确认框（ConfirmDialog），桌面端是就地「确认删除 / 不删」两个键。
//   - 换名单用底部弹层的选择（models/SelectField），桌面端是下拉框。
//   - 规则的改动先落在这一片里再写电脑（use-watch-library 的 patchRule 不先落本地，局域网慢时连点几下周几会互相盖掉）；
//     电脑那边重拉回来就以电脑为准。名单第一次建出来、还没拉回来之前，刚勾的几项也先摆着。
//   - 三种强度下面各多一行手机上怎么执行（照 lib/watch-native.ts 文件头）。
// ══════════════════════════════════════════════

import { useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ActivityPalette } from '../../../types'
import {
  clockText, parseClock, STRENGTH_META, WATCH_STRENGTHS,
  type PresetEntry, type PresetMode, type RulePatch, type WatchRule, type WatchStrength,
} from '../../../lib/protocol/watch-rules-api'
import { alpha, fonts, theme } from '../../../theme'
import ConfirmDialog from '../../ConfirmDialog'
import { Key } from '../../daynight/plan-ui'
import SelectField from '../../models/SelectField'
import EntryBoard from './EntryBoard'
import { DayBar } from './RuleCard'
import { BlockHead, CommitInput, ruleStyles } from './rule-ui'
import type { WatchLibrary } from './use-watch-library'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const MAX_EVERY_DAYS = 60
/** 从「全天」切到定时段时先给的时段 */
const DEFAULT_START = 9 * 60
const DEFAULT_END = 18 * 60

/** 三种强度在手机上怎么执行 */
const PHONE_NOTE: Readonly<Record<WatchStrength, string>> = {
  light: '手机上：名单里的应用打开时发通知提醒',
  normal: '手机上：名单里的应用一打开就退回桌面、拉起拦截页',
  lock: '手机上：盖上一层关不掉的锁屏，只能从锁屏上打开 Solevup、电话和白名单里的应用',
}

function parseMonthDays(raw: string): number[] {
  const days = raw.split(/[^\d]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
  return [...new Set(days)].sort((a, b) => a - b)
}

/** 手打的时刻：「07:30」「7:30」「7.30」「0730」「730」「7」都认 */
function parseClockLoose(raw: string): number | null {
  const t = raw.trim().replace(/[：.．\s]/g, ':')
  if (/^\d{1,2}$/.test(t)) return parseClock(`${t}:00`)
  if (/^\d{3,4}$/.test(t)) return parseClock(`${t.slice(0, -2)}:${t.slice(-2)}`)
  return parseClock(t)
}

/** 规则的改动先落在这里：电脑重拉回来（规则换了一份新的）就以电脑为准 */
function useRuleDraft(rule: WatchRule, lib: WatchLibrary): readonly [WatchRule, (p: RulePatch) => void] {
  const [draft, setDraft] = useState<{ readonly base: WatchRule; readonly patch: RulePatch }>({ base: rule, patch: {} })
  const pending: RulePatch = draft.base === rule ? draft.patch : {}
  const current: WatchRule = {
    ...rule,
    name: pending.name ?? rule.name,
    enabled: pending.enabled ?? rule.enabled,
    startMin: pending.startMin ?? rule.startMin,
    endMin: pending.endMin ?? rule.endMin,
    recur: pending.recur ?? rule.recur,
    strength: pending.strength ?? rule.strength,
    presetId: pending.presetId === undefined ? rule.presetId : pending.presetId || null,
    allowPresetId: pending.allowPresetId === undefined ? rule.allowPresetId : pending.allowPresetId || null,
  }
  const patch = (p: RulePatch) => {
    setDraft((d) => ({ base: rule, patch: { ...(d.base === rule ? d.patch : {}), ...p } }))
    lib.patchRule(rule.id, p)
  }
  return [current, patch]
}

/** 规则用的一套名单：直接改条目；没有就在第一次加东西时建一套 */
function PresetSlot({ rule, lib, palette, mode, field, title, hint, onPatch }: {
  rule: WatchRule
  lib: WatchLibrary
  palette: ActivityPalette
  mode: PresetMode
  field: 'presetId' | 'allowPresetId'
  title: string
  hint: string
  onPatch: (p: RulePatch) => void
}) {
  const presetId = rule[field]
  const preset = lib.presets.find((p) => p.id === presetId) ?? null
  const others = lib.presets.filter((p) => p.mode === mode && p.id !== presetId)
  const sharedWith = (preset?.usedBy ?? []).filter((name) => name !== rule.name)
  const creating = useRef(false)
  /** 刚建出来的那套（电脑还没拉回来之前，后面再勾的直接写进它） */
  const madeId = useRef<string | null>(null)
  /** 名单还没拉回来时先摆着的条目 */
  const [early, setEarly] = useState<readonly PresetEntry[] | null>(null)
  const earlyRef = useRef<readonly PresetEntry[] | null>(null)
  const showEarly = early !== null && (!preset || (preset.id === madeId.current && preset.entries.length === 0))
  const entries = showEarly ? early : preset?.entries ?? []

  const change = async (next: readonly PresetEntry[]) => {
    if (preset && !showEarly) {
      setEarly(null)
      lib.patchPreset(preset.id, { entries: next })
      return
    }
    setEarly(next)
    earlyRef.current = next
    if (madeId.current) {
      lib.patchPreset(madeId.current, { entries: next })
      return
    }
    // 还没有名单：建一套跟着规则名的，把这次加的放进去，再让规则用它（建的过程中再勾的攒着，建好一起写）
    if (creating.current) return
    creating.current = true
    try {
      const made = await lib.addPreset(`${rule.name}的名单`, mode)
      if (!made) { setEarly(null); return }
      madeId.current = made.id
      lib.patchPreset(made.id, { entries: earlyRef.current ?? next })
      onPatch({ [field]: made.id })
    } finally {
      creating.current = false
    }
  }

  const takeOwnCopy = async () => {
    if (!preset) return
    const copy = await lib.copyPreset(preset.id)
    if (copy) onPatch({ [field]: copy.id })
  }

  return (
    <View>
      <BlockHead title={title} hint={hint} />
      <EntryBoard entries={entries} mode={mode} palette={palette} onChange={(next) => void change(next)} />
      {preset && (
        <View style={styles.presetLine}>
          <Text style={ruleStyles.hint}>这套名单叫</Text>
          <CommitInput
            value={preset.name}
            onCommit={(raw) => {
              const v = raw.trim()
              if (!v) return null
              if (v !== preset.name) lib.patchPreset(preset.id, { name: v })
              return v
            }}
            accessibilityLabel="名单的名字"
            returnKeyType="done"
            style={styles.inlineInput}
          />
        </View>
      )}
      {sharedWith.length > 0 && (
        <View style={styles.shared}>
          <Text style={[ruleStyles.warn, styles.flex]}>「{sharedWith.join('」「')}」也在用这套，改了一起变</Text>
          <Key label="复制一套单独改" onPress={() => void takeOwnCopy()} style={styles.smallKey} />
        </View>
      )}
      {others.length > 0 && (
        <View style={styles.swap}>
          <SelectField
            value=""
            title="换一套名单"
            options={[
              { value: '', label: preset ? '换成别的一套…' : '用现成的一套…' },
              ...others.map((p) => ({
                value: p.id,
                label: p.name,
                hint: `${p.entries.length} 项${p.usedBy.length > 0 ? ` · ${p.usedBy.join('、')}在用` : ''}`,
              })),
            ]}
            onChange={(v) => { if (v) { setEarly(null); onPatch({ [field]: v }) } }}
          />
        </View>
      )}
    </View>
  )
}

export default function RulePanel({ rule: saved, lib, palette, autoFocusName = false, onClosed }: {
  rule: WatchRule
  lib: WatchLibrary
  palette: ActivityPalette
  /** 刚新建的：名字框直接选中，改名不用再点 */
  autoFocusName?: boolean
  /** 规则删掉以后 */
  onClosed: () => void
}) {
  const [rule, patch] = useRuleDraft(saved, lib)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [copied, setCopied] = useState<string | null>(null)
  const allDay = rule.startMin === 0 && rule.endMin === 0
  const { recur } = rule

  const toggleWeekday = (d: number) => {
    const has = recur.weekdays.includes(d)
    patch({ recur: { ...recur, weekdays: has ? recur.weekdays.filter((x) => x !== d) : [...recur.weekdays, d].sort((a, b) => a - b) } })
  }
  const commitClock = (raw: string, current: number, key: 'startMin' | 'endMin'): string | null => {
    const m = parseClockLoose(raw)
    if (m === null) return null
    if (m !== current) patch({ [key]: m })
    return clockText(m)
  }
  const copy = async () => {
    const made = await lib.copyRule(rule.id)
    if (made) setCopied(made.name)
  }

  return (
    <>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {!!lib.error && <Text style={[ruleStyles.error, styles.errorLine]}>{lib.error}</Text>}

        <CommitInput
          value={rule.name}
          onCommit={(raw) => {
            const v = raw.trim()
            if (!v) return null
            if (v !== rule.name) patch({ name: v })
            return v
          }}
          autoFocus={autoFocusName}
          selectTextOnFocus={autoFocusName}
          returnKeyType="done"
          accessibilityLabel="规则名"
          style={styles.name}
        />
        <View style={styles.actions}>
          <Key label="复制" onPress={() => void copy()} style={styles.smallKey} />
          <Key label="删除" danger onPress={() => setConfirmDelete(true)} style={styles.smallKey} />
        </View>
        {copied !== null && <Text style={[ruleStyles.faint, styles.gap]}>复制好了一条「{copied}」，在规则列表里，默认关着。</Text>}
        {rule.usedBy.length > 0 ? (
          <Text style={[ruleStyles.hint, styles.gap]}>《{rule.usedBy.join('》《')}》在调用这条规则，这里改了它们都跟着变</Text>
        ) : (
          <Text style={[ruleStyles.warn, styles.gap]}>还没有协议用这条规则，不会管。回到协议页，打开这张卡片右上角的开关。</Text>
        )}

        <View style={ruleStyles.divider} />
        <BlockHead title="什么时候管" />
        <View style={styles.segment}>
          {[{ on: true, label: '全天' }, { on: false, label: '定时段' }].map((o) => {
            const active = allDay === o.on
            return (
              <Pressable
                key={o.label}
                style={[styles.segBtn, active && styles.segBtnOn]}
                onPress={() => { if (!active) patch(o.on ? { startMin: 0, endMin: 0 } : { startMin: DEFAULT_START, endMin: DEFAULT_END }) }}
              >
                <Text style={[styles.segText, active && styles.segTextOn]}>{o.label}</Text>
              </Pressable>
            )
          })}
        </View>
        {!allDay && (
          <View style={styles.clocks}>
            <View style={styles.clockCol}>
              <Text style={styles.clockLabel}>开始</Text>
              <CommitInput
                value={clockText(rule.startMin)}
                onCommit={(raw) => commitClock(raw, rule.startMin, 'startMin')}
                keyboardType="numbers-and-punctuation"
                selectTextOnFocus
                maxLength={5}
                accessibilityLabel="开始时刻"
                style={styles.clock}
              />
            </View>
            <Text style={styles.clockTo}>→</Text>
            <View style={styles.clockCol}>
              <Text style={styles.clockLabel}>结束{rule.endMin <= rule.startMin ? '（次日）' : ''}</Text>
              <CommitInput
                value={clockText(rule.endMin)}
                onCommit={(raw) => commitClock(raw, rule.endMin, 'endMin')}
                keyboardType="numbers-and-punctuation"
                selectTextOnFocus
                maxLength={5}
                accessibilityLabel="结束时刻"
                style={styles.clock}
              />
            </View>
          </View>
        )}
        <View style={styles.barWrap}><DayBar rule={rule} ticks /></View>

        <View style={styles.weekdays}>
          {WEEKDAYS.map((name, i) => {
            const on = recur.weekdays.includes(i + 1)
            return (
              <Pressable
                key={name}
                onPress={() => toggleWeekday(i + 1)}
                style={[styles.weekday, on && styles.weekdayOn]}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
                accessibilityLabel={`周${name}`}
              >
                <Text style={[styles.weekdayText, on && styles.weekdayTextOn]}>{name}</Text>
              </Pressable>
            )
          })}
        </View>
        <Text style={[ruleStyles.faint, styles.gap]}>
          {recur.weekdays.length === 0 && recur.everyDays === null && recur.monthDays.length === 0
            ? '周几都没选 = 每天。下面两样也能一起用，满足一样就算'
            : '几样之间是「或」：满足一样那天就管'}
        </Text>
        <View style={[ruleStyles.row, styles.recurRow]}>
          <Text style={styles.words}>或者每隔</Text>
          <CommitInput
            value={recur.everyDays === null ? '' : String(recur.everyDays)}
            onCommit={(raw) => {
              const n = Math.floor(Number(raw))
              const next = raw.trim() !== '' && n >= 2 && n <= MAX_EVERY_DAYS ? n : null
              if (raw.trim() !== '' && next === null) return null
              if (next !== recur.everyDays) patch({ recur: { ...recur, everyDays: next } })
              return next === null ? '' : String(next)
            }}
            keyboardType="number-pad"
            maxLength={2}
            placeholder="—"
            accessibilityLabel="每隔几天一次"
            style={ruleStyles.numberBox}
          />
          <Text style={styles.words}>天一次</Text>
        </View>
        <View style={[ruleStyles.row, styles.recurRow]}>
          <Text style={styles.words}>每月</Text>
          <CommitInput
            value={recur.monthDays.join(', ')}
            onCommit={(raw) => {
              const days = parseMonthDays(raw)
              if (days.join(',') !== recur.monthDays.join(',')) patch({ recur: { ...recur, monthDays: days } })
              return days.join(', ')
            }}
            keyboardType="numbers-and-punctuation"
            placeholder="—"
            accessibilityLabel="每月几号"
            style={[ruleStyles.numberBox, styles.monthBox]}
          />
          <Text style={styles.words}>号（几个用逗号隔开）</Text>
        </View>

        <View style={ruleStyles.divider} />
        <BlockHead title="碰了怎么办" />
        <View style={styles.options}>
          {WATCH_STRENGTHS.map((s) => {
            const on = rule.strength === s
            return (
              <Pressable
                key={s}
                onPress={() => { if (!on) patch({ strength: s }) }}
                style={[styles.option, on && styles.optionOn]}
                accessibilityRole="radio"
                accessibilityState={{ selected: on }}
              >
                <View style={[styles.radio, on && styles.radioOn]}>{on && <View style={styles.radioDot} />}</View>
                <View style={styles.flex}>
                  <Text style={[styles.optionLabel, on && styles.optionLabelOn]}>{STRENGTH_META[s].label}</Text>
                  <Text style={styles.optionDesc}>电脑上：{STRENGTH_META[s].desc}</Text>
                  <Text style={styles.optionDesc}>{PHONE_NOTE[s]}</Text>
                </View>
              </Pressable>
            )
          })}
        </View>

        <View style={ruleStyles.divider} />
        <PresetSlot rule={rule} lib={lib} palette={palette} mode="block" field="presetId" title="管哪些" hint="点一项定它的限制" onPatch={patch} />
        {rule.strength === 'lock' && (
          <>
            <View style={ruleStyles.divider} />
            <PresetSlot
              rule={rule}
              lib={lib}
              palette={palette}
              mode="allow"
              field="allowPresetId"
              title="锁屏时还能用的"
              hint="除了这些和 Solevup，别的都用不了"
              onPatch={patch}
            />
          </>
        )}
      </ScrollView>

      <ConfirmDialog
        open={confirmDelete}
        danger
        title={`删除「${rule.name}」？`}
        body={rule.usedBy.length > 0
          ? `《${rule.usedBy.join('》《')}》还在调用它，电脑会拒绝。先在这些协议里把它的开关关掉再删。`
          : '规则删掉找不回来。它用的名单还留着，别的规则能接着用。'}
        confirmText="删除"
        cancelText="不删"
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => {
          setConfirmDelete(false)
          void lib.removeRule(rule.id).then((ok) => { if (ok) onClosed() })
        }}
      />
    </>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  scroll: { paddingBottom: 40 },
  errorLine: { marginBottom: 8 },
  gap: { marginTop: 8 },
  name: {
    height: 46, paddingHorizontal: 10, marginHorizontal: -10, paddingVertical: 0, borderRadius: 10,
    fontSize: 21, fontWeight: '700', color: theme.ink,
  },
  actions: { flexDirection: 'row', gap: 8, marginTop: 4 },
  smallKey: { minHeight: 32, paddingHorizontal: 12 },

  segment: { flexDirection: 'row', alignSelf: 'flex-start', padding: 2, borderRadius: 9, backgroundColor: theme.sunk },
  segBtn: { height: 32, paddingHorizontal: 16, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  segBtnOn: { backgroundColor: theme.surface },
  segText: { fontSize: 13, color: theme.inkSoft, fontWeight: '500' },
  segTextOn: { color: theme.ink, fontWeight: '700' },

  clocks: { flexDirection: 'row', alignItems: 'flex-end', gap: 10, marginTop: 14 },
  clockCol: { flex: 1 },
  clockLabel: { fontSize: 11.5, color: theme.inkFaint, marginBottom: 5 },
  clock: {
    height: 50, borderRadius: 10, backgroundColor: theme.sunk, paddingVertical: 0,
    fontFamily: fonts.mono, fontSize: 24, color: theme.ink, textAlign: 'center',
  },
  clockTo: { fontSize: 16, color: theme.inkFaint, paddingBottom: 14 },
  barWrap: { marginTop: 8 },

  weekdays: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 16 },
  weekday: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.sunk },
  weekdayOn: { backgroundColor: theme.ink },
  weekdayText: { fontSize: 13.5, color: theme.inkSoft, fontWeight: '500' },
  weekdayTextOn: { color: '#FFFFFF', fontWeight: '700' },
  recurRow: { marginTop: 10 },
  words: { fontSize: 13, color: theme.inkSoft },
  monthBox: { width: 110 },

  options: { gap: 8 },
  option: {
    flexDirection: 'row', gap: 12, padding: 12, borderRadius: 12,
    borderWidth: 1, borderColor: theme.line, backgroundColor: theme.surface,
  },
  optionOn: { borderColor: alpha(theme.accent, 0.55), backgroundColor: alpha(theme.accent, 0.04) },
  radio: {
    width: 18, height: 18, borderRadius: 9, marginTop: 1, borderWidth: 1.5, borderColor: theme.inkFaint,
    alignItems: 'center', justifyContent: 'center',
  },
  radioOn: { borderColor: theme.accent },
  radioDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: theme.accent },
  optionLabel: { fontSize: 14, fontWeight: '700', color: theme.ink, marginBottom: 3 },
  optionLabelOn: { color: theme.accent },
  optionDesc: { fontSize: 12, lineHeight: 18, color: theme.inkSoft },

  presetLine: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12 },
  inlineInput: {
    flex: 1, height: 34, paddingHorizontal: 8, paddingVertical: 0, borderRadius: 8,
    backgroundColor: theme.bg, fontSize: 13, color: theme.ink,
  },
  shared: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 },
  swap: { marginTop: 10 },
})
