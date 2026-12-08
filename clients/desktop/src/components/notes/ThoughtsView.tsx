// ══════════════════════════════════════════════
// 想法卡片：你自己写下的东西都收在这里，按时间倒序
//   三个来路：标成「自己写的文章」的页面（显示标题 + 模型写的梗概，点标题进那一页）；插在某一页里的批注（带着涂上的原文和所在的语境）；在这里直接写的（未关联语境，可以随时关联）
//   左边是每天写了几张的热力图，右边顶上直接写、下面是全部卡片。
//   批注点右上角回到原处；单独写的没有自己的页面，就在这里看、改、标锚点（滚到眼前才装上编辑器）。
// ══════════════════════════════════════════════

import { memo, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import NotePageView from './NotePageView'
import type { NoteTree } from './use-note-tree'
import { ArrowUpRight, FileText, Link2, PenLine, RefreshCw, Trash2 } from 'lucide-react'
import { refreshArticleSummary } from './article-summary'
import {
  createThought, fetchThoughtHeatmap, fetchThoughts, updateNotePage,
  type ThoughtCard, type ThoughtDay,
} from '../../lib/notes-api'
import MoveToPicker from './MoveToPicker'
import PopMenu from './PopMenu'
import { removeThoughtFromPage } from './thought-remove'
import { formatNoteTime, pageTitle } from './note-model'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR, SENTENCE_CATEGORY_LABEL } from './note-visuals'
import { announceIndexChanged, NOTES_INDEX_CHANGED_EVENT, openNotePage } from './notes-store'

const PAGE_SIZE = 60
/** 热力图画多少周 */
const HEAT_WEEKS = 20
const RELOAD_DELAY_MS = 300
/** 跳到某一天时最多往下翻几批 */
const JUMP_MAX_ROUNDS = 20
/** 跳过去以后那张卡片离顶边留多少 */
const JUMP_TOP_GAP = 14
/** 跳到的那张卡片亮多久 */
const JUMP_FLASH_MS = 1400
/** 卡片上带的那一段原文最多显示多少字 */
const CARD_QUOTE_MAX = 160
/** 批注的话最多露多少字 */
const CARD_TEXT_MAX = 420

/** 新拉来的一批里，和手上一模一样的卡片沿用原来的对象（记住结果的卡片靠这个不重画）；新来的一批不比手上的短时才整批换 */
function keepSame(prev: readonly ThoughtCard[], next: readonly ThoughtCard[]): readonly ThoughtCard[] {
  const old = new Map(prev.map((c) => [c.id, c]))
  const merged = next.map((c) => {
    const was = old.get(c.id)
    return was && JSON.stringify(was) === JSON.stringify(c) ? was : c
  })
  // 已经往下翻出更早的了：前面这一批换成新的，后面翻出来的留着，不把人弹回顶上
  if (prev.length <= next.length) return merged
  const fresh = new Set(next.map((c) => c.id))
  const oldest = next[next.length - 1]?.createdAt ?? ''
  return [...merged, ...prev.filter((c) => !fresh.has(c.id) && c.createdAt < oldest)]
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

function dayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 一天写了几张 → 深浅档（0 = 没写） */
function heatLevel(count: number): number {
  if (count <= 0) return 0
  if (count === 1) return 1
  if (count <= 3) return 2
  if (count <= 6) return 3
  return 4
}

interface HeatCell {
  readonly key: string
  readonly count: number
  readonly future: boolean
}

/** 最近 HEAT_WEEKS 周，一列一周（周一在上），最后一列是本周 */
function buildHeatColumns(days: ReadonlyMap<string, number>, today: Date): HeatCell[][] {
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate())
  // 退到本周周一，再往前退 HEAT_WEEKS - 1 周
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - (HEAT_WEEKS - 1) * 7)
  const todayKey = dayKey(today)
  const columns: HeatCell[][] = []
  for (let w = 0; w < HEAT_WEEKS; w += 1) {
    const col: HeatCell[] = []
    for (let d = 0; d < 7; d += 1) {
      const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + w * 7 + d)
      const key = dayKey(date)
      col.push({ key, count: days.get(key) ?? 0, future: key > todayKey })
    }
    columns.push(col)
  }
  return columns
}

