// ══════════════════════════════════════════════
// 聊天面板里的选择题：Fairy 提议往笔记里记一条，主人在这里定（对应 desktop components/NoteProposalCards.tsx；
// 数据和写笔记在 lib/agent/note-proposals.ts）。
//   认下它拟的那句 / 不记 / 在输入框里写自己的一句（有字时点「记我写的」）。
//   摆在输入坞上面，一道一张；不存库，应用重开就没了。
//
// 和桌面端的差异：
//   · 没有「关联到哪份协议」那一行：手机端的提议不带协议
//   · 输入框按回车不提交（手机键盘的回车是换行/完成），只认按钮
//   · 浅色卡片，不搬桌面端的钛片键帽
// ══════════════════════════════════════════════

import { useState, useSyncExternalStore } from 'react'
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { alpha, theme } from '../../theme'
import {
  acceptProposal,
  CATEGORY_LABEL,
  pendingProposals,
  rejectProposal,
  subscribeProposals,
  type NoteProposal,
} from '../../lib/agent/note-proposals'

function question(p: NoteProposal): string {
  if (p.kind === 'thought') return '记成想法卡片？'
  return `记成${CATEGORY_LABEL[p.category ?? 'motive']}锚点句？`
}

function ProposalCard({ proposal }: { proposal: NoteProposal }) {
  const [own, setOwn] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hasOwn = own.trim().length > 0

  const accept = async (text: string) => {
    setBusy(true)
    setError(null)
    try {
      await acceptProposal(proposal.id, text)
    } catch (e) {
      // 没记成：选择题留着，让主人再点一次
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <View style={styles.card}>
      <View style={styles.head}>
        <Text style={styles.question}>{question(proposal)}</Text>
        {proposal.kind === 'sentence' && proposal.anchor ? <Text style={styles.anchor}>#{proposal.anchor}</Text> : null}
      </View>
      <Text style={styles.text}>{proposal.text}</Text>
      <TextInput
        style={styles.input}
        value={own}
        editable={!busy}
        multiline
        placeholder={proposal.kind === 'sentence' ? '我的句子（写了就用我写的）' : '我来说（写了就用我写的）'}
        placeholderTextColor={theme.inkFaint}
        accessibilityLabel="自己写一句"
        onChangeText={setOwn}
      />
      <View style={styles.actions}>
        <Pressable
          style={[styles.btn, styles.primary, busy && styles.disabled]}
          disabled={busy}
          onPress={() => { void accept(hasOwn ? own : '') }}
        >
          <Text style={styles.primaryText}>{hasOwn ? '记我写的' : '记下'}</Text>
        </Pressable>
        <Pressable
          style={[styles.btn, busy && styles.disabled]}
          disabled={busy}
          onPress={() => rejectProposal(proposal.id)}
        >
          <Text style={styles.btnText}>不记</Text>
        </Pressable>
        {error ? <Text style={styles.error} numberOfLines={3}>{error}</Text> : null}
      </View>
    </View>
  )
}

export default function NoteProposalCards() {
  const proposals = useSyncExternalStore(subscribeProposals, pendingProposals)
  if (proposals.length === 0) return null
  return (
    <View style={styles.stack}>
      {proposals.map((p) => <ProposalCard key={p.id} proposal={p} />)}
    </View>
  )
}

const styles = StyleSheet.create({
  // 左右不留边：外层输入坞已经有内边距，和注视条、正在听那两条对齐
  stack: { gap: 8, paddingBottom: 8 },
  card: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: theme.line,
    paddingHorizontal: 12,
    paddingVertical: 10,
    gap: 6,
  },
  head: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  question: { fontSize: 12, color: theme.inkSoft },
  anchor: { fontSize: 12, color: theme.accent },
  text: { fontSize: 15, lineHeight: 21, color: theme.ink },
  input: {
    backgroundColor: theme.sunk,
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 6,
    fontSize: 14,
    color: theme.ink,
    maxHeight: 96,
  },
  actions: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  btn: {
    paddingHorizontal: 14,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: theme.sunk,
  },
  primary: { backgroundColor: theme.accent },
  disabled: { opacity: 0.5 },
  btnText: { fontSize: 13, color: theme.ink },
  primaryText: { fontSize: 13, color: '#FFFFFF' },
  error: { flex: 1, fontSize: 12, color: theme.danger, backgroundColor: alpha(theme.danger, 0.06) },
})
