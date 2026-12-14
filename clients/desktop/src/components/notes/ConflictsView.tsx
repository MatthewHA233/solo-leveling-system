// 「同步冲突」那一页（左栏置顶的特殊页面；主人 2026-12-14：「要有详细的同步冲突管理」，不要横幅、不弹窗）。
//   记录的格式、三种记录、处理规则见 notes-conflicts.ts 文件头。这里只管列出来、看两边、点处理。
//   · 上面一节「笔记」：合并撞上了的（merge）和手机上没推上去的（dropped），新的在前
//   · 下面一节「昼夜表和协议志」：按行同步盖掉了本机还没推过去的改动（overwrite）
//   · 处理过的收在「已处理」里，留 CONFLICT_KEEP_DAYS 天
//   手机里的笔记网页也是这一页：请求发到手机自己的笔记库（notes-server.ts 应答同样的接口），记录跟着笔记同步两边对齐。

import { useCallback, useEffect, useState } from 'react'
import { listen } from '@tauri-apps/api/event'
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react'
import {
  createNotePage, fetchNotePage, fetchSyncConflicts, reapplySyncConflict, saveSyncConflicts, updateNotePage,
  type NotePage, type NotePagePatch,
} from '../../lib/notes-api'
import {
  asRecord, blocksText, CONFLICT_KEEP_DAYS, markResolved, resolveBoth, resolveKeep, resolveSwap,
  type ConflictRecord, type ConflictResolution, type ConflictSpot,
} from './notes-conflicts'
import { newId, type MetaField } from './notes-merge'
import { announceConflictsChanged, NOTES_CONFLICTS_CHANGED_EVENT, openNotePage } from './notes-store'
import { localStamp, mergeIntoLatest, reportConflict, rewritePage } from './page-sync'

export const CONFLICTS_VIEW = '@sync-conflicts'

const RESOLUTION_TEXT: Readonly<Record<ConflictResolution, string>> = {
  kept: '保留了现在这版',
  swapped: '换成了另一版',
  both: '两版都留了',
  repushed: '重新推了',
  restored: '恢复成了一页',
  discarded: '丢弃了',
  reapplied: '恢复成了被盖掉的那一版',
  dismissed: '不用了',
}

const FIELD_TEXT: Readonly<Record<string, string>> = {
  title: '标题', icon: '图标', cover: '封面', favorite: '收藏', fullWidth: '全宽',
  contextPageId: '关联的语境页', authoredAt: '自己写的文章', summary: '梗概', aliases: '别的说法',
}

async function loadRecords(): Promise<ConflictRecord[]> {
  const raw = await fetchSyncConflicts()
  return raw.map(asRecord).filter((r): r is ConflictRecord => r != null)
}

async function saveRecord(rec: ConflictRecord): Promise<void> {
  await saveSyncConflicts([rec])
  announceConflictsChanged()
}

/** 记录变了就重读：本机记的（NOTES_CONFLICTS_CHANGED_EVENT）、后端记的（notes:conflicts-changed）、同步进来的（sync:imported） */
function useConflictRecords(): { records: ConflictRecord[] | null; error: string | null; reload: () => void } {
  const [records, setRecords] = useState<ConflictRecord[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(() => {
    loadRecords()
      .then((list) => { setRecords(list); setError(null) })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
  }, [])
  useEffect(() => {
    reload()
    window.addEventListener(NOTES_CONFLICTS_CHANGED_EVENT, reload)
    const offs = ['notes:conflicts-changed', 'sync:imported'].map((name) => listen(name, () => reload()))
    return () => {
      window.removeEventListener(NOTES_CONFLICTS_CHANGED_EVENT, reload)
      offs.forEach((off) => { void off.then((f) => f()) })
    }
  }, [reload])
  return { records, error, reload }
}

/** 左栏那一格旁边的数字：还没处理的有几条（0 = 不显示） */
export function useUnresolvedConflictCount(): number {
  const { records } = useConflictRecords()
  return records?.filter((r) => r.resolution == null).length ?? 0
}

// ── 处理 ──

/** 字段换回去时 PATCH 用的写法（authoredAt 在接口上是 authored 开关） */
function metaPatch(meta: { [K in MetaField]?: unknown }): NotePagePatch {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'authoredAt') out.authored = v != null && v !== ''
    else out[k] = v ?? (k === 'aliases' ? [] : k === 'favorite' || k === 'fullWidth' ? false : '')
  }
  return out as NotePagePatch
}

