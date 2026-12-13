// 锚点页最下面的「提到」：全部页面里按字找到的、出现过这个词的地方，按来源页面分组。
//   和上面的「引用」不一样：引用是亲手标过的，这里不用标，建好锚点就自己连上。
//   一个词常有别的说法（监督规则 / 监控规则），在这里添上，找的时候一起找。
//   已经标成这个锚点的不在这里（它在「引用」里）。不相干的可以屏蔽：一处，或者一整页，屏蔽了就不再列；底下能全部恢复。
//   点一处 = 就地展开：先看它前后说了什么，再把它引到这个锚点的某一句上（MentionCite.tsx）。

import { useEffect, useMemo, useState } from 'react'
import { EyeOff, FileText, Plus, X } from 'lucide-react'
import PageIcon from './PageIcon'
import { clearMentionMutes, fetchAnchorMentions, muteMention, updateNotePage, type Mention, type MentionList } from '../../lib/notes-api'
import AnchorWordText from './AnchorWordText'
import MentionCite from './MentionCite'
import { formatNoteTime, pageTitle } from './note-model'
import { confirmUnlink, NOTES_INDEX_CHANGED_EVENT, openNotePage } from './notes-store'

const RELOAD_DELAY_MS = 400
/** 一个页面先露几处，其余的点开再看 */
const GROUP_PREVIEW = 3
const ALIAS_MAX_CHARS = 40

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

const KIND_LABEL: Readonly<Record<string, string>> = { context: '语境', thought: '想法卡片', anchor: '锚点', page: '页面' }

interface Group {
  readonly pageId: string
  readonly title: string
  readonly icon: string | null
  readonly kind: string
  readonly updatedAt: string
  readonly items: readonly Mention[]
}

