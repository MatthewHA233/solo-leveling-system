// ══════════════════════════════════════════════
// 正文右边的一栏：你的东西住的地方。左边是原文（一个字不动），右边和它一段对一段——
//   · 这一段里每个锚点词，后面跟着你给它写的那句锚点句，一直摊开着；还没写的是一行「还没写」，点它就写
//   · 你读到这一段说的话（批注）也在这里，正常大小的字；栏开着的时候，原文里不再夹着批注的小字和图标
//   · 顶上一行数：抓住几个锚点、写了几句、还差几个、几条批注
//   · 鼠标停在一边，另一边对应的那个亮起来
//   · 又遇到一个以前写过句子的锚点：不直接给看旧句，先让你凭记忆说一遍，说完再摊开对照（SideRecall.tsx）
//   · 写好的句子可以「考我一下」：让模型出一道这句话可能解释不了的题（SideChallenge.tsx）
//     这两样都会记一笔练习（表 note_practice），只记过程
//   栏可以收起（页面顶条上的键）；收起以后回到老样子：批注在原文里，锚点句在悬浮面板里。
//
//   数据全是从编辑器当前的正文里读出来的（锚点词的记号、批注的图标和话），这一栏自己不存任何东西。
//   每一组贴着它那一段的顶边摆；上一组太长压下来了，就顺着往下排。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { ArrowLeftRight, CircleHelp, X } from 'lucide-react'
import { fetchAnchorSentences, recordPractice, type PracticeRecord } from '../../lib/notes-api'
import { AnchorMark } from './editor/anchor-mark'
import { ANCHOR_HL_STYLE, anchorUsedIn, formatAnchorHl, parseAnchorHl, setAnchorHlValue, unmarkAnchor } from './editor/anchor-highlight'
import { retargetAnchorWord } from './editor/anchor-retarget'
import { writeAnchorSentence } from './editor/anchor-sentence-store'
import MoveToPicker from './MoveToPicker'
import SideChallenge from './SideChallenge'
import SideInput from './SideInput'
import SideRecall, { type OldSentence } from './SideRecall'
import type { NoteEditorInstance } from './editor/note-schema'
import { INTENT_NODE, removeThought, setThoughtWords, THOUGHT_STYLE } from './editor/thought-marks'
import { pageTitle } from './note-model'
import { announceAnchorUnused, announceIndexChanged, NOTES_INDEX_CHANGED_EVENT, openNotePage, useNotePagesMap } from './notes-store'
import { keyHint } from './touch-notes'

const GAP = 10

interface AnchorItem {
  readonly kind: 'anchor'
  readonly key: string
  /** 记号的原值（锚点 id，可能带着句子的块 id） */
  readonly value: string
  readonly anchorId: string
  readonly sentenceId: string
  /** 原文里被高亮的那个词 */
  readonly word: string
  readonly from: number
  readonly to: number
}

interface SayItem {
  readonly kind: 'say'
  readonly key: string
  readonly id: string
  readonly words: string
}

interface Group {
  readonly blockId: string
  /** 这一段原文的字（出题时带给模型） */
  readonly text: string
  readonly items: readonly (AnchorItem | SayItem)[]
}