/** 那一页还在不在（彻底删了的拿不到） */
async function pageOrNull(id: string | null): Promise<NotePage | null> {
  if (!id) return null
  try {
    return await fetchNotePage(id)
  } catch {
    return null
  }
}

/** 恢复成一页：块 id 全换新的（原来那一页可能还在，同一个 id 不能指两处） */
function freshIds(blocks: readonly unknown[]): unknown[] {
  return blocks.map((b) => {
    if (typeof b !== 'object' || b === null) return b
    const o = b as Record<string, unknown>
    return { ...o, id: newId(), children: Array.isArray(o.children) ? freshIds(o.children) : [] }
  })
}

async function resolveMerge(rec: ConflictRecord, how: 'kept' | 'swapped' | 'both'): Promise<void> {
  const page = await pageOrNull(rec.pageId)
  if (!page) {
    if (how !== 'kept') throw new Error('这一页已经不在了，只能保留现在这样')
  } else {
    await rewritePage(page.id, (p) => {
      if (how === 'kept') return { content: resolveKeep(p.content, rec), result: null }
      if (how === 'both') return { content: resolveBoth(p.content, rec), result: null }
      const r = resolveSwap(p.content, rec)
      return { content: r.content, extra: metaPatch(r.meta), result: null }
    })
  }
  await saveRecord(markResolved(rec, how, localStamp()))
}

async function resolveDropped(rec: ConflictRecord, how: 'repushed' | 'restored' | 'discarded'): Promise<string | null> {
  const lost = rec.lost
  let opened: string | null = null
  if (how === 'repushed') {
    if (!lost) throw new Error('这条记录里没有丢掉的那一版')
    const page = await pageOrNull(rec.pageId)
    if (!page) throw new Error('这一页已经不在了，可以恢复成一页')
    // 照丢掉那一版改之前的基线合到现在这一页上（没有基线就按两边的时刻一块块比，输的放页尾）
    await rewritePage(page.id, (p) => {
      const m = mergeIntoLatest({
        base: { content: lost.base ?? [], updatedAt: null },
        mine: lost.content,
        theirs: { content: p.content, updatedAt: p.updatedAt, title: p.title, blockTimes: p.blockTimes },
        localAt: rec.createdAt,
        pageId: p.id,
      })
      reportConflict(m.record)
      return { content: m.content, result: null }
    })
    opened = page.id
  } else if (how === 'restored') {
    if (!lost) throw new Error('这条记录里没有丢掉的那一版')
    const meta = await createNotePage(null, { title: `${lost.title || '没推上去的改动'}（恢复）` })
    await updateNotePage(meta.id, { content: freshIds(lost.content) })
    opened = meta.id
  }
  await saveRecord(markResolved(rec, how, localStamp()))
  return opened
}

async function resolveOverwrite(rec: ConflictRecord, how: 'reapplied' | 'dismissed'): Promise<void> {
  if (how === 'reapplied') {
    await reapplySyncConflict(rec.id)
    announceConflictsChanged()
    return
  }
  await saveRecord(markResolved(rec, how, localStamp()))
}

// ── 画 ──

function spotTitle(s: ConflictSpot, i: number): string {
  if (s.field) return `第 ${i + 1} 处 · ${FIELD_TEXT[s.field] ?? s.field}两边都改了`
  if (s.reason === 'deleted') return `第 ${i + 1} 处 · 一边删了这一块，一边改了`
  return `第 ${i + 1} 处 · 同一块两边都改了`
}

