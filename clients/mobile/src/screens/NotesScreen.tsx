// ══════════════════════════════════════════════
// 洪流域 · 笔记（手机端）：对齐桌面端的笔记，数据是电脑笔记的镜像（src/lib/notes/notes-sync.ts）
//   首页（NotesHome）+ 一叠打开的页面（NotePageView），系统返回键一页页退回首页。
//   原来的 B 站 / 微信内容还原挪到了感知层（TorrentEntryCard.tsx）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react'
import { BackHandler, StyleSheet, View } from 'react-native'
import NotesHome from '../components/notes/NotesHome'
import NotePageView from '../components/notes/NotePageView'
import { ensureNotesLoaded, syncNotes } from '../lib/notes/notes-sync'
import { theme } from '../theme'

interface Opened {
  readonly key: number
  readonly pageId: string
  readonly blockId?: string
}

let openSeq = 0

export default function NotesScreen() {
  const [stack, setStack] = useState<readonly Opened[]>([])

  useEffect(() => {
    void ensureNotesLoaded().then(() => syncNotes())
  }, [])

  const open = useCallback((pageId: string, blockId?: string) => {
    openSeq += 1
    setStack((s) => [...s, { key: openSeq, pageId, blockId }])
  }, [])
  const back = useCallback(() => setStack((s) => s.slice(0, -1)), [])

  useEffect(() => {
    if (stack.length === 0) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      back()
      return true
    })
    return () => sub.remove()
  }, [stack.length, back])

  const top = stack[stack.length - 1]
  return (
    <View style={styles.root}>
      {/* 首页一直挂着，退回来时列表停在原来的位置 */}
      <View style={[styles.fill, top && styles.hidden]}>
        <NotesHome onOpenPage={open} />
      </View>
      {top && (
        <View style={styles.fill}>
          <NotePageView key={top.key} pageId={top.pageId} blockId={top.blockId} onBack={back} onOpenPage={open} />
        </View>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
  fill: { ...StyleSheet.absoluteFill },
  hidden: { display: 'none' },
})
