// ══════════════════════════════════════════════
// Fairy 设置 → 存储空间（对齐 desktop components/settings/StorageSettings.tsx、StorageFileBrowser.tsx）：
//   · 各类占多少、手机还剩多少；点一类看一个个文件（多大、什么时候的、属于哪个会话 / 页面），按大小 / 时间排，勾选删除，按时间清理
//   · 没人用的文件：先列出来再一起删
//   · 笔记图片缓存：清空；手机上新加、还没传到电脑的不删
//   · 聊天图片和录音按会话清理、取回
// 只删这台手机上的文件，电脑上的不动；规则在 android/.../storage/ChatMedia.kt、StorageFiles.kt 文件头。
// 电脑端的「换数据文件夹」手机上没有（安卓的应用目录不能换）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import ConfirmDialog from '../ConfirmDialog'
import { Segmented } from '../models/parts'
import { alpha, fonts, theme } from '../../theme'
import {
  AGE_OPTIONS,
  LISTABLE_CATEGORIES,
  cleanChatSessionMedia,
  clearNotesCache,
  deleteStorageFiles,
  describeUsage,
  formatBytes,
  formatDay,
  getStorageReport,
  listChatMediaSessions,
  listOrphanFiles,
  listStorageFiles,
  previewOldFiles,
  restoreChatSessionMedia,
  sortFiles,
  type ChatMediaOverview,
  type FileSort,
  type SessionMediaRow,
  type StorageFile,
  type StorageReport,
} from '../../lib/storage'
import { IconChevronLeft, IconChevronRight } from './icons'
import StorageVideos from './StorageVideos'
import { showTip } from './tip'

interface Ask {
  readonly title: string
  readonly body: string
  readonly confirmText: string
  readonly danger?: boolean
}

