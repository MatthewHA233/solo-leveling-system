// ══════════════════════════════════════════════
// 协议志（手机）· 一份协议的两个界面（对应桌面端 components/protocol/lock/ProtocolEditor.tsx）
//   呈现（默认）：这份协议本身，只读（charter/CharterDocument）。
//   制定：改它的地方。名字、章程（charter/CharterSection：来路、条文和它调用的监督规则、期限和循环）。
//   删除在两个界面的顶栏都有，两步确认；删掉是藏起来，历史局还在（protocol.rs protocols_delete）；
//   电脑上这一份正在进行时先结束这一局才能删。
//   协议自己不再带名单：管哪些应用由条文调用的监督规则定。规则是全局的，入口就在制定里那条条文下面。
//   差异：
//     - 手机上是整页，顶栏左边「‹ 协议」回列表（系统返回键也行，ProtocolScreen 管）；
//     - 删除的第二步是确认框（桌面端是就地换成「确认删除这份协议 / 不删」两颗键）；正在进行时点删除弹一句为什么不能删
//       （桌面端是灰掉的键 + 停留提示，手机没有停留）；
//     - 名字框在制定里失焦时改名（同桌面端），走 renameProtocol；
//     - 屏幕键盘会盖住下半截：按键盘高度把页面底部顶起来（edge-to-edge 下 adjustResize 不生效，同 AgentPanel）。
// ══════════════════════════════════════════════