export default function AnchorMentions({ anchorId, title, aliases: initialAliases, readOnly, refreshKey }: {
  readonly anchorId: string
  readonly title: string
  readonly aliases: readonly string[]
  readonly readOnly: boolean
  /** 这一页改了名字 / 存了一次就变 */
  readonly refreshKey: number
}) {
  const [aliases, setAliases] = useState<readonly string[]>(initialAliases)
  const [list, setList] = useState<MentionList | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState<string | null>(null)
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set())
  const [tick, setTick] = useState(0)
  // 正在旁观哪一处（页面 id + 块 id）
  const [watching, setWatching] = useState<string | null>(null)

  useEffect(() => { setAliases(initialAliases) }, [anchorId, initialAliases])

  useEffect(() => {
    let timer: number | null = null
    const onChanged = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => setTick((t) => t + 1), RELOAD_DELAY_MS)
    }
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    return () => {
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    }
  }, [])

  useEffect(() => {
    let alive = true
    fetchAnchorMentions(anchorId)
      .then((l) => { if (alive) { setList(l); setError(null) } })
      .catch((e: unknown) => { if (alive) setError(errorText(e)) })
    return () => { alive = false }
  }, [anchorId, refreshKey, tick, title])

  const saveAliases = async (next: readonly string[]) => {
    const before = aliases
    setAliases(next)
    try {
      await updateNotePage(anchorId, { aliases: next })
      setTick((t) => t + 1)
    } catch (e) {
      setAliases(before)
      setError(`别的说法没存上：${errorText(e)}`)
    }
  }

  // 屏蔽：先从眼前拿掉，再告诉后端；没存上就重读一遍
  const mute = (pageId: string, blockId: string) => {
    setList((cur) => (cur ? {
      ...cur,
      total: Math.max(0, cur.total - cur.items.filter((m) => m.pageId === pageId && (!blockId || m.blockId === blockId)).length),
      muted: cur.muted + 1,
      items: cur.items.filter((m) => !(m.pageId === pageId && (!blockId || m.blockId === blockId))),
    } : cur))
    muteMention(anchorId, pageId, blockId)
      .catch((e: unknown) => { setError(`没屏蔽上：${errorText(e)}`); setTick((t) => t + 1) })
  }
  const unmuteAll = () => {
    clearMentionMutes(anchorId)
      .then(() => setTick((t) => t + 1))
      .catch((e: unknown) => setError(`没恢复成：${errorText(e)}`))
  }

  const commitDraft = () => {
    const word = (draft ?? '').trim().slice(0, ALIAS_MAX_CHARS)
    setDraft(null)
    if (!word || word === title.trim() || aliases.some((a) => a.toLowerCase() === word.toLowerCase())) return
    void saveAliases([...aliases, word])
  }

  const groups = useMemo<Group[]>(() => {
    const out: Group[] = []
    const at = new Map<string, number>()
    for (const m of list?.items ?? []) {
      const i = at.get(m.pageId)
      if (i === undefined) {
        at.set(m.pageId, out.length)
        out.push({ pageId: m.pageId, title: m.pageTitle, icon: m.pageIcon, kind: m.pageKind, updatedAt: m.updatedAt, items: [m] })
      } else {
        out[i] = { ...out[i], items: [...out[i].items, m] }
      }
    }
    return out
  }, [list])

  const shown = list?.items.length ?? 0
  const tooShort = list != null && list.words.length === 0

  return (
    <section className="nt-backlinks nt-mentions">
      <div className="nt-section nt-backlinks-head">
        <span className="nt-section-label">提到</span>
        {list && list.total > 0 && <span className="nt-count">{list.total}</span>}
        <span className="pt-section-rule" />
      </div>
      <div className="nt-alias-row">
        <span className="nt-kin-label nt-alias-label">也叫</span>
        {aliases.map((a) => (
          <span key={a} className="nt-alias-chip">
            {a}
            {!readOnly && (
              <button type="button" className="nt-alias-x" aria-label={`去掉「${a}」`} onClick={() => {
                void confirmUnlink({ title: '去掉这个说法', question: `「${a}」不再算「${title}」的另一种说法，找「提到」时不再带上它。`, confirmLabel: '去掉' })
                  .then((ok) => { if (ok) void saveAliases(aliases.filter((x) => x !== a)) })
              }}>
                <X size={11} />
              </button>
            )}
          </span>
        ))}
        {!readOnly && (draft == null ? (
          <button type="button" className="nt-alias-add" onClick={() => setDraft('')} data-tip="这个词别的说法：找的时候一起找">
            <Plus size={12} />{aliases.length === 0 ? '别的说法' : ''}
          </button>
        ) : (
          <input
            className="nt-alias-input"
            autoFocus
            value={draft}
            maxLength={ALIAS_MAX_CHARS}
            spellCheck={false}
            placeholder="别的说法，回车记下"
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commitDraft}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); commitDraft() }
              if (e.key === 'Escape') { e.preventDefault(); setDraft(null) }
            }}
          />
        ))}
        {aliases.length === 0 && readOnly && <span className="nt-kin-none">没有别的说法</span>}
      </div>
      {error && <div className="nt-float-error">{error}</div>}
      {tooShort && <div className="nt-backlinks-empty">这个词只有一个字，按字找会把所有页面都捞出来，所以没找。给它添一个长一点的说法就能找了。</div>}
      {list && !tooShort && list.total === 0 && (
        <div className="nt-backlinks-empty">全部页面里还没有哪里出现过「{list.words.join('」「')}」。</div>
      )}
      {list && list.total > shown && (
        <div className="nt-backlinks-empty">一共 {list.total} 处，这里列了最近改过的页面里的 {shown} 处。</div>
      )}
      {groups.map((g) => {
        const all = open.has(g.pageId)
        const items = all ? g.items : g.items.slice(0, GROUP_PREVIEW)
        return (
          <div key={g.pageId} className="nt-bl-group">
            <button type="button" className="nt-bl-page" onClick={() => openNotePage(g.pageId)}>
              <span className="nt-crumb-icon"><PageIcon icon={g.icon} fallback={<FileText size={12} />} /></span>
              <span className="nt-bl-page-title">{pageTitle({ title: g.title })}</span>
              <span className="nt-count">{g.items.length}</span>
              <span className="nt-mention-kind">{KIND_LABEL[g.kind] ?? ''} · {formatNoteTime(g.updatedAt)}</span>
            </button>
            {!readOnly && (
              <button type="button" className="nt-mute-key nt-mute-page" aria-label="这一页都不用列" data-tip="屏蔽这一整页：它里面提到的都不相干"
                onClick={() => mute(g.pageId, '')}>
                <EyeOff size={12} />
              </button>
            )}
            {items.map((m) => {
              const key = `${m.pageId}:${m.blockId}`
              if (watching === key) {
                return (
                  <div key={m.blockId} className="nt-bl-item mc-open">
                    <button type="button" className="nt-ghost-key mc-close" onClick={() => setWatching(null)}>收起</button>
                    <MentionCite anchorId={anchorId} title={title} mention={m} readOnly={readOnly}
                      onCited={() => { setWatching(null); setTick((t) => t + 1) }} />
                  </div>
                )
              }
              return (
                <div key={m.blockId} className="nt-mention-row">
                  <button type="button" className="nt-bl-item" onClick={() => setWatching(key)}>
                    <span className="nt-bl-text"><AnchorWordText text={m.blockText} word={m.word || title} /></span>
                  </button>
                  {!readOnly && (
                    <button type="button" className="nt-mute-key" aria-label="这一处不用列" data-tip="屏蔽这一处：和这个锚点不相干"
                      onClick={() => mute(m.pageId, m.blockId)}>
                      <EyeOff size={12} />
                    </button>
                  )}
                </div>
              )
            })}
            {g.items.length > GROUP_PREVIEW && (
              <button
                type="button"
                className="nt-ghost-key nt-mention-more"
                onClick={() => setOpen((cur) => {
                  const next = new Set(cur)
                  if (all) next.delete(g.pageId)
                  else next.add(g.pageId)
                  return next
                })}
              >
                {all ? '收起' : `这一页还有 ${g.items.length - GROUP_PREVIEW} 处`}
              </button>
            )}
          </div>
        )
      })}
      {list && list.muted > 0 && !readOnly && (
        <div className="nt-mute-foot">
          屏蔽了 {list.muted} 条
          <button type="button" className="nt-ghost-key" onClick={unmuteAll}>全部恢复</button>
        </div>
      )}
    </section>
  )
}
