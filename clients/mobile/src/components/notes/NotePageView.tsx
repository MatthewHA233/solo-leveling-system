// ══════════════════════════════════════════════
// 手机上的一页笔记：照镜像画正文（NoteBlocks.tsx），锚点页底下加「谁引用了它」「由哪句产生」
//   改：长按纯文字块改字、点待办方框勾选、页尾「接一段」（锚点页可以直接写一句锚点句）。
//   改动先落镜像、排队推给电脑（notes-sync.ts）。输入框摆在页面顶上，不被键盘挡住。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native'
import { theme } from '../../theme'
import { getMirrorPage, submitNoteOp, syncNotes, useNotes, type MirrorMeta } from '../../lib/notes/notes-sync'
import {
  anchorSentenceBlock,
  asBlocks,
  inlinePlainText,
  paragraphBlock,
  topLevelIndexOf,
  type NoteBlock,
} from './block-ops'
import { listNumbers, NoteBlockView, type BlockCtx } from './NoteBlocks'
import { ancestorsOf, formatNoteTime, pageTitle, clipAround } from './note-model'
import { SENTENCE_CATEGORY_COLOR, SENTENCE_CATEGORY_LABEL, asSentenceCategory, type SentenceCategory } from './note-visuals'
import { iconText } from '../../lib/notes/page-icon'

export interface NotePageViewProps {
  readonly pageId: string
  /** 打开后滚到这一块并亮一下 */
  readonly blockId?: string
  readonly onBack: () => void
  readonly onOpenPage: (pageId: string, blockId?: string) => void
}

type Draft =
  | { readonly mode: 'edit'; readonly block: NoteBlock; readonly text: string }
  | { readonly mode: 'append'; readonly kind: 'paragraph' | SentenceCategory; readonly text: string }

function kindLabel(meta: MirrorMeta): string {
  switch (meta.kind) {
    case 'anchor': return meta.parentId ? '锚点' : '锚点 · 领域'
    case 'alias': return '锚点的分身'
    case 'thought': return '想法卡片'
    case 'context':
      if (meta.sourceKind === 'bili') return `语境 · B 站 ${meta.sourceId ?? ''}`
      if (meta.sourceKind === 'ai-doc') return `本地笔记 · ${meta.sourceId ?? ''}`
      return '语境'
    default:
      return meta.authoredAt ? '页面 · 自己写的文章' : '页面'
  }
}