function Side({ name, text, won }: { name: string; text: string | null; won: boolean }) {
  return (
    <div className="nt-cf-side" data-won={won ? '1' : undefined}>
      <div className="nt-cf-side-head">
        <span>{name}</span>
        {won && <span className="nt-cf-badge">用了这一版</span>}
      </div>
      <div className="nt-cf-side-text">{text == null ? <span className="nt-cf-none">（删掉了）</span> : text || <span className="nt-cf-none">（空的）</span>}</div>
    </div>
  )
}

function Lines({ lines }: { lines: readonly string[] }) {
  return <pre className="nt-cf-lines">{lines.length > 0 ? lines.join('\n') : '（空的）'}</pre>
}

function RecordDetail({ rec }: { rec: ConflictRecord }) {
  if (rec.kind === 'merge') {
    return (
      <div className="nt-cf-detail">
        {rec.spots.map((s, i) => (
          <div key={`${s.blockId ?? s.field}-${i}`} className="nt-cf-spot">
            <div className="nt-cf-spot-head">
              <span>{spotTitle(s, i)}</span>
              {s.blockId && rec.pageId && rec.resolution == null && (
                <button type="button" className="nt-cf-link" onClick={() => openNotePage(rec.pageId as string, s.blockId as string)}>
                  在页面里看<ArrowUpRight size={11} />
                </button>
              )}
            </div>
            <div className="nt-cf-pair">
              <Side name={rec.sides.local} text={s.localText} won={s.winner === 'local'} />
              <Side name={rec.sides.remote} text={s.remoteText} won={s.winner === 'remote'} />
            </div>
            <div className="nt-cf-why">{s.why}</div>
          </div>
        ))}
        {rec.tailIds.length > 0 && rec.resolution == null && (
          <div className="nt-cf-note">输掉的那一版现在放在这一页最后「另一边的版本」那里。</div>
        )}
      </div>
    )
  }
  if (rec.kind === 'dropped') {
    return (
      <div className="nt-cf-detail">
        <div className="nt-cf-note">{rec.lost?.what ?? rec.summary}</div>
        <div className="nt-cf-side-head"><span>{rec.sides.local}没推上去的那一版{rec.lost?.title ? ` ·「${rec.lost.title}」` : ''}</span></div>
        <Lines lines={blocksText(rec.lost?.content ?? [])} />
      </div>
    )
  }
  return (
    <div className="nt-cf-detail">
      {(rec.rows ?? []).map((row, i) => (
        <div key={`${row.table}-${row.key}-${i}`} className="nt-cf-spot">
          <div className="nt-cf-spot-head"><span>{row.label}</span></div>
          <div className="nt-cf-pair">
            <Side name={`${rec.sides.local}（被盖掉的）`} text={row.beforeText} won={false} />
            <Side name={`${rec.sides.remote}（现在用的）`} text={row.afterText} won />
          </div>
        </div>
      ))}
    </div>
  )
}

type Action = { readonly label: string; readonly run: () => Promise<string | null | void>; readonly primary?: boolean }

function actionsOf(rec: ConflictRecord): Action[] {
  if (rec.kind === 'merge') {
    return [
      { label: '保留现在这版', run: () => resolveMerge(rec, 'kept'), primary: true },
      { label: '换成另一版', run: () => resolveMerge(rec, 'swapped') },
      { label: '两版都留', run: () => resolveMerge(rec, 'both') },
    ]
  }
  if (rec.kind === 'dropped') {
    return [
      ...(rec.pageId ? [{ label: '重新推', run: () => resolveDropped(rec, 'repushed'), primary: true }] : []),
      { label: '恢复成一页', run: () => resolveDropped(rec, 'restored') },
      { label: '丢弃', run: () => resolveDropped(rec, 'discarded') },
    ]
  }
  return [
    { label: '恢复成我这版', run: () => resolveOverwrite(rec, 'reapplied'), primary: true },
    { label: '不用了', run: () => resolveOverwrite(rec, 'dismissed') },
  ]
}