/** 2026-12-02 → 12月2日 周三 */
function dayLabel(key: string): string {
  const [y, m, d] = key.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  return `${m}月${d}日 周${'日一二三四五六'[date.getDay()]}`
}

/** 热力图。格子多（上百个），所以悬浮说明走全局那一层（data-tip），点击走一个代理 */
const HeatGrid = memo(function HeatGrid({ columns, onPick }: {
  readonly columns: readonly (readonly HeatCell[])[]
  readonly onPick: (day: string) => void
}) {
  return (
    <div className="nt-heat" aria-label="每天写了几张"
      onClick={(e) => {
        const day = e.target instanceof HTMLElement ? e.target.dataset.day : undefined
        if (day) onPick(day)
      }}>
      {columns.map((col) => (
        <div key={col[0].key} className="nt-heat-col">
          {col.map((cell) => (
            <span
              key={cell.key}
              className="nt-heat-cell"
              data-level={cell.future ? undefined : heatLevel(cell.count)}
              data-future={cell.future ? '1' : undefined}
              data-day={cell.future || cell.count === 0 ? undefined : cell.key}
              data-tip={cell.future ? undefined : `${dayLabel(cell.key)} · ${cell.count > 0 ? `${cell.count} 张，点一下跳过去` : '没写'}`}
            />
          ))}
        </div>
      ))}
    </div>
  )
})

const noop = () => {}
/** 离视口多远就先把编辑器装上 */
const EMBED_MARGIN = '500px'

/** 单独写的那一张：滚到眼前换成真的编辑器（锚点句在悬浮面板里），滚远了换回纯文字，高度留着不跳 */
function EmbeddedCard({ card, tree }: { readonly card: ThoughtCard; readonly tree: NoteTree }) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [near, setNear] = useState(false)
  const [height, setHeight] = useState(0)
  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const io = new IntersectionObserver((entries) => {
      const hit = entries.some((e) => e.isIntersecting)
      if (!hit) setHeight(el.offsetHeight)
      setNear(hit)
    }, { rootMargin: EMBED_MARGIN })
    io.observe(el)
    return () => io.disconnect()
  }, [])
  return (
    <div ref={boxRef} style={near ? undefined : { minHeight: height || undefined }}>
      {near ? (
        <NotePageView embedded pageId={card.id} tree={tree} focus={null} placeholder={card.text}
          onRestore={noop} onPurge={noop} onTrash={noop} onRevealChildren={noop} />
      ) : (
        <div className="nt-card-text">{card.text}</div>
      )}
    </div>
  )
}

