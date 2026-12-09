// ══════════════════════════════════════════════
// 感知层里的「应用内容还原」入口（原来的洪流域页面）
//   洪流域这个页面现在放笔记（对齐桌面端），原来的 B 站 / 微信内容还原挪到这里，点开整屏看。
//   抓取默认关：开着时无障碍服务在 B 站、微信里每秒读一遍屏幕上的字，关着就当普通 app 处理。
//   关掉不删已经抓到的数据，照样能打开看。
// ══════════════════════════════════════════════

import { useEffect, useState } from 'react'
import { Modal, Pressable, StyleSheet, Switch, Text, View } from 'react-native'
import TorrentScreen from '../screens/TorrentScreen'
import { getTorrentCaptureEnabled, setTorrentCaptureEnabled } from '../lib/perception'
import { alpha, theme } from '../theme'

export default function TorrentEntryCard() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [open, setOpen] = useState(false)

  useEffect(() => {
    getTorrentCaptureEnabled()
      .then(setEnabled)
      .catch(() => setEnabled(false))
  }, [])

  const toggle = async (next: boolean) => {
    if (saving) return
    setSaving(true)
    setError('')
    const prev = enabled
    setEnabled(next)
    try {
      setEnabled(await setTorrentCaptureEnabled(next))
    } catch (e) {
      setEnabled(prev)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.label}>应用内容还原（原洪流域）</Text>
      <View style={styles.row}>
        <View style={styles.rowText}>
          <Text style={styles.value}>抓取 B 站、微信里看到的内容</Text>
          <Text style={styles.sub}>
            {enabled == null
              ? '读取中…'
              : enabled
                ? '开着：在这两个 app 里时，无障碍服务每秒读一遍屏幕上的字'
                : '关着：不读这两个 app 的屏幕内容，已经抓到的还在'}
          </Text>
        </View>
        <Switch
          value={enabled === true}
          disabled={enabled == null || saving}
          onValueChange={(v) => void toggle(v)}
          trackColor={{ false: theme.line, true: alpha(theme.accent, 0.45) }}
          thumbColor={enabled ? theme.accent : '#FFFFFF'}
        />
      </View>
      {!!error && <Text style={[styles.sub, { color: theme.danger }]}>{error}</Text>}
      <Pressable style={styles.btn} onPress={() => setOpen(true)}>
        <Text style={styles.btnText}>打开应用内容还原</Text>
      </Pressable>

      <Modal visible={open} animationType="slide" onRequestClose={() => setOpen(false)}>
        <View style={styles.modalRoot}>
          <View style={styles.modalHead}>
            <Text style={styles.modalTitle}>应用内容还原</Text>
            <Pressable hitSlop={10} onPress={() => setOpen(false)}>
              <Text style={styles.modalClose}>关闭</Text>
            </Pressable>
          </View>
          <View style={styles.modalBody}>
            <TorrentScreen />
          </View>
        </View>
      </Modal>
    </View>
  )
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: theme.line,
  },
  label: { fontSize: 12, color: theme.inkSoft, marginBottom: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  rowText: { flex: 1 },
  value: { fontSize: 14, color: theme.ink, fontWeight: '500' },
  sub: { fontSize: 11, color: theme.inkSoft, marginTop: 4 },
  btn: {
    marginTop: 12,
    alignSelf: 'flex-start',
    borderWidth: 1,
    borderColor: theme.accent,
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
  },
  btnText: { fontSize: 13, color: theme.accent, fontWeight: '600' },
  modalRoot: { flex: 1, backgroundColor: theme.bg },
  modalHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.line,
    backgroundColor: theme.surface,
  },
  modalTitle: { fontSize: 16, fontWeight: '700', color: theme.ink },
  modalClose: { fontSize: 14, color: theme.accent, fontWeight: '600' },
  modalBody: { flex: 1 },
})
