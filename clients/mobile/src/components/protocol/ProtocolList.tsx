// ══════════════════════════════════════════════
// 协议志（手机）· 协议列表（对应桌面端 components/protocol/lock/ProtocolList.tsx）
//   每份协议一行，电脑上正在进行的那份亮一颗灯；最下面起个名字新建。
//   差异：桌面端是左栏、点一下右边换内容；手机上是一张卡里的一列，点一行进这份协议。
//     「开局 · 以终为始」（genesis）手机不做，没有那一行。
// ══════════════════════════════════════════════

import { useState } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import type { LockProtocol, LockSession } from '../../lib/protocol/protocol-api'
import { theme } from '../../theme'
import { Key } from '../daynight/plan-ui'
import { IconChevron, protocolStyles, pTone, SectionLabel } from './protocol-ui'

export interface ProtocolListProps {
  readonly protocols: readonly LockProtocol[]
  readonly session: LockSession | null
  readonly loading: boolean
  /** 连不上电脑：空列表不说「还没有协议」 */
  readonly offline?: boolean
  readonly onOpen: (id: string) => void
  readonly onCreate: (name: string) => Promise<void>
}

export default function ProtocolList({ protocols, session, loading, offline, onOpen, onCreate }: ProtocolListProps) {
  const [draft, setDraft] = useState('')
  const [creating, setCreating] = useState(false)

  const create = async () => {
    const name = draft.trim()
    if (!name || creating) return
    setCreating(true)
    try {
      await onCreate(name)
      setDraft('')
    } finally {
      setCreating(false)
    }
  }

  return (
    <View>
      <SectionLabel right={protocols.length > 0 ? <Text style={styles.count}>{protocols.length}</Text> : undefined}>协议</SectionLabel>
      <View style={styles.group}>
        {protocols.map((p, i) => {
          const live = session?.protocolId === p.id
          return (
            <Pressable
              key={p.id}
              onPress={() => onOpen(p.id)}
              style={({ pressed }) => [styles.row, i > 0 && styles.rowLine, pressed && styles.pressed]}
            >
              <View style={[styles.dot, live ? styles.dotLive : styles.dotOff]} />
              <Text style={styles.name} numberOfLines={1}>{p.name}</Text>
              {live && <Text style={styles.liveTag}>进行中</Text>}
              <IconChevron size={15} color={theme.inkFaint} />
            </Pressable>
          )
        })}
        {protocols.length === 0 && (
          <Text style={[protocolStyles.hint, styles.empty]}>
            {loading ? '读取中…' : offline ? '连上电脑以后这里列出电脑上的协议' : '一份协议是一件事：从你的哪几句话来、立了哪几条。下面起个名字新建，或者直接跟 Fairy 说'}
          </Text>
        )}
        <View style={[styles.newRow, styles.rowLine]}>
          <TextInput
            style={styles.newInput}
            value={draft}
            placeholder="新协议名"
            placeholderTextColor={theme.inkFaint}
            onChangeText={setDraft}
            returnKeyType="done"
            onSubmitEditing={() => void create()}
          />
          <Key label="新建" primary={draft.trim() !== ''} disabled={draft.trim() === '' || creating} onPress={() => void create()} />
        </View>
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  count: { fontSize: 12, color: theme.inkFaint },
  group: {
    backgroundColor: theme.surface, borderRadius: 14,
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line, overflow: 'hidden',
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, paddingHorizontal: 16 },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.lineSoft },
  pressed: { backgroundColor: theme.lineSoft },
  dot: { width: 8, height: 8, borderRadius: 4 },
  dotLive: { backgroundColor: pTone.live },
  dotOff: { borderWidth: 1.5, borderColor: theme.line },
  name: { flex: 1, fontSize: 15.5, fontWeight: '600', color: theme.ink },
  liveTag: { fontSize: 12, fontWeight: '600', color: pTone.live },
  empty: { paddingHorizontal: 16, paddingVertical: 14 },
  newRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingLeft: 16, paddingRight: 10, paddingVertical: 8 },
  newInput: { flex: 1, height: 40, paddingVertical: 0, fontSize: 15, color: theme.ink },
})
