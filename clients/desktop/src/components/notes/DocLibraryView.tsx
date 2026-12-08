// ══════════════════════════════════════════════
// 本地笔记：硬盘上一个文件夹里的 .md 文件，每个文件是一页（像 Obsidian 的仓库目录）
//   文件夹在这一页的标题旁边设；应用自己扫这个文件夹（后端 src-tauri/src/notes_vault.rs），
//   打开这一页、窗口回到前台、点刷新时各扫一次，文件在外面被改了这边就跟上（原来标的锚点按文字带过去）。
//   「改于」是文件真实的修改时间。按文件所在的子文件夹分组。
//   现在是只读的一半：在应用里改这些页面还不会写回文件（设计见 docs/洪流域梳理/13）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { open as pickFolder } from '@tauri-apps/plugin-dialog'
import { FolderOpen, Search } from 'lucide-react'
import { fetchVault, fetchVaultFiles, scanVault, setVaultRoot, type VaultFile, type VaultScanReport } from '../../lib/notes-api'
import { formatNoteTime } from './note-model'
import { announceIndexChanged, openNotePage } from './notes-store'

/** 这一库的语境页的 source_kind */
export const AI_DOC_SOURCE_KIND = 'ai-doc'
/** 两次自动扫描至少隔这么久（窗口来回切的时候不要每次都扫） */
const RESCAN_GAP_MS = 4000

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** 协议志梳理/05-xxx.md → 协议志梳理；99废弃文档/AI草案/x.md → 99废弃文档 / AI草案；x.md → 空 */
function folderOf(relPath: string): string {
  return relPath.split('/').slice(0, -1).join(' / ')
}

/** 扫完说一句：有变化才说，丢了标记一定说 */
function scanNote(r: VaultScanReport): string | null {
  const parts: string[] = []
  if (r.created > 0) parts.push(`新读进 ${r.created} 篇`)
  if (r.updated > 0) parts.push(`${r.updated} 篇跟上了文件的改动`)
  if (r.missing.length > 0) parts.push(`${r.missing.length} 篇的文件不在了`)
  const lost = r.marksLost.reduce((n, m) => n + m.count, 0)
  if (lost > 0) parts.push(`有 ${lost} 处标记因为那一段的字改了而没带过来`)
  if (r.errors.length > 0) parts.push(`${r.errors.length} 个文件没读成`)
  return parts.length > 0 ? parts.join('，') : null
}

export default function DocLibraryView() {
  const [root, setRoot] = useState<string | null>(null)
  const [files, setFiles] = useState<readonly VaultFile[]>([])
  const [loading, setLoading] = useState(true)
  const [scanning, setScanning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const lastScan = useRef(0)

  /** 扫一遍文件夹再读列表。force = 不管隔了多久都扫 */
  const refresh = useCallback(async (force = false) => {
    try {
      const vault = await fetchVault()
      setRoot(vault.root)
      if (vault.root && (force || Date.now() - lastScan.current > RESCAN_GAP_MS)) {
        lastScan.current = Date.now()
        setScanning(true)
        const report = await scanVault()
        setNote(scanNote(report))
        // 有页面的正文换过了：用到引用、提到的地方跟着重读
        if (report.created + report.updated > 0) announceIndexChanged()
      }
      setFiles(await fetchVaultFiles())
      setError(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setScanning(false)
      setLoading(false)
    }
  }, [])

  useEffect(() => { void refresh(true) }, [refresh])

  // 文件是在外面（别的编辑器、AI）改的，应用自己不知道：窗口回到前台时再扫一次
  useEffect(() => {
    const onFocus = () => { void refresh() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const chooseFolder = async () => {
    try {
      const picked = await pickFolder({ directory: true, multiple: false, title: '选本地笔记的文件夹', defaultPath: root ?? undefined })
      if (typeof picked !== 'string' || !picked) return
      await setVaultRoot(picked)
      await refresh(true)
    } catch (e) {
      setError(`没设成：${errorText(e)}`)
    }
  }

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    const hit = files.filter((f) => !q || f.title.toLowerCase().includes(q) || f.relPath.toLowerCase().includes(q))
    const byFolder = new Map<string, VaultFile[]>()
    for (const f of hit) {
      const folder = folderOf(f.relPath)
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), f])
    }
    return [...byFolder.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh'))
  }, [files, query])

  const withThoughts = files.filter((f) => f.thoughts > 0).length

  return (
    <div className="nt-library">
      <header className="nt-library-head">
        <span className="nt-kind-note">
          {files.length} 篇{withThoughts > 0 ? ` · ${withThoughts} 篇留过批注` : ''}{scanning ? ' · 正在看文件夹…' : ''}
        </span>
        <button type="button" className="nt-vault-root" onClick={() => { void chooseFolder() }}
          data-tip={root ? '换一个文件夹' : '选一个放 .md 文件的文件夹'}>
          <FolderOpen size={13} />
          <span className="nt-vault-path">{root ?? '还没选文件夹'}</span>
        </button>
        <span style={{ flex: 1 }} />
        <label className="nt-library-search">
          <Search size={13} />
          <input
            className="nt-inline-input"
            value={query}
            placeholder="按标题找"
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
      </header>
      {error && <div className="nt-float-error">{error}</div>}
      {note && !error && <div className="nt-vault-note">{note}</div>}
      <div className="nt-library-scroll">
        <table className="nt-table">
          <thead>
            <tr>
              <th>标题</th>
              <th style={{ width: 132 }}>改于</th>
              <th style={{ width: 70 }}>批注</th>
            </tr>
          </thead>
          {groups.map(([folder, list]) => (
            <tbody key={folder}>
              <tr className="nt-table-group">
                <td colSpan={3}>{folder || '顶层'} · {list.length} 篇</td>
              </tr>
              {list.map((f) => (
                <tr key={f.pageId} data-busy={f.missing ? '1' : undefined} onClick={() => openNotePage(f.pageId)}>
                  <td className="nt-table-title">{f.title || f.relPath}{f.missing ? '（文件不在了）' : ''}</td>
                  <td>{f.mtime ? formatNoteTime(f.mtime) : ''}</td>
                  <td>{f.thoughts > 0 ? f.thoughts : ''}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
        {!loading && !root && (
          <div className="nt-thoughts-empty">还没选文件夹。点上面的文件夹，选一个放 .md 文件的地方，里面每个文件就是一页。</div>
        )}
        {!loading && root && files.length === 0 && (
          <div className="nt-thoughts-empty">这个文件夹里还没有 .md 文件。</div>
        )}
        {!loading && files.length > 0 && groups.length === 0 && (
          <div className="nt-thoughts-empty">没有对得上的文档。</div>
        )}
      </div>
    </div>
  )
}