/** 确认框：await ask({...}) 得到点没点确认 */
function useAsk(): [(a: Ask) => Promise<boolean>, ReactNode] {
  const [pending, setPending] = useState<(Ask & { resolve: (ok: boolean) => void }) | null>(null)
  const ask = useCallback((a: Ask) => new Promise<boolean>((resolve) => setPending({ ...a, resolve })), [])
  const settle = (ok: boolean) => {
    pending?.resolve(ok)
    setPending(null)
  }
  const node = (
    <ConfirmDialog
      open={pending != null}
      title={pending?.title ?? ''}
      body={pending?.body}
      confirmText={pending?.confirmText}
      danger={pending?.danger}
      onCancel={() => settle(false)}
      onConfirm={() => settle(true)}
    />
  )
  return [ask, node]
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

type BrowserTarget = { readonly mode: 'category'; readonly category: string; readonly label: string } | { readonly mode: 'orphans' }

export default function StorageSection() {
  const [ask, askNode] = useAsk()
  const [report, setReport] = useState<StorageReport | null>(null)
  const [media, setMedia] = useState<ChatMediaOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<string | null>(null)
  const [browse, setBrowse] = useState<BrowserTarget | null>(null)
  /** 视频单独一张单子：电脑上的和手机上的放一起，挑着下到手机（StorageVideos.tsx） */
  const [videosOpen, setVideosOpen] = useState(false)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [r, m] = await Promise.all([getStorageReport(), listChatMediaSessions()])
      setReport(r)
      setMedia(m)
    } catch (e) {
      showTip(`读不到存储空间：${errText(e)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh() }, [refresh])

  const maxCat = Math.max(1, ...(report?.categories.map((c) => c.bytes) ?? [1]))
  const notesCache = report?.categories.find((c) => c.key === 'notes')?.parts?.find((p) => p.label === '图片缓存')

  const clearCache = useCallback(async () => {
    const ok = await ask({
      title: '清空笔记图片缓存',
      body: `删掉看笔记时存下来的图片${notesCache ? `（${formatBytes(notesCache.bytes)}）` : ''}？下次打开那一页会再从电脑取。\n\n在手机上新加、还没传到电脑的图片不会删。`,
      confirmText: '清空',
      danger: true,
    })
    if (!ok) return
    setBusy('cache')
    try {
      const r = await clearNotesCache()
      showTip(`空出 ${formatBytes(r.bytes)}${r.kept > 0 ? `，还没传到电脑的 ${r.kept} 张留着` : ''}`)
    } catch (e) {
      showTip(`没清成：${errText(e)}`)
    } finally {
      setBusy(null)
    }
    void refresh()
  }, [ask, notesCache, refresh])

  const cleanSession = useCallback(async (row: SessionMediaRow | null) => {
    const usage = row ?? media?.orphans
    if (!usage) return
    const bytes = usage.imageBytes + usage.audioBytes
    const ok = await ask({
      title: '清理聊天文件',
      body: row
        ? `删掉「${row.title}」在这台手机上的${describeUsage(usage)}（${formatBytes(bytes)}）？\n\n消息和文字都留着，电脑上的不受影响；以后同步也不会再把它们拉回来。想要回来点「取回」，或点聊天里的占位。`
        : `删掉已删除的会话留下的${describeUsage(usage)}（${formatBytes(bytes)}）？这些文件已经没有消息用到了。`,
      confirmText: '清理',
      danger: true,
    })
    if (!ok) return
    const id = row?.sessionId ?? ''
    setBusy(id)
    try {
      const r = await cleanChatSessionMedia(id)
      showTip(`删掉 ${r.files} 个，空出 ${formatBytes(r.bytes)}`)
    } catch (e) {
      showTip(`没清理成：${errText(e)}`)
    } finally {
      setBusy(null)
    }
    void refresh()
  }, [ask, media, refresh])

  const restoreSession = useCallback(async (row: SessionMediaRow) => {
    setBusy(row.sessionId)
    try {
      const n = await restoreChatSessionMedia(row.sessionId)
      showTip(n > 0 ? '去电脑上取了，取到了会自己出现' : '没有要取回的')
    } catch (e) {
      showTip(`没取回：${errText(e)}`)
    } finally {
      setBusy(null)
    }
    setTimeout(() => { void refresh() }, 4000)
  }, [refresh])

  return (
    <View>
      {askNode}

      {/* ── 占用 ── */}
      <View style={styles.card}>
        <View style={styles.totalRow}>
          <Text style={styles.totalLabel}>一共</Text>
          <Text style={styles.totalValue}>{report ? formatBytes(report.total) : '…'}</Text>
          <View style={styles.flex} />
          <Pressable hitSlop={8} disabled={loading} onPress={() => void refresh()}>
            <Text style={[styles.link, loading && styles.dim]}>刷新</Text>
          </Pressable>
        </View>
        {report && (
          <Text style={styles.hint}>手机还剩 {formatBytes(report.disk.free)}（共 {formatBytes(report.disk.total)}）</Text>
        )}
        <View style={styles.catList}>
          {(report?.categories ?? []).map((c) => {
            const listable = LISTABLE_CATEGORIES.includes(c.key)
            return (
              <Pressable
                key={c.key}
                disabled={!listable}
                accessibilityRole="button"
                onPress={() => (c.key === 'videos' ? setVideosOpen(true) : setBrowse({ mode: 'category', category: c.key, label: c.label }))}
                style={({ pressed }) => [styles.catRow, pressed && styles.pressed]}
              >
                <View style={styles.catHead}>
                  <Text style={styles.catLabel}>{c.label}</Text>
                  <View style={styles.flex} />
                  <Text style={styles.size}>{formatBytes(c.bytes)}{c.files > 0 ? ` · ${c.files} 个` : ''}</Text>
                  {listable && <IconChevronRight size={14} color={theme.inkFaint} />}
                </View>
                <View style={styles.bar}>
                  <View style={[styles.barFill, { width: `${(c.bytes / maxCat) * 100}%` }]} />
                </View>
                {c.parts && c.parts.length > 0 && (
                  <Text style={styles.hint}>{c.parts.map((p) => `${p.label} ${formatBytes(p.bytes)}`).join(' · ')}</Text>
                )}
                {c.note ? <Text style={styles.hint}>{c.note}</Text> : null}
              </Pressable>
            )
          })}
        </View>
        <Text style={styles.hint}>点一类看里面的文件：多大、什么时候的、属于哪个会话或页面，可以挑着删。只删这台手机上的，电脑上的不动。</Text>
      </View>

      {/* ── 笔记图片缓存 ── */}
      <Text style={styles.sub}>笔记图片缓存</Text>
      <View style={[styles.card, styles.rowCard]}>
        <View style={styles.flex}>
          <Text style={styles.body}>{notesCache ? formatBytes(notesCache.bytes) : '…'}</Text>
          <Text style={styles.hint}>看笔记时从电脑取来的图片，最多存 300 MB，满了自动删最久没看的。清空后下次打开再从电脑取。在手机上新加、还没传到电脑的图片不会删。</Text>
        </View>
        <SmallButton label="清空" danger disabled={busy === 'cache'} onPress={() => { void clearCache() }} />
      </View>

      {/* ── 没人用的文件 ── */}
      <Text style={styles.sub}>没人用的文件</Text>
      <View style={[styles.card, styles.rowCard]}>
        <Text style={[styles.hint, styles.flex]}>删掉的会话留下的图片和录音、缓存表里没有记录的笔记图片、没写完的临时文件、已经装上的更新安装包。先列出来给你看，再一起删。</Text>
        <SmallButton label="找一找" onPress={() => setBrowse({ mode: 'orphans' })} />
      </View>

      {/* ── 按会话 ── */}
      <Text style={styles.sub}>聊天图片和录音</Text>
      <Text style={styles.hint}>按会话清理，只删这台手机上的文件，消息和文字都留着；电脑上的不受影响。清掉的不会再被同步拉回来，想要回来点「取回」，或点聊天里的占位。</Text>
      {media && media.sessions.length === 0 && media.orphans.imageCount + media.orphans.audioCount === 0 && (
        <Text style={styles.empty}>聊天里还没有图片和录音</Text>
      )}
      {media?.sessions.map((row) => (
        <SessionRow
          key={row.sessionId}
          title={row.title}
          sub={[formatDay(Date.parse(row.updatedAt)), describeUsage(row), row.cleared > 0 ? `已清理 ${row.cleared} 个` : ''].filter(Boolean).join(' · ')}
          bytes={row.imageBytes + row.audioBytes}
          busy={busy === row.sessionId}
          onClean={row.imageBytes + row.audioBytes > 0 ? () => { void cleanSession(row) } : undefined}
          onRestore={row.cleared > 0 ? () => { void restoreSession(row) } : undefined}
        />
      ))}
      {media && media.orphans.imageCount + media.orphans.audioCount > 0 && (
        <SessionRow
          title="已删除的会话留下的"
          sub={describeUsage(media.orphans)}
          bytes={media.orphans.imageBytes + media.orphans.audioBytes}
          busy={busy === ''}
          onClean={() => { void cleanSession(null) }}
        />
      )}

      <FilesSheet target={browse} onClose={() => setBrowse(null)} onChanged={() => { void refresh() }} />
      <StorageVideos open={videosOpen} onClose={() => setVideosOpen(false)} onChanged={() => { void refresh() }} />
    </View>
  )
}

function SessionRow({ title, sub, bytes, busy, onClean, onRestore }: {
  title: string
  sub: string
  bytes: number
  busy: boolean
  onClean?: () => void
  onRestore?: () => void
}) {
  return (
    <View style={[styles.card, styles.rowCard, styles.sessionRow]}>
      <View style={styles.flex}>
        <Text style={styles.body} numberOfLines={1}>{title}</Text>
        <Text style={styles.hint} numberOfLines={1}>{sub}</Text>
      </View>
      {bytes > 0 && <Text style={styles.size}>{formatBytes(bytes)}</Text>}
      {onRestore && <SmallButton label="取回" disabled={busy} onPress={onRestore} />}
      {onClean && <SmallButton label="清理" danger disabled={busy} onPress={onClean} />}
    </View>
  )
}

function SmallButton({ label, danger, disabled, onPress }: { label: string; danger?: boolean; disabled?: boolean; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.btn, danger && styles.btnDanger, (pressed || disabled) && styles.dim]}
    >
      <Text style={[styles.btnText, danger && styles.btnTextDanger]}>{label}</Text>
    </Pressable>
  )
}

// ── 一类往下的文件 / 没人用的文件（全屏面板，底部固定操作条）──

const CATEGORY_NOTE: Record<string, string> = {
  chatImages: '只删这台手机上的文件，消息和文字都留着，电脑上的不受影响；删掉的同步不会再拉回来，点聊天里图片的占位能从电脑取回。',
  chatAudio: '只删这台手机上的录音，消息和文字都留着，电脑上的不受影响；删掉的同步不会再拉回来，点语音的播放键能从电脑取回。',
  notes: '看笔记时从电脑取来的图片的缓存，删了下次打开再从电脑取。在手机上新加、还没传到电脑的图片不能删。',
  videos: '从电脑挑着下到手机的视频；从手机删掉只删这台手机上的，电脑上的不动。',
  database: '数据库不能在这里删。',
  other: '已经装上的更新安装包和缓存可以删；应用要用的文件只列出来看看。',
}

const CATEGORY_LABEL: Record<string, string> = {
  chatImages: '聊天图片',
  chatAudio: '聊天录音',
  notes: '笔记图片',
  other: '其他',
}

const PAGE = 100

function FilesSheet({ target, onClose, onChanged }: { target: BrowserTarget | null; onClose: () => void; onChanged: () => void }) {
  const [ask, askNode] = useAsk()
  const [files, setFiles] = useState<readonly StorageFile[] | null>(null)
  const [sort, setSort] = useState<FileSort>('size')
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [shown, setShown] = useState(PAGE)
  const [busy, setBusy] = useState(false)
  const category = target?.mode === 'category' ? target.category : null
  const title = target ? (target.mode === 'category' ? target.label : '没人用的文件') : ''
  const loadSeq = useRef(0)
  const idOf = (f: StorageFile) => `${f.category}\u0000${f.key}`

  const load = useCallback(async () => {
    if (!target) return
    const seq = ++loadSeq.current
    try {
      const list = target.mode === 'category' ? await listStorageFiles(target.category) : (await listOrphanFiles()).files
      if (seq !== loadSeq.current) return
      setFiles(list)
      setPicked(new Set())
    } catch (e) {
      showTip(`读不到文件：${errText(e)}`)
      setFiles([])
    }
  }, [target])

  useEffect(() => {
    setFiles(null)
    setShown(PAGE)
    setPicked(new Set())
    void load()
  }, [load])

  const sorted = useMemo(() => sortFiles(files ?? [], sort), [files, sort])
  const deletable = useMemo(() => sorted.filter((f) => !f.locked), [sorted])
  const pickedFiles = useMemo(() => sorted.filter((f) => picked.has(idOf(f))), [sorted, picked])
  const sum = (list: readonly StorageFile[]) => list.reduce((n, f) => n + f.bytes, 0)
  const count = (list: readonly StorageFile[]) => list.reduce((n, f) => n + f.files, 0)
  const chatLine = (list: readonly StorageFile[]) => (list.some((f) => f.ownerKind === 'chat' && f.ownerId)
    ? '\n\n只删这台手机上的文件，消息和文字都留着；电脑上的不受影响，同步也不会再拉回来。'
    : '')

  const remove = useCallback(async (list: readonly StorageFile[]) => {
    setBusy(true)
    try {
      const r = await deleteStorageFiles(list)
      showTip(`删掉 ${r.files} 个，空出 ${formatBytes(r.bytes)}${r.skipped > 0 ? `；${r.skipped} 个没删` : ''}`)
    } catch (e) {
      showTip(`没删成：${errText(e)}`)
    } finally {
      setBusy(false)
    }
    onChanged()
    void load()
  }, [load, onChanged])

  const deletePicked = useCallback(async () => {
    if (pickedFiles.length === 0) return
    const ok = await ask({
      title: '删掉选中的文件',
      body: `删掉选中的 ${count(pickedFiles)} 个文件（${formatBytes(sum(pickedFiles))}）？${chatLine(pickedFiles)}`,
      confirmText: '删掉',
      danger: true,
    })
    if (ok) await remove(pickedFiles)
  }, [ask, pickedFiles, remove])

  const cleanOld = useCallback(async (days: number) => {
    if (!category) return
    setBusy(true)
    let preview
    try {
      preview = await previewOldFiles(category, days)
    } catch (e) {
      showTip(`没算出来：${errText(e)}`)
      return
    } finally {
      setBusy(false)
    }
    if (preview.count === 0) {
      showTip(`没有 ${days} 天前的${title}`)
      return
    }
    const ok = await ask({
      title: `清理 ${days} 天前的${title}`,
      body: `一共 ${preview.count} 个，${formatBytes(preview.bytes)}，删掉？${category === 'notes' ? '\n\n按上次看到的时间算；还没传到电脑的不在里面。' : '\n\n按消息的时间算。'}${chatLine(preview.files)}`,
      confirmText: '删掉',
      danger: true,
    })
    if (ok) await remove(preview.files)
  }, [ask, category, remove, title])

  const cleanAllOrphans = useCallback(async () => {
    if (deletable.length === 0) return
    const byCat = new Map<string, StorageFile[]>()
    for (const f of deletable) byCat.set(f.category, [...(byCat.get(f.category) ?? []), f])
    const lines = [...byCat.entries()].map(([c, list]) => `${CATEGORY_LABEL[c] ?? c}：${count(list)} 个，${formatBytes(sum(list))}`)
    const ok = await ask({
      title: '清理没人用的文件',
      body: `删掉这 ${count(deletable)} 个没人用的文件（${formatBytes(sum(deletable))}）？\n\n${lines.join('\n')}`,
      confirmText: '全部删掉',
      danger: true,
    })
    if (ok) await remove(deletable)
  }, [ask, deletable, remove])

  const toggle = (f: StorageFile) => setPicked((prev) => {
    const next = new Set(prev)
    const id = idOf(f)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const allPicked = deletable.length > 0 && deletable.every((f) => picked.has(idOf(f)))

  return (
    <Modal visible={target != null} animationType="slide" onRequestClose={onClose}>
      <View style={styles.sheet}>
        {askNode}
        <View style={styles.sheetHead}>
          <Pressable hitSlop={10} accessibilityRole="button" accessibilityLabel="返回" onPress={onClose}>
            <IconChevronLeft size={20} color={theme.ink} />
          </Pressable>
          <Text style={styles.sheetTitle}>{title}</Text>
          <View style={styles.flex} />
          <Text style={styles.size}>{files ? `${count(sorted)} 个 · ${formatBytes(sum(sorted))}` : '…'}</Text>
        </View>

        <ScrollView style={styles.flex} contentContainerStyle={styles.sheetBody}>
          <Text style={styles.hint}>
            {category
              ? CATEGORY_NOTE[category]
              : '聊天图片和录音没有消息用到（会话删掉了）、缓存表里没有记录的笔记图片、没写完的临时文件、已经装上的更新安装包。放得不够久的不算，免得删掉刚放进来的。'}
          </Text>

          <View style={styles.tools}>
            <Segmented value={sort} options={[{ value: 'size', label: '按大小' }, { value: 'time', label: '按时间' }]} onChange={(v) => setSort(v as FileSort)} />
          </View>
          {category && (AGE_OPTIONS[category] ?? []).length > 0 && (
            <View style={styles.chips}>
              {(AGE_OPTIONS[category] ?? []).map((d) => (
                <SmallButton key={d} label={`清理 ${d} 天前的`} disabled={busy} onPress={() => { void cleanOld(d) }} />
              ))}
            </View>
          )}

          {files && sorted.length === 0 && (
            <Text style={styles.empty}>{category ? '这一类没有文件' : '没有找到没人用的文件'}</Text>
          )}

          {category && deletable.length > 0 && (
            <Pressable style={styles.pickAll} onPress={() => setPicked(allPicked ? new Set() : new Set(deletable.map(idOf)))}>
              <Box checked={allPicked} />
              <Text style={styles.hintInline}>全选能删的（{deletable.length}）</Text>
            </Pressable>
          )}

          {sorted.slice(0, shown).map((f) => (
            <FileRow key={idOf(f)} file={f} picked={picked.has(idOf(f))} showCategory={!category} onToggle={() => toggle(f)} />
          ))}
          {sorted.length > shown && (
            <View style={styles.more}>
              <SmallButton label={`再显示 ${Math.min(PAGE, sorted.length - shown)} 个`} onPress={() => setShown((n) => n + PAGE)} />
            </View>
          )}
        </ScrollView>

        {(pickedFiles.length > 0 || (!category && deletable.length > 0)) && (
          <View style={styles.footer}>
            {pickedFiles.length > 0 ? (
              <>
                <Text style={[styles.body, styles.flex]}>选了 {count(pickedFiles)} 个，{formatBytes(sum(pickedFiles))}</Text>
                <SmallButton label="不选了" onPress={() => setPicked(new Set())} />
                <SmallButton label="删掉选中的" danger disabled={busy} onPress={() => { void deletePicked() }} />
              </>
            ) : (
              <>
                <Text style={[styles.body, styles.flex]}>{count(deletable)} 个，{formatBytes(sum(deletable))}</Text>
                <SmallButton label="全部清理" danger disabled={busy} onPress={() => { void cleanAllOrphans() }} />
              </>
            )}
          </View>
        )}
      </View>
    </Modal>
  )
}

function FileRow({ file, picked, showCategory, onToggle }: { file: StorageFile; picked: boolean; showCategory: boolean; onToggle: () => void }) {
  const where = file.peer == null ? null : file.here ? (file.peer ? '手机和电脑都有' : '只在手机上') : '在电脑上'
  const meta = [
    showCategory ? CATEGORY_LABEL[file.category] ?? file.category : '',
    formatDay(file.time),
    file.files > 1 ? `${file.files} 个文件` : '',
    file.locked ?? '',
  ].filter(Boolean).join(' · ')
  return (
    <Pressable
      disabled={file.locked != null}
      onPress={onToggle}
      style={({ pressed }) => [styles.fileRow, pressed && styles.pressed]}
    >
      {file.locked ? <View style={styles.boxSpace} /> : <Box checked={picked} />}
      <View style={styles.flex}>
        <View style={styles.fileHead}>
          <Text style={styles.body} numberOfLines={1}>{file.owner || file.name}</Text>
          {file.orphan && <Text style={[styles.tag, styles.tagWarn]}>没人用</Text>}
          {where && <Text style={styles.tag}>{where}</Text>}
        </View>
        <Text style={styles.hint} numberOfLines={2}>{meta}</Text>
      </View>
      <Text style={styles.size}>{formatBytes(file.bytes)}</Text>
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
  dim: { opacity: 0.45 },
  pressed: { backgroundColor: theme.lineSoft },
  card: { padding: 12, borderRadius: 12, backgroundColor: theme.bg, marginBottom: 8 },
  rowCard: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  sessionRow: { paddingVertical: 10 },
  sub: { fontSize: 13, fontWeight: '600', color: theme.ink, marginTop: 14, marginBottom: 8 },
  body: { fontSize: 13, color: theme.ink },
  hint: { fontSize: 11, lineHeight: 16, color: theme.inkSoft, marginTop: 3 },
  hintInline: { fontSize: 12, color: theme.inkSoft },
  empty: { fontSize: 12, color: theme.inkFaint, textAlign: 'center', paddingVertical: 16 },
  link: { fontSize: 12, color: theme.accent },
  size: { fontSize: 12, color: theme.inkSoft, fontFamily: fonts.mono },

  totalRow: { flexDirection: 'row', alignItems: 'baseline', gap: 6 },
  totalLabel: { fontSize: 12, color: theme.inkSoft },
  totalValue: { fontSize: 18, fontWeight: '700', color: theme.ink, fontFamily: fonts.mono },
  catList: { marginTop: 10, gap: 4 },
  catRow: { paddingVertical: 6, borderRadius: 8 },
  catHead: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  catLabel: { fontSize: 13, color: theme.ink },
  bar: { height: 3, borderRadius: 2, backgroundColor: theme.line, marginTop: 5, overflow: 'hidden' },
  barFill: { height: 3, backgroundColor: alpha(theme.accent, 0.7) },

  btn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.sunk },
  btnDanger: { backgroundColor: alpha(theme.danger, 0.1) },
  btnText: { fontSize: 12, color: theme.ink },
  btnTextDanger: { color: theme.danger },

  sheet: { flex: 1, backgroundColor: theme.surface },
  sheetHead: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.line,
  },
  sheetTitle: { fontSize: 15, fontWeight: '700', color: theme.ink },
  sheetBody: { padding: 16, paddingBottom: 24 },
  tools: { marginTop: 12 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  pickAll: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, marginTop: 6 },
  more: { alignItems: 'center', marginTop: 10 },
  footer: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, paddingVertical: 12,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line, backgroundColor: theme.surface,
  },

  fileRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 10, paddingHorizontal: 4,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.lineSoft, borderRadius: 6,
  },
  fileHead: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  tag: {
    fontSize: 10, color: theme.accent, borderWidth: StyleSheet.hairlineWidth, borderColor: theme.accent,
    borderRadius: 4, paddingHorizontal: 4, overflow: 'hidden',
  },
  tagWarn: { color: theme.danger, borderColor: theme.danger },
  box: {
    width: 18, height: 18, borderRadius: 4, borderWidth: 1.5, borderColor: theme.inkFaint,
    alignItems: 'center', justifyContent: 'center',
  },
  boxOn: { backgroundColor: theme.accent, borderColor: theme.accent },
  boxMark: { fontSize: 12, lineHeight: 14, color: theme.surface, fontWeight: '700' },
  boxSpace: { width: 18 },
})
