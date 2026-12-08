// ══════════════════════════════════════════════
// 协议志 · 应用：某一天各应用在前台用了多久，每个应用挂哪几个活动标签（应用分类）
//   时长来自感知层的应用轨道；分类存在本机（lib/app-tags-api.ts）。
//   Fairy 用 ClassifyApps 先分一遍的标成「待确认」，主人点 ✓ 认下，或者直接增删标签（就算主人定的）。
//   下半页按活动标签汇总：挂了几个标签的应用，时长在每个标签下都算一遍。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Check, ChevronLeft, ChevronRight, X } from 'lucide-react'
import type { ActivityPalette, ActivityTag } from '../../../types'
import {
  APP_TAGS_CHANGED_EVENT,
  durationText,
  fetchAppTags,
  fetchDayAppUsage,
  saveAppTags,
  type AppTagLink,
  type DayAppUsage,
} from '../../../lib/app-tags-api'
import '../lock/lock.css'
import './apps.css'
import AppIcon from '../../AppIcon'

/** 不到这么久的不列，免得一闪而过的窗口占满页面 */
const MIN_SECONDS = 60
const APP_ICON_SIZE = 16
const REFRESH_MS = 60_000

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

function dayTitle(d: Date): string {
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  const text = `${d.getMonth() + 1} 月 ${d.getDate()} 日 周${'日一二三四五六'[d.getDay()]}`
  if (sameDay(d, today)) return `今天 · ${text}`
  if (sameDay(d, yesterday)) return `昨天 · ${text}`
  return text
}

