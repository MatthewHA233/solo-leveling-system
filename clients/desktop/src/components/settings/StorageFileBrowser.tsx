// ══════════════════════════════════════════════
// 设置 → 存储空间 → 点进一类：一个个文件（大小、日期、属于谁），按大小 / 时间排，勾选删除，按时间清理；
// 或者「没人用的文件」：先列出来再一起删。数据在 lib/storage-api.ts，规则在 src-tauri/src/storage_files.rs 文件头。
// 手机端同一套在 clients/mobile/src/components/fairy/StorageSection.tsx
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowLeft, Check } from 'lucide-react'
import { theme, ti, tiSurface } from '../../theme'
import { MagneticButton } from '../NeonUI'
import type { ConfirmOptions } from '../../hooks/useConfirm'
import {
  AGE_OPTIONS,
  announceChatMediaCleared,
  deleteStorageFiles,
  formatBytes,
  formatDay,
  listOrphanFiles,
  listStorageFiles,
  previewOldFiles,
  sortFiles,
  type FileSort,
  type StorageFile,
} from '../../lib/storage-api'

export type BrowserTarget =
  | { readonly mode: 'category'; readonly category: string; readonly label: string }
  | { readonly mode: 'orphans' }

const CATEGORY_NOTE: Record<string, string> = {
  chatImages: '只删这台电脑上的文件，消息和文字都留着，手机上的不受影响；删掉的同步不会再拉回来，想要回来点聊天里图片的占位，或在会话那一栏点「取回」。',
  chatAudio: '只删这台电脑上的录音，消息和文字都留着，手机上的不受影响；删掉的同步不会再拉回来，在会话那一栏点「取回」能从手机拿回来。',
  noteAssets: '笔记附件是原件，手机上看的也是从这里取的：有页面在用的不能在这里删（去页面里删图片）；没有页面用到、放了一天以上的可以删。',
  videos: 'B 站下载和转录用的视频。下载记录和转录连在一起，要在 B 站面板里删。',
  database: '数据库不能在这里删。',
  other: '日志、本地笔记写回前的备份可以删；应用要用的文件只列出来看看。',
}

const ORPHAN_LABEL: Record<string, string> = {
  chatImages: '聊天图片',
  chatAudio: '聊天录音',
  noteAssets: '笔记附件',
  other: '其他',
}

const PAGE = 200

const muted = { fontSize: 11, color: theme.textMuted, lineHeight: 1.55 } as const