/** 一张卡片。记住结果：重拉以后没变的卡片（对象还是原来那个）不重画 */
const CardView = memo(function CardView({ card, tree, summarizing, busy, onRewrite, onLink, onRemove }: {
  readonly card: ThoughtCard
  readonly tree: NoteTree
  /** 正在给这一篇写梗概 */
  readonly summarizing: boolean
  /** 有一篇正在写梗概（别的先别点） */
  readonly busy: boolean
  readonly onRewrite: (card: ThoughtCard) => void
  readonly onLink: (card: ThoughtCard, anchor: DOMRect) => void
  /** 右上角的删除键：先弹一个确认的菜单 */
  readonly onRemove: (card: ThoughtCard, el: HTMLElement) => void
}) {
  return (
      <article className="nt-card" data-origin={card.origin} data-day={card.createdAt.slice(0, 10)}>
        <header className="nt-card-head">
          <span className="nt-card-time">{formatNoteTime(card.createdAt)}</span>
          <span style={{ flex: 1 }} />
          {/* 删除键：鼠标停在卡片上才出现，不占位置 */}
          <button type="button" className="nt-row-key nt-card-remove" aria-label="删掉这张卡片"
            onClick={(e) => onRemove(card, e.currentTarget)}>
            <Trash2 size={13} />
          </button>
          {card.origin === 'article' && <span className="nt-kind-tag"><PenLine size={11} />文章</span>}
          {card.origin !== 'page' && (
            <button type="button" className="nt-row-key" style={{ opacity: 1 }} aria-label={card.origin === 'article' ? '打开这一篇' : '回到原处'}
              onClick={() => openNotePage(card.pageId, card.blockId || undefined)}>
              <ArrowUpRight size={13} />
            </button>
          )}
        </header>
        {(card.quote || card.around) && (
          <blockquote className="nt-card-quote">
            {(card.quote || card.around).length > CARD_QUOTE_MAX ? `${(card.quote || card.around).slice(0, CARD_QUOTE_MAX)}…` : card.quote || card.around}
          </blockquote>
        )}
        {card.origin === 'article' ? (
          <>
            <button type="button" className="nt-article-title" onClick={() => openNotePage(card.pageId)}>
              {pageTitle({ title: card.title })}
            </button>
            <div className="nt-card-text" data-empty={card.text ? undefined : '1'}>
              {card.text || (summarizing ? '正在写梗概…' : '梗概还没写出来')}
            </div>
          </>
        ) : card.origin === 'page' ? <EmbeddedCard card={card} tree={tree} /> : (
          <div className="nt-card-text">
            {card.text.length > CARD_TEXT_MAX ? `${card.text.slice(0, CARD_TEXT_MAX)}…` : card.text}
          </div>
        )}
        {card.sentences.length > 0 && (
          <div className="nt-card-sents">
            {card.sentences.map((s) => {
              const cat = asSentenceCategory(s.category)
              return (
                <button key={s.id} type="button" className="nt-sent-chip" data-loose={s.anchorId ? undefined : '1'}
                  style={{ '--sent-color': SENTENCE_CATEGORY_COLOR[cat] } as CSSProperties}
                  data-tip={s.anchorId ? `在锚点「${s.anchorTitle || '未命名'}」底下，点一下过去` : '还游离着，没归到哪个锚点底下'}
                  onClick={s.anchorId ? () => openNotePage(s.anchorId ?? '', s.id) : undefined}>
                  <span className="nt-sent-cat">{SENTENCE_CATEGORY_LABEL[cat]}</span>
                  <span className="nt-sent-text">{s.text}</span>
                </button>
              )
            })}
          </div>
        )}
        <footer className="nt-card-foot">
          {card.origin === 'article' ? (
            <button type="button" className="nt-ghost-key" disabled={busy}
              onClick={() => onRewrite(card)}>
              <RefreshCw size={12} />{summarizing ? '正在写…' : card.text ? '重写梗概' : '写梗概'}
            </button>
          ) : card.contextPageId ? (
            <button type="button" className="nt-context-chip"
              onClick={() => openNotePage(card.contextPageId ?? card.pageId, card.origin === 'inline' ? card.blockId : undefined)}>
              <span className="nt-crumb-icon">{card.contextIcon ?? <FileText size={12} />}</span>
              {pageTitle({ title: card.contextTitle })}
            </button>
          ) : (
            <>
              <span className="nt-kind-note">未关联语境</span>
              <button type="button" className="nt-ghost-key"
                onClick={(e) => onLink(card, e.currentTarget.getBoundingClientRect())}>
                <Link2 size={12} />关联语境
              </button>
            </>
          )}
          {card.origin !== 'page' && card.anchors.map((a) => (
            <button key={a.id} type="button" className="nt-anchor-ref" onClick={() => openNotePage(a.id)}>
              #{pageTitle(a)}
            </button>
          ))}
        </footer>
      </article>
  )
})

