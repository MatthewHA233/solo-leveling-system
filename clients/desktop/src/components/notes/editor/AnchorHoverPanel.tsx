// ══════════════════════════════════════════════
// 原文里的锚点词、锚点意图（紫色那个词，intent-chip.tsx）：停上去、点一下各做什么
//   · 停上去：马上出锚点浮窗（样子学 wolai 双向链接的悬浮窗，摆在词的上面，压到屏幕里放得下）。
//     主人的话（2026-12-09）：「顶部是别名以及锚点页面该有的顶部栏，然后下面就是锚点页面」「悬浮窗应该在上面类似wolai那样」
//     「这里不需要这段说明，而是应该类似普通锚点句一样悬浮那个界面」（这句说的是锚点意图）
//     「现在悬浮窗口立刻探出来，并且鼠标在锚点上面要变成手指，可以点击进锚点页面」（一开始要停 1.5 秒，后来改成马上出）。
//     留一点点延迟（PEEK_HOVER_MS），鼠标只是划过一串锚点词时不乱闪。
//     鼠标离开词又没进浮窗、或者进过又离开了，就收起；在里面点过、打过字就留着（点外面或 Esc 才关）。
//     顶栏：这个锚点别的说法（能添）、右侧打开、更多（打开页面 / 在右侧栏打开 / 复制锚点名 / 去掉这个词的标记）；
//     中间：这个词（这处意图）挂的锚点句——能写、能「用这句原文」、也能从这个锚点已有的句子里挑一句
//       （主人：「不管是锚点意图创建的锚点联系，还是锚点词，都要可以选择锚点句」）；
//     下面：整个锚点页（嵌入模式的 NotePageView，能直接改）。
//   · 点锚点词：进锚点页（挂了句子的跳到那一句）。点锚点意图还是进画线模式（这时候什么都不出），Ctrl+点击它才进锚点页。
//   以前停上去会让原文当场拼成那句锚点句（「浓缩」，condense.ts），2026-12-09 去掉了：在右侧栏这种窄的地方整段重排、
//     锚点词被挤走、拼出来的字跑出栏外。主人：「要不取消掉原文中冒出锚点句那种其实有点奇怪的功能」。
//   浮窗点外面或按 Esc 关；从它里面再弹出来的菜单、列表里点不算外面（Floating.tsx）。
// ══════════════════════════════════════════════

import { useContext, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Copy, ListChecks, MoreHorizontal, PanelRight, Plus, Unlink } from 'lucide-react'
import PageIcon from '../PageIcon'
import { fetchAnchorSentences, fetchNotePage, updateNotePage } from '../../../lib/notes-api'
import Floating from '../Floating'
import { pageTitle } from '../note-model'
import { NoteTreeContext } from '../note-tree-context'
import NotePageView from '../NotePageView'
import { announceAnchorUnused, announceIndexChanged, openNotePage, useNotePagesMap } from '../notes-store'
import PopMenu from '../PopMenu'
import SentenceChooser from '../SentenceChooser'
import { AnchorMark } from './anchor-mark'
import { anchorHlAtDom, anchorUsedIn, formatAnchorHl, parseAnchorHl, sentenceAround, setAnchorHlValue, unmarkAnchor } from './anchor-highlight'
import { drawingIntentId, linedText, removeAnchorIntent, setIntentSentence } from './anchor-intent'
import { writeAnchorSentence } from './anchor-sentence-store'
import type { NoteEditorInstance } from './note-schema'
import { TOUCH_NOTES } from '../touch-notes'

/** 停这么久出锚点浮窗（几乎是马上；只是不让划过去的鼠标把窗口带出来） */
const PEEK_HOVER_MS = 120
/** 停出来的浮窗：离开以后隔这么久收起（中间进了浮窗就不收） */
const PEEK_LEAVE_MS = 350

interface Target {
  readonly el: HTMLElement
  readonly anchorId: string
  readonly sentenceId: string
  /** 锚点意图的 id；原文里的锚点词是 '' */
  readonly intentId: string
}

/** 停出来的浮窗收不收：click = 点出来的，一直留着；在浮窗里点过、打过字的也留着 */
interface PeekHold { pinned: boolean; over: boolean }

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))
const noop = () => {}

const HOVER_SELECTOR = '.nt-anchor-hl, .nt-anchor-intent'

