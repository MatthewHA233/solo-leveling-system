// ══════════════════════════════════════════════
// 章程 · 条文（制定时用，对应桌面端 components/protocol/charter/ClauseList.tsx）
//   编号的短句，前面一个图标说明靠什么执行（电子设备监督 / AI 主动干预 / 靠自己没有图标）。
//   每条下面三选一定执行方式：电脑管 / Fairy 管 / 靠自己。
//   电脑管的条文下面一排小键（ClauseRuleChips，在 ClauseRules.tsx）：每条监督规则一个，按下去 = 这一条用它。
//   能改的时候（还没立，或者在磨合期里）：字在失焦时保存，清空一条 = 删掉它，最下面一行加新的。
//   磨合期过了：只读，要改跟 Fairy 说理由。
//   差异：手机屏窄，三选一放在句子下面一行（桌面端在句子右边）；输入框能折行；
//     执行方式的说明（桌面端停在键上出的提示）写成选中那一项下面的一行小字；新条文的 id 用 lib/llm/uuid（Hermes 没有 crypto.randomUUID）。
// ══════════════════════════════════════════════

import { useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import {
  CLAUSE_TOOLS, TOOL_META, clauseOrdinal, type CharterClause, type ClauseTool,
} from '../../../lib/protocol/protocol-charter-api'
import { randomUUID } from '../../../lib/llm/uuid'
import { theme } from '../../../theme'
import { IconX, protocolStyles } from '../protocol-ui'
import type { WatchLibrary } from '../rules/use-watch-library'
import { ClauseRuleChips } from './ClauseRules'
import ToolIcon from './ToolIcon'

const TOOL_SHORT: Readonly<Record<ClauseTool, string>> = { device: '电脑管', ai: 'Fairy 管', none: '靠自己' }

export default function ClauseList({ clauses, lib, editable, onChange }: {
  clauses: readonly CharterClause[]
  lib: WatchLibrary
  editable: boolean
  onChange: (next: readonly CharterClause[]) => void
}) {
  const [draft, setDraft] = useState('')

  const patch = (id: string, change: Partial<CharterClause>) =>
    onChange(clauses.map((c) => (c.id === id ? { ...c, ...change } : c)))

  const commitText = (clause: CharterClause, raw: string) => {
    const text = raw.replace(/\s*\n\s*/g, ' ').trim()
    if (text === clause.text) return
    // 清空 = 删掉这一条
    onChange(text ? clauses.map((c) => (c.id === clause.id ? { ...c, text } : c)) : clauses.filter((c) => c.id !== clause.id))
  }

  const setTool = (clause: CharterClause, tool: ClauseTool) => {
    if (tool === clause.tool) return
    // 只有电子设备监督的条文能调用规则
    patch(clause.id, { tool, ruleIds: tool === 'device' ? clause.ruleIds : [] })
  }

  const addDraft = () => {
    const text = draft.replace(/\s*\n\s*/g, ' ').trim()
    if (!text) return
    onChange([...clauses, { id: randomUUID(), text, tool: 'none', ruleIds: [] }])
    setDraft('')
  }

  return (
    <View style={styles.list}>
      {clauses.length === 0 && !editable && <Text style={protocolStyles.hint}>还没有条文</Text>}
      {clauses.map((c, i) => (
        <View key={c.id} style={styles.clause}>
          <View style={styles.head}>
            <Text style={styles.no}>{clauseOrdinal(i)}、</Text>
            <View style={styles.tool} accessibilityLabel={`执行方式：${TOOL_META[c.tool].label}`}>
              <ToolIcon tool={c.tool} />
            </View>
            {editable ? (
              <>
                <TextInput
                  key={`${c.id}:${c.text}`}
                  style={styles.input}
                  defaultValue={c.text}
                  multiline
                  submitBehavior="blurAndSubmit"
                  returnKeyType="done"
                  accessibilityLabel={`第${clauseOrdinal(i)}条`}
                  onEndEditing={(e) => commitText(c, e.nativeEvent.text)}
                />
                <Pressable
                  hitSlop={10}
                  style={styles.remove}
                  accessibilityLabel="删掉这一条"
                  onPress={() => onChange(clauses.filter((x) => x.id !== c.id))}
                >
                  <IconX size={14} color={theme.inkFaint} />
                </Pressable>
              </>
            ) : (
              <Text style={styles.text} selectable>{c.text}</Text>
            )}
          </View>

          {editable && (
            <View style={styles.indent}>
              <View style={styles.pick} accessibilityRole="radiogroup" accessibilityLabel="靠什么执行">
                {CLAUSE_TOOLS.map((t) => {
                  const on = c.tool === t
                  return (
                    <Pressable
                      key={t}
                      accessibilityRole="radio"
                      accessibilityState={{ checked: on }}
                      onPress={() => setTool(c, t)}
                      style={[styles.opt, on && styles.optOn]}
                    >
                      <Text style={[styles.optText, on && styles.optTextOn]}>{TOOL_SHORT[t]}</Text>
                    </Pressable>
                  )
                })}
              </View>
              <Text style={[protocolStyles.hint, styles.toolDesc]}>{TOOL_META[c.tool].label}：{TOOL_META[c.tool].desc}</Text>
            </View>
          )}

          {c.tool === 'device' && (
            <View style={styles.indent}>
              <ClauseRuleChips clause={c} lib={lib} editable={editable} onChange={(ruleIds) => patch(c.id, { ruleIds })} />
            </View>
          )}
        </View>
      ))}

      {editable && (
        <View style={styles.head}>
          <Text style={[styles.no, styles.noDraft]}>{clauseOrdinal(clauses.length)}、</Text>
          <View style={styles.tool}><ToolIcon tool="none" /></View>
          <TextInput
            style={[styles.input, styles.draft]}
            value={draft}
            multiline
            submitBehavior="blurAndSubmit"
            returnKeyType="done"
            placeholder="加一条：一句短话，比如「晚上十一点以后不碰电脑游戏」"
            placeholderTextColor={theme.inkFaint}
            accessibilityLabel="新的一条条文"
            onChangeText={setDraft}
            onEndEditing={addDraft}
          />
        </View>
      )}
    </View>
  )
}

const NO_WIDTH = 34
const TOOL_WIDTH = 24

const styles = StyleSheet.create({
  list: { gap: 14 },
  clause: { gap: 6 },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 4 },
  no: { width: NO_WIDTH, textAlign: 'right', fontSize: 17, fontWeight: '800', lineHeight: 25, paddingTop: 7, color: theme.ink },
  noDraft: { color: theme.inkFaint },
  tool: { width: TOOL_WIDTH, height: 39, alignItems: 'center', justifyContent: 'center' },
  input: {
    flex: 1, minHeight: 39, paddingHorizontal: 10, paddingTop: 7, paddingBottom: 7, borderRadius: 8,
    backgroundColor: theme.bg, fontSize: 17, fontWeight: '700', lineHeight: 25, color: theme.ink,
    textAlignVertical: 'top',
  },
  draft: { fontSize: 15, fontWeight: '400' },
  text: { flex: 1, fontSize: 17, fontWeight: '700', lineHeight: 25, paddingTop: 7, paddingLeft: 2, color: theme.ink },
  remove: { height: 39, paddingHorizontal: 6, alignItems: 'center', justifyContent: 'center' },
  indent: { marginLeft: NO_WIDTH + TOOL_WIDTH + 8 },
  pick: { flexDirection: 'row', alignSelf: 'flex-start', padding: 2, borderRadius: 9, backgroundColor: theme.sunk },
  opt: { height: 30, paddingHorizontal: 12, borderRadius: 7, alignItems: 'center', justifyContent: 'center' },
  optOn: { backgroundColor: theme.surface },
  optText: { fontSize: 13, color: theme.inkSoft, fontWeight: '500' },
  optTextOn: { color: theme.ink, fontWeight: '700' },
  toolDesc: { marginTop: 4 },
})
