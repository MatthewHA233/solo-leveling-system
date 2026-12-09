// ══════════════════════════════════════════════
// 协议志 · 协议的呈现：这份协议本身，只读（对应桌面端 components/protocol/charter/CharterDocument.tsx）。改它去「制定」（CharterSection）。
//   名字 → 现在（ProtocolNow）→ 来路（来源愿景 / 支持观点 / 行动指南，句子连着编号）→ 编号的条文
//   （前面是执行方式的图标，电子设备监督的条文后面带着它调用的监督规则）→ 一行期限、循环、磨合期。
//   来路的字取笔记里现在的那句，取不到才用关联时存下的。
//   差异：来路三种角色在桌面端是「左边角色名、右边句子」一行一种，手机屏窄，改成角色名在上、句子在下竖着排；
//     执行方式的图标是浅色主题的蓝，不是橙色指示灯；字号整体比桌面端小一档。
// ══════════════════════════════════════════════

import { StyleSheet, Text, View } from 'react-native'
import { formatNoteTime } from '../../notes/note-model'
import {
  clauseOrdinal, recurText, ROLE_META, SOURCE_ROLES, termText, TOOL_META, type CharterView,
} from '../../../lib/protocol/protocol-charter-api'
import { rangeText, ruleRecurText, STRENGTH_META, type WatchRule } from '../../../lib/protocol/watch-rules-api'
import { theme } from '../../../theme'
import { protocolStyles, pTone } from '../protocol-ui'
import ProtocolNow from './ProtocolNow'
import ToolIcon from './ToolIcon'
import { useLiveSentences } from './use-live-sentences'

const ICON_SIZE = 16

function footLine(view: CharterView): string {
  const parts = [recurText(view.charter.recur), termText(view)]
  if (view.since !== null) parts.push(view.open ? `磨合期到 ${formatNoteTime(view.trialUntil)}` : '磨合期已过')
  return parts.join(' · ')
}

export default function CharterDocument({ name, view, rules }: {
  name: string
  view: CharterView
  rules: readonly WatchRule[]
}) {
  const { charter } = view
  const live = useLiveSentences(charter.sources)

  // 来路的句子跨三栏连着编号（1、2 是愿景，3 是观点……）
  let sourceNo = 0
  const empty = charter.sources.length === 0 && charter.clauses.length === 0

  return (
    <View>
      <Text style={protocolStyles.docTitle} selectable>{name}</Text>
      <ProtocolNow view={view} rules={rules} />

      {empty && <Text style={[protocolStyles.hint, styles.empty]}>还是空的。跟 Fairy 说你想立什么，它来起草；或者点右上角「制定」自己写。</Text>}

      {charter.sources.length > 0 && (
        <View style={styles.sources}>
          {SOURCE_ROLES.map((role) => {
            const list = charter.sources.filter((s) => s.role === role)
            if (list.length === 0) return null
            return (
              <View key={role} style={styles.sourceGroup}>
                <Text style={styles.sourceRole}>{ROLE_META[role].label}</Text>
                {list.map((s) => {
                  sourceNo += 1
                  return (
                    <View key={s.sentenceId} style={styles.sourceItem}>
                      <Text style={styles.sourceNo}>{sourceNo}.</Text>
                      <Text style={styles.sourceText} selectable>{live.get(s.sentenceId) ?? s.text}</Text>
                    </View>
                  )
                })}
              </View>
            )
          })}
        </View>
      )}

      {charter.clauses.length > 0 && (
        <View style={styles.clauses}>
          {charter.clauses.map((c, i) => {
            const called = c.ruleIds.map((id) => rules.find((r) => r.id === id)).filter((r): r is WatchRule => r !== undefined)
            return (
              <View key={c.id} style={styles.clause}>
                <Text style={styles.clauseNo}>{clauseOrdinal(i)}、</Text>
                <View style={styles.clauseTool} accessibilityLabel={c.tool === 'none' ? undefined : TOOL_META[c.tool].label}>
                  <ToolIcon tool={c.tool} size={ICON_SIZE} />
                </View>
                <View style={styles.clauseBody}>
                  <Text style={styles.clauseText} selectable>{c.text}</Text>
                  {c.tool === 'device' && called.length === 0 && (
                    <Text style={[styles.rule, styles.ruleMissing]}>还没选用监督规则，电脑不会管</Text>
                  )}
                  {called.map((r) => (
                    <Text key={r.id} style={styles.rule}>
                      <Text style={r.enabled ? styles.ruleName : styles.ruleNameOff}>{r.name}</Text>
                      {`  ${rangeText(r)} · ${ruleRecurText(r.recur)} · ${STRENGTH_META[r.strength].label}${r.enabled ? '' : ' · 关着'}`}
                    </Text>
                  ))}
                </View>
              </View>
            )
          })}
        </View>
      )}

      {!empty && <Text style={styles.foot}>{footLine(view)}</Text>}
    </View>
  )
}

const styles = StyleSheet.create({
  empty: { marginTop: 16, fontSize: 13, lineHeight: 20 },

  sources: {
    marginTop: 22, paddingVertical: 14, gap: 14,
    borderTopWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.line,
  },
  sourceGroup: { gap: 4 },
  sourceRole: { fontSize: 11.5, letterSpacing: 2, color: theme.inkFaint, marginBottom: 2 },
  sourceItem: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  sourceNo: { width: 20, textAlign: 'right', fontSize: 12.5, lineHeight: 22, color: theme.inkFaint },
  sourceText: { flex: 1, fontSize: 14.5, lineHeight: 22, color: theme.inkSoft },

  clauses: { marginTop: 22, gap: 16 },
  clause: { flexDirection: 'row', alignItems: 'flex-start', gap: 4 },
  clauseNo: { width: 34, textAlign: 'right', fontSize: 17, fontWeight: '800', lineHeight: 25, color: theme.ink },
  clauseTool: { width: 24, height: 25, alignItems: 'center', justifyContent: 'center' },
  clauseBody: { flex: 1, minWidth: 0, paddingLeft: 2 },
  clauseText: { fontSize: 17, fontWeight: '700', lineHeight: 25, color: theme.ink },
  rule: { marginTop: 4, fontSize: 12.5, lineHeight: 18, color: theme.inkFaint },
  ruleName: { fontWeight: '700', color: theme.inkSoft },
  ruleNameOff: { color: theme.inkFaint },
  ruleMissing: { color: pTone.warn },

  foot: { marginTop: 26, fontSize: 12.5, lineHeight: 19, color: theme.inkFaint, letterSpacing: 0.3 },
})
