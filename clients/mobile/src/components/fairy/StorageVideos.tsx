// ══════════════════════════════════════════════
// 存储空间 → 视频：电脑上的视频和手机上的放在一张单子里，挑着下到手机
//   · 「下到手机」= 选上：同步时在后台下，断了接着下，默认只在不按流量计费的网络下（「用流量也下」打开才不管）
//   · 「不下了」= 取消选上，没下完的那部分删掉；「从手机删掉」= 删掉手机上这份，电脑上的不动
//   · 点一个视频就放：手机上有放手机上的，没有就从电脑边下边放
//   选了哪些存在手机上（原生层 videos/VideoStore.kt），规则在 android/.../videos/VideoSync.kt 文件头
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import ConfirmDialog from '../ConfirmDialog'
import { alpha, fonts, theme } from '../../theme'
import { formatBytes, formatDay } from '../../lib/storage'
import {
  applyProgress,
  formatClock,
  listVideos,
  onVideosEvent,
  refreshVideos,
  selectVideos,
  setVideosAllowMetered,
  videoStatusText,
  type VideoRow,
} from '../../lib/videos'
import { dismissMissing, getPlayerState, openVideo } from '../../lib/video-player'
import { IconChevronLeft } from './icons'
import { showTip } from './tip'

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export default function StorageVideos({ open, onClose, onChanged }: { open: boolean; onClose: () => void; onChanged: () => void }) {
  const [rows, setRows] = useState<readonly VideoRow[] | null>(null)
  const [catalogAt, setCatalogAt] = useState(0)
  const [allowMetered, setAllowMetered] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirm, setConfirm] = useState<VideoRow | null>(null)
  /** 点了放不了的那一行：这一行下面写一句「不在这台手机上」 */
  const [missing, setMissing] = useState<string | null>(null)
  const seqRef = useRef(0)

  const load = useCallback(async () => {
    const seq = ++seqRef.current
    try {
      const list = await listVideos()
      if (seq !== seqRef.current) return
      setRows(list.rows)
      setCatalogAt(list.catalogAt)
      setAllowMetered(list.allowMetered)
    } catch (e) {
      showTip(`读不到视频：${errText(e)}`)
      setRows([])
    }
  }, [])

  useEffect(() => {
    if (!open) return
    setRows(null)
    setMissing(null)
    void load()
    void refreshVideos().catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | null = null
    const off = onVideosEvent((e) => {
      if (e.type === 'progress') {
        setRows((prev) => (prev ? applyProgress(prev, e) : prev))
        if (!e.cleared) return
      }
      // 清单变了、有一个下完了：稍等一下再整份重读（连着来的合成一次）
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { void load() }, 300)
    })
    return () => {
      off()
      if (timer) clearTimeout(timer)
    }
  }, [open, load])

  const select = useCallback(async (r: VideoRow, on: boolean) => {
    setBusy(r.id)
    try {
      const freed = await selectVideos([r.id], on)
      if (on) showTip(allowMetered ? '选上了，同步时下到手机' : '选上了，同步时下到手机（等 Wi-Fi）')
      else if (freed > 0) showTip(`删掉了，空出 ${formatBytes(freed)}`)
      setMissing(null)
    } catch (e) {
      showTip(`${on ? '没选上' : '没删成'}：${errText(e)}`)
    } finally {
      setBusy(null)
    }
    void load()
    onChanged()
  }, [allowMetered, load, onChanged])

  const play = useCallback(async (r: VideoRow) => {
    setMissing(null)
    await openVideo({ id: r.id, title: r.title, pageId: r.contextPageId })
    // 放不了的提示行挂在应用最外层，被这一层盖着：收掉，改在这一行下面说
    if (getPlayerState().missing?.id === r.id) {
      dismissMissing()
      setMissing(r.id)
    }
  }, [])

  const toggleMetered = useCallback(async () => {
    const next = !allowMetered
    setAllowMetered(next)
    try {
      await setVideosAllowMetered(next)
    } catch (e) {
      setAllowMetered(!next)
      showTip(`没改成：${errText(e)}`)
    }
  }, [allowMetered])

  const here = useMemo(() => (rows ?? []).filter((r) => r.here), [rows])
  const hereBytes = here.reduce((n, r) => n + r.bytes, 0)

  return (
    <Modal visible={open} animationType="slide" onRequestClose={onClose}>
      <View style={styles.sheet}>
        <ConfirmDialog
          open={confirm != null}
          title="从手机删掉"
          body={confirm ? `删掉手机上的「${confirm.title}」（${formatBytes(confirm.bytes)}）？电脑上那份不动，以后想要再点「下到手机」。` : ''}
          confirmText="删掉"
          danger
          onCancel={() => setConfirm(null)}
          onConfirm={() => {
            const r = confirm
            setConfirm(null)
            if (r) void select(r, false)
          }}
        />
        <View style={styles.sheetHead}>
          <Pressable hitSlop={10} accessibilityRole="button" accessibilityLabel="返回" onPress={onClose}>
            <IconChevronLeft size={20} color={theme.ink} />
          </Pressable>
          <Text style={styles.sheetTitle}>视频</Text>
          <View style={styles.flex} />
          <Text style={styles.size}>{rows ? `手机上 ${here.length} 个 · ${formatBytes(hereBytes)}` : '…'}</Text>
        </View>

        <ScrollView style={styles.flex} contentContainerStyle={styles.sheetBody}>
          <Text style={styles.hint}>
            电脑上下载的视频可以挑着下到手机：点「下到手机」，同步时在后台下，断了下次接着下。点一个视频就能放，手机上没有的从电脑边下边放。从手机删掉只删这台手机上的，电脑上的不动。
          </Text>

          <Pressable style={styles.option} onPress={() => { void toggleMetered() }} accessibilityRole="checkbox" accessibilityState={{ checked: allowMetered }}>
            <Box checked={allowMetered} />
            <View style={styles.flex}>
              <Text style={styles.body}>用流量也下</Text>
              <Text style={styles.hint}>关着时只在 Wi-Fi 这类不按流量计费的网络下下。</Text>
            </View>
          </Pressable>

          {rows && rows.length === 0 && (
            <Text style={styles.empty}>{catalogAt > 0 ? '电脑上还没有下载好的视频' : '和电脑同步一次，这里就会列出电脑上的视频'}</Text>
          )}

          {(rows ?? []).map((r) => (
            <VideoItem
              key={r.id}
              row={r}
              busy={busy === r.id}
              missing={missing === r.id}
              onPlay={() => { void play(r) }}
              onSelect={() => { void select(r, true) }}
              onUnselect={() => { void select(r, false) }}
              onRemove={() => setConfirm(r)}
            />
          ))}
        </ScrollView>
      </View>
    </Modal>
  )
}

