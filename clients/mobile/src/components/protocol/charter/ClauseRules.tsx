// ══════════════════════════════════════════════
// 章程 · 监督规则在制定里的两处（规则是全局的，没有单独的页面，入口就在这里）：
//   RuleShelf：制定里的「三、电子设备怎么管」，一直都在。全部规则是一张张卡片：
//             右上角的开关 = 这份协议用不用它（改的是条文：接到一条设备条文上，没有就加一条，见 clausesWithRule），同时把规则打开；
//             打开时它正好在时段里，先弹确认说清楚马上会拦什么；「设置」在底部弹层里改规则本身；
//             「新规则」点一下直接出一张并打开弹层，名字框选中着，不用先起名字。
//   ClauseRuleChips：电子设备监督的条文下面一排小键，每条规则一个，按下去 = 这一条调用它（多选）。
//             条文能改的时候（还没立，或者在磨合期里）才能按；规则本身随时能改。
//   对应 desktop components/protocol/charter/ClauseRules.tsx，导出的接口一样。
//   差异：
//   - 卡片竖着一张张排（桌面端是网格）；改规则是底部弹层（rules/RuleSheet），桌面端是居中弹窗。
//   - 「马上会拦什么」分电脑和手机两边说：电脑管电脑平台的应用、网站、分类，手机只管安卓的应用条目。
//     确认框用手机端的 ConfirmDialog（只有一段正文，问句和几条说明拼在一起）。
//   - 连不上电脑时说明一句并给「重试」（规则存在电脑上）。
//   - 新条文的 id 用 lib/llm/uuid（Hermes 没有 crypto.randomUUID）。
// ══════════════════════════════════════════════