/** 鼠标底下的锚点词 / 锚点意图，读成 Target 的那几样；还没选锚点的意图、不是这两样的返回 null */
function readTarget(el: HTMLElement): Target | null {
  if (el.classList.contains('nt-anchor-intent')) {
    const anchorId = el.getAttribute('data-intent-anchor') ?? ''
    const intentId = el.getAttribute('data-intent-id') ?? ''
    if (!anchorId || !intentId) return null
    return { el, anchorId, sentenceId: el.getAttribute('data-sentence-id') ?? '', intentId }
  }
  const { anchorId, sentenceId } = parseAnchorHl(el.getAttribute('data-value'))
  return anchorId ? { el, anchorId, sentenceId, intentId: '' } : null
}

export function AnchorHoverPanel({ editor, pageId, readOnly, onError }: {
  readonly editor: NoteEditorInstance
  /** 正在看的这一页 */
  readonly pageId: string
  readonly readOnly: boolean
  /** 右侧栏开着（以前那时候不出面板；现在浮窗是点出来的，开着也照样出） */
  readonly disabled?: boolean
  readonly onError: (message: string) => void
}) {
  const [target, setTarget] = useState<Target | null>(null)
  const timers = useRef<{ hide: number | null; peek: number | null }>({ hide: null, peek: null })
  const hold = useRef<PeekHold>({ pinned: false, over: false })
  const clearTimer = (k: 'hide' | 'peek') => {
    const t = timers.current
    if (t[k] != null) { window.clearTimeout(t[k]); t[k] = null }
  }
  /** 停出来、还没留住的浮窗：过一会儿收起（这期间鼠标进了浮窗就不收） */
  const leaveSoon = () => {
    clearTimer('hide')
    timers.current.hide = window.setTimeout(() => {
      setTarget((cur) => (cur && (hold.current.pinned || hold.current.over) ? cur : null))
    }, PEEK_LEAVE_MS)
  }

  useEffect(() => {
    const dom = editor.prosemirrorView?.dom
    if (!dom) return
    const t = timers.current
    const clear = (k: 'hide' | 'peek') => { if (t[k] != null) { window.clearTimeout(t[k]); t[k] = null } }
    const onOver = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>(HOVER_SELECTOR) : null
      if (!el) return
      clear('hide')
      clear('peek')
      const found = readTarget(el)
      // 正在给哪个意图画线：什么都不出，免得挡着
      if (!found || drawingIntentId()) return
      // 停够 1.5 秒：出浮窗（已经开着一个留住了的就不换）
      t.peek = window.setTimeout(() => {
        if (!el.isConnected || drawingIntentId()) return
        setTarget((cur) => {
          if (cur && (cur.el === el || hold.current.pinned)) return cur
          hold.current = { pinned: false, over: false }
          return found
        })
      }, PEEK_HOVER_MS)
    }
    const onOut = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest(HOVER_SELECTOR)) return
      clear('peek')
      clear('hide')
      t.hide = window.setTimeout(() => {
        setTarget((cur) => (cur && (hold.current.pinned || hold.current.over) ? cur : null))
      }, PEEK_LEAVE_MS)
    }
    const onClick = (e: MouseEvent) => {
      // 点锚点意图 = 进 / 出画线模式（那个词自己管）：这里只把停出来的东西收掉
      const chip = e.target instanceof Element ? e.target.closest<HTMLElement>('.nt-anchor-intent') : null
      if (chip) {
        clear('peek')
        setTarget((cur) => (cur?.el === chip ? null : cur))
        return
      }
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.nt-anchor-hl') : null
      if (!el) return
      const { anchorId, sentenceId } = parseAnchorHl(el.getAttribute('data-value'))
      if (!anchorId) return
      // 拖着选了一段字的不算点
      const sel = editor.prosemirrorView?.state.selection
      if (!e.ctrlKey && !e.metaKey && sel && !sel.empty) return
      // 点一下 = 进锚点页（挂了句子的跳到那一句）
      e.preventDefault()
      clear('hide')
      clear('peek')
      hold.current = { pinned: false, over: false }
      setTarget(null)
      openNotePage(anchorId, sentenceId || undefined)
    }
    // 手机上（TOUCH_NOTES）没有悬停：点一下锚点词 = 出浮窗（窄屏上是贴底的面板），点外面或返回键关；
    //   进锚点页从浮窗里点名字或「更多」。这一下拦在抬手时：不落光标、不弹键盘，也不再有 click（电脑上的 click 是进锚点页）。
    //   锚点意图（紫色的词）点一下照旧是画线模式，长按出它自己的菜单（intent-chip.tsx）。
    let down: { x: number; y: number; at: number; el: HTMLElement } | null = null
    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches.length === 1 ? e.touches[0] : undefined
      const el = touch && e.target instanceof Element ? e.target.closest<HTMLElement>('.nt-anchor-hl') : null
      down = touch && el ? { x: touch.clientX, y: touch.clientY, at: performance.now(), el } : null
    }
    const onTouchEnd = (e: TouchEvent) => {
      const d = down
      down = null
      const touch = e.changedTouches[0]
      if (!d || !touch || Math.hypot(touch.clientX - d.x, touch.clientY - d.y) > 10 || performance.now() - d.at > 450) return
      const found = readTarget(d.el)
      if (!found || drawingIntentId()) return
      e.preventDefault()
      clear('hide')
      clear('peek')
      hold.current = { pinned: true, over: false }
      setTarget(found)
    }
    if (TOUCH_NOTES) {
      dom.addEventListener('touchstart', onTouchStart, { passive: true })
      dom.addEventListener('touchend', onTouchEnd, { passive: false })
    } else {
      dom.addEventListener('mouseover', onOver)
      dom.addEventListener('mouseout', onOut)
    }
    dom.addEventListener('click', onClick)
    return () => {
      dom.removeEventListener('touchstart', onTouchStart)
      dom.removeEventListener('touchend', onTouchEnd)
      dom.removeEventListener('mouseover', onOver)
      dom.removeEventListener('mouseout', onOut)
      dom.removeEventListener('click', onClick)
      clear('hide')
      clear('peek')
    }
  }, [editor])

  if (!target) return null
  return (
    <AnchorPeek
      key={`${target.anchorId}:${target.intentId || (target.el.getAttribute('data-value') ?? '')}`}
      editor={editor}
      pageId={pageId}
      target={target}
      readOnly={readOnly}
      onError={onError}
      onHover={(over) => {
        hold.current.over = over
        if (over) clearTimer('hide')
        else if (!hold.current.pinned) leaveSoon()
      }}
      onPin={() => { hold.current.pinned = true }}
      onClose={() => { hold.current = { pinned: false, over: false }; setTarget(null) }}
    />
  )
}