function VideoItem({ row: r, busy, missing, onPlay, onSelect, onUnselect, onRemove }: {
  row: VideoRow
  busy: boolean
  missing: boolean
  onPlay: () => void
  onSelect: () => void
  onUnselect: () => void
  onRemove: () => void
}) {
  const where = r.here ? videoStatusText(r) : '在电脑上'
  const meta = [
    r.durationSec && r.durationSec > 0 ? formatClock(r.durationSec) : '',
    r.transcribed ? '有转录' : '',
    formatDay(r.time),
    !r.here && r.selected ? videoStatusText(r) : '',
  ].filter(Boolean).join(' · ')
  const done = r.progress?.done ?? r.partBytes
  const total = r.progress?.total || r.bytes
  const showBar = !r.here && r.selected && done > 0 && total > 0
  const playable = r.here || r.peer !== false
  return (
    <Pressable
      disabled={!playable}
      onPress={onPlay}
      accessibilityRole="button"
      accessibilityLabel={`放 ${r.title}`}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <View style={styles.flex}>
        <View style={styles.rowHead}>
          <Text style={[styles.body, styles.flexText]} numberOfLines={2}>{r.title}</Text>
          <Text style={styles.tag}>{where}</Text>
        </View>
        {meta ? <Text style={styles.hint} numberOfLines={2}>{meta}</Text> : null}
        {showBar && (
          <View style={styles.bar}>
            <View style={[styles.barFill, { width: `${Math.min(100, (done / total) * 100)}%` }]} />
          </View>
        )}
        {missing && <Text style={styles.missing}>这个视频不在这台手机上</Text>}
      </View>
      <View style={styles.side}>
        <Text style={styles.size}>{formatBytes(r.bytes)}</Text>
        {r.here
          ? <SmallButton label="从手机删掉" danger disabled={busy} onPress={onRemove} />
          : r.selected
            ? <SmallButton label="不下了" disabled={busy} onPress={onUnselect} />
            : r.peer !== false && <SmallButton label="下到手机" accent disabled={busy} onPress={onSelect} />}
      </View>
    </Pressable>
  )
}