function RecordItem({ rec, onChanged }: { rec: ConflictRecord; onChanged: () => void }) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const run = (a: Action) => {
    if (busy) return
    setBusy(true)
    setError(null)
    a.run()
      .then((opened) => {
        onChanged()
        if (typeof opened === 'string') openNotePage(opened)
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false))
  }
  const title = rec.kind === 'overwrite' ? '同步时被盖掉的改动' : rec.pageTitle || '无标题'
  return (
    <div className="nt-cf-item" data-open={open ? '1' : undefined}>
      <button type="button" className="nt-cf-row" onClick={() => setOpen((v) => !v)}>
        <span className="nt-cf-caret">{open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
        <span className="nt-cf-main">
          <span className="nt-cf-title">{title}</span>
          <span className="nt-cf-summary">{rec.summary}</span>
        </span>
        <span className="nt-cf-time">
          {rec.resolution ? `${RESOLUTION_TEXT[rec.resolution] ?? '处理过了'} · ${rec.resolvedAt ?? ''}` : rec.createdAt}
        </span>
      </button>
      {open && (
        <>
          <RecordDetail rec={rec} />
          {rec.resolution == null && (
            <div className="nt-cf-actions">
              {actionsOf(rec).map((a) => (
                <button key={a.label} type="button" className={`ti-key nt-mini-key${a.primary ? ' ti-key-primary' : ''}`}
                  disabled={busy} onClick={() => run(a)}>
                  {a.label}
                </button>
              ))}
              {rec.pageId && rec.kind !== 'overwrite' && (
                <button type="button" className="nt-cf-link" onClick={() => openNotePage(rec.pageId as string)}>
                  打开这一页<ArrowUpRight size={11} />
                </button>
              )}
            </div>
          )}
          {error && <div className="nt-cf-error">{error}</div>}
        </>
      )}
    </div>
  )
}

export default function ConflictsView() {
  const { records, error, reload } = useConflictRecords()
  const [showDone, setShowDone] = useState(false)
  const open = (records ?? []).filter((r) => r.resolution == null)
  const notes = open.filter((r) => r.kind !== 'overwrite')
  const rows = open.filter((r) => r.kind === 'overwrite')
  const done = (records ?? []).filter((r) => r.resolution != null)
    .sort((a, b) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''))
  return (
    <div className="nt-cf">
      <div className="nt-cf-body">
        {error && <div className="nt-cf-error">读不到同步冲突的记录：{error}</div>}
        {records == null && !error && <div className="nt-thoughts-empty">正在读…</div>}
        {records != null && open.length === 0 && (
          <div className="nt-thoughts-empty">没有要处理的同步冲突。两边同时改了同一处、或者有改动没同步上时，会记在这里。</div>
        )}
        {notes.length > 0 && (
          <section className="nt-cf-section">
            <div className="nt-cf-section-head">笔记<span>{notes.length}</span></div>
            {notes.map((r) => <RecordItem key={r.id} rec={r} onChanged={reload} />)}
          </section>
        )}
        {rows.length > 0 && (
          <section className="nt-cf-section">
            <div className="nt-cf-section-head">昼夜表和协议志<span>{rows.length}</span></div>
            {rows.map((r) => <RecordItem key={r.id} rec={r} onChanged={reload} />)}
          </section>
        )}
        {done.length > 0 && (
          <section className="nt-cf-section">
            <button type="button" className="nt-cf-section-head nt-cf-done-head" onClick={() => setShowDone((v) => !v)}>
              {showDone ? <ChevronDown size={13} /> : <ChevronRight size={13} />}已处理<span>{done.length}</span>
              <em>留 {CONFLICT_KEEP_DAYS} 天</em>
            </button>
            {showDone && done.map((r) => <RecordItem key={r.id} rec={r} onChanged={reload} />)}
          </section>
        )}
      </div>
    </div>
  )
}
