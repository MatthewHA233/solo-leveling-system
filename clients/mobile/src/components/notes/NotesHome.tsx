// ══════════════════════════════════════════════
// 洪流域首页（手机）：对齐桌面端笔记的左栏，分四栏
//   想法卡片：顶上直接写一张，下面全部卡片按时间倒序（批注、单独写的、自己写的文章）
//   锚点：领域（最近添过锚点的在前，点开看底下的树）、还没归领域的、最近新建的
//   页面：收藏 + 页面树
//   语境库：B 站转录的语境页、本地笔记（md 文件转成的页），能按字筛
//   数据全读手机上的镜像（notes-sync.ts），顶上一行是同步状态；搜索也在镜像里搜。
// ══════════════════════════════════════════════

import { useEffect, useMemo, useState } from 'react'
import { ActivityIndicator, FlatList, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { theme } from '../../theme'
import { clearDroppedNotes, submitNoteOp, syncNotes, useNotes, type MirrorMeta, type NotesSnapshot } from '../../lib/notes/notes-sync'
import { mirrorSearch } from '../../lib/notes/notes-mirror'
import type { ThoughtCard } from '../../lib/notes-api'
import { domainsByRecency, looseAnchors, recentAnchors, anchorsUnder } from './anchor-domains'
import { formatNoteTime, pageTitle } from './note-model'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR, SENTENCE_CATEGORY_LABEL, THOUGHT_INK } from './note-visuals'
import { iconText } from '../../lib/notes/page-icon'

type Tab = 'thoughts' | 'anchors' | 'pages' | 'contexts'

const TABS: readonly { key: Tab; label: string }[] = [
  { key: 'thoughts', label: '想法卡片' },
  { key: 'anchors', label: '锚点' },
  { key: 'pages', label: '页面' },
  { key: 'contexts', label: '语境库' },
]

export interface NotesHomeProps {
  readonly onOpenPage: (pageId: string, blockId?: string) => void
}