export default function AppUsageView({ palette }: { readonly palette: ActivityPalette }) {
  const [day, setDay] = useState(() => new Date())
  const [usage, setUsage] = useState<DayAppUsage[]>([])
  const [links, setLinks] = useState<AppTagLink[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  /** 正在给哪个应用加标签 */
  const [adding, setAdding] = useState<string | null>(null)

  const isToday = sameDay(day, new Date())

  const load = useCallback(async () => {
    try {
      const [u, l] = await Promise.all([fetchDayAppUsage(day), fetchAppTags()])
      setUsage(u)
      setLinks(l)
      setError('')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [day])

  useEffect(() => {
    setLoading(true)
    void load()
    // 今天的时长一直在涨；Fairy 改了分类也要跟着变
    const timer = setInterval(() => { void load() }, REFRESH_MS)
    const onChanged = () => { void load() }
    window.addEventListener(APP_TAGS_CHANGED_EVENT, onChanged)
    return () => {
      clearInterval(timer)
      window.removeEventListener(APP_TAGS_CHANGED_EVENT, onChanged)
    }
  }, [load])

  const tagById = useMemo(() => new Map(palette.tags.map((t) => [t.id, t])), [palette.tags])
  const colorOf = useCallback(
    (tag: ActivityTag) => palette.categories.find((c) => c.id === tag.categoryId)?.color ?? '#8A8680',
    [palette.categories],
  )
  const linkByApp = useMemo(() => new Map(links.map((l) => [l.app.toLowerCase(), l])), [links])

  const rows = useMemo(() => usage.filter((u) => u.seconds >= MIN_SECONDS), [usage])
  const total = useMemo(() => rows.reduce((n, u) => n + u.seconds, 0), [rows])
  const longest = rows[0]?.seconds ?? 0

  /** 按活动标签汇总；没分类的单独一行 */
  const byTag = useMemo(() => {
    const sums = new Map<number, number>()
    let unclassified = 0
    for (const u of rows) {
      const ids = (linkByApp.get(u.app.toLowerCase())?.tagIds ?? []).filter((id) => tagById.has(id))
      if (ids.length === 0) unclassified += u.seconds
      for (const id of ids) sums.set(id, (sums.get(id) ?? 0) + u.seconds)
    }
    const list = [...sums.entries()]
      .map(([id, seconds]) => ({ tag: tagById.get(id)!, seconds }))
      .sort((a, b) => b.seconds - a.seconds)
    return { list, unclassified }
  }, [rows, linkByApp, tagById])

  const save = async (app: string, tagIds: readonly number[]) => {
    try {
      await saveAppTags(app, tagIds, 'user')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const shiftDay = (delta: number) => {
    setAdding(null)
    setDay((d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta))
  }

  return (
    <div className="pl-root">
      <div className="pl-main">
        <div className="pa-head">
          <button type="button" className="pl-chip-btn" aria-label="前一天" onClick={() => shiftDay(-1)}><ChevronLeft size={14} /></button>
          <span className="pa-day">{dayTitle(day)}</span>
          <button type="button" className="pl-chip-btn" aria-label="后一天" disabled={isToday} onClick={() => shiftDay(1)}><ChevronRight size={14} /></button>
          {!isToday && <button type="button" className="pl-chip-btn" onClick={() => { setAdding(null); setDay(new Date()) }}>回到今天</button>}
          <span style={{ flex: 1 }} />
          <span className="pl-hint">前台合计 {durationText(total)}</span>
        </div>

        {error && (
          <div className="pl-error">
            <span style={{ flex: 1 }}>{error}</span>
            <button type="button" className="pl-chip-btn" aria-label="关闭提示" onClick={() => setError('')}><X size={12} /></button>
          </div>
        )}

        {rows.length === 0 ? (
          <div className="pa-empty">{loading ? '读取中…' : '这一天没有应用使用记录'}</div>
        ) : (
          <>
            <div className="pl-section">
              <div className="pl-section-head">
                <span className="pl-section-title">应用</span>
                <span className="pl-hint">一个应用可以挂几个活动标签；和 Fairy 聊「帮我把应用分一下类」，它会先分一遍，标成待确认</span>
              </div>
              {rows.map((u) => {
                const link = linkByApp.get(u.app.toLowerCase())
                const tags = (link?.tagIds ?? []).map((id) => tagById.get(id)).filter((t): t is ActivityTag => !!t)
                const pending = link?.source === 'ai' && tags.length > 0
                return (
                  <div key={u.app} className="pa-row" title={u.titles.map((t) => `${durationText(t.seconds)}  ${t.title}`).join('\n')}>
                    <span className="pa-app">
                      <AppIcon app={u.app} size={APP_ICON_SIZE} fallback={<span className="pa-app-noicon" />} />
                      <span className="pa-app-name">{u.app}</span>
                    </span>
                    <span className="pa-bar"><span style={{ width: `${Math.max(2, (u.seconds / longest) * 100)}%` }} /></span>
                    <span className="pa-time">{durationText(u.seconds)}</span>
                    <span className="pa-tags">
                      {tags.map((t) => (
                        <span key={t.id} className="pa-tag" data-pending={pending ? '1' : undefined}>
                          <i style={{ background: colorOf(t) }} />
                          {t.fullPath.replace(/,/g, ' / ')}
                          <button
                            type="button"
                            className="pl-chip-btn"
                            aria-label={`去掉 ${t.leafName}`}
                            onClick={() => void save(u.app, tags.filter((x) => x.id !== t.id).map((x) => x.id))}
                          >
                            <X size={11} />
                          </button>
                        </span>
                      ))}
                      {pending && (
                        <button
                          type="button"
                          className="pl-chip-btn"
                          title="Fairy 分的，点一下认下这个分法"
                          aria-label="认下这个分法"
                          onClick={() => void save(u.app, tags.map((t) => t.id))}
                        >
                          <Check size={12} />待确认
                        </button>
                      )}
                      {adding === u.app ? (
                        <select
                          className="pa-select"
                          autoFocus
                          defaultValue=""
                          onBlur={() => setAdding(null)}
                          onChange={(e) => {
                            const id = Number(e.target.value)
                            setAdding(null)
                            if (id) void save(u.app, [...tags.map((t) => t.id), id])
                          }}
                        >
                          <option value="" disabled>选一个活动标签</option>
                          {palette.tags
                            .filter((t) => !tags.some((x) => x.id === t.id))
                            .sort((a, b) => a.fullPath.localeCompare(b.fullPath, 'zh'))
                            .map((t) => <option key={t.id} value={t.id}>{t.fullPath.replace(/,/g, ' / ')}</option>)}
                        </select>
                      ) : (
                        <button type="button" className="pl-chip-btn" aria-label={`给 ${u.app} 加标签`} onClick={() => setAdding(u.app)}>＋</button>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>

            <div className="pl-rule" />
            <div className="pl-section">
              <div className="pl-section-head">
                <span className="pl-section-title">按活动</span>
                <span className="pl-hint">挂了几个标签的应用，时长在每个标签下都算一遍，所以加起来会超过合计</span>
              </div>
              {byTag.list.map(({ tag, seconds }) => (
                <div key={tag.id} className="pa-row">
                  <span className="pa-app"><i className="pa-dot" style={{ background: colorOf(tag) }} />{tag.fullPath.replace(/,/g, ' / ')}</span>
                  <span className="pa-bar"><span style={{ width: `${Math.max(2, (seconds / longest) * 100)}%`, background: colorOf(tag) }} /></span>
                  <span className="pa-time">{durationText(seconds)}</span>
                  <span className="pa-tags" />
                </div>
              ))}
              {byTag.unclassified > 0 && (
                <div className="pa-row">
                  <span className="pa-app" style={{ color: 'var(--ti-text-muted)' }}>未分类</span>
                  <span className="pa-bar"><span style={{ width: `${Math.max(2, (byTag.unclassified / longest) * 100)}%`, opacity: 0.4 }} /></span>
                  <span className="pa-time">{durationText(byTag.unclassified)}</span>
                  <span className="pa-tags" />
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  )
}
