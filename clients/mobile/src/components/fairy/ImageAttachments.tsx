// ══════════════════════════════════════════════
// 图片附件（规则见 lib/agent/chat-images.ts）：
//   · BubbleImages：气泡里的图片，点一下看大图
//   · PendingImagesBar：输入框上方待发的图片，点一下移除
// 选图走系统选择器（lib/chatimage.ts）。别的设备发的图，文件还没同步过来、或在存储空间里清理掉了时显示占位，
// 点占位去已配对的设备取回（规则见 android/.../storage/ChatMedia.kt）
// ══════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react'
import { DeviceEventEmitter, Image, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { fetchBackChatMedia } from '../../lib/storage'
import { theme } from '../../theme'
import type { ChatImageAttachment } from '../../types'

function Tile({ image, missingText = '图片不在这台设备上', onMissing, retry = 0 }: {
  image: ChatImageAttachment
  missingText?: string
  onMissing?: (missing: boolean) => void
  /** 变了就重新读一次（取回之后） */
  retry?: number
}) {
  const [missing, setMissing] = useState(false)
  useEffect(() => { if (retry > 0) setMissing(false) }, [retry])
  useEffect(() => { onMissing?.(missing || !image.uri) }, [missing, image.uri, onMissing])
  // 同步拉到了新图片文件：占位再试一次
  useEffect(() => {
    if (!missing) return
    const sub = DeviceEventEmitter.addListener(
      'SolevupDbChanged',
      (e: { changed?: { chatImages?: number } } | null) => {
        if ((e?.changed?.chatImages ?? 0) > 0) setMissing(false)
      },
    )
    return () => sub.remove()
  }, [missing])
  if (missing || !image.uri) return <Text style={styles.missing}>{missingText}</Text>
  return (
    <Image
      key={retry}
      source={{ uri: image.uri }}
      style={StyleSheet.absoluteFill}
      resizeMode="cover"
      accessibilityLabel="图片"
      onError={() => setMissing(true)}
    />
  )
}

export function BubbleImages({ images }: { images: readonly ChatImageAttachment[] }) {
  const [preview, setPreview] = useState<ChatImageAttachment | null>(null)
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set())
  // 取回中 / 没取回的原因
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [retry, setRetry] = useState<Record<string, number>>({})

  const markMissing = useCallback((id: string, isMissing: boolean) => {
    setMissing((prev) => {
      if (prev.has(id) === isMissing) return prev
      const next = new Set(prev)
      if (isMissing) next.add(id)
      else next.delete(id)
      return next
    })
  }, [])

  const fetchBack = useCallback(async (id: string) => {
    if (notes[id] === '正在取回…') return
    setNotes((prev) => ({ ...prev, [id]: '正在取回…' }))
    const r = await fetchBackChatMedia('image', id).catch((e: unknown) => ({ ok: false, reason: String(e) }))
    setNotes((prev) => {
      const next = { ...prev }
      if (r.ok) delete next[id]
      else next[id] = r.reason ?? '没取回来'
      return next
    })
    if (r.ok) setRetry((prev) => ({ ...prev, [id]: (prev[id] ?? 0) + 1 }))
  }, [notes])

  return (
    <View style={styles.bubbleImages}>
      {images.map((img) => {
        const isMissing = missing.has(img.id) || !img.uri
        return (
          <Pressable
            key={img.id}
            style={styles.bubbleImage}
            accessibilityRole="imagebutton"
            accessibilityLabel={isMissing ? '从别的设备取回这张图片' : '查看大图'}
            onPress={() => (isMissing ? void fetchBack(img.id) : setPreview(img))}
          >
            <Tile
              image={img}
              missingText={notes[img.id] ?? '图片不在这台设备上，点一下取回'}
              onMissing={(m) => markMissing(img.id, m)}
              retry={retry[img.id] ?? 0}
            />
          </Pressable>
        )
      })}
      <Modal visible={!!preview} transparent animationType="fade" onRequestClose={() => setPreview(null)}>
        <Pressable style={styles.preview} accessibilityLabel="关闭大图" onPress={() => setPreview(null)}>
          {preview && <Image source={{ uri: preview.uri }} style={styles.previewImage} resizeMode="contain" />}
        </Pressable>
      </Modal>
    </View>
  )
}

export function PendingImagesBar({ images, onRemove }: {
  images: readonly ChatImageAttachment[]
  onRemove: (image: ChatImageAttachment) => void
}) {
  if (images.length === 0) return null
  return (
    <View style={styles.pendingBar}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
        {images.map((img) => (
          <Pressable
            key={img.id}
            style={styles.pendingTile}
            accessibilityRole="button"
            accessibilityLabel="移除这张图片"
            onPress={() => onRemove(img)}
          >
            <Tile image={img} />
            <View style={styles.pendingRemove}>
              <Text style={styles.pendingRemoveText}>×</Text>
            </View>
          </Pressable>
        ))}
      </ScrollView>
    </View>
  )
}

const styles = StyleSheet.create({
  bubbleImages: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 6 },
  bubbleImage: {
    width: 96, height: 96, borderRadius: 12, overflow: 'hidden', backgroundColor: theme.line,
    alignItems: 'center', justifyContent: 'center', padding: 6,
  },
  missing: { color: theme.inkFaint, fontSize: 11, textAlign: 'center' },
  preview: { flex: 1, backgroundColor: 'rgba(20,20,24,0.92)', alignItems: 'center', justifyContent: 'center' },
  previewImage: { width: '100%', height: '100%' },
  pendingBar: { paddingTop: 6, paddingBottom: 2 },
  pendingTile: {
    width: 60, height: 60, borderRadius: 10, marginRight: 8, overflow: 'hidden', backgroundColor: theme.line,
    alignItems: 'center', justifyContent: 'center', padding: 4,
  },
  pendingRemove: {
    position: 'absolute', top: 2, right: 2, width: 18, height: 18, borderRadius: 9,
    backgroundColor: theme.ink, alignItems: 'center', justifyContent: 'center',
  },
  pendingRemoveText: { color: '#FFFFFF', fontSize: 12, lineHeight: 14 },
})