/** 从编辑器当前的正文里读出每一段的锚点词和批注 */
function readGroups(editor: NoteEditorInstance): Group[] {
  const view = editor.prosemirrorView
  if (!view) return []
  const { state } = view
  const anchorType = state.schema.marks[ANCHOR_HL_STYLE]
  const thoughtType = state.schema.marks[THOUGHT_STYLE]
  const groups: Group[] = []
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'blockContainer') return
    const content = node.firstChild
    const blockId = String(node.attrs.id ?? '')
    if (!content || !content.inlineContent || !blockId) return
    const items: (AnchorItem | SayItem)[] = []
    const says = new Map<string, { index: number; words: string }>()
    const say = (id: string): { index: number; words: string } => {
      let hit = says.get(id)
      if (!hit) {
        hit = { index: items.length, words: '' }
        says.set(id, hit)
        items.push({ kind: 'say', key: `say:${id}`, id, words: '' })
      }
      return hit
    }
    let last: AnchorItem | null = null
    content.forEach((child, offset) => {
      const at = pos + 2 + offset
      if (child.type.name === INTENT_NODE) { say(String(child.attrs.id ?? '')); last = null; return }
      if (!child.isText) { last = null; return }
      const thoughtId = String(child.marks.find((m) => m.type === thoughtType)?.attrs.stringValue ?? '')
      if (thoughtId) say(thoughtId).words += child.text ?? ''
      const value = String(child.marks.find((m) => m.type === anchorType)?.attrs.stringValue ?? '')
      if (!value) { last = null; return }
      // 挨在一起的同一个记号（中间只是换了粗体之类）是同一个词
      if (last && last.value === value && last.to === at) {
        const merged: AnchorItem = { ...last, word: last.word + (child.text ?? ''), to: at + child.nodeSize }
        items[items.indexOf(last)] = merged
        last = merged
        return
      }
      const parsed = parseAnchorHl(value)
      last = { kind: 'anchor', key: `a:${value}:${at}`, value, ...parsed, word: child.text ?? '', from: at, to: at + child.nodeSize }
      items.push(last)
    })
    says.forEach((s, id) => {
      const words = s.words.trim().replace(/^（/, '').replace(/）$/, '').trim()
      items[s.index] = { kind: 'say', key: `say:${id}`, id, words }
    })
    if (items.length > 0) groups.push({ blockId, text: content.textContent, items })
  })
  return groups
}