export default function StorageFileBrowser({ target, onBack, onChanged, confirm, notify }: {
  target: BrowserTarget
  onBack: () => void
  /** 删过东西：外面的数字要重读 */
  onChanged: () => void
  confirm: (opts: ConfirmOptions) => Promise<boolean>
  notify: (title: string, message: string) => void
}) {
  const [files, setFiles] = useState<readonly StorageFile[] | null>(null)
  const [sort, setSort] = useState<FileSort>('size')
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set())
  const [shown, setShown] = useState(PAGE)
  const [busy, setBusy] = useState(false)
  const category = target.mode === 'category' ? target.category : null
  const title = target.mode === 'category' ? target.label : '没人用的文件'
  const idOf = (f: StorageFile) => `${f.category}\u0000${f.key}`

  const load = useCallback(async () => {
    try {
      const list = category ? await listStorageFiles(category) : (await listOrphanFiles()).files
      setFiles(list)
      setPicked(new Set())
    } catch (e) {
      notify('读不到文件', String(e))
      setFiles([])
    }
  }, [category, notify])

  useEffect(() => { void load() }, [load])

  const sorted = useMemo(() => sortFiles(files ?? [], sort), [files, sort])
  const deletable = useMemo(() => sorted.filter((f) => !f.locked), [sorted])
  const pickedFiles = useMemo(() => sorted.filter((f) => picked.has(idOf(f))), [sorted, picked])
  const sum = (list: readonly StorageFile[]) => list.reduce((n, f) => n + f.bytes, 0)
  const count = (list: readonly StorageFile[]) => list.reduce((n, f) => n + f.files, 0)

  const remove = useCallback(async (list: readonly StorageFile[]) => {
    setBusy(true)
    try {
      const r = await deleteStorageFiles(list.map((f) => ({ category: f.category, key: f.key })))
      announceChatMediaCleared({ sessionIds: r.sessions, audio: r.audio })
      notify('删好了', `删掉 ${r.files} 个文件，空出 ${formatBytes(r.bytes)}${r.skipped > 0 ? `；${r.skipped} 个没删（已经变了或不能删）` : ''}。`)
    } catch (e) {
      notify('没删成', String(e))
    } finally {
      setBusy(false)
    }
    onChanged()
    void load()
  }, [load, notify, onChanged])

  const chatNote = (list: readonly StorageFile[]) => (list.some((f) => f.ownerKind === 'chat' && f.ownerId)
    ? ['只删这台电脑上的文件，消息和文字都留着；手机上的不受影响，同步也不会再拉回来。']
    : [])

  const deletePicked = useCallback(async () => {
    if (pickedFiles.length === 0) return
    const ok = await confirm({
      title: '删掉选中的文件',
      question: `删掉选中的 ${count(pickedFiles)} 个文件（${formatBytes(sum(pickedFiles))}）？`,
      details: chatNote(pickedFiles),
      confirmLabel: '删掉',
      danger: true,
    })
    if (ok) await remove(pickedFiles)
  }, [confirm, pickedFiles, remove])

  const cleanOld = useCallback(async (days: number) => {
    if (!category) return
    setBusy(true)
    let preview
    try {
      preview = await previewOldFiles(category, days)
    } catch (e) {
      notify('没算出来', String(e))
      return
    } finally {
      setBusy(false)
    }
    if (preview.count === 0) {
      notify('没有要清理的', `没有 ${days} 天前的${title}。`)
      return
    }
    const ok = await confirm({
      title: `清理 ${days} 天前的${title}`,
      question: `一共 ${preview.count} 个，${formatBytes(preview.bytes)}，删掉？`,
      details: [`按消息的时间算，${days} 天前的都在里面。`, ...chatNote(preview.files)],
      confirmLabel: '删掉',
      danger: true,
    })
    if (ok) await remove(preview.files)
  }, [category, confirm, notify, remove, title])

  const cleanAllOrphans = useCallback(async () => {
    if (deletable.length === 0) return
    const byCat = new Map<string, StorageFile[]>()
    for (const f of deletable) byCat.set(f.category, [...(byCat.get(f.category) ?? []), f])
    const ok = await confirm({
      title: '清理没人用的文件',
      question: `删掉这 ${count(deletable)} 个没人用的文件（${formatBytes(sum(deletable))}）？`,
      details: [...byCat.entries()].map(([c, list]) => `${ORPHAN_LABEL[c] ?? c}：${count(list)} 个，${formatBytes(sum(list))}`),
      confirmLabel: '全部删掉',
      danger: true,
    })
    if (ok) await remove(deletable)
  }, [confirm, deletable, remove])

  const toggle = (f: StorageFile) => setPicked((prev) => {
    const next = new Set(prev)
    const id = idOf(f)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    return next
  })
  const allPicked = deletable.length > 0 && deletable.every((f) => picked.has(idOf(f)))

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 8 }}>
        <button
          type="button"
          onClick={onBack}
          style={{ display: 'flex', alignItems: 'center', gap: 4, background: 'transparent', border: 'none', color: theme.textSecondary, cursor: 'pointer', fontSize: 12, padding: 0 }}
        >
          <ArrowLeft size={13} /> 返回
        </button>
        <span style={{ fontSize: 13, fontWeight: 700, color: theme.textPrimary }}>{title}</span>
        <span style={{ fontSize: 11.5, color: theme.textSecondary, fontFamily: theme.fontMono }}>
          {files ? `${count(sorted)} 个文件 · ${formatBytes(sum(sorted))}` : '…'}
        </span>
      </div>

      <div style={{ ...muted, marginBottom: 10 }}>
        {category
          ? CATEGORY_NOTE[category]
          : '聊天图片和录音没有消息用到（会话删掉了）、笔记附件没有页面用到、没写完的临时文件。放得不够久的不算，免得删掉刚放进来的。'}
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
        <Chip active={sort === 'size'} onClick={() => setSort('size')}>按大小</Chip>
        <Chip active={sort === 'time'} onClick={() => setSort('time')}>按时间</Chip>
        <span style={{ flex: 1 }} />
        {category && (AGE_OPTIONS[category] ?? []).map((d) => (
          <Chip key={d} disabled={busy} onClick={() => { void cleanOld(d) }}>清理 {d} 天前的</Chip>
        ))}
        {!category && deletable.length > 0 && (
          <MagneticButton color={theme.dangerRed} disabled={busy} onClick={() => { void cleanAllOrphans() }}>
            全部清理（{formatBytes(sum(deletable))}）
          </MagneticButton>
        )}
      </div>

      {files && sorted.length === 0 && (
        <div style={{ ...muted, textAlign: 'center', padding: '18px 0' }}>{category ? '这一类没有文件' : '没有找到没人用的文件'}</div>
      )}

      {deletable.length > 0 && category && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px 6px' }}>
          <Box checked={allPicked} onClick={() => setPicked(allPicked ? new Set() : new Set(deletable.map(idOf)))} />
          <span style={{ fontSize: 11.5, color: theme.textSecondary }}>全选能删的（{deletable.length}）</span>
        </div>
      )}

      <div style={{ display: 'grid', gap: 4 }}>
        {sorted.slice(0, shown).map((f) => (
          <FileRow key={idOf(f)} file={f} picked={picked.has(idOf(f))} showCategory={!category} onToggle={() => toggle(f)} />
        ))}
      </div>
      {sorted.length > shown && (
        <div style={{ textAlign: 'center', marginTop: 8 }}>
          <Chip onClick={() => setShown((n) => n + PAGE)}>再显示 {Math.min(PAGE, sorted.length - shown)} 个</Chip>
        </div>
      )}

      {pickedFiles.length > 0 && (
        <div style={{
          position: 'sticky', bottom: 0, marginTop: 10, padding: '8px 12px', borderRadius: 6,
          background: tiSurface.plate, boxShadow: tiSurface.wellShadow,
          display: 'flex', alignItems: 'center', gap: 10,
        }}>
          <span style={{ flex: 1, fontSize: 12, color: theme.textPrimary }}>
            选了 {count(pickedFiles)} 个，{formatBytes(sum(pickedFiles))}
          </span>
          <Chip onClick={() => setPicked(new Set())}>不选了</Chip>
          <MagneticButton color={theme.dangerRed} disabled={busy} onClick={() => { void deletePicked() }}>删掉选中的</MagneticButton>
        </div>
      )}
    </div>
  )
}