/** 浮窗顶栏左边：这个锚点别的说法。点进去打字回车添一个；这个词本身还不是的，给一个一点就添的 */
function AliasField({ anchorId, title, word, readOnly, onError }: {
  readonly anchorId: string
  readonly title: string
  readonly word: string
  readonly readOnly: boolean
  readonly onError: (message: string) => void
}) {
  const [aliases, setAliases] = useState<readonly string[] | null>(null)
  const [draft, setDraft] = useState('')
  useEffect(() => {
    let alive = true
    fetchNotePage(anchorId)
      .then((p) => { if (alive) setAliases(p.aliases) })
      .catch((e: unknown) => console.error('[Notes] 读锚点别的说法失败', e))
    return () => { alive = false }
  }, [anchorId])

  const known = (w: string) => w === title.trim() || (aliases ?? []).some((a) => a.toLowerCase() === w.toLowerCase())
  const add = async (raw: string) => {
    const w = raw.trim()
    if (!w || aliases == null || known(w)) { setDraft(''); return }
    const before = aliases
    const next = [...before, w]
    setAliases(next)
    setDraft('')
    try {
      await updateNotePage(anchorId, { aliases: next })
      announceIndexChanged()
    } catch (e) {
      setAliases(before)
      onError(`别的说法没存上：${errorText(e)}`)
    }
  }

  return (
    <div className="nt-peek-alias">
      {(aliases ?? []).map((a) => <span key={a} className="nt-peek-alias-chip">{a}</span>)}
      {!readOnly && aliases != null && word && !known(word) && (
        <button type="button" className="nt-peek-alias-add" data-tip={`把「${word}」记成这个锚点别的说法（「提到」里会按它找）`}
          onClick={() => { void add(word) }}>
          <Plus size={11} />{word}
        </button>
      )}
      {!readOnly && (
        <input
          className="nt-peek-alias-input"
          value={draft}
          placeholder={(aliases ?? []).length === 0 ? '输入别的说法' : '再添一个'}
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') { e.preventDefault(); void add(draft) }
          }}
        />
      )}
    </div>
  )
}