export default function NoteSideColumn({ editor, pageId, scrollRef, readOnly, onError, onCreateAnchor }: {
  readonly editor: NoteEditorInstance | null
  /** 正在看的这一页 */
  readonly pageId: string
  /** 正文滚动的那一层（这一栏摆在它里面，跟着一起滚） */
  readonly scrollRef: RefObject<HTMLDivElement | null>
  readonly readOnly: boolean
  readonly onError: (message: string) => void
  /** 新建一个锚点（改挂时敲了一个还没有的词） */
  readonly onCreateAnchor: (title: string) => Promise<{ id: string } | null>
}) {
  const pages = useNotePagesMap()
  const [groups, setGroups] = useState<readonly Group[]>([])
  // 记号值 → 那句锚点句的字
  const [sentences, setSentences] = useState<ReadonlyMap<string, string>>(new Map())
  // 锚点 id → 它底下已经写着的句子（又遇到这个锚点时，先回忆再对照用）
  const [anchorSentences, setAnchorSentences] = useState<ReadonlyMap<string, readonly OldSentence[]>>(new Map())
  const [editing, setEditing] = useState<string | null>(null)
  // 正在对照哪一行：attempt = 刚凭记忆说的那一遍，null = 没说直接看的
  const [recall, setRecall] = useState<{ key: string; attempt: string | null } | null>(null)
  // 这一行跳过回忆、直接另写一句
  const [fresh, setFresh] = useState<string | null>(null)
  // 正在考哪一行
  const [challenging, setChallenging] = useState<string | null>(null)
  // 鼠标停在哪个锚点词上（两边互相点亮用）：原文里停的 / 这一栏里停的
  const [hotFromText, setHotFromText] = useState('')
  const [hotFromSide, setHotFromSide] = useState('')
  const columnRef = useRef<HTMLDivElement>(null)

  // ── 读正文 ──
  useEffect(() => {
    if (!editor) return
    let frame: number | null = null
    const read = () => { frame = null; setGroups(readGroups(editor)) }
    const schedule = () => { if (frame == null) frame = requestAnimationFrame(read) }
    read()
    const off = editor.onChange(schedule)
    return () => { off(); if (frame != null) cancelAnimationFrame(frame) }
  }, [editor])

  // ── 读锚点句的字（这一页上挂着句子的词）──
  const wanted = useMemo(() => {
    const out = new Map<string, { anchorId: string; sentenceId: string }>()
    for (const g of groups) for (const it of g.items) if (it.kind === 'anchor') out.set(it.value, it)
    return out
  }, [groups])
  const wantedKey = useMemo(() => [...wanted.keys()].sort().join('|'), [wanted])
  const wantedRef = useRef(wanted)
  useEffect(() => { wantedRef.current = wanted })
  useEffect(() => {
    let alive = true
    let timer: number | null = null
    const load = async () => {
      const marks = wantedRef.current
      const anchors = [...new Set([...marks.values()].map((m) => m.anchorId))]
      const found = new Map<string, string>()
      const olds = new Map<string, readonly OldSentence[]>()
      await Promise.all(anchors.map(async (anchorId) => {
        try {
          const list = await fetchAnchorSentences(anchorId)
          const byId = new Map(list.map((x) => [x.blockId, x.text]))
          marks.forEach((m, value) => { if (m.anchorId === anchorId && m.sentenceId && byId.has(m.sentenceId)) found.set(value, byId.get(m.sentenceId) ?? '') })
          olds.set(anchorId, list.filter((x) => x.text.trim() !== '').map((x) => ({ blockId: x.blockId, text: x.text })))
        } catch (e) {
          console.error('[Notes] 读锚点句失败', anchorId, e)
        }
      }))
      if (!alive) return
      setSentences((prev) => new Map([...prev, ...found]))
      setAnchorSentences((prev) => new Map([...prev, ...olds]))
    }
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => { void load() }, 400)
    }
    void load()
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, schedule)
    return () => {
      alive = false
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, schedule)
    }
  }, [wantedKey])

  // ── 摆位置：每一组贴着它那一段的顶边；被上一组压到了就往下排 ──
  const layout = useCallback(() => {
    const column = columnRef.current
    const scroll = scrollRef.current
    const dom = editor?.prosemirrorView?.dom
    if (!column || !scroll || !dom) return
    const base = column.getBoundingClientRect().top
    let bottom = 0
    column.querySelectorAll<HTMLElement>('[data-block]').forEach((el) => {
      const block = dom.querySelector(`[data-node-type="blockOuter"][data-id="${CSS.escape(el.dataset.block ?? '')}"]`)
      const want = block ? block.getBoundingClientRect().top - base : bottom
      const top = Math.max(want, bottom)
      el.style.top = `${top}px`
      bottom = top + el.offsetHeight + GAP
    })
    column.style.minHeight = `${bottom}px`
    // 这一栏是浮在正文旁边的：比正文高的时候把外面撑开，不然会盖到下面的东西（嵌在卡片里时尤其）
    if (column.parentElement) column.parentElement.style.minHeight = `${bottom}px`
  }, [editor, scrollRef])
  useLayoutEffect(() => { layout() })
  // 某一组自己变高了（出题那一块是晚一步才有字的）：下面的几组跟着往下让
  useEffect(() => {
    const column = columnRef.current
    if (!column) return
    const ro = new ResizeObserver(() => layout())
    column.querySelectorAll('[data-block]').forEach((el) => ro.observe(el))
    return () => ro.disconnect()
  }, [groups, layout])
  useEffect(() => {
    const dom = editor?.prosemirrorView?.dom
    if (!dom) return
    const ro = new ResizeObserver(() => layout())
    ro.observe(dom)
    window.addEventListener('resize', layout)
    return () => { ro.disconnect(); window.removeEventListener('resize', layout) }
  }, [editor, layout])

  // ── 鼠标停在原文的锚点词上：这一栏里对应的那一行亮起来 ──
  useEffect(() => {
    const dom = editor?.prosemirrorView?.dom
    if (!dom) return
    const onOver = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.nt-anchor-hl') : null
      setHotFromText(el?.getAttribute('data-value') ?? '')
    }
    const onLeave = () => setHotFromText('')
    dom.addEventListener('mouseover', onOver)
    dom.addEventListener('mouseleave', onLeave)
    return () => { dom.removeEventListener('mouseover', onOver); dom.removeEventListener('mouseleave', onLeave) }
  }, [editor])

  // ── 存 ──
  const saveSentence = async (item: AnchorItem, text: string) => {
    const next = text.trim()
    setEditing(null)
    if (next === (sentences.get(item.value) ?? '').trim()) return
    if (!next && !item.sentenceId) return
    try {
      const id = await writeAnchorSentence(item.anchorId, item.sentenceId, next)
      const value = formatAnchorHl({ anchorId: item.anchorId, sentenceId: id })
      setSentences((prev) => new Map(prev).set(value, next))
      const view = editor?.prosemirrorView
      // 第一次写：把这一句挂到原文里的那个词上
      if (view && !item.sentenceId) {
        const now = readGroups(editor).flatMap((g) => g.items).find((it) => it.kind === 'anchor' && it.value === item.value && it.from === item.from)
        if (now && now.kind === 'anchor') setAnchorHlValue(view, now.from, now.to, value)
      }
      announceIndexChanged()
    } catch (e) {
      onError(`锚点句没存上：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const practice = (r: PracticeRecord) => {
    recordPractice(r).catch((e: unknown) => console.error('[Notes] 练习没记上', e))
  }

  // ── 又遇到一个写过句子的锚点 ──
  /** 把原文里这个词挂到某一句上 */
  const linkTo = (item: AnchorItem, sentenceId: string, text: string) => {
    const view = editor?.prosemirrorView
    if (!view || !editor) return
    const value = formatAnchorHl({ anchorId: item.anchorId, sentenceId })
    const now = readGroups(editor).flatMap((g) => g.items).find((it) => it.kind === 'anchor' && it.value === item.value && it.from === item.from)
    if (!now || now.kind !== 'anchor') return
    setSentences((prev) => new Map(prev).set(value, text))
    setAnchorHlValue(view, now.from, now.to, value)
  }
  /** 对照完了：还是旧的那句 / 改成刚说的 / 另算一句新的 */
  const settleRecall = async (item: AnchorItem, blockId: string, attempt: string | null, how: 'same' | 'revised' | 'new', old?: OldSentence) => {
    setRecall(null)
    try {
      let sentenceId = old?.blockId ?? ''
      let text = old?.text ?? ''
      if (how !== 'same' && attempt != null) {
        sentenceId = await writeAnchorSentence(item.anchorId, how === 'revised' ? sentenceId : '', attempt)
        text = attempt
      }
      if (!sentenceId) return
      linkTo(item, sentenceId, text)
      practice({
        kind: 'recall', anchorId: item.anchorId, sentenceId, pageId, blockId,
        attempt: attempt ?? '', outcome: attempt == null ? 'skipped' : how,
      })
      announceIndexChanged()
    } catch (e) {
      onError(`锚点句没存上：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  // 去掉原文里这个词的锚点标记（字还在）。这一页上再没有这个锚点了，就交给外面去问要不要连锚点一起清掉
  const removeMark = (item: AnchorItem) => {
    const view = editor?.prosemirrorView
    if (!view || !editor) return
    const now = readGroups(editor).flatMap((g) => g.items).find((it) => it.kind === 'anchor' && it.value === item.value && it.from === item.from)
    if (!now || now.kind !== 'anchor') return
    unmarkAnchor(view, now.from, now.to)
    if (!anchorUsedIn(view.state, item.anchorId)) announceAnchorUnused(item.anchorId, pageId)
  }

  // 改挂：原文里标着的字不变，它指向的锚点换一个（见 editor/anchor-retarget.ts）
  const [retarget, setRetarget] = useState<{ item: AnchorItem; rect: DOMRect } | null>(null)
  const doRetarget = async (item: AnchorItem, newAnchorId: string) => {
    const view = editor?.prosemirrorView
    if (!view || !editor) return
    const now = readGroups(editor).flatMap((g) => g.items).find((it) => it.kind === 'anchor' && it.value === item.value && it.from === item.from)
    if (!now || now.kind !== 'anchor') return
    try {
      await retargetAnchorWord({ view, from: now.from, to: now.to, oldAnchorId: item.anchorId, oldSentenceId: item.sentenceId, newAnchorId, pageId })
    } catch (e) {
      onError(`改挂没成：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const saveSay = (item: SayItem, text: string) => {
    setEditing(null)
    const view = editor?.prosemirrorView
    if (!view) return
    const next = text.trim()
    if (next === item.words) return
    // 清空了 = 不要这条批注了
    if (!next) removeThought(view, item.id)
    else setThoughtWords(view, item.id, next)
  }

  // 刚放下一条还没写字的批注（顶条的键、右键、快捷键）：直接在这一栏里开始写
  const emptySay = groups.flatMap((g) => g.items).find((it) => it.kind === 'say' && it.words === '')
  const emptySayKey = emptySay?.key ?? null
  const [seenEmpty, setSeenEmpty] = useState<string | null>(null)
  if (emptySayKey !== seenEmpty) {
    setSeenEmpty(emptySayKey)
    if (emptySayKey && !readOnly) setEditing(emptySayKey)
  }

  const all = groups.flatMap((g) => g.items)
  const anchors = all.filter((it): it is AnchorItem => it.kind === 'anchor')
  const written = anchors.filter((a) => (sentences.get(a.value) ?? '').trim() !== '').length
  const says = all.filter((it) => it.kind === 'say').length
  const hot = hotFromSide || hotFromText

  return (
    <aside className="nt-side-col" ref={columnRef}>
      {/* 这一栏里停在哪个词上，原文里的那个词就亮一圈 */}
      {hotFromSide && <style>{`.nt-editor .nt-anchor-hl[data-value="${CSS.escape(hotFromSide)}"] { box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.85), 0 1px 2px rgba(0, 0, 0, 0.45); }`}</style>}
      <div className="nt-side-col-head">
        {anchors.length === 0 && says === 0 ? (
          <span>这一页你还没留下什么。选中一个词{keyHint('按 Ctrl+Shift+R 抓住它', '设成锚点')}；点顶上的 <AnchorMark size={12} /> 写一句批注</span>
        ) : (
          <span>
            抓住 <b>{anchors.length}</b> 个锚点 · 写了 <b>{written}</b> 句
            {anchors.length - written > 0 && <> · <b data-todo="1">{anchors.length - written}</b> 个还没消化</>}
            {says > 0 && <> · <b>{says}</b> 条批注</>}
          </span>
        )}
      </div>
      {groups.map((g) => (
        <div key={g.blockId} className="nt-side-group" data-block={g.blockId}>
          {g.items.map((it) => {
            if (it.kind !== 'anchor') {
              return (
            <div key={it.key} className="nt-side-item" data-say="1">
              <span className="nt-side-say-mark"><AnchorMark size={14} /></span>
              {editing === it.key ? (
                <SideInput initial={it.words} placeholder="读到这里，你想说什么"
                  onDone={(text) => saveSay(it, text)} onCancel={() => { setEditing(null); if (!it.words && editor?.prosemirrorView) removeThought(editor.prosemirrorView, it.id) }} />
              ) : (
                <div className="nt-side-text" data-empty={it.words ? undefined : '1'} onClick={() => { if (!readOnly) setEditing(it.key) }}>
                  {it.words || '写下你的想法…'}
                </div>
              )}
            </div>
              )
            }
            const mine = (sentences.get(it.value) ?? '').trim()
            // 这一处还没挂句子，而这个锚点底下以前写过：又遇到了，先回忆
            const olds = it.sentenceId ? [] : anchorSentences.get(it.anchorId) ?? []
            const again = olds.length > 0 && fresh !== it.key
            const recalling = recall?.key === it.key ? recall : null
            return (
            <div key={it.key} className="nt-side-item" data-hot={hot === it.value ? '1' : undefined}
              onMouseEnter={() => setHotFromSide(it.value)} onMouseLeave={() => setHotFromSide('')}>
              <button type="button" className="nt-side-word" data-tip="打开这个锚点的页面"
                onClick={() => openNotePage(it.anchorId, it.sentenceId || undefined)}>
                {it.word || pageTitle(pages.get(it.anchorId))}
              </button>
              {editing === it.key ? (
                <SideInput initial={again ? '' : sentences.get(it.value) ?? ''}
                  placeholder={again ? '又遇到它了。先凭记忆说一遍，说完再对照以前写的' : '用自己的话说一遍：这个词在这里是什么意思'}
                  onDone={(text) => {
                    if (!again) { setFresh(null); void saveSentence(it, text); return }
                    setEditing(null)
                    if (text.trim()) setRecall({ key: it.key, attempt: text.trim() })
                  }}
                  onCancel={() => { setEditing(null); setFresh(null) }} />
              ) : recalling ? (
                <SideRecall attempt={recalling.attempt} olds={olds}
                  onSame={(old) => { void settleRecall(it, g.blockId, recalling.attempt, 'same', old) }}
                  onRevise={(old) => { void settleRecall(it, g.blockId, recalling.attempt, 'revised', old) }}
                  onNew={() => { void settleRecall(it, g.blockId, recalling.attempt, 'new') }}
                  onWriteFresh={() => { setRecall(null); setFresh(it.key); setEditing(it.key) }}
                  onClose={() => setRecall(null)} />
              ) : again ? (
                <div className="nt-side-text" data-empty="1" data-again="1">
                  <span onClick={() => { if (!readOnly) setEditing(it.key) }}>以前写过 {olds.length} 句 —— 先别看，凭记忆再说一遍</span>
                  {!readOnly && <button type="button" className="nt-side-peek" onClick={() => setRecall({ key: it.key, attempt: null })}>直接看</button>}
                </div>
              ) : (
                <div className="nt-side-text" data-empty={mine ? undefined : '1'}
                  onClick={() => { if (!readOnly) setEditing(it.key) }}>
                  {mine || '还没写 —— 点这里，用自己的话说一遍'}
                </div>
              )}
              {!readOnly && editing !== it.key && !recalling && (
                <span className="nt-side-keys">
                  {mine && (
                    <button type="button" className="nt-side-x" data-plain="1" aria-label="考我一下"
                      data-tip="考我一下：让模型出一道这句话可能解释不了的题（它只出题，不评价、不替你改）"
                      onClick={() => setChallenging(challenging === it.key ? null : it.key)}>
                      <CircleHelp size={11} />
                    </button>
                  )}
                  <button type="button" className="nt-side-x" data-plain="1" aria-label="改挂到别的锚点"
                    data-tip="改挂到别的锚点：这几个字在这里说的其实是另一个词（比如原型，或者字面上没出现的主题）"
                    onClick={(e) => setRetarget({ item: it, rect: e.currentTarget.getBoundingClientRect() })}>
                    <ArrowLeftRight size={11} />
                  </button>
                  <button type="button" className="nt-side-x" data-tip="去掉原文里这个词的锚点标记（字还在）" aria-label="去掉锚点标记"
                    onClick={() => removeMark(it)}>
                    <X size={11} />
                  </button>
                </span>
              )}
              {pageTitle(pages.get(it.anchorId)).trim().toLowerCase() !== it.word.trim().toLowerCase() && (
                <span className="nt-side-to">挂在「{pageTitle(pages.get(it.anchorId))}」底下</span>
              )}
              {challenging === it.key && mine && (
                <SideChallenge key={`${it.value}:${mine}`}
                  input={{
                    word: it.word || pageTitle(pages.get(it.anchorId)),
                    sentence: mine,
                    passage: g.text,
                    others: (anchorSentences.get(it.anchorId) ?? []).filter((o) => o.blockId !== it.sentenceId).map((o) => o.text),
                  }}
                  onOutcome={(outcome, question, answer) => {
                    setChallenging(null)
                    practice({ kind: 'challenge', anchorId: it.anchorId, sentenceId: it.sentenceId, pageId, blockId: g.blockId, prompt: question, attempt: answer, outcome })
                    if (outcome === 'revised') setEditing(it.key)
                  }}
                  onClose={() => setChallenging(null)} />
              )}
            </div>
            )
          })}
        </div>
      ))}
      {retarget && (
        <MoveToPicker
          anchor={retarget.rect}
          excludeId={retarget.item.anchorId}
          title={`「${retarget.item.word}」改挂到哪个锚点`}
          accept={(p) => p.kind === 'anchor'}
          emptyText="没有别的锚点。打一个词，新建它"
          createLabel={(t) => `新建锚点「${t}」并挂过去`}
          onCreate={(t) => { void onCreateAnchor(t).then((p) => { if (p) void doRetarget(retarget.item, p.id) }) }}
          onPick={(anchorId) => { void doRetarget(retarget.item, anchorId) }}
          onClose={() => setRetarget(null)}
        />
      )}
    </aside>
  )
}

