// ══════════════════════════════════════════════
// 语境库·AI 生成笔记：和 AI 一问一答攒下来的文档，每篇是一页语境
//   来源是仓库 docs/ 下的梳理文档（source_kind = ai-doc，source_id = 文档在仓库里的路径），
//   由 scripts/import_ai_docs.py 灌进来；这里只列、只开，不生成。
//   按文档所在的文件夹分组（一个文件夹 = 一轮梳理）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Search } from 'lucide-react'
import { fetchContextPages, type ContextPage } from '../../lib/notes-api'
import { formatNoteTime } from './note-model'
import { NOTES_INDEX_CHANGED_EVENT, openNotePage } from './notes-store'

/** 这一库的语境页的 source_kind */
export const AI_DOC_SOURCE_KIND = 'ai-doc'

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** docs/协议志梳理/05-xxx.md → 协议志梳理；docs/99废弃文档/AI草案/x.md → 99废弃文档 / AI草案；docs/x.md → 空 */
function folderOf(sourceId: string): string {
  const parts = sourceId.split('/').slice(0, -1)
  return (parts[0] === 'docs' ? parts.slice(1) : parts).join(' / ')
}

export default function DocLibraryView() {
  const [pages, setPages] = useState<readonly ContextPage[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [query, setQuery] = useState('')

  const reload = useCallback(async () => {
    try {
      const all = await fetchContextPages()
      setPages(all.filter((p) => p.sourceKind === AI_DOC_SOURCE_KIND))
      setError(null)
    } catch (e) {
      setError(`读不到语境页：${errorText(e)}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    const onChanged = () => { void reload() }
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    // 文档是外面的脚本灌进来的，应用自己不知道：窗口回到前台时再读一次
    window.addEventListener('focus', onChanged)
    return () => {
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
      window.removeEventListener('focus', onChanged)
    }
  }, [reload])

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase()
    const hit = pages
      .filter((p) => !q || p.title.toLowerCase().includes(q) || p.sourceId.toLowerCase().includes(q))
      .slice()
      .sort((a, b) => a.sourceId.localeCompare(b.sourceId, 'zh'))
    const byFolder = new Map<string, ContextPage[]>()
    for (const p of hit) {
      const folder = folderOf(p.sourceId)
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), p])
    }
    return [...byFolder.entries()]
  }, [pages, query])

  const withThoughts = pages.filter((p) => p.thoughts > 0).length

  return (
    <div className="nt-library">
      <header className="nt-library-head">
        <div className="nt-thoughts-title">本地笔记</div>
        <span className="nt-kind-note">{pages.length} 篇 · {withThoughts} 篇留过批注</span>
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
              {list.map((p) => (
                <tr key={p.id} onClick={() => openNotePage(p.id)}>
                  <td className="nt-table-title">{p.title || p.sourceId}</td>
                  <td>{formatNoteTime(p.updatedAt)}</td>
                  <td>{p.thoughts > 0 ? p.thoughts : ''}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
        {!loading && pages.length === 0 && (
          <div className="nt-thoughts-empty">还没有文档。和 AI 一问一答攒下来的梳理文档会放在这里。</div>
        )}
        {!loading && pages.length > 0 && groups.length === 0 && (
          <div className="nt-thoughts-empty">没有对得上的文档。</div>
        )}
      </div>
    </div>
  )
}