import { useEffect, useRef, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { ActivityPalette } from '../../../types'
import type { CharterClause } from '../../../lib/protocol/protocol-charter-api'
import {
  entryName, hasLimits, isAppFor, rangeText, type PresetEntry, type WatchRule,
} from '../../../lib/protocol/watch-rules-api'
import { ruleNow, ruleNowText } from '../../../lib/protocol/watch-rule-time'
import { randomUUID } from '../../../lib/llm/uuid'
import { alpha, fonts, theme } from '../../../theme'
import ConfirmDialog from '../../ConfirmDialog'
import { Key } from '../../daynight/plan-ui'
import RuleCard from '../rules/RuleCard'
import RuleSheet from '../rules/RuleSheet'
import { ruleStyles } from '../rules/rule-ui'
import type { WatchLibrary } from '../rules/use-watch-library'

const NEW_RULE_NAME = '新规则'
const TICK_MS = 30_000
/** 确认框里每边最多点几个名字 */
const NAMES_SHOWN = 4

export function ClauseRuleChips({ clause, lib, editable, onChange }: {
  clause: CharterClause
  lib: WatchLibrary
  editable: boolean
  onChange: (ruleIds: readonly string[]) => void
}) {
  const missing = clause.ruleIds.filter((id) => !lib.rules.some((r) => r.id === id)).length
  const shown = editable ? lib.rules : lib.rules.filter((r) => clause.ruleIds.includes(r.id))
  const toggle = (id: string) =>
    onChange(clause.ruleIds.includes(id) ? clause.ruleIds.filter((x) => x !== id) : [...clause.ruleIds, id])

  return (
    <View style={styles.chips}>
      <Text style={ruleStyles.hint}>{clause.ruleIds.length === 0 ? '选用哪条规则（不选不会管）' : '用'}</Text>
      {shown.map((r) => {
        const on = clause.ruleIds.includes(r.id)
        return (
          <Pressable
            key={r.id}
            disabled={!editable}
            onPress={() => toggle(r.id)}
            style={({ pressed }) => [styles.chip, on && styles.chipOn, pressed && styles.pressed]}
            accessibilityRole="checkbox"
            accessibilityState={{ checked: on, disabled: !editable }}
          >
            <Text style={[styles.chipName, on && styles.chipNameOn]} numberOfLines={1}>{r.name}</Text>
            <Text style={[styles.chipTime, on && styles.chipTimeOn]}>{rangeText(r)}</Text>
          </Pressable>
        )
      })}
      {shown.length === 0 && (
        <Text style={ruleStyles.hint}>{lib.rules.length === 0 ? '还没有监督规则，在下面「三」里新建' : '没选用规则'}</Text>
      )}
      {missing > 0 && <Text style={ruleStyles.warn}>有 {missing} 条调用的规则已经不在了</Text>}
    </View>
  )
}

/** 这份协议在不在用这条规则：有一条电子设备监督的条文调用了它 */
export function protocolUses(clauses: readonly CharterClause[], ruleId: string): boolean {
  return clauses.some((c) => c.tool === 'device' && c.ruleIds.includes(ruleId))
}

/** 打开 / 关上「这份协议用它」之后的条文：
 *  打开 = 接到第一条还没选规则的设备条文上，没有就接到第一条设备条文上，一条设备条文都没有就加一条；
 *  关上 = 从所有条文里拿掉 */
export function clausesWithRule(clauses: readonly CharterClause[], rule: WatchRule, on: boolean): readonly CharterClause[] {
  if (!on) return clauses.map((c) => (c.ruleIds.includes(rule.id) ? { ...c, ruleIds: c.ruleIds.filter((x) => x !== rule.id) } : c))
  const device = clauses.find((c) => c.tool === 'device' && c.ruleIds.length === 0) ?? clauses.find((c) => c.tool === 'device')
  if (device) return clauses.map((c) => (c.id === device.id ? { ...c, ruleIds: [...c.ruleIds, rule.id] } : c))
  return [...clauses, { id: randomUUID(), text: `按时执行「${rule.name}」`, tool: 'device', ruleIds: [rule.id] }]
}

/** 电脑管的：电脑平台的应用、网站、分类；手机管的：安卓的应用 */
const forComputer = (e: PresetEntry) => !isAppFor(e, 'android')
const forPhone = (e: PresetEntry) => isAppFor(e, 'android')

function namesText(names: readonly string[]): string {
  return names.length > NAMES_SHOWN ? `${names.slice(0, NAMES_SHOWN).join('、')} 等 ${names.length} 个` : names.join('、')
}

/** 打开时这条规则正在它的时段里：先说清楚马上会发生什么（电脑、手机分开说） */
function startNowDetails(rule: WatchRule, lib: WatchLibrary, palette: ActivityPalette, now: Date): string[] {
  const s = ruleNow(rule, now)
  if (!s.active) return []
  const listOf = (id: string | null) => lib.presets.find((p) => p.id === id)?.entries ?? []
  const nameOf = (e: PresetEntry) =>
    (e.kind === 'tag' ? palette.tags.find((t) => String(t.id) === e.target)?.fullPath ?? e.target : entryName(e))
  const lines = [`现在就在它的时段里，打开后马上开始管（电脑 20 秒内），${ruleNowText(rule, now).replace('正在管，', '')}。`]

  if (rule.strength === 'lock' && rule.allowPresetId) {
    const allowed = listOf(rule.allowPresetId)
    const pc = allowed.filter(forComputer).map(nameOf)
    const phone = allowed.filter(forPhone).map(nameOf)
    lines.push(`电脑锁屏：这段时间只能用 Solevup${pc.length > 0 ? ` 和 ${namesText(pc)}` : ''}，别的窗口一打开就会被最小化。`)
    lines.push(`手机锁屏：这段时间只能用 Solevup、电话${phone.length > 0 ? ` 和 ${namesText(phone)}` : ''}，桌面也会被锁屏盖住。`)
    return lines
  }
  if (rule.strength === 'light') {
    lines.push('轻度：不拦，名单里的东西打开时会提醒。')
    return lines
  }
  const list = listOf(rule.presetId)
  const pc = list.filter(forComputer)
  const phone = list.filter(forPhone)
  if (pc.length > 0) lines.push(`电脑：名单里的 ${pc.length} 项一打开就会被最小化。`)
  if (phone.length > 0) lines.push(`手机：${namesText(phone.map(nameOf))}一打开就会退回桌面。`)
  if (list.length === 0) lines.push('名单里还没有东西，暂时什么也不拦。')
  else if (list.some((e) => hasLimits(e.limits))) lines.push('带次数、时长限制的，用完了才拦。')
  return lines
}

export function RuleShelf({ lib, palette, clauses, editable, onClauses }: {
  lib: WatchLibrary
  palette: ActivityPalette
  /** 这份协议的条文：开关就是改它 */
  clauses: readonly CharterClause[]
  editable: boolean
  onClauses: (next: readonly CharterClause[]) => void
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  /** 刚新建的那条：打开时名字框直接选中 */
  const [freshId, setFreshId] = useState<string | null>(null)
  /** 等主人确认「现在就开始管」的那条 */
  const [confirming, setConfirming] = useState<WatchRule | null>(null)
  const [now, setNow] = useState(() => new Date())
  const creating = useRef(false)
  const openRule = lib.rules.find((r) => r.id === openId) ?? null

  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), TICK_MS)
    return () => clearInterval(t)
  }, [])

  const createRule = async () => {
    if (creating.current) return
    creating.current = true
    try {
      const made = await lib.addRule(NEW_RULE_NAME)
      if (!made) return
      setFreshId(made.id)
      setOpenId(made.id)
    } finally {
      creating.current = false
    }
  }

  const applyUse = (rule: WatchRule, on: boolean) => {
    onClauses(clausesWithRule(clauses, rule, on))
    // 规则自己的总开关界面上不露出来；用它就顺手打开
    if (on && !rule.enabled) lib.patchRule(rule.id, { enabled: true })
  }

  const toggleUse = (rule: WatchRule) => {
    const on = !protocolUses(clauses, rule.id)
    if (on && startNowDetails(rule, lib, palette, new Date()).length > 0) {
      setConfirming(rule)
      return
    }
    applyUse(rule, on)
  }

  const confirmDetails = confirming ? startNowDetails(confirming, lib, palette, now) : []
  // 连不上电脑时换成人话（use-watch-library 只给出错的字，没有错误种类）
  const errorShown = lib.error === null ? null
    : /还没有配对/.test(lib.error) ? '还没有配对电脑：监督规则存在电脑上，在感知层页面配对以后才能看和改。'
    : /不可达|连不上/.test(lib.error) ? '电脑连不上：监督规则存在电脑上，连上以后才能看和改。'
    : lib.error

  return (
    <View style={styles.shelf}>
      <Text style={styles.title}>三、电子设备怎么管</Text>
      <Text style={[ruleStyles.hint, styles.lead]}>
        打开一张卡片右上角的开关，这份协议就用它：到了它的时段，电脑和手机按它的名单拦。规则是全局的，别的协议也能用同一条。
      </Text>
      {!editable && <Text style={[ruleStyles.warn, styles.lead]}>磨合期过了，用哪几条规则不能直接改，要改跟 Fairy 说理由</Text>}

      {!!errorShown && (
        <View style={styles.errorBox}>
          <Text style={[ruleStyles.error, styles.flex]}>{errorShown}</Text>
          <Key label="重试" onPress={() => { lib.clearError(); void lib.reload() }} style={styles.retry} />
        </View>
      )}
      {lib.loading && lib.rules.length === 0 && <Text style={[ruleStyles.faint, styles.lead]}>读取监督规则…</Text>}

      <View style={styles.cards}>
        {lib.rules.map((r) => (
          <RuleCard
            key={r.id}
            rule={r}
            presets={lib.presets}
            used={protocolUses(clauses, r.id)}
            canUse={editable}
            now={now}
            onUse={() => toggleUse(r)}
            onSettings={() => setOpenId(r.id)}
          />
        ))}
        <Pressable style={({ pressed }) => [styles.newCard, pressed && styles.newCardPressed]} onPress={() => void createRule()}>
          <Text style={styles.newCardText}>＋ 新规则</Text>
        </Pressable>
      </View>

      {openRule && (
        <RuleSheet
          rule={openRule}
          lib={lib}
          palette={palette}
          autoFocusName={openRule.id === freshId}
          onClose={() => { setOpenId(null); setFreshId(null) }}
        />
      )}
      <ConfirmDialog
        open={confirming !== null}
        title="现在就会开始管"
        body={[`这份协议用「${confirming?.name ?? ''}」？`, '', ...confirmDetails].join('\n')}
        confirmText="用，现在就开始"
        cancelText="先不用"
        onConfirm={() => { if (confirming) applyUse(confirming, true); setConfirming(null) }}
        onCancel={() => setConfirming(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  pressed: { opacity: 0.7 },

  chips: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 6, marginTop: 8 },
  chip: {
    flexDirection: 'row', alignItems: 'baseline', gap: 6, maxWidth: '100%',
    paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8,
    backgroundColor: theme.sunk, borderWidth: 1, borderColor: 'transparent',
  },
  chipOn: { backgroundColor: alpha(theme.accent, 0.08), borderColor: alpha(theme.accent, 0.4) },
  chipName: { flexShrink: 1, fontSize: 13, color: theme.inkSoft, fontWeight: '500' },
  chipNameOn: { color: theme.accent, fontWeight: '700' },
  chipTime: { fontFamily: fonts.mono, fontSize: 11, color: theme.inkFaint },
  chipTimeOn: { color: alpha(theme.accent, 0.8) },

  shelf: { marginTop: 8 },
  title: { fontSize: 18, fontWeight: '800', color: theme.ink },  // 和其余三步的标题一样（protocol-ui.tsx stepTitle）
  lead: { marginTop: 6 },
  errorBox: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10,
    padding: 10, borderRadius: 10, backgroundColor: alpha(theme.danger, 0.06),
  },
  retry: { minHeight: 30, paddingHorizontal: 12 },
  cards: { gap: 10, marginTop: 14 },
  newCard: {
    minHeight: 64, borderRadius: 14, alignItems: 'center', justifyContent: 'center',
    borderWidth: 1, borderStyle: 'dashed', borderColor: alpha(theme.ink, 0.2),
  },
  newCardPressed: { backgroundColor: theme.surface },
  newCardText: { fontSize: 14, fontWeight: '600', color: theme.inkSoft },
})
