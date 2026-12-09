// ══════════════════════════════════════════════
// 章程 · 来路（制定时用，对应桌面端 components/protocol/charter/SourceColumns.tsx）
//   三种角色（来源愿景 / 支持观点 / 行动指南），后面是关联过来的锚点句，句子跨三种连着编号，和呈现时一样。
//   句子住在笔记里，这里只记它的 id：显示时取笔记里现在的字，取不到（那句被删了）才用关联时存下的字。
//   每种角色一个「＋」，点开从对应类别的锚点句里挑（可以按字找）。随时能加能去，不受磨合期限制。
//   差异：手机屏窄，三种角色竖着排（角色名在上、句子在下）；「＋」打开底部弹层（SentencePickerSheet），
//     不是在那一行下面展开；去掉一句的「×」一直露着（手机没有鼠标停留）。
// ══════════════════════════════════════════════

import { useMemo, useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import type { SentenceHit } from '../../../lib/notes-api'
import { ROLE_META, SOURCE_ROLES, type CharterSource, type SourceRole } from '../../../lib/protocol/protocol-charter-api'
import { theme } from '../../../theme'
import { IconPlus, IconX } from '../protocol-ui'
import SentencePickerSheet from './SentencePickerSheet'
import { useLiveSentences } from './use-live-sentences'

export default function SourceColumns({ sources, onChange }: {
  sources: readonly CharterSource[]
  onChange: (next: readonly CharterSource[]) => void
}) {
  const [picking, setPicking] = useState<SourceRole | null>(null)
  const live = useLiveSentences(sources)
  const taken = useMemo(() => new Set(sources.map((s) => s.sentenceId)), [sources])

  const add = (role: SourceRole, hit: SentenceHit) => {
    onChange([...sources, { role, anchorId: hit.anchorId, sentenceId: hit.blockId, text: hit.text }])
    setPicking(null)
  }

  // 句子跨三种角色连着编号，和呈现时一样
  let no = 0
  return (
    <View style={styles.sources}>
      {SOURCE_ROLES.map((role) => {
        const list = sources.filter((s) => s.role === role)
        return (
          <View key={role} style={styles.group}>
            <View style={styles.roleRow}>
              <Text style={styles.role}>{ROLE_META[role].label}</Text>
              <Pressable
                hitSlop={8}
                onPress={() => setPicking(role)}
                style={({ pressed }) => [styles.plus, pressed && styles.plusPressed]}
                accessibilityLabel={`加一句${ROLE_META[role].label}`}
              >
                <IconPlus size={15} color={theme.inkSoft} />
              </Pressable>
            </View>
            {list.map((s) => {
              no += 1
              return (
                <View key={s.sentenceId} style={styles.item}>
                  <Text style={styles.no}>{no}.</Text>
                  <Text style={styles.text}>{live.get(s.sentenceId) ?? s.text}</Text>
                  <Pressable
                    hitSlop={10}
                    style={styles.remove}
                    accessibilityLabel="去掉这一句"
                    onPress={() => onChange(sources.filter((x) => x.sentenceId !== s.sentenceId))}
                  >
                    <IconX size={13} color={theme.inkFaint} />
                  </Pressable>
                </View>
              )
            })}
            {list.length === 0 && (
              <Text style={styles.empty}>{role === 'vision' ? '这份协议为了什么？从你的动机里挑一句' : '没有'}</Text>
            )}
          </View>
        )
      })}
      <SentencePickerSheet role={picking} taken={taken} onPick={add} onClose={() => setPicking(null)} />
    </View>
  )
}

const styles = StyleSheet.create({
  sources: {
    marginTop: 10, paddingBottom: 14, gap: 14,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line,
  },
  group: { gap: 4 },
  roleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  role: { fontSize: 11.5, letterSpacing: 2, color: theme.inkFaint },
  plus: { width: 30, height: 30, borderRadius: 8, alignItems: 'center', justifyContent: 'center', backgroundColor: theme.bg },
  plusPressed: { backgroundColor: theme.sunk },
  item: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  no: { width: 20, textAlign: 'right', fontSize: 12.5, lineHeight: 22, color: theme.inkFaint },
  text: { flex: 1, fontSize: 14.5, lineHeight: 22, color: theme.inkSoft },
  remove: { paddingTop: 5, paddingHorizontal: 4 },
  empty: { fontSize: 14, lineHeight: 22, color: theme.inkFaint },
})