import { useEffect, useRef, useState } from 'react'
import { Dimensions, Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import type { LockProtocol } from '../../lib/protocol/protocol-api'
import { useStableKeyboardInset } from '../../lib/use-keyboard-inset'
import type { ActivityPalette } from '../../types'
import { theme } from '../../theme'
import ConfirmDialog from '../ConfirmDialog'
import { Segmented } from '../models/parts'
import CharterDocument from './charter/CharterDocument'
import CharterSection from './charter/CharterSection'
import { useCharter } from './charter/use-charter'
import { useWatchLibrary } from './rules/use-watch-library'
import { IconTrash, LoadState, protocolStyles } from './protocol-ui'

type Mode = 'read' | 'edit'

const MODE_OPTIONS: { value: Mode; label: string }[] = [
  { value: 'read', label: '呈现' },
  { value: 'edit', label: '制定' },
]

export interface ProtocolDetailProps {
  readonly protocol: LockProtocol
  /** 活动标签：监督规则的名单里挑应用分类用 */
  readonly palette: ActivityPalette
  /** 一进来就在制定（刚新建的协议） */
  readonly startInEdit?: boolean
  /** 电脑上这一份正在进行（有一局开着）：先不让删 */
  readonly live?: boolean
  readonly onBack: () => void
  readonly onRename: (id: string, name: string) => void
  /** 删成了返回 true */
  /** 删掉返回 null；没删成返回原因 */
  readonly onRemove: (id: string) => Promise<string | null>
}

/** 页面底边到屏幕底边还有多远（底下是 Tab 栏）：键盘只需要顶起盖住页面的那一截 */
function useBottomGap() {
  const ref = useRef<View>(null)
  const [gap, setGap] = useState(0)
  const measure = () => {
    ref.current?.measureInWindow((_x, y, _w, h) => {
      const g = Dimensions.get('window').height - (y + h)
      if (Number.isFinite(g)) setGap(Math.max(0, g))
    })
  }
  return { ref, gap, measure }
}

export default function ProtocolDetail({ protocol, palette, startInEdit = false, live = false, onBack, onRename, onRemove }: ProtocolDetailProps) {
  const [mode, setMode] = useState<Mode>(startInEdit ? 'edit' : 'read')
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [liveNotice, setLiveNotice] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const charter = useCharter(protocol.id)
  const lib = useWatchLibrary()
  const keyboard = useStableKeyboardInset()
  const bottom = useBottomGap()
  const lift = keyboard > 0 ? Math.max(0, keyboard - bottom.gap) : 0

  useEffect(() => { if (startInEdit) setMode('edit') }, [startInEdit])

  const askDelete = () => {
    if (live) setLiveNotice(true)
    else setConfirmDelete(true)
  }

  const doDelete = async () => {
    setConfirmDelete(false)
    setDeleting(true)
    const failed = await onRemove(protocol.id)
    setDeleting(false)
    if (failed) setDeleteError(failed)
    else onBack()
  }

  return (
    <View ref={bottom.ref} onLayout={bottom.measure} style={[styles.root, { paddingBottom: lift }]}>
      <View style={styles.bar}>
        <Pressable hitSlop={12} onPress={onBack} style={styles.back}>
          <Text style={styles.backText}>‹ 协议</Text>
        </Pressable>
        <View style={styles.barRight}>
          <Segmented value={mode} options={MODE_OPTIONS} onChange={(v) => setMode(v as Mode)} />
          <Pressable
            hitSlop={8}
            disabled={deleting}
            onPress={askDelete}
            style={({ pressed }) => [styles.delete, live && styles.deleteLive, pressed && styles.pressed]}
            accessibilityLabel={live ? '这一份正在进行：先结束这一局再删' : '删掉这份协议（历史局还留着）'}
          >
            <IconTrash size={14} color={live ? theme.inkFaint : theme.danger} />
            <Text style={[styles.deleteText, live && styles.deleteTextLive]}>删除</Text>
          </Pressable>
        </View>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.content}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="none"
      >
        {mode === 'read' ? (
          charter.view
            ? <CharterDocument name={protocol.name} view={charter.view} rules={lib.rules} />
            : (
              <>
                <Text style={protocolStyles.docTitle}>{protocol.name}</Text>
                <View style={styles.state}><LoadState error={charter.error} onRetry={() => void charter.reload()} /></View>
              </>
            )
        ) : (
          <>
            {/* key 绑 id + 名字：别处改了名（Fairy）输入框重新取初值 */}
            <TextInput
              key={`name-${protocol.id}-${protocol.name}`}
              style={[protocolStyles.docTitle, styles.titleInput]}
              defaultValue={protocol.name}
              accessibilityLabel="协议名"
              multiline
              submitBehavior="blurAndSubmit"
              returnKeyType="done"
              onEndEditing={(e) => {
                const v = e.nativeEvent.text.replace(/\s*\n\s*/g, ' ').trim()
                if (v && v !== protocol.name) onRename(protocol.id, v)
              }}
            />
            <CharterSection protocolId={protocol.id} data={charter} lib={lib} palette={palette} />
          </>
        )}
      </ScrollView>

      <ConfirmDialog
        open={confirmDelete}
        title={`删除「${protocol.name}」？`}
        body="删掉是藏起来，历史局还留着。"
        confirmText="确认删除这份协议"
        cancelText="不删"
        danger
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void doDelete()}
      />
      <ConfirmDialog
        open={liveNotice}
        title="这一份正在进行"
        body="电脑上这一局还开着，先结束这一局再删。"
        confirmText="知道了"
        hideCancel
        onCancel={() => setLiveNotice(false)}
        onConfirm={() => setLiveNotice(false)}
      />
      <ConfirmDialog
        open={deleteError !== null}
        title="没删成"
        body={deleteError ?? ''}
        confirmText="知道了"
        hideCancel
        onCancel={() => setDeleteError(null)}
        onConfirm={() => setDeleteError(null)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.surface },
  bar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 10,
    paddingHorizontal: 14, paddingTop: 8, paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft,
  },
  back: { paddingVertical: 6 },
  backText: { fontSize: 15, color: theme.accent, fontWeight: '600' },
  barRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  delete: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 32, paddingHorizontal: 8, borderRadius: 8 },
  deleteLive: { opacity: 0.6 },
  pressed: { backgroundColor: theme.lineSoft },
  deleteText: { fontSize: 13, fontWeight: '600', color: theme.danger },
  deleteTextLive: { color: theme.inkFaint },
  scroll: { flex: 1 },
  content: { paddingHorizontal: 20, paddingTop: 18, paddingBottom: 48 },
  state: { marginTop: 14 },
  titleInput: {
    paddingHorizontal: 8, paddingVertical: 2, marginHorizontal: -8, borderRadius: 8,
    backgroundColor: theme.bg,
  },
})