export default function ThoughtsView({ tree }: { readonly tree: NoteTree }) {
  const [cards, setCards] = useState<readonly ThoughtCard[]>([])
  const [heat, setHeat] = useState<readonly ThoughtDay[]>([])
  const [loading, setLoading] = useState(true)
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [linking, setLinking] = useState<{ card: ThoughtCard; anchor: DOMRect } | null>(null)
  const draftRef = useRef<HTMLTextAreaElement>(null)

  const reload = useCallback(async () => {
    try {
      const [list, days] = await Promise.all([fetchThoughts({ limit: PAGE_SIZE }), fetchThoughtHeatmap('')])
      setCards((prev) => keepSame(prev, list))
      setHasMore(list.length >= PAGE_SIZE)
      setHeat(days)
      setError(null)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  // 别处存了正文（多了 / 少了批注）：这里跟着重拉
  useEffect(() => {
    let timer: number | null = null
    const onChanged = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => { void reload() }, RELOAD_DELAY_MS)
    }
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    return () => {
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, onChanged)
    }
  }, [reload])

  const loadMore = async () => {
    const last = cards[cards.length - 1]
    if (!last) return
    try {
      const more = await fetchThoughts({ before: last.createdAt, limit: PAGE_SIZE })
      const seen = new Set(cards.map((c) => c.id))
      setCards([...cards, ...more.filter((c) => !seen.has(c.id))])
      setHasMore(more.length >= PAGE_SIZE)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const submit = async () => {
    const text = draft.trim()
    if (!text || saving) return
    setSaving(true)
    try {
      await createThought(text)
      setDraft('')
      announceIndexChanged()
      await reload()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSaving(false)
      draftRef.current?.focus()
    }
  }

  // 正在重写哪一篇的梗概
  const [summarizing, setSummarizing] = useState<string | null>(null)
  const summarizingRef = useRef(false)
  const startLink = useCallback((card: ThoughtCard, anchor: DOMRect) => setLinking({ card, anchor }), [])

  // 删一张卡片：三种来路删法不一样，先在菜单里说清楚删的是什么，再点一下才删
  //   批注 = 从它所在那一页的原文里去掉（图标、你的话、涂过的底色；原文的字留着），删了找不回来；
  //   单独写的 = 那一页进回收站（能恢复）；文章 = 只是不再算作「自己写的文章」，页面还在
  const [removing, setRemoving] = useState<{ card: ThoughtCard; el: HTMLElement } | null>(null)
  const askRemove = useCallback((card: ThoughtCard, el: HTMLElement) => setRemoving({ card, el }), [])
  const remove = async (card: ThoughtCard) => {
    setCards((prev) => prev.filter((c) => c.id !== card.id))
    try {
      if (card.origin === 'inline') await removeThoughtFromPage(card.pageId, card.id)
      else if (card.origin === 'page') { await tree.trash(card.id); announceIndexChanged() }
      else { await updateNotePage(card.pageId, { authored: false }); announceIndexChanged() }
    } catch (e) {
      setError(`没删掉：${errorText(e)}`)
      void reload()
    }
  }
  const rewriteSummary = useCallback(async (card: ThoughtCard) => {
    if (summarizingRef.current) return
    summarizingRef.current = true
    setSummarizing(card.id)
    try {
      const summary = await refreshArticleSummary(card.id)
      if (!summary) setError('这一篇还没有正文，写不出梗概')
      await reload()
    } catch (e) {
      setError(errorText(e))
    } finally {
      summarizingRef.current = false
      setSummarizing(null)
    }
  }, [reload])

  const link = async (card: ThoughtCard, target: string) => {
    try {
      await updateNotePage(card.id, { contextPageId: target })
      await reload()
    } catch (e) {
      setError(errorText(e))
    }
  }

  // 点了热力图上的某一天：那天的卡片还没翻出来就接着往下翻，翻到了滚过去
  const [jumpDay, setJumpDay] = useState<{ readonly day: string; readonly tick: number } | null>(null)
  const mainRef = useRef<HTMLElement>(null)
  const cardsRef = useRef(cards)
  useEffect(() => { cardsRef.current = cards }, [cards])
  const jumpToDay = useCallback(async (day: string) => {
    try {
      let list = cardsRef.current
      // 卡片按时间倒序：最后一张还比这一天晚，就说明这一天还在更下面
      for (let round = 0; round < JUMP_MAX_ROUNDS; round += 1) {
        const last = list[list.length - 1]
        if (!last || last.createdAt.slice(0, 10) < day || list.some((c) => c.createdAt.startsWith(day))) break
        const more = await fetchThoughts({ before: last.createdAt, limit: PAGE_SIZE })
        if (more.length === 0) break
        const seen = new Set(list.map((c) => c.id))
        list = [...list, ...more.filter((c) => !seen.has(c.id))]
        setHasMore(more.length >= PAGE_SIZE)
      }
      if (list !== cardsRef.current) setCards(list)
      setJumpDay((cur) => ({ day, tick: (cur?.tick ?? 0) + 1 }))
    } catch (e) {
      setError(errorText(e))
    }
  }, [])
  useEffect(() => {
    if (!jumpDay) return
    const main = mainRef.current
    const el = main?.querySelector<HTMLElement>(`.nt-card[data-day="${jumpDay.day}"]`)
    if (!main || !el) return
    main.scrollTo({ top: main.scrollTop + el.getBoundingClientRect().top - main.getBoundingClientRect().top - JUMP_TOP_GAP })
    el.setAttribute('data-jumped', String(jumpDay.tick))
    const timer = window.setTimeout(() => el.removeAttribute('data-jumped'), JUMP_FLASH_MS)
    return () => { window.clearTimeout(timer); el.removeAttribute('data-jumped') }
  }, [jumpDay])

  // 输入框跟着内容长高
  useEffect(() => {
    const el = draftRef.current
    if (!el) return
    el.style.height = '0px'
    el.style.height = `${Math.min(el.scrollHeight, 320)}px`
  }, [draft])

  const dayCounts = useMemo(() => new Map(heat.map((d) => [d.day, d.count])), [heat])
  const today = useMemo(() => new Date(), [])
  const columns = useMemo(() => buildHeatColumns(dayCounts, today), [dayCounts, today])
  const total = useMemo(() => heat.reduce((n, d) => n + d.count, 0), [heat])
  const todayCount = dayCounts.get(dayKey(today)) ?? 0

  return (
    <div className="nt-thoughts">
      <aside className="nt-thoughts-side">
        <div className="nt-thoughts-stats">
          <div><span className="nt-thoughts-num">{total}</span><span className="nt-thoughts-unit">张</span></div>
          <div><span className="nt-thoughts-num">{heat.length}</span><span className="nt-thoughts-unit">天写过</span></div>
          <div><span className="nt-thoughts-num">{todayCount}</span><span className="nt-thoughts-unit">今天</span></div>
        </div>
        <HeatGrid columns={columns} onPick={jumpToDay} />
        <div className="nt-thoughts-note">
          在任何一页里选中一片字、点「批注」，写下的话就是一张想法卡片，会带着那片原文出现在这里。
        </div>
      </aside>

      <main className="nt-thoughts-main" ref={mainRef}>
        <div className="nt-compose">
          <textarea
            ref={draftRef}
            className="nt-compose-input"
            rows={1}
            value={draft}
            placeholder="直接写一条（没贴着任何语境，以后可以随时关联）"
            spellCheck={false}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault()
                void submit()
              }
            }}
          />
          <div className="nt-compose-foot">
            <span className="ti-keycap nt-keycap">Ctrl Enter</span>
            <span style={{ flex: 1 }} />
            <button type="button" className="ti-key ti-key-primary nt-foot-key" disabled={!draft.trim() || saving}
              onClick={() => { void submit() }}>
              {saving ? '正在记…' : '记下'}
            </button>
          </div>
        </div>

        {error && <div className="nt-float-error">{error}</div>}
        {!loading && cards.length === 0 && !error && (
          <div className="nt-thoughts-empty">还没有想法卡片。上面直接写一条，或者去某一页里批注。</div>
        )}

        {cards.map((card) => (
          <CardView key={card.id} card={card} tree={tree} summarizing={summarizing === card.id} busy={summarizing != null}
            onRewrite={rewriteSummary} onLink={startLink} onRemove={askRemove} />
        ))}

        {hasMore && (
          <button type="button" className="ti-key nt-foot-key nt-thoughts-more" onClick={() => { void loadMore() }}>
            更早的
          </button>
        )}
      </main>

      {removing && (
        <PopMenu
          anchor={removing.el}
          placement="bottom-end"
          onClose={() => setRemoving(null)}
          items={[
            removing.card.origin === 'inline'
              ? { key: 'remove', label: '删掉这条批注（原文里的也去掉）', icon: Trash2, danger: true, onSelect: () => { void remove(removing.card) } }
              : removing.card.origin === 'page'
                ? { key: 'remove', label: '删掉这张卡片（进回收站）', icon: Trash2, danger: true, onSelect: () => { void remove(removing.card) } }
                : { key: 'remove', label: '不再算作文章（页面还在）', icon: Trash2, danger: true, onSelect: () => { void remove(removing.card) } },
          ]}
        />
      )}
      {linking && (
        <MoveToPicker
          anchor={linking.anchor}
          title="关联到哪个语境"
          excludeId={linking.card.id}
          onPick={(target) => { void link(linking.card, target) }}
          onClose={() => setLinking(null)}
        />
      )}
    </div>
  )
}