function SmallButton({ label, danger, accent, disabled, onPress }: { label: string; danger?: boolean; accent?: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      hitSlop={6}
      style={({ pressed }) => [styles.btn, danger && styles.btnDanger, accent && styles.btnAccent, (pressed || disabled) && styles.dim]}
    >
      <Text style={[styles.btnText, danger && styles.btnTextDanger, accent && styles.btnTextAccent]}>{label}</Text>
    </Pressable>
  )
}

function Box({ checked }: { checked: boolean }) {
  return (
    <View style={[styles.box, checked && styles.boxOn]}>
      {checked && <Text style={styles.boxMark}>✓</Text>}
    </View>
  )
}

const styles = StyleSheet.create({
  flex: { flex: 1, minWidth: 0 },
  flexText: { flexShrink: 1 },
  dim: { opacity: 0.45 },
  pressed: { backgroundColor: theme.lineSoft },
  body: { fontSize: 13, color: theme.ink },
  hint: { fontSize: 11, lineHeight: 16, color: theme.inkSoft, marginTop: 3 },
  empty: { fontSize: 12, color: theme.inkFaint, textAlign: 'center', paddingVertical: 16 },
  size: { fontSize: 12, color: theme.inkSoft, fontFamily: fonts.mono },
  missing: { fontSize: 12, color: theme.danger, marginTop: 4 },

  sheet: { flex: 1, backgroundColor: theme.surface },
  sheetHead: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line,
  },
  sheetTitle: { fontSize: 15, fontWeight: '700', color: theme.ink },
  sheetBody: { padding: 16, paddingBottom: 24 },
  option: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 12, marginTop: 6 },

  row: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft, borderRadius: 6,
  },
  rowHead: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  side: { alignItems: 'flex-end', gap: 6 },
  tag: {
    fontSize: 10, color: theme.accent, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.accent,
    borderRadius: 4, paddingHorizontal: 4, overflow: 'hidden', marginTop: 2,
  },
  bar: { height: 3, borderRadius: 2, backgroundColor: theme.line, marginTop: 6, overflow: 'hidden' },
  barFill: { height: 3, backgroundColor: alpha(theme.accent, 0.7) },

  btn: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 8, backgroundColor: theme.sunk },
  btnDanger: { backgroundColor: alpha(theme.danger, 0.1) },
  btnAccent: { backgroundColor: theme.accentSoft },
  btnText: { fontSize: 12, color: theme.ink },
  btnTextDanger: { color: theme.danger },
  btnTextAccent: { color: theme.accent },
  box: {
    width: 18, height: 18, borderRadius: 4, borderWidth: 1.5, borderColor: theme.inkFaint,
    alignItems: 'center', justifyContent: 'center',
  },
  boxOn: { backgroundColor: theme.accent, borderColor: theme.accent },
  boxMark: { fontSize: 12, lineHeight: 14, color: theme.surface, fontWeight: '700' },
})