function ago(ms: number | null): string {
  if (!ms) return '还没同步过'
  const min = Math.floor((Date.now() - ms) / 60_000)
  if (min < 1) return '刚同步'
  if (min < 60) return `${min} 分钟前同步`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h} 小时前同步` : `${Math.floor(h / 24)} 天前同步`
}

function StatusLine() {
  const status = useNotes((s) => s.status)
  const pendingOps = useNotes((s) => s.pendingOps)
  const pageCount = useNotes((s) => s.metas.length)
  let text: string
  if (status.running) {
    text = status.total > 0 ? `${status.step} ${status.done}/${status.total}` : status.step || '同步中'
  } else if (status.error) {
    text = status.error
  } else if (status.offline) {
    text = `电脑没连上 · 看的是手机上的副本（${pageCount} 页）`
  } else {
    text = `${ago(status.lastSyncAt)} · ${pageCount} 页`
  }
  return (
    <View>
      <View style={styles.statusRow}>
        {status.running && <ActivityIndicator size="small" color={theme.inkFaint} />}
        <Text style={[styles.status, !!status.error && { color: theme.danger }]} numberOfLines={1}>{text}</Text>
      </View>
      {pendingOps > 0 && !status.running && (
        <Text style={styles.statusSub}>{`${pendingOps} 处改动等电脑连上再推`}</Text>
      )}
      {status.dropped.length > 0 && (
        <Pressable onPress={clearDroppedNotes}>
          <Text style={[styles.statusSub, { color: theme.danger }]} numberOfLines={3}>
            {`没推上去（电脑上那一段已经变了）：${status.dropped.join('；')}  · 点一下收起`}
          </Text>
        </Pressable>
      )}
    </View>
  )
}

// ── 想法卡片 ──

function ThoughtCardView({ card, onOpen }: { card: ThoughtCard; onOpen: () => void }) {
  const originLabel = card.origin === 'inline' ? '批注' : card.origin === 'article' ? '文章' : '单独写的'
  const quote = card.quote || card.around
  return (
    <Pressable style={styles.card} onPress={onOpen}>
      <Text style={styles.cardMeta} numberOfLines={1}>
        {[originLabel, formatNoteTime(card.createdAt), card.contextTitle].filter(Boolean).join(' · ')}
      </Text>
      {card.origin === 'article' && !!card.title && <Text style={styles.cardTitle}>{card.title}</Text>}
      {card.origin === 'inline' && !!quote && (
        <Text style={styles.cardQuote} numberOfLines={4}>{quote}</Text>
      )}
      {!!card.text && (
        <Text style={[styles.cardText, card.origin === 'inline' && { color: THOUGHT_INK }]} numberOfLines={10}>{card.text}</Text>
      )}
      {card.anchors.length > 0 && (
        <View style={styles.chips}>
          {card.anchors.map((a) => (
            <View key={a.id} style={styles.anchorChip}><Text style={styles.anchorChipText}>{a.title}</Text></View>
          ))}
        </View>
      )}
      {card.sentences.map((s) => {
        const cat = asSentenceCategory(s.category)
        return (
          <Text key={s.id} style={styles.cardSentence}>
            <Text style={{ color: SENTENCE_CATEGORY_COLOR[cat], fontWeight: '700' }}>{`${SENTENCE_CATEGORY_LABEL[cat]} `}</Text>
            {s.text}
            {!!s.anchorTitle && <Text style={styles.faint}>{`  · ${s.anchorTitle}`}</Text>}
          </Text>
        )
      })}
    </Pressable>
  )
}

function ThoughtsTab({ onOpenPage, refreshing, onRefresh }: NotesHomeProps & { refreshing: boolean; onRefresh: () => void }) {
  const thoughts = useNotes((s) => s.thoughts)
  const pending = useNotes((s) => s.pendingThoughts)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState('')

  const write = async () => {
    const text = draft.trim()
    if (!text) return
    setError('')
    try {
      await submitNoteOp({
        kind: 'createThought',
        tempId: `local-${Date.now()}`,
        text,
        createdAt: new Date().toISOString(),
      })
      setDraft('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const header = (
    <View>
      <View style={styles.composer}>
        <TextInput
          value={draft}
          onChangeText={setDraft}
          multiline
          placeholder="写一张想法卡片"
          placeholderTextColor={theme.inkFaint}
          style={styles.composerInput}
        />
        <Pressable style={[styles.composerBtn, !draft.trim() && styles.disabled]} disabled={!draft.trim()} onPress={() => void write()}>
          <Text style={styles.composerBtnText}>记下</Text>
        </Pressable>
      </View>
      {!!error && <Text style={styles.error}>{error}</Text>}
      {pending.map((p) => (
        <View key={p.tempId} style={[styles.card, styles.pendingCard]}>
          <Text style={styles.cardMeta}>单独写的 · 等电脑连上再推</Text>
          <Text style={styles.cardText}>{p.text}</Text>
        </View>
      ))}
    </View>
  )

  return (
    <FlatList
      data={thoughts}
      keyExtractor={(c) => c.id}
      ListHeaderComponent={header}
      renderItem={({ item }) => (
        <ThoughtCardView
          card={item}
          onOpen={() => onOpenPage(item.pageId, item.origin === 'inline' ? item.blockId || undefined : undefined)}
        />
      )}
      ListEmptyComponent={<Text style={styles.empty}>还没有想法卡片（或者还没从电脑同步过来）</Text>}
      contentContainerStyle={styles.listPad}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      initialNumToRender={12}
    />
  )
}

// ── 锚点 ──

function AnchorTree({ parentId, depth, snap, onOpen }: {
  parentId: string
  depth: number
  snap: NotesSnapshot
  onOpen: (id: string) => void
}) {
  const kids = (snap.index.children.get(parentId) ?? []).filter((c) => c.kind === 'anchor' || c.kind === 'alias')
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  return (
    <View>
      {kids.map((k) => {
        const isAlias = k.kind === 'alias'
        const target = isAlias && k.aliasOf ? snap.byId.get(k.aliasOf) : snap.byId.get(k.id)
        const hasKids = !isAlias && (snap.index.children.get(k.id) ?? []).some((c) => c.kind === 'anchor' || c.kind === 'alias')
        const expanded = open.has(k.id)
        return (
          <View key={k.id}>
            <View style={[styles.treeRow, { paddingLeft: 12 + depth * 16 }]}>
              <Pressable
                hitSlop={8}
                disabled={!hasKids}
                onPress={() => setOpen((s) => {
                  const n = new Set(s)
                  if (n.has(k.id)) n.delete(k.id)
                  else n.add(k.id)
                  return n
                })}
                style={styles.caret}
              >
                <Text style={styles.caretText}>{hasKids ? (expanded ? '▾' : '▸') : '·'}</Text>
              </Pressable>
              <Pressable style={styles.treeMain} onPress={() => onOpen(target?.id ?? k.id)}>
                <Text style={styles.treeText} numberOfLines={1}>{`${isAlias ? '↪ ' : ''}${pageTitle(target)}`}</Text>
                <Text style={styles.count}>{snap.refCounts.get(target?.id ?? k.id) || ''}</Text>
              </Pressable>
            </View>
            {expanded && <AnchorTree parentId={k.id} depth={depth + 1} snap={snap} onOpen={onOpen} />}
          </View>
        )
      })}
    </View>
  )
}

function AnchorsTab({ onOpenPage, refreshing, onRefresh }: NotesHomeProps & { refreshing: boolean; onRefresh: () => void }) {
  const snap = useNotes((s) => s)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const domains = useMemo(() => domainsByRecency(snap.index, snap.refCounts), [snap.index, snap.refCounts])
  const loose = useMemo(() => looseAnchors(snap.index, snap.refCounts), [snap.index, snap.refCounts])
  const recent = useMemo(() => recentAnchors(snap.metas, snap.index, snap.refCounts, 8), [snap.metas, snap.index, snap.refCounts])
  const toggle = (id: string) => setOpen((s) => {
    const n = new Set(s)
    if (n.has(id)) n.delete(id)
    else n.add(id)
    return n
  })
  return (
    <ScrollView contentContainerStyle={styles.listPad} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}>
      <Text style={styles.sectionTitle}>{`领域 · ${domains.length}`}</Text>
      {domains.length === 0 && <Text style={styles.empty}>还没有领域</Text>}
      {domains.map((d) => {
        const expanded = open.has(d.id)
        const n = anchorsUnder(d.id, snap.index).length
        return (
          <View key={d.id} style={styles.group}>
            <View style={styles.domainRow}>
              <Pressable hitSlop={8} onPress={() => toggle(d.id)} style={styles.caret}>
                <Text style={styles.caretText}>{expanded ? '▾' : '▸'}</Text>
              </Pressable>
              <Pressable style={styles.treeMain} onPress={() => onOpenPage(d.id)}>
                <Text style={styles.domainText} numberOfLines={1}>{pageTitle(d)}</Text>
                <Text style={styles.count}>{n > 0 ? `${n} 个锚点` : ''}</Text>
              </Pressable>
            </View>
            {expanded && <AnchorTree parentId={d.id} depth={1} snap={snap} onOpen={(id) => onOpenPage(id)} />}
          </View>
        )
      })}

      {loose.length > 0 && (
        <>
          <Text style={styles.sectionTitle}>{`还没归领域 · ${loose.length}`}</Text>
          <View style={styles.chips}>
            {loose.map((a) => (
              <Pressable key={a.id} style={styles.anchorChip} onPress={() => onOpenPage(a.id)}>
                <Text style={styles.anchorChipText}>{pageTitle(a)}</Text>
              </Pressable>
            ))}
          </View>
        </>
      )}

      {recent.length > 0 && (
        <>
          <Text style={styles.sectionTitle}>最近新建</Text>
          {recent.map((a) => (
            <Pressable key={a.id} style={styles.plainRow} onPress={() => onOpenPage(a.id)}>
              <Text style={styles.treeText} numberOfLines={1}>{pageTitle(a)}</Text>
              <Text style={styles.count}>{formatNoteTime(a.createdAt)}</Text>
            </Pressable>
          ))}
        </>
      )}
    </ScrollView>
  )
}

// ── 页面 ──

const HIDDEN_PAGE_KINDS = new Set(['anchor', 'alias', 'thought', 'context'])

function PageTree({ parentId, depth, snap, onOpen }: {
  parentId: string | null
  depth: number
  snap: NotesSnapshot
  onOpen: (id: string) => void
}) {
  const kids = (snap.index.children.get(parentId) ?? []).filter((p) => !HIDDEN_PAGE_KINDS.has(p.kind))
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  return (
    <View>
      {kids.map((p) => {
        const hasKids = (snap.index.children.get(p.id) ?? []).some((c) => !HIDDEN_PAGE_KINDS.has(c.kind))
        const expanded = open.has(p.id)
        return (
          <View key={p.id}>
            <View style={[styles.treeRow, { paddingLeft: 4 + depth * 16 }]}>
              <Pressable
                hitSlop={8}
                disabled={!hasKids}
                style={styles.caret}
                onPress={() => setOpen((s) => {
                  const n = new Set(s)
                  if (n.has(p.id)) n.delete(p.id)
                  else n.add(p.id)
                  return n
                })}
              >
                <Text style={styles.caretText}>{hasKids ? (expanded ? '▾' : '▸') : ''}</Text>
              </Pressable>
              <Pressable style={styles.treeMain} onPress={() => onOpen(p.id)}>
                <Text style={styles.treeText} numberOfLines={1}>{`${iconText(p.icon) ?? '📄'}  ${pageTitle(p)}`}</Text>
              </Pressable>
            </View>
            {expanded && <PageTree parentId={p.id} depth={depth + 1} snap={snap} onOpen={onOpen} />}
          </View>
        )
      })}
    </View>
  )
}

function PagesTab({ onOpenPage, refreshing, onRefresh }: NotesHomeProps & { refreshing: boolean; onRefresh: () => void }) {
  const snap = useNotes((s) => s)
  const favorites = useMemo(
    () => snap.metas.filter((p) => p.favorite).sort((a, b) => pageTitle(a).localeCompare(pageTitle(b), 'zh-Hans-CN')),
    [snap.metas],
  )
  return (
    <ScrollView contentContainerStyle={styles.listPad} refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}>
      {favorites.length > 0 && (
        <>
          <Text style={styles.sectionTitle}>收藏</Text>
          {favorites.map((p) => (
            <Pressable key={p.id} style={styles.plainRow} onPress={() => onOpenPage(p.id)}>
              <Text style={styles.treeText} numberOfLines={1}>{`${iconText(p.icon) ?? '📄'}  ${pageTitle(p)}`}</Text>
            </Pressable>
          ))}
        </>
      )}
      <Text style={styles.sectionTitle}>页面</Text>
      <PageTree parentId={null} depth={0} snap={snap} onOpen={(id) => onOpenPage(id)} />
    </ScrollView>
  )
}

// ── 语境库 ──

type ContextRow =
  | { readonly kind: 'header'; readonly key: string; readonly title: string }
  | { readonly kind: 'page'; readonly key: string; readonly meta: MirrorMeta; readonly thoughts: number }

function ContextsTab({ onOpenPage, refreshing, onRefresh }: NotesHomeProps & { refreshing: boolean; onRefresh: () => void }) {
  const metas = useNotes((s) => s.metas)
  const thoughts = useNotes((s) => s.thoughts)
  const [q, setQ] = useState('')
  const rows = useMemo<ContextRow[]>(() => {
    const perPage = new Map<string, number>()
    for (const t of thoughts) if (t.origin === 'inline') perPage.set(t.pageId, (perPage.get(t.pageId) ?? 0) + 1)
    const query = q.trim().toLowerCase()
    const hit = (m: MirrorMeta) => !query || pageTitle(m).toLowerCase().includes(query) || (m.sourceId ?? '').toLowerCase().includes(query)
    const contexts = metas.filter((m) => m.kind === 'context' && hit(m))
    const bili = contexts.filter((m) => m.sourceKind === 'bili').sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    const docs = contexts.filter((m) => m.sourceKind === 'ai-doc').sort((a, b) => (a.sourceId ?? '').localeCompare(b.sourceId ?? ''))
    const other = contexts.filter((m) => m.sourceKind !== 'bili' && m.sourceKind !== 'ai-doc')
    const out: ContextRow[] = []
    const push = (title: string, list: MirrorMeta[]) => {
      if (list.length === 0) return
      out.push({ kind: 'header', key: `h:${title}`, title: `${title} · ${list.length}` })
      for (const m of list) out.push({ kind: 'page', key: m.id, meta: m, thoughts: perPage.get(m.id) ?? 0 })
    }
    push('B 站', bili)
    push('本地笔记', docs)
    push('其他语境', other)
    return out
  }, [metas, thoughts, q])

  return (
    <FlatList
      data={rows}
      keyExtractor={(r) => r.key}
      ListHeaderComponent={(
        <TextInput
          value={q}
          onChangeText={setQ}
          placeholder="按标题、BV 号、文件路径筛"
          placeholderTextColor={theme.inkFaint}
          style={styles.filter}
        />
      )}
      renderItem={({ item }) => item.kind === 'header'
        ? <Text style={styles.sectionTitle}>{item.title}</Text>
        : (
          <Pressable style={styles.contextRow} onPress={() => onOpenPage(item.meta.id)}>
            <Text style={styles.treeText} numberOfLines={2}>{`${iconText(item.meta.icon) ?? '📄'}  ${pageTitle(item.meta)}`}</Text>
            <Text style={styles.contextSub} numberOfLines={1}>
              {[
                item.meta.sourceKind === 'ai-doc' ? item.meta.sourceId : formatNoteTime(item.meta.createdAt),
                item.thoughts > 0 ? `${item.thoughts} 条批注` : '',
              ].filter(Boolean).join(' · ')}
            </Text>
          </Pressable>
        )}
      ListEmptyComponent={<Text style={styles.empty}>{q ? '没有对上的' : '还没有语境页（或者还没从电脑同步过来）'}</Text>}
      contentContainerStyle={styles.listPad}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      initialNumToRender={20}
    />
  )
}

// ── 搜索 ──

function SearchPanel({ onOpenPage }: NotesHomeProps) {
  const [q, setQ] = useState('')
  const [hits, setHits] = useState<{ meta: MirrorMeta; snippet: string }[]>([])
  useEffect(() => {
    const query = q.trim()
    if (!query) { setHits([]); return }
    let alive = true
    const t = setTimeout(() => {
      mirrorSearch<MirrorMeta>(query, 60).then((r) => { if (alive) setHits(r) }).catch(() => { if (alive) setHits([]) })
    }, 200)
    return () => { alive = false; clearTimeout(t) }
  }, [q])
  return (
    <View style={styles.flex}>
      <TextInput
        value={q}
        onChangeText={setQ}
        autoFocus
        placeholder="搜标题和正文（手机上的副本）"
        placeholderTextColor={theme.inkFaint}
        style={[styles.filter, styles.searchInput]}
      />
      <FlatList
        data={hits}
        keyExtractor={(h) => h.meta.id}
        keyboardShouldPersistTaps="handled"
        renderItem={({ item }) => (
          <Pressable style={styles.contextRow} onPress={() => onOpenPage(item.meta.id)}>
            <Text style={styles.treeText} numberOfLines={1}>{`${iconText(item.meta.icon) ?? '📄'}  ${pageTitle(item.meta)}`}</Text>
            {!!item.snippet && <Text style={styles.contextSub} numberOfLines={2}>{item.snippet}</Text>}
          </Pressable>
        )}
        ListEmptyComponent={q.trim() ? <Text style={styles.empty}>没找到</Text> : null}
        contentContainerStyle={styles.listPad}
      />
    </View>
  )
}

export default function NotesHome({ onOpenPage }: NotesHomeProps) {
  const [tab, setTab] = useState<Tab>('thoughts')
  const [searching, setSearching] = useState(false)
  const running = useNotes((s) => s.status.running)
  const [pulled, setPulled] = useState(false)
  const refresh = () => {
    setPulled(true)
    void syncNotes().finally(() => setPulled(false))
  }
  const refreshing = pulled && running
  const tabProps = { onOpenPage, refreshing, onRefresh: refresh }

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <View style={styles.flex}>
          <Text style={styles.h1}>洪流域</Text>
          <StatusLine />
        </View>
        <Pressable hitSlop={10} style={styles.headerBtn} onPress={() => setSearching((v) => !v)}>
          <Text style={styles.headerBtnText}>{searching ? '关闭' : '搜索'}</Text>
        </Pressable>
        {!searching && (
          <Pressable hitSlop={10} style={styles.headerBtn} onPress={() => void syncNotes()} disabled={running}>
            <Text style={[styles.headerBtnText, running && styles.disabled]}>同步</Text>
          </Pressable>
        )}
      </View>
      {searching ? <SearchPanel onOpenPage={onOpenPage} /> : (
        <>
          <View style={styles.tabs}>
            {TABS.map((t) => (
              <Pressable key={t.key} style={[styles.tab, tab === t.key && styles.tabOn]} onPress={() => setTab(t.key)}>
                <Text style={[styles.tabText, tab === t.key && styles.tabTextOn]}>{t.label}</Text>
              </Pressable>
            ))}
          </View>
          <View style={styles.flex}>
            {tab === 'thoughts' && <ThoughtsTab {...tabProps} />}
            {tab === 'anchors' && <AnchorsTab {...tabProps} />}
            {tab === 'pages' && <PagesTab {...tabProps} />}
            {tab === 'contexts' && <ContextsTab {...tabProps} />}
          </View>
        </>
      )}
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: theme.bg },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'flex-start', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8, gap: 14 },
  h1: { fontSize: 22, fontWeight: '700', color: theme.ink },
  headerBtn: { paddingTop: 6 },
  headerBtnText: { fontSize: 14, color: theme.accent, fontWeight: '600' },
  statusRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
  status: { flexShrink: 1, fontSize: 12, color: theme.inkSoft },
  statusSub: { fontSize: 11.5, color: theme.inkSoft, marginTop: 2 },
  tabs: { flexDirection: 'row', paddingHorizontal: 12, gap: 6, paddingBottom: 8 },
  tab: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 14 },
  tabOn: { backgroundColor: theme.ink },
  tabText: { fontSize: 13.5, color: theme.inkSoft, fontWeight: '600' },
  tabTextOn: { color: '#FFFFFF' },
  listPad: { paddingHorizontal: 14, paddingBottom: 40 },
  sectionTitle: { fontSize: 12.5, fontWeight: '700', color: theme.inkSoft, marginTop: 16, marginBottom: 6, marginLeft: 2 },
  empty: { fontSize: 13, color: theme.inkFaint, padding: 16, textAlign: 'center' },
  error: { fontSize: 12, color: theme.danger, marginBottom: 6 },
  faint: { color: theme.inkFaint },
  disabled: { opacity: 0.4 },
  composer: {
    flexDirection: 'row', alignItems: 'flex-end', gap: 8, marginTop: 4, marginBottom: 10,
    backgroundColor: theme.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.line, padding: 8,
  },
  composerInput: { flex: 1, minHeight: 38, maxHeight: 140, fontSize: 15, lineHeight: 21, color: theme.ink, paddingVertical: 6 },
  composerBtn: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: theme.accent },
  composerBtnText: { color: '#FFFFFF', fontSize: 13.5, fontWeight: '700' },
  card: {
    backgroundColor: theme.surface, borderRadius: 12, borderWidth: 1, borderColor: theme.line,
    padding: 12, marginBottom: 10,
  },
  pendingCard: { borderStyle: 'dashed' },
  cardMeta: { fontSize: 11.5, color: theme.inkFaint, marginBottom: 6 },
  cardTitle: { fontSize: 16, fontWeight: '700', color: theme.ink, marginBottom: 4 },
  cardQuote: {
    fontSize: 13.5, lineHeight: 20, color: theme.inkSoft, borderLeftWidth: 2, borderLeftColor: theme.line,
    paddingLeft: 8, marginBottom: 6,
  },
  cardText: { fontSize: 15, lineHeight: 22, color: theme.ink },
  cardSentence: { fontSize: 13.5, lineHeight: 20, color: theme.ink, marginTop: 6 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 },
  anchorChip: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 10, backgroundColor: 'rgba(107, 92, 231, 0.12)' },
  anchorChipText: { fontSize: 12.5, color: '#6B5CE7', fontWeight: '600' },
  group: { backgroundColor: theme.surface, borderRadius: 10, marginBottom: 6, borderWidth: 1, borderColor: theme.lineSoft },
  domainRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, paddingVertical: 10 },
  domainText: { flex: 1, fontSize: 15.5, fontWeight: '700', color: theme.ink },
  treeRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 8, paddingRight: 8 },
  caret: { width: 24, alignItems: 'center' },
  caretText: { fontSize: 13, color: theme.inkSoft },
  treeMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8 },
  treeText: { flex: 1, fontSize: 15, color: theme.ink },
  count: { fontSize: 12, color: theme.inkFaint },
  plainRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 10, paddingHorizontal: 8,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft,
  },
  filter: {
    marginTop: 4, marginBottom: 2, backgroundColor: theme.surface, borderRadius: 10, borderWidth: 1, borderColor: theme.line,
    paddingHorizontal: 12, paddingVertical: 8, fontSize: 14, color: theme.ink,
  },
  searchInput: { marginHorizontal: 14, marginBottom: 8 },
  contextRow: {
    paddingVertical: 10, paddingHorizontal: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft,
  },
  contextSub: { fontSize: 12, color: theme.inkFaint, marginTop: 3 },
})