export default function NotePageView({ pageId, blockId, onBack, onOpenPage }: NotePageViewProps) {
  const byId = useNotes((s) => s.byId)
  const index = useNotes((s) => s.index)
  const contentRev = useNotes((s) => s.contentRev)
  const refsByAnchor = useNotes((s) => s.refsByAnchor)
  const extracts = useNotes((s) => s.extracts)
  const status = useNotes((s) => s.status)

  const [page, setPage] = useState<{ meta: MirrorMeta; blocks: NoteBlock[] } | null>(null)
  const [missing, setMissing] = useState(false)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [lit, setLit] = useState<string | null>(blockId ?? null)
  const listRef = useRef<FlatList<NoteBlock>>(null)
  const jumped = useRef(false)

  // 分身打开的是它指向的锚点
  const targetId = byId.get(pageId)?.kind === 'alias' ? byId.get(pageId)?.aliasOf ?? pageId : pageId

  useEffect(() => {
    let alive = true
    getMirrorPage(targetId)
      .then((p) => {
        if (!alive) return
        if (!p) { setMissing(true); return }
        setMissing(false)
        setPage({ meta: p.meta, blocks: asBlocks(p.content) })
      })
      .catch(() => { if (alive) setMissing(true) })
    return () => { alive = false }
  }, [targetId, contentRev])

  // 跳到某一块：正文第一次画出来以后滚过去，亮 1.6 秒
  useEffect(() => {
    if (!page || !blockId || jumped.current) return
    const at = topLevelIndexOf(page.blocks, blockId)
    jumped.current = true
    if (at < 0) return
    setTimeout(() => listRef.current?.scrollToIndex({ index: at, viewPosition: 0.2, animated: true }), 120)
    const t = setTimeout(() => setLit(null), 1600)
    return () => clearTimeout(t)
  }, [page, blockId])

  const meta = page?.meta ?? null
  const isAnchor = meta?.kind === 'anchor'
  const numbers = useMemo(() => listNumbers(page?.blocks ?? []), [page])

  const ctx = useMemo<BlockCtx>(() => ({
    titleOf: (id) => {
      const m = byId.get(id)
      if (!m) return ''
      if (m.kind === 'alias' && m.aliasOf) return pageTitle(byId.get(m.aliasOf))
      return pageTitle(m)
    },
    iconOf: (id) => byId.get(id)?.icon ?? null,
    openPage: (id, bid) => onOpenPage(id, bid),
    openAnchor: (id) => onOpenPage(id),
    onEdit: (block) => { setSaveError(''); setDraft({ mode: 'edit', block, text: inlinePlainText(block.content) }) },
    onToggleCheck: (block, checked) => {
      void submitNoteOp({ kind: 'setChecked', pageId: targetId, blockId: block.id, checked })
        .catch((e) => setSaveError(e instanceof Error ? e.message : String(e)))
    },
    highlightId: lit,
  }), [byId, onOpenPage, targetId, lit])

  const save = useCallback(async () => {
    if (!draft || saving) return
    const text = draft.text.trim()
    setSaving(true)
    setSaveError('')
    try {
      if (draft.mode === 'edit') {
        await submitNoteOp({ kind: 'editText', pageId: targetId, blockId: draft.block.id, text: draft.text })
      } else {
        if (!text) { setDraft(null); return }
        const block = draft.kind === 'paragraph' ? paragraphBlock(text) : anchorSentenceBlock(text, draft.kind)
        await submitNoteOp({ kind: 'appendBlock', pageId: targetId, block })
        setTimeout(() => listRef.current?.scrollToEnd({ animated: true }), 200)
      }
      setDraft(null)
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }, [draft, saving, targetId])

  const crumbs = meta ? ancestorsOf(meta.id, byId).map((m) => pageTitle(m)).join(' / ') : ''

  // ── 锚点页底下的几节 ──
  const backlinks = useMemo(() => {
    if (!isAnchor) return []
    return (refsByAnchor.get(targetId) ?? []).filter((r) => r.pageId !== targetId)
  }, [isAnchor, refsByAnchor, targetId])

  const origins = useMemo(() => {
    if (!isAnchor) return []
    const out: { pageId: string; blockId: string; text: string; category: string }[] = []
    for (const [pid, ex] of extracts) {
      for (const s of ex.sentences) if (s.yields.includes(targetId)) out.push({ pageId: pid, blockId: s.blockId, text: s.text, category: s.category })
    }
    return out
  }, [isAnchor, extracts, targetId])

  const kin = useMemo(() => {
    if (!meta || !isAnchor) return { parent: null as MirrorMeta | null, children: [] as MirrorMeta[] }
    const parent = meta.parentId ? byId.get(meta.parentId) ?? null : null
    const children = (index.children.get(meta.id) ?? [])
      .filter((c) => c.kind === 'anchor' || c.kind === 'alias')
      .map((c) => byId.get(c.id))
      .filter((c): c is MirrorMeta => !!c)
    return { parent: parent?.kind === 'anchor' ? parent : null, children }
  }, [meta, isAnchor, byId, index])

  const header = meta && (
    <View style={styles.head}>
      {!!crumbs && <Text style={styles.crumbs} numberOfLines={1}>{crumbs}</Text>}
      <View style={styles.titleRow}>
        {!!meta.icon && <Text style={styles.icon}>{iconText(meta.icon)}</Text>}
        <Text style={styles.title}>{pageTitle(meta)}</Text>
      </View>
      <Text style={styles.metaLine} numberOfLines={1}>{`${kindLabel(meta)} · ${formatNoteTime(meta.updatedAt)}`}</Text>
      {isAnchor && meta.aliases.length > 0 && <Text style={styles.metaLine}>{`别的说法：${meta.aliases.join('、')}`}</Text>}
      {isAnchor && (kin.parent || kin.children.length > 0) && (
        <View style={styles.kin}>
          {kin.parent && (
            <Pressable onPress={() => onOpenPage(kin.parent!.id)} style={styles.chip}>
              <Text style={styles.chipText}>{`↑ ${pageTitle(kin.parent)}`}</Text>
            </Pressable>
          )}
          {kin.children.map((c) => (
            <Pressable key={c.id} onPress={() => onOpenPage(c.kind === 'alias' && c.aliasOf ? c.aliasOf : c.id)} style={styles.chip}>
              <Text style={styles.chipText}>{ctx.titleOf(c.id) || '无标题'}</Text>
            </Pressable>
          ))}
        </View>
      )}
      {meta.authoredAt && !!meta.summary && <Text style={styles.summary}>{meta.summary}</Text>}
    </View>
  )

  const footer = meta && (
    <View style={styles.foot}>
      <Pressable
        style={styles.appendBtn}
        onPress={() => { setSaveError(''); setDraft({ mode: 'append', kind: isAnchor ? 'view' : 'paragraph', text: '' }) }}
      >
        <Text style={styles.appendText}>{isAnchor ? '＋ 写一句锚点句 / 接一段' : '＋ 接一段'}</Text>
      </Pressable>
      <Text style={styles.hint}>长按没有标记的段落可以改字；带锚点、批注的段落在电脑上改</Text>

      {isAnchor && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>{`谁引用了它 · ${backlinks.length}`}</Text>
          {backlinks.length === 0 && <Text style={styles.empty}>还没有别处标到这个锚点</Text>}
          {backlinks.map((r, i) => {
            const from = byId.get(r.pageId)
            return (
              <Pressable key={`${r.pageId}:${r.blockId}:${i}`} style={styles.refRow} onPress={() => onOpenPage(r.pageId, r.blockId)}>
                <Text style={styles.refPage} numberOfLines={1}>{`${iconText(from?.icon) ?? '📄'} ${pageTitle(from)}`}</Text>
                <Text style={styles.refText} numberOfLines={3}>{clipAround(r.blockText, r.word, 120) || '（这一块没有字）'}</Text>
              </Pressable>
            )
          })}
        </View>
      )}
      {isAnchor && origins.length > 0 && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>由这些句子产生</Text>
          {origins.map((o) => {
            const cat = asSentenceCategory(o.category)
            return (
              <Pressable key={`${o.pageId}:${o.blockId}`} style={styles.refRow} onPress={() => onOpenPage(o.pageId, o.blockId)}>
                <Text style={styles.refPage} numberOfLines={1}>{pageTitle(byId.get(o.pageId))}</Text>
                <Text style={styles.refText}>
                  <Text style={{ color: SENTENCE_CATEGORY_COLOR[cat], fontWeight: '700' }}>{`${SENTENCE_CATEGORY_LABEL[cat]} `}</Text>
                  {o.text}
                </Text>
              </Pressable>
            )
          })}
        </View>
      )}
    </View>
  )

  return (
    <View style={styles.root}>
      <View style={styles.bar}>
        <Pressable hitSlop={12} onPress={onBack} style={styles.back}>
          <Text style={styles.backText}>‹ 返回</Text>
        </Pressable>
        <Text style={styles.barStatus} numberOfLines={1}>
          {status.running ? '同步中…' : status.offline ? '电脑没连上 · 看的是手机上的副本' : ''}
        </Text>
        {status.running ? <ActivityIndicator size="small" color={theme.inkFaint} /> : (
          <Pressable hitSlop={12} onPress={() => void syncNotes()}>
            <Text style={styles.barAction}>同步</Text>
          </Pressable>
        )}
      </View>

      {missing ? (
        <View style={styles.center}>
          <Text style={styles.empty}>手机上还没有这一页，连上电脑同步一下</Text>
        </View>
      ) : !page ? (
        <View style={styles.center}><ActivityIndicator color={theme.inkFaint} /></View>
      ) : (
        <FlatList
          ref={listRef}
          data={page.blocks}
          keyExtractor={(b, i) => b.id || String(i)}
          renderItem={({ item, index: i }) => <NoteBlockView block={item} ctx={ctx} number={numbers[i]} />}
          ListHeaderComponent={header}
          ListFooterComponent={footer}
          contentContainerStyle={styles.content}
          initialNumToRender={30}
          windowSize={11}
          onScrollToIndexFailed={(info) => {
            listRef.current?.scrollToOffset({ offset: info.averageItemLength * info.index, animated: false })
            setTimeout(() => listRef.current?.scrollToIndex({ index: info.index, viewPosition: 0.2, animated: true }), 200)
          }}
        />
      )}

      {draft && (
        <View style={styles.overlay}>
          <View style={styles.sheet}>
            <Text style={styles.sheetTitle}>{draft.mode === 'edit' ? '改这一段' : isAnchor ? '写一句 / 接一段' : '在末尾接一段'}</Text>
            {draft.mode === 'append' && isAnchor && (
              <View style={styles.kinds}>
                {(['motive', 'view', 'practice', 'paragraph'] as const).map((k) => {
                  const on = draft.kind === k
                  const label = k === 'paragraph' ? '普通段落' : `${SENTENCE_CATEGORY_LABEL[k]}句`
                  const color = k === 'paragraph' ? theme.inkSoft : SENTENCE_CATEGORY_COLOR[k]
                  return (
                    <Pressable
                      key={k}
                      onPress={() => setDraft({ ...draft, kind: k })}
                      style={[styles.kind, on && { borderColor: color, backgroundColor: `${color}18` }]}
                    >
                      <Text style={[styles.kindText, on && { color }]}>{label}</Text>
                    </Pressable>
                  )
                })}
              </View>
            )}
            <TextInput
              value={draft.text}
              onChangeText={(text) => setDraft({ ...draft, text })}
              multiline
              autoFocus
              placeholder={draft.mode === 'edit' ? '' : '写点什么'}
              placeholderTextColor={theme.inkFaint}
              style={styles.input}
            />
            {!!saveError && <Text style={styles.error}>{saveError}</Text>}
            <View style={styles.sheetActions}>
              <Pressable hitSlop={8} onPress={() => setDraft(null)}>
                <Text style={styles.cancel}>取消</Text>
              </Pressable>
              <Pressable hitSlop={8} onPress={() => void save()} disabled={saving}>
                <Text style={styles.confirm}>{saving ? '保存中…' : '保存'}</Text>
              </Pressable>
            </View>
          </View>
          <Pressable style={styles.backdrop} onPress={() => setDraft(null)} />
        </View>
      )}
      {!draft && !!saveError && (
        <Pressable style={styles.toast} onPress={() => setSaveError('')}>
          <Text style={styles.toastText}>{saveError}</Text>
        </Pressable>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.surface },
  bar: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, height: 46,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line,
  },
  back: { paddingVertical: 6 },
  backText: { fontSize: 15, color: theme.accent, fontWeight: '600' },
  barStatus: { flex: 1, fontSize: 12, color: theme.inkFaint, textAlign: 'right' },
  barAction: { fontSize: 13, color: theme.accent, fontWeight: '600' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  content: { paddingHorizontal: 18, paddingBottom: 60 },
  head: { paddingTop: 16, paddingBottom: 10 },
  crumbs: { fontSize: 12, color: theme.inkFaint, marginBottom: 6 },
  titleRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  icon: { fontSize: 26, lineHeight: 34 },
  title: { flex: 1, fontSize: 24, lineHeight: 34, fontWeight: '700', color: theme.ink },
  metaLine: { fontSize: 12, color: theme.inkSoft, marginTop: 4 },
  summary: { fontSize: 14, lineHeight: 21, color: theme.inkSoft, marginTop: 8, fontStyle: 'italic' },
  kin: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  chip: { paddingHorizontal: 10, paddingVertical: 4, borderRadius: 12, backgroundColor: theme.sunk },
  chipText: { fontSize: 12.5, color: theme.ink },
  foot: { paddingTop: 16 },
  appendBtn: {
    alignSelf: 'flex-start', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8,
    borderWidth: 1, borderColor: theme.line, borderStyle: 'dashed',
  },
  appendText: { fontSize: 13.5, color: theme.inkSoft },
  hint: { fontSize: 11.5, color: theme.inkFaint, marginTop: 8 },
  section: { marginTop: 22 },
  sectionTitle: { fontSize: 13, fontWeight: '700', color: theme.inkSoft, marginBottom: 6 },
  empty: { fontSize: 13, color: theme.inkFaint },
  refRow: { paddingVertical: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft },
  refPage: { fontSize: 12, color: theme.inkSoft, marginBottom: 2 },
  refText: { fontSize: 14, lineHeight: 21, color: theme.ink },
  overlay: { position: 'absolute', left: 0, right: 0, bottom: 0, top: 46 },
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.25)' },
  sheet: {
    backgroundColor: theme.surface, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line,
  },
  sheetTitle: { fontSize: 13, fontWeight: '700', color: theme.inkSoft, marginBottom: 8 },
  kinds: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 8 },
  kind: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 12, borderWidth: 1, borderColor: theme.line },
  kindText: { fontSize: 12.5, color: theme.inkSoft, fontWeight: '600' },
  input: {
    minHeight: 90, maxHeight: 220, textAlignVertical: 'top', fontSize: 15, lineHeight: 22, color: theme.ink,
    backgroundColor: theme.sunk, borderRadius: 8, padding: 10,
  },
  error: { fontSize: 12, color: theme.danger, marginTop: 6 },
  sheetActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 22, marginTop: 10 },
  cancel: { fontSize: 14, color: theme.inkSoft },
  confirm: { fontSize: 14, color: theme.accent, fontWeight: '700' },
  toast: {
    position: 'absolute', left: 16, right: 16, bottom: 16, padding: 12, borderRadius: 10, backgroundColor: theme.ink,
  },
  toastText: { color: '#FFFFFF', fontSize: 13 },
})
