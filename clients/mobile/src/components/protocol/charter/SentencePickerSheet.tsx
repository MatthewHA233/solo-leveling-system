// ══════════════════════════════════════════════
// 章程 · 挑一句锚点句当来路（对应桌面端 components/protocol/charter/SourceColumns.tsx 里的 SentencePicker）
//   从对应类别（来源愿景 = 动机、支持观点 = 观点、行动指南 = 实践）的锚点句里挑，可以按字找（句子或锚点名里有）。
//   已经挑过的不再列出来。数据走 GET /api/notes/sentences（lib/notes-api.ts findSentences），连不上给重试。
//   差异：桌面端在那一行下面就地展开，手机上是底部弹层；按字找隔 250 毫秒才发请求（桌面端每敲一个字就问一次）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react'
import { FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { findSentences, type SentenceHit } from '../../../lib/notes-api'
import { ROLE_META, type SourceRole } from '../../../lib/protocol/protocol-charter-api'
import { useStableKeyboardInset } from '../../../lib/use-keyboard-inset'
import { theme } from '../../../theme'
import { LoadState, protocolStyles, Sheet } from '../protocol-ui'

const PICK_LIMIT = 80
const QUERY_DELAY_MS = 250

export default function SentencePickerSheet({ role, taken, onPick, onClose }: {
  /** null = 关着 */
  role: SourceRole | null
  taken: ReadonlySet<string>
  onPick: (role: SourceRole, hit: SentenceHit) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<readonly SentenceHit[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const keyboard = useStableKeyboardInset(role !== null)
  const meta = role ? ROLE_META[role] : null

  // 换一种角色打开：清空上一次的
  useEffect(() => {
    setQuery('')
    setHits(null)
    setError(null)
  }, [role])

  useEffect(() => {
    if (!meta) return
    let alive = true
    const timer = setTimeout(() => {
      findSentences({ category: meta.category, query: query.trim() || undefined, limit: PICK_LIMIT })
        .then((list) => { if (alive) { setHits(list); setError(null) } })
        .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    }, query ? QUERY_DELAY_MS : 0)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [meta, query, attempt])

  const retry = useCallback(() => {
    setError(null)
    setAttempt((n) => n + 1)
  }, [])

  const free = (hits ?? []).filter((h) => !taken.has(h.blockId))

  return (
    <Sheet
      visible={role !== null}
      onClose={onClose}
      title={meta ? `挑一句${meta.label}` : ''}
      hint={meta ? `从你的${meta.categoryLabel}锚点句里挑` : undefined}
    >
      <TextInput
        style={protocolStyles.input}
        value={query}
        placeholder={meta ? `在你的${meta.categoryLabel}锚点句里找` : ''}
        placeholderTextColor={theme.inkFaint}
        onChangeText={setQuery}
        returnKeyType="search"
        accessibilityLabel={meta ? `找${meta.categoryLabel}锚点句` : undefined}
      />
      {error && (
        <View style={styles.state}>
          <LoadState error={error} onRetry={retry} />
        </View>
      )}
      {!error && hits === null && <Text style={[protocolStyles.hint, styles.state]}>读取中…</Text>}
      <FlatList
        style={styles.list}
        data={free}
        keyExtractor={(h) => h.blockId}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: keyboard + 16 }}
        ListEmptyComponent={hits !== null && !error ? (
          <Text style={[protocolStyles.hint, styles.state]}>
            {query.trim() ? '没有找到' : `笔记里还没有${meta?.categoryLabel ?? ''}锚点句。跟 Fairy 说出来，它会帮你记下`}
          </Text>
        ) : null}
        renderItem={({ item }) => (
          <Pressable
            onPress={() => { if (role) onPick(role, item) }}
            style={({ pressed }) => [styles.pick, pressed && styles.pressed]}
          >
            <Text style={styles.pickText}>{item.text}</Text>
            <Text style={styles.pickAnchor} numberOfLines={1}>#{item.anchorTitle}</Text>
          </Pressable>
        )}
      />
    </Sheet>
  )
}

const styles = StyleSheet.create({
  state: { marginTop: 10 },
  list: { flex: 1, marginTop: 8 },
  pick: {
    paddingVertical: 12, paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft,
  },
  pressed: { backgroundColor: theme.lineSoft },
  pickText: { fontSize: 14.5, lineHeight: 21, color: theme.ink },
  pickAnchor: { marginTop: 3, fontSize: 12, color: theme.inkFaint },
})
