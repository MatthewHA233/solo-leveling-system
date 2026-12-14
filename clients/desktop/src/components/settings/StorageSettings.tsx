// ══════════════════════════════════════════════
// 设置 → 存储空间：各类数据占多少、那块盘还剩多少；点进一类看一个个文件（StorageFileBrowser.tsx）；
// 没人用的文件；数据文件夹换位置；按会话清理聊天图片和录音。
// 数据和规则在 lib/storage-api.ts（后端 storage.rs / storage_files.rs / data_dir.rs / chat_media.rs，规则写在文件头）。
// 手机端同一页在 clients/mobile/src/components/fairy/StorageSection.tsx
// ══════════════════════════════════════════════

import { useCallback, useEffect, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { open } from '@tauri-apps/plugin-dialog'
import { ChevronRight, FolderOpen, RefreshCw } from 'lucide-react'
import { theme, ti, tiNotice, tiSurface } from '../../theme'
import { MagneticButton } from '../NeonUI'
import { useConfirm } from '../../hooks/useConfirm'
import StorageFileBrowser, { type BrowserTarget } from './StorageFileBrowser'
import {
  LISTABLE_CATEGORIES,
  announceChatMediaCleared,
  cancelDataDirMove,
  checkDataDirTarget,
  cleanChatSessionMedia,
  deletePreviousDataDir,
  describeUsage,
  formatBytes,
  getStorageReport,
  listChatMediaSessions,
  restoreChatSessionMedia,
  startDataDirMove,
  type ChatMediaOverview,
  type MoveProgress,
  type SessionMediaRow,
  type StorageReport,
  type TargetCheck,
} from '../../lib/storage-api'

const well = {
  background: tiSurface.well,
  boxShadow: tiSurface.wellShadow,
  borderRadius: 6,
  padding: '10px 12px',
} as const

const subTitle = {
  fontSize: 12, fontWeight: 700, color: theme.textPrimary, letterSpacing: 0.5, margin: '16px 0 8px',
} as const

const muted = { fontSize: 11, color: theme.textMuted, lineHeight: 1.55 } as const

const PHASE_TEXT: Record<MoveProgress['phase'], string> = {
  copy: '正在复制文件',
  database: '正在复制数据库',
  verify: '正在核对',
  restart: '复制好了，马上重启',
}

function dayOf(ts: string): string {
  const d = new Date(ts)
  return Number.isFinite(d.getTime()) ? `${d.getMonth() + 1}月${d.getDate()}日` : ''
}

export default function StorageSettings() {
  const [confirm, confirmDialog, notify] = useConfirm()
  const [report, setReport] = useState<StorageReport | null>(null)
  const [media, setMedia] = useState<ChatMediaOverview | null>(null)
  const [loading, setLoading] = useState(false)
  const [progress, setProgress] = useState<MoveProgress | null>(null)
  const [moving, setMoving] = useState(false)
  const [busySession, setBusySession] = useState<string | null>(null)
  const [rowNote, setRowNote] = useState<Record<string, string>>({})
  const [browse, setBrowse] = useState<BrowserTarget | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [r, m] = await Promise.all([getStorageReport(), listChatMediaSessions()])
      setReport(r)
      setMedia(m)
    } catch (e) {
      notify('读不到存储空间', String(e))
    } finally {
      setLoading(false)
    }
  }, [notify])

  useEffect(() => { void refresh() }, [refresh])

  useEffect(() => {
    let off: (() => void) | null = null
    let cancelled = false
    listen<MoveProgress>('data-dir:move-progress', (e) => setProgress(e.payload)).then((u) => {
      if (cancelled) u()
      else off = u
    }).catch(() => {})
    return () => {
      cancelled = true
      off?.()
    }
  }, [])

  const pickNewFolder = useCallback(async () => {
    const selected = await open({ directory: true, multiple: false, title: '选一个新的数据文件夹' })
    if (!selected || typeof selected !== 'string') return
    let check: TargetCheck
    try {
      check = await checkDataDirTarget(selected)
    } catch (e) {
      notify('不能用这个文件夹', String(e))
      return
    }
    const free = check.freeBytes != null ? `，那块盘还剩 ${formatBytes(check.freeBytes)}` : ''
    const ok = check.mode === 'copy'
      ? await confirm({
        title: '换数据文件夹',
        question: `把整个数据文件夹复制到「${selected}」？`,
        details: [
          `要复制 ${formatBytes(check.needBytes)}${free}。`,
          '复制的时候可以照常用；复制完核对一遍，然后应用会重启，从新位置打开。',
          '原来的文件夹先留着当备份，确认没问题后再回这里删掉。',
          '下载的视频和屏幕截图有自己的文件夹，不跟着搬。',
        ],
        confirmLabel: '复制过去',
      })
      : await confirm({
        title: '改用那里的数据',
        question: `「${selected}」里已经有一份 Solevup 的数据，改用那一份？`,
        details: [
          `那份数据库 ${formatBytes(check.dbBytes)}${check.modifiedAt ? `，最后改动在 ${check.modifiedAt}` : ''}。`,
          '现在这份数据不会带过去，还留在原来的文件夹里。',
          '确认后应用会重启。',
        ],
        confirmLabel: '改用那一份',
        danger: true,
      })
    if (!ok) return
    setMoving(true)
    setProgress(null)
    try {
      await startDataDirMove(selected)
      // 成功的话应用马上重启，走不到下面
    } catch (e) {
      const msg = String(e)
      if (msg.includes('已取消')) notify('没有换', '已经取消，复制了一半的文件删掉了，还在用原来的文件夹。')
      else notify('没换成', `${msg}\n\n还在用原来的文件夹，什么都没动。`)
      setMoving(false)
      setProgress(null)
    }
  }, [confirm, notify])

  const deletePrevious = useCallback(async () => {
    const prev = report?.previous
    if (!prev) return
    const ok = await confirm({
      title: '删掉旧文件夹',
      question: `删掉换位置前的旧文件夹「${prev.path}」？`,
      details: [
        prev.exists ? `里面有 ${formatBytes(prev.bytes)}，删掉就找不回来了。` : '这个文件夹已经不在了，只是把记录去掉。',
        `现在用的数据在「${report?.dataDir}」，不受影响。`,
      ],
      confirmLabel: '删掉',
      danger: true,
    })
    if (!ok) return
    try {
      await deletePreviousDataDir()
    } catch (e) {
      notify('没删成', String(e))
    }
    void refresh()
  }, [confirm, notify, refresh, report])

  const cleanSession = useCallback(async (row: SessionMediaRow | null) => {
    const usage = row ?? media?.orphans
    if (!usage) return
    const bytes = usage.imageBytes + usage.audioBytes
    const ok = await confirm({
      title: '清理聊天文件',
      question: row
        ? `删掉「${row.title}」在这台电脑上的${describeUsage(usage)}（${formatBytes(bytes)}）？`
        : `删掉已删除的会话留下的${describeUsage(usage)}（${formatBytes(bytes)}）？`,
      details: row
        ? [
          '消息和文字都留着，只删文件。',
          '手机上的不受影响；以后同步也不会再把它们拉回这台电脑。',
          '想要回来时点「取回」，或点聊天里图片的占位，从别的设备拿。',
        ]
        : ['这些文件已经没有消息用到了，删掉就找不回来了。'],
      confirmLabel: '清理',
      danger: true,
    })
    if (!ok) return
    const id = row?.sessionId ?? ''
    setBusySession(id)
    try {
      const r = await cleanChatSessionMedia(id)
      setRowNote((prev) => ({ ...prev, [id]: `删掉 ${r.files} 个，空出 ${formatBytes(r.bytes)}` }))
      if (row) announceChatMediaCleared({ sessionIds: [row.sessionId], audio: null })
    } catch (e) {
      notify('没清理成', String(e))
    } finally {
      setBusySession(null)
    }
    void refresh()
  }, [confirm, media, notify, refresh])

  const restoreSession = useCallback(async (row: SessionMediaRow) => {
    setBusySession(row.sessionId)
    try {
      const n = await restoreChatSessionMedia(row.sessionId)
      setRowNote((prev) => ({
        ...prev,
        [row.sessionId]: n > 0 ? '去别的设备取了，取到了会自己出现' : '没有要取回的',
      }))
    } catch (e) {
      notify('没取回', String(e))
    } finally {
      setBusySession(null)
    }
    setTimeout(() => { void refresh() }, 4000)
  }, [notify, refresh])

  const maxCat = Math.max(1, ...(report?.categories.map((c) => c.bytes) ?? [1]))

  if (browse) {
    return (
      <div>
        {confirmDialog}
        <StorageFileBrowser
          target={browse}
          onBack={() => setBrowse(null)}
          onChanged={() => { void refresh() }}
          confirm={confirm}
          notify={notify}
        />
      </div>
    )
  }

  return (
    <div>
      {confirmDialog}

      {/* ── 占用 ── */}
      <div style={well}>
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 12, marginBottom: 10 }}>
          <div>
            <span style={{ fontSize: 12, color: theme.textSecondary }}>一共 </span>
            <span style={{ fontSize: 16, fontWeight: 800, color: theme.textPrimary, fontFamily: theme.fontMono }}>
              {report ? formatBytes(report.total) : '…'}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {report?.disk && (
              <span style={{ fontSize: 11, color: theme.textMuted }}>
                这块盘还剩 {formatBytes(report.disk.free)}（共 {formatBytes(report.disk.total)}）
              </span>
            )}
            <button
              type="button"
              aria-label="刷新"
              disabled={loading}
              onClick={() => void refresh()}
              style={{ background: 'transparent', border: 'none', padding: 2, cursor: 'pointer', color: theme.textSecondary, opacity: loading ? 0.4 : 1 }}
            >
              <RefreshCw size={13} />
            </button>
          </div>
        </div>
        <div style={{ display: 'grid', gap: 8 }}>
          {(report?.categories ?? []).map((c) => {
            const listable = LISTABLE_CATEGORIES.includes(c.key)
            return (
              <div
                key={c.key}
                role={listable ? 'button' : undefined}
                onClick={listable ? () => setBrowse({ mode: 'category', category: c.key, label: c.label }) : undefined}
                style={{ cursor: listable ? 'pointer' : 'default' }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, fontSize: 12 }}>
                  <span style={{ color: theme.textPrimary }}>{c.label}</span>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 4, color: theme.textSecondary, fontFamily: theme.fontMono, fontSize: 11.5 }}>
                    {formatBytes(c.bytes)}{c.files > 0 ? ` · ${c.files} 个文件` : ''}
                    {listable && <ChevronRight size={12} style={{ color: theme.textMuted }} />}
                  </span>
                </div>
                <div style={{ height: 3, borderRadius: 2, background: 'rgba(255,255,255,0.06)', marginTop: 4, overflow: 'hidden' }}>
                  <div style={{ width: `${(c.bytes / maxCat) * 100}%`, height: '100%', background: ti.led, opacity: 0.7 }} />
                </div>
                {(c.note || c.path) && (
                  <div style={{ ...muted, marginTop: 3, wordBreak: 'break-all' }}>
                    {c.note}{c.path ? `${c.note ? '：' : ''}${c.path}` : ''}
                  </div>
                )}
              </div>
            )
          })}
        </div>
        <div style={{ ...muted, marginTop: 10 }}>点一类看里面的文件：多大、什么时候的、属于哪个会话 / 页面 / 视频，可以挑着删。</div>
      </div>

      {/* ── 没人用的文件 ── */}
      <div style={subTitle}>没人用的文件</div>
      <div style={{ ...well, display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ ...muted, flex: 1 }}>
          删掉的会话留下的图片和录音、没有页面用到的笔记附件、没写完的临时文件。先列出来给你看，再一起删。
        </div>
        <MagneticButton onClick={() => setBrowse({ mode: 'orphans' })}>找一找</MagneticButton>
      </div>

      {/* ── 数据文件夹 ── */}
      <div style={subTitle}>数据文件夹</div>
      {report?.fallback && (
        <div style={{ ...tiNotice(theme.warningOrange), padding: '8px 12px', marginBottom: 8, fontSize: 11.5, color: theme.warningOrange, lineHeight: 1.6 }}>
          换过去的文件夹「{report.fallback.wanted}」现在打不开（{report.fallback.reason}），这次用的是默认位置。
          把那块盘接上、重启应用就会回到那里；这期间记下的东西留在默认位置。
        </div>
      )}
      <div style={well}>
        <div style={{ fontSize: 11.5, color: theme.textPrimary, fontFamily: theme.fontMono, wordBreak: 'break-all' }}>
          {report?.dataDir ?? '…'}
        </div>
        <div style={{ ...muted, marginTop: 4 }}>
          {report && (report.moved ? `换过位置。默认位置「${report.homeDir}」里留着一个记位置的小文件。` : '默认位置。')}
          库、聊天图片和录音、笔记附件、备份都在这里{report ? `，共 ${formatBytes(report.dataDirBytes)}` : ''}。
        </div>
        {moving ? (
          <div style={{ marginTop: 10 }}>
            <div style={{ fontSize: 12, color: theme.textSecondary, marginBottom: 6 }}>
              {progress ? PHASE_TEXT[progress.phase] : '准备中'}
              {progress?.phase === 'copy' && progress.totalFiles > 0
                ? `：${progress.doneFiles} / ${progress.totalFiles} 个文件，${formatBytes(progress.doneBytes)} / ${formatBytes(progress.totalBytes)}`
                : '…'}
            </div>
            <div style={{ height: 4, borderRadius: 2, background: 'rgba(255,255,255,0.08)', overflow: 'hidden' }}>
              <div style={{
                height: '100%', background: ti.led,
                width: progress?.phase === 'copy' && progress.totalBytes > 0
                  ? `${Math.round((progress.doneBytes / progress.totalBytes) * 100)}%`
                  : progress && progress.phase !== 'copy' ? '100%' : '0%',
                transition: 'width 0.2s ease',
              }} />
            </div>
            {(!progress || progress.phase === 'copy') && (
              <div style={{ marginTop: 8 }}>
                <MagneticButton onClick={() => { void cancelDataDirMove() }}>取消</MagneticButton>
              </div>
            )}
          </div>
        ) : (
          <div style={{ marginTop: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
            <MagneticButton onClick={() => { void pickNewFolder() }} disabled={!report}>
              <FolderOpen size={12} style={{ verticalAlign: '-2px', marginRight: 5 }} />
              换个位置
            </MagneticButton>
          </div>
        )}
      </div>
      {report?.previous && !moving && (
        <div style={{ ...well, marginTop: 8 }}>
          <div style={{ fontSize: 12, color: theme.textSecondary, lineHeight: 1.6 }}>
            换位置前的旧文件夹{report.previous.exists ? `还留着（${formatBytes(report.previous.bytes)}）` : '已经不在了'}：
          </div>
          <div style={{ fontSize: 11.5, color: theme.textPrimary, fontFamily: theme.fontMono, wordBreak: 'break-all', margin: '4px 0 8px' }}>
            {report.previous.path}
          </div>
          <div style={{ ...muted, marginBottom: 8 }}>确认新位置一切正常（聊天、昼夜表、笔记都在）以后再删。</div>
          <MagneticButton color={theme.dangerRed} onClick={() => { void deletePrevious() }}>删掉旧文件夹</MagneticButton>
        </div>
      )}

      {/* ── 按会话清理 ── */}
      <div style={subTitle}>聊天图片和录音</div>
      <div style={{ ...muted, marginBottom: 8 }}>
        按会话清理，只删这台电脑上的文件，消息和文字都留着；手机上的不受影响。清掉的不会再被同步拉回来，想要回来时点「取回」，或点聊天里图片的占位。
      </div>
      {media && media.sessions.length === 0 && media.orphans.imageCount + media.orphans.audioCount === 0 && (
        <div style={{ ...muted, textAlign: 'center', padding: '12px 0' }}>聊天里还没有图片和录音</div>
      )}
      <div style={{ display: 'grid', gap: 6 }}>
        {media?.sessions.map((row) => (
          <SessionRow
            key={row.sessionId}
            title={row.title}
            sub={[dayOf(row.updatedAt), describeUsage(row), row.cleared > 0 ? `已清理 ${row.cleared} 个` : ''].filter(Boolean).join(' · ')}
            bytes={row.imageBytes + row.audioBytes}
            note={rowNote[row.sessionId]}
            busy={busySession === row.sessionId}
            onClean={row.imageBytes + row.audioBytes > 0 ? () => { void cleanSession(row) } : undefined}
            onRestore={row.cleared > 0 ? () => { void restoreSession(row) } : undefined}
          />
        ))}
        {media && media.orphans.imageCount + media.orphans.audioCount > 0 && (
          <SessionRow
            title="已删除的会话留下的"
            sub={describeUsage(media.orphans)}
            bytes={media.orphans.imageBytes + media.orphans.audioBytes}
            note={rowNote['']}
            busy={busySession === ''}
            onClean={() => { void cleanSession(null) }}
          />
        )}
      </div>
    </div>
  )
}

function SessionRow({ title, sub, bytes, note, busy, onClean, onRestore }: {
  title: string
  sub: string
  bytes: number
  note?: string
  busy: boolean
  onClean?: () => void
  onRestore?: () => void
}) {
  return (
    <div style={{ ...well, display: 'flex', alignItems: 'center', gap: 10, padding: '8px 12px' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 12.5, color: theme.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</div>
        <div style={{ ...muted, marginTop: 2 }}>{note ?? sub}</div>
      </div>
      <span style={{ fontSize: 12, color: theme.textSecondary, fontFamily: theme.fontMono, flexShrink: 0 }}>
        {bytes > 0 ? formatBytes(bytes) : ''}
      </span>
      {onRestore && <MagneticButton disabled={busy} onClick={onRestore}>取回</MagneticButton>}
      {onClean && <MagneticButton color={theme.dangerRed} disabled={busy} onClick={onClean}>清理</MagneticButton>}
    </div>
  )
}