function AnchorPeek({ editor, pageId, target, readOnly, onError, onHover, onPin, onClose }: {
  readonly editor: NoteEditorInstance
  readonly pageId: string
  readonly target: Target
  readonly readOnly: boolean
  readonly onError: (message: string) => void
  /** 鼠标进 / 出浮窗（停出来的浮窗靠它决定收不收） */
  readonly onHover: (over: boolean) => void
  /** 在浮窗里点过、打过字：留住它 */
  readonly onPin: () => void
  readonly onClose: () => void
}) {
  const tree = useContext(NoteTreeContext)
  const meta = useNotePagesMap().get(target.anchorId)
  const title = meta ? pageTitle(meta) : '已删除的锚点'
  const isIntent = target.intentId !== ''
  // 浮窗贴着的那个元素：换了句子以后原文里的那个词会重画成新元素，这里跟着换（不然浮窗落空）
  const [el, setEl] = useState(target.el)
  const word = isIntent ? '' : (el.textContent ?? '').trim()
  const [text, setText] = useState('')
  const [saved, setSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const [sentenceId, setSentenceId] = useState(target.sentenceId)
  const [menuAt, setMenuAt] = useState<HTMLElement | null>(null)
  const [chooseAt, setChooseAt] = useState<HTMLElement | null>(null)
  const areaRef = useRef<HTMLTextAreaElement>(null)

  // 已经挂着一句：把它现在的字读出来
  useEffect(() => {
    if (!target.sentenceId) return
    let alive = true
    fetchAnchorSentences(target.anchorId)
      .then((list) => {
        const hit = list.find((s) => s.blockId === target.sentenceId)
        if (alive && hit) { setText(hit.text); setSaved(hit.text) }
      })
      .catch((e: unknown) => console.error('[Notes] 读这个词的锚点句失败', e))
    return () => { alive = false }
  }, [target.anchorId, target.sentenceId])

  // 输入框跟着内容长高
  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`
  }, [text])

  /** 把这个词（或这个意图）挂到某一句上（'' = 不挂句子） */
  const attach = (id: string) => {
    const view = editor.prosemirrorView
    if (!view) return
    const before = el.getBoundingClientRect()
    if (isIntent) {
      setIntentSentence(view, target.intentId, id)
    } else {
      const range = anchorHlAtDom(view, el)
      if (range) setAnchorHlValue(view, range.from, range.to, formatAnchorHl({ anchorId: target.anchorId, sentenceId: id }))
    }
    setSentenceId(id)
    // 原文里那个词重画了：找到新的那个（意图按 id 找；锚点词按新的记号值找，离原来最近的那个）
    window.requestAnimationFrame(() => {
      if (el.isConnected) return
      const found = isIntent
        ? [...view.dom.querySelectorAll<HTMLElement>(`.nt-anchor-intent[data-intent-id="${CSS.escape(target.intentId)}"]`)]
        : [...view.dom.querySelectorAll<HTMLElement>('.nt-anchor-hl')].filter((x) =>
          x.getAttribute('data-value') === formatAnchorHl({ anchorId: target.anchorId, sentenceId: id }))
      const dist = (x: HTMLElement) => {
        const r = x.getBoundingClientRect()
        return Math.abs(r.top - before.top) + Math.abs(r.left - before.left)
      }
      const next = found.sort((a, b) => dist(a) - dist(b))[0]
      if (next) setEl(next)
    })
  }

  const save = async () => {
    const next = text.trim()
    if (busy || next === saved.trim()) return
    if (!next && !sentenceId) return
    setBusy(true)
    try {
      const id = await writeAnchorSentence(target.anchorId, sentenceId, next)
      if (!sentenceId) attach(id)
      setSaved(next)
      announceIndexChanged()
    } catch (e) {
      onError(`锚点句没存上：${errorText(e)}`)
    } finally {
      setBusy(false)
    }
  }

  // 从这个锚点已有的句子里挑了一句：这个词就挂到那一句上
  const pickSentence = (id: string, picked: string) => {
    attach(id)
    setText(picked)
    setSaved(picked)
  }

  // 原文那句话本身就够好的时候：把这个词所在的那句原文（意图是它画了线的字）原样填进来，一个字不动，回车就存成锚点句
  const fillOriginal = () => {
    const view = editor.prosemirrorView
    let original = ''
    if (view && isIntent) original = linedText(view, target.intentId)
    else if (view) {
      const range = anchorHlAtDom(view, el)
      original = range ? sentenceAround(view, range.from) : ''
    }
    if (original) setText(original)
    areaRef.current?.focus()
  }

  const unlink = () => {
    const view = editor.prosemirrorView
    if (view && isIntent) {
      removeAnchorIntent(view, target.intentId)
      onClose()
      return
    }
    const range = view ? anchorHlAtDom(view, el) : null
    if (view && range) {
      unmarkAnchor(view, range.from, range.to)
      // 这一页上再没有这个锚点了：交给外面去查别的页、问要不要连锚点一起清掉
      if (!anchorUsedIn(view.state, target.anchorId)) announceAnchorUnused(target.anchorId, pageId)
    }
    onClose()
  }

  return (
    <Floating anchor={el} onClose={onClose} placement="top-start" fit width={480} className="nt-peek">
      <div className="nt-peek-body" onMouseEnter={() => onHover(true)} onMouseLeave={() => onHover(false)}
        onMouseDownCapture={onPin} onKeyDownCapture={onPin}>
      <div className="nt-peek-bar">
        <AliasField anchorId={target.anchorId} title={meta?.title ?? ''} word={word} readOnly={readOnly || !meta} onError={onError} />
        <div className="nt-peek-keys">
          <button type="button" className="nt-peek-key" disabled={!meta}
            onClick={() => { openNotePage(target.anchorId, sentenceId || undefined, { side: true }); onClose() }}>
            右侧打开
          </button>
          <button type="button" className="nt-peek-key nt-peek-more" aria-label="更多" onClick={(e) => setMenuAt(e.currentTarget)}>
            <MoreHorizontal size={14} />
          </button>
        </div>
      </div>

      <div className="nt-peek-sent">
        <div className="nt-peek-sent-head">
          <span className="nt-peek-label">{isIntent ? '这处锚点意图挂的锚点句' : `「${word}」在这里的锚点句`}</span>
          <span style={{ flex: 1 }} />
          {saved && text.trim() === saved.trim() && <span className="nt-anchor-pop-note">已存</span>}
          {!readOnly && meta && (
            <>
              <button type="button" className="nt-anchor-pop-fill" onMouseDown={(e) => e.preventDefault()}
                onClick={(e) => setChooseAt(e.currentTarget)}>
                <ListChecks size={11} />选一句
              </button>
              <button type="button" className="nt-anchor-pop-fill"
                data-tip={isIntent ? '把它画了线的原文原样填进来，一个字不动' : '把这个词所在的那句原文原样填进来，一个字不动'}
                onMouseDown={(e) => e.preventDefault()} onClick={fillOriginal}>
                {isIntent ? '用画线的原文' : '用这句原文'}
              </button>
            </>
          )}
        </div>
        <textarea
          ref={areaRef}
          className="nt-anchor-pop-input"
          rows={1}
          value={text}
          readOnly={readOnly || !meta}
          placeholder={isIntent ? '这段话的锚点句…（回车保存）' : '这个词在这里的锚点句…（回车保存）'}
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => { void save() }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void save()
            }
          }}
        />
      </div>

      {meta && (
        <div className="nt-peek-page">
          <button type="button" className="nt-peek-title" data-tip="打开这个锚点的页面"
            onClick={() => { openNotePage(target.anchorId, sentenceId || undefined); onClose() }}>
            <span className="nt-peek-title-icon"><PageIcon icon={meta.icon} fallback={<AnchorMark size={18} />} /></span>
            <span>{title}</span>
          </button>
          {tree ? (
            <NotePageView embedded pageId={target.anchorId} tree={tree} focus={null}
              onRestore={noop} onPurge={noop} onTrash={noop} onRevealChildren={noop} />
          ) : (
            <div className="nt-kind-note">在笔记里才能看到整页</div>
          )}
        </div>
      )}

      {menuAt && (
        <PopMenu
          anchor={menuAt}
          placement="bottom-end"
          onClose={() => setMenuAt(null)}
          items={[
            { key: 'open', label: '打开页面', icon: ArrowUpRight, hint: isIntent ? 'Ctrl+点击' : '点击', onSelect: () => { openNotePage(target.anchorId, sentenceId || undefined); onClose() } },
            { key: 'side', label: '在右侧栏打开', icon: PanelRight, onSelect: () => { openNotePage(target.anchorId, sentenceId || undefined, { side: true }); onClose() } },
            'sep',
            { key: 'copy', label: '复制锚点名', icon: Copy, onSelect: () => { void navigator.clipboard.writeText(title).catch(() => onError('复制不了')) } },
            ...(!readOnly ? ['sep' as const, { key: 'unlink', label: isIntent ? '删掉这个意图和它画的线' : '去掉这个词的锚点标记', icon: Unlink, danger: true, onSelect: unlink }] : []),
          ]}
        />
      )}
      {chooseAt && (
        <SentenceChooser anchorId={target.anchorId} at={chooseAt} current={sentenceId}
          onPick={pickSentence} onClose={() => setChooseAt(null)} />
      )}
      </div>
    </Floating>
  )
}