function FileRow({ file, picked, showCategory, onToggle }: {
  file: StorageFile
  picked: boolean
  showCategory: boolean
  onToggle: () => void
}) {
  const where = file.peer == null ? null : file.here ? (file.peer ? '这台和对端都有' : '只在这台') : '只在对端'
  return (
    <div
      onClick={file.locked ? undefined : onToggle}
      style={{
        display: 'flex', alignItems: 'center', gap: 10, padding: '7px 12px', borderRadius: 6,
        background: tiSurface.well, boxShadow: tiSurface.wellShadow,
        cursor: file.locked ? 'default' : 'pointer',
      }}
    >
      {file.locked
        ? <span style={{ width: 14, flexShrink: 0 }} />
        : <Box checked={picked} onClick={onToggle} />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span style={{ fontSize: 12, color: theme.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {file.owner || file.name}
          </span>
          {file.orphan && <Tag color={theme.warningOrange}>没人用</Tag>}
          {where && <Tag color={ti.led}>{where}</Tag>}
        </div>
        <div style={{ ...muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {[
            showCategory ? ORPHAN_LABEL[file.category] ?? file.category : '',
            formatDay(file.time),
            file.files > 1 ? `${file.files} 个文件` : file.name,
            file.locked ?? '',
          ].filter(Boolean).join(' · ')}
        </div>
      </div>
      <span style={{ fontSize: 11.5, color: theme.textSecondary, fontFamily: theme.fontMono, flexShrink: 0 }}>
        {formatBytes(file.bytes)}
      </span>
    </div>
  )
}

function Box({ checked, onClick }: { checked: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={checked}
      onClick={(e) => { e.stopPropagation(); onClick() }}
      style={{
        width: 14, height: 14, flexShrink: 0, padding: 0, borderRadius: 3, cursor: 'pointer',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        border: `1px solid ${checked ? ti.led : 'rgba(255,255,255,0.25)'}`,
        background: checked ? ti.led : 'transparent', color: '#000',
      }}
    >
      {checked && <Check size={10} strokeWidth={3} />}
    </button>
  )
}

function Chip({ children, active, disabled, onClick }: { children: ReactNode; active?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      style={{
        fontSize: 11.5, padding: '3px 9px', borderRadius: 4, cursor: disabled ? 'default' : 'pointer',
        border: `1px solid ${active ? ti.led : 'rgba(255,255,255,0.14)'}`,
        background: 'transparent', color: active ? theme.textPrimary : theme.textSecondary,
        opacity: disabled ? 0.5 : 1, fontFamily: 'inherit',
      }}
    >
      {children}
    </button>
  )
}

function Tag({ children, color }: { children: ReactNode; color: string }) {
  return (
    <span style={{ fontSize: 10, padding: '0 5px', borderRadius: 3, border: `1px solid ${color}`, color, flexShrink: 0, lineHeight: '15px' }}>
      {children}
    </span>
  )
}
