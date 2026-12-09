// 章程 · 改动记录（对应桌面端 components/protocol/charter/CharterSection.tsx 里的 VersionList）
//   每次改动后端留一版（protocol_charter_versions），默认收起，点开才拉：时间、谁改的（你 / 经 Fairy）、理由、那一版的条文和循环。
//   差异：拆成单独一个文件；读不到时给重试。

import { useCallback, useState } from 'react'
import { StyleSheet, Text, View } from 'react-native'
import { formatNoteTime } from '../../notes/note-model'
import {
  clauseOrdinal, fetchCharterVersions, recurText, TOOL_META, type CharterVersion,
} from '../../../lib/protocol/protocol-charter-api'
import { theme } from '../../../theme'
import { FoldButton, LoadState, protocolStyles } from '../protocol-ui'

export default function CharterVersions({ protocolId }: { protocolId: string }) {
  const [open, setOpen] = useState(false)
  const [versions, setVersions] = useState<readonly CharterVersion[] | null>(null)
  const [error, setError] = useState<string | null>(null)

  const load = useCallback(() => {
    setError(null)
    fetchCharterVersions(protocolId)
      .then((list) => { setVersions(list); setError(null) })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  }, [protocolId])

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next) load()
  }

  return (
    <View style={styles.wrap}>
      <FoldButton open={open} label="改动记录" onPress={toggle} />
      {open && error && <View style={styles.gap}><LoadState error={error} onRetry={load} /></View>}
      {open && !error && versions === null && <Text style={[protocolStyles.hint, styles.gap]}>读取中…</Text>}
      {open && versions !== null && versions.length === 0 && <Text style={[protocolStyles.hint, styles.gap]}>还没有改动</Text>}
      {open && versions?.map((v) => (
        <View key={v.id} style={styles.version}>
          <View style={styles.head}>
            <Text style={styles.headText}>{formatNoteTime(v.at)}</Text>
            <Text style={styles.headText}>{v.via === 'fairy' ? '经 Fairy 改' : '你改的'}</Text>
          </View>
          {!!v.reason && <Text style={styles.reason}>理由：{v.reason}</Text>}
          {v.charter.clauses.length === 0
            ? <Text style={protocolStyles.hint}>没有条文</Text>
            : v.charter.clauses.map((c, i) => (
              <Text key={c.id} style={styles.clause}>
                {clauseOrdinal(i)}、{c.text}<Text style={protocolStyles.hint}>〔{TOOL_META[c.tool].label}〕</Text>
              </Text>
            ))}
          <Text style={protocolStyles.hint}>{recurText(v.charter.recur)}</Text>
        </View>
      ))}
    </View>
  )
}

const styles = StyleSheet.create({
  wrap: { marginTop: 28 },
  gap: { marginTop: 8 },
  version: { marginTop: 10, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line, gap: 3 },
  head: { flexDirection: 'row', gap: 12 },
  headText: { fontSize: 11.5, color: theme.inkSoft },
  reason: { fontSize: 12.5, lineHeight: 18, color: theme.inkSoft },
  clause: { fontSize: 13.5, lineHeight: 20, color: theme.ink },
})
