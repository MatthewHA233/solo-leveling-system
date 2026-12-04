// ══════════════════════════════════════════════
// 鼠标停在一个高亮的锚点词上冒出来的小面板（样子学 LingFlow 的含义块悬浮窗：很小的一条，贴着词）：
//   上面一行是这个锚点的名字（点了去它的页面）；下面写这个词「在这里」的锚点句。
//   「用这句原文」= 把这个词所在的那句原文原样填进来（原文本身就够好的时候，一个字不用动）。
//   回车保存：还没有句子就在锚点页里新建一句，并把它挂到这个词上；已经有了就是改那一句（旧的那版锚点页里看得到）。
//   鼠标挪开就收起；正在里面打字的时候不收。
// ══════════════════════════════════════════════

import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, X } from 'lucide-react'
import { fetchAnchorSentences } from '../../../lib/notes-api'
import Floating from '../Floating'
import { pageTitle } from '../note-model'
import { announceAnchorUnused, announceIndexChanged, NOTES_INDEX_CHANGED_EVENT, openNotePage, useNotePagesMap } from '../notes-store'
import { AnchorMark } from './anchor-mark'
import { anchorHlAtDom, anchorUsedIn, formatAnchorHl, parseAnchorHl, sentenceAround, setAnchorHlValue, unmarkAnchor } from './anchor-highlight'
import { writeAnchorSentence } from './anchor-sentence-store'
import { sentenceMarksIn, setCondenseActive, setCondenseText, setCondenseTexts } from './condense'
import type { NoteEditorInstance } from './note-schema'

const SHOW_DELAY_MS = 220
const HIDE_DELAY_MS = 260

interface Target {
  readonly el: HTMLElement
  readonly anchorId: string
  readonly sentenceId: string
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function AnchorHoverPanel({ editor, pageId, readOnly, disabled, onError }: {
  readonly editor: NoteEditorInstance
  /** 正在看的这一页 */
  readonly pageId: string
  readonly readOnly: boolean
  /** 右侧栏开着：锚点句在那一栏里写，这个面板不出现 */
  readonly disabled: boolean
  readonly onError: (message: string) => void
}) {
  const [target, setTarget] = useState<Target | null>(null)
  const timers = useRef<{ show: number | null; hide: number | null }>({ show: null, hide: null })
  // 正在面板里打字 / 鼠标在面板上：不收
  const hold = useRef({ editing: false, over: false })

  useEffect(() => {
    const dom = editor.prosemirrorView?.dom
    if (!dom) return
    const t = timers.current
    const clear = (k: 'show' | 'hide') => { if (t[k] != null) { window.clearTimeout(t[k]); t[k] = null } }
    const onOver = (e: MouseEvent) => {
      const el = e.target instanceof Element ? e.target.closest<HTMLElement>('.nt-anchor-hl') : null
      if (!el) return
      clear('hide')
      clear('show')
      t.show = window.setTimeout(() => {
        const { anchorId, sentenceId } = parseAnchorHl(el.getAttribute('data-value'))
        if (anchorId && el.isConnected) setTarget((cur) => (cur?.el === el ? cur : { el, anchorId, sentenceId }))
      }, SHOW_DELAY_MS)
    }
    const onOut = (e: MouseEvent) => {
      if (!(e.target instanceof Element) || !e.target.closest('.nt-anchor-hl')) return
      clear('show')
      clear('hide')
      t.hide = window.setTimeout(() => { if (!hold.current.editing && !hold.current.over) setTarget(null) }, HIDE_DELAY_MS)
    }
    dom.addEventListener('mouseover', onOver)
    dom.addEventListener('mouseout', onOut)
    return () => {
      dom.removeEventListener('mouseover', onOver)
      dom.removeEventListener('mouseout', onOut)
      clear('show')
      clear('hide')
    }
  }, [editor])

  // 这一页上挂着锚点句的词：把它们的句子读出来交给「点字」（condense.ts），原文里撞上的字就会被点出来。
  //   进来读一次；哪一页存了正文（句子可能改了）再读。
  useEffect(() => {
    let alive = true
    let timer: number | null = null
    const load = async () => {
      const view = editor.prosemirrorView
      if (!view) return
      const marks = sentenceMarksIn(view.state)
      const anchors = [...new Set([...marks.values()].map((m) => m.anchorId))]
      const texts = new Map<string, string>()
      await Promise.all(anchors.map(async (anchorId) => {
        try {
          const byId = new Map((await fetchAnchorSentences(anchorId)).map((x) => [x.blockId, x.text]))
          marks.forEach((m, value) => { if (m.anchorId === anchorId && byId.has(m.sentenceId)) texts.set(value, byId.get(m.sentenceId) ?? '') })
        } catch (e) {
          console.error('[Notes] 读锚点句失败', anchorId, e)
        }
      }))
      const now = editor.prosemirrorView
      if (alive && now) setCondenseTexts(now, texts)
    }
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer)
      timer = window.setTimeout(() => { void load() }, 500)
    }
    void load()
    window.addEventListener(NOTES_INDEX_CHANGED_EVENT, schedule)
    return () => {
      alive = false
      if (timer != null) window.clearTimeout(timer)
      window.removeEventListener(NOTES_INDEX_CHANGED_EVENT, schedule)
    }
  }, [editor])

  if (!target || disabled) return null
  return (
    <Panel
      key={`${target.anchorId}:${target.sentenceId}:${target.el.getAttribute('data-value') ?? ''}`}
      editor={editor}
      pageId={pageId}
      target={target}
      readOnly={readOnly}
      onHold={(key, on) => { hold.current[key] = on }}
      onLeave={() => {
        const t = timers.current
        if (t.hide != null) window.clearTimeout(t.hide)
        t.hide = window.setTimeout(() => { if (!hold.current.editing && !hold.current.over) setTarget(null) }, HIDE_DELAY_MS)
      }}
      onEnter={() => {
        const t = timers.current
        if (t.hide != null) { window.clearTimeout(t.hide); t.hide = null }
      }}
      onError={onError}
      onClose={() => { hold.current.editing = false; hold.current.over = false; setTarget(null) }}
    />
  )
}

function Panel({ editor, pageId, target, readOnly, onHold, onEnter, onLeave, onError, onClose }: {
  readonly editor: NoteEditorInstance
  readonly pageId: string
  readonly target: Target
  readonly readOnly: boolean
  /** 告诉外面：正在面板里打字 / 鼠标在面板上（这两种时候不收） */
  readonly onHold: (key: 'editing' | 'over', on: boolean) => void
  readonly onEnter: () => void
  readonly onLeave: () => void
  readonly onError: (message: string) => void
  readonly onClose: () => void
}) {
  const meta = useNotePagesMap().get(target.anchorId)
  const [text, setText] = useState('')
  const [saved, setSaved] = useState('')
  const [busy, setBusy] = useState(false)
  const [sentenceId, setSentenceId] = useState(target.sentenceId)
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

  // 正在打的字马上交给「点字」：原文里撞上的字跟着变。没保存就关掉面板，退回已经存着的那一句
  const markValue = formatAnchorHl({ anchorId: target.anchorId, sentenceId })
  const latest = useRef({ markValue, saved })
  useEffect(() => { latest.current = { markValue, saved } })
  useEffect(() => {
    const view = editor.prosemirrorView
    if (view) setCondenseText(view, markValue, text)
  }, [editor, markValue, text])
  useEffect(() => () => {
    const view = editor.prosemirrorView
    if (view) setCondenseText(view, latest.current.markValue, latest.current.saved)
  }, [editor])
  // 面板开着（鼠标停在这个词上）的这段时间：它所在的那一段原文变成这句锚点句的样子；关了就恢复
  useEffect(() => {
    const view = editor.prosemirrorView
    if (view) setCondenseActive(view, markValue, target.el)
    return () => {
      const v = editor.prosemirrorView
      if (v) setCondenseActive(v, '')
    }
  }, [editor, markValue, target.el])

  // 输入框跟着内容长高
  useEffect(() => {
    const el = areaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`
  }, [text])

  const save = async () => {
    const next = text.trim()
    if (busy || next === saved.trim()) return
    if (!next && !sentenceId) return
    setBusy(true)
    try {
      const id = await writeAnchorSentence(target.anchorId, sentenceId, next)
      if (!sentenceId) {
        const view = editor.prosemirrorView
        const range = view ? anchorHlAtDom(view, target.el) : null
        if (view && range) setAnchorHlValue(view, range.from, range.to, formatAnchorHl({ anchorId: target.anchorId, sentenceId: id }))
        setSentenceId(id)
      }
      setSaved(next)
      announceIndexChanged()
    } catch (e) {
      onError(`锚点句没存上：${errorText(e)}`)
    } finally {
      setBusy(false)
    }
  }

  // 原文那句话本身就够好的时候：把这个词所在的那句原文原样填进来（一个字不动），回车就存成锚点句
  const fillOriginal = () => {
    const view = editor.prosemirrorView
    const range = view ? anchorHlAtDom(view, target.el) : null
    const original = view && range ? sentenceAround(view, range.from) : ''
    if (original) setText(original)
    areaRef.current?.focus()
  }

  const remove = () => {
    const view = editor.prosemirrorView
    const range = view ? anchorHlAtDom(view, target.el) : null
    if (view && range) {
      unmarkAnchor(view, range.from, range.to)
      // 这一页上再没有这个锚点了：交给外面去查别的页、问要不要连锚点一起清掉
      if (!anchorUsedIn(view.state, target.anchorId)) announceAnchorUnused(target.anchorId, pageId)
    }
    onClose()
  }

  return (
    <Floating anchor={target.el} onClose={onClose} placement="bottom-start" width={300} className="nt-anchor-pop">
      <div
        onMouseEnter={() => { onHold('over', true); onEnter() }}
        onMouseLeave={() => { onHold('over', false); onLeave() }}
      >
        <div className="nt-anchor-pop-head">
          <button type="button" className="nt-anchor-pop-name" data-tip="打开这个锚点的页面"
            onClick={() => { openNotePage(target.anchorId, sentenceId || undefined); onClose() }}>
            <AnchorMark size={12} />
            <span>{meta ? pageTitle(meta) : '已删除的锚点'}</span>
            <ArrowUpRight size={11} />
          </button>
          <span style={{ flex: 1 }} />
          {saved && text.trim() === saved.trim() && <span className="nt-anchor-pop-note">已存</span>}
          {!readOnly && meta && (
            <button type="button" className="nt-anchor-pop-fill" data-tip="把这个词所在的那句原文原样填进来，一个字不动"
              onMouseDown={(e) => e.preventDefault()} onClick={fillOriginal}>
              用这句原文
            </button>
          )}
          {!readOnly && (
            <button type="button" className="nt-anchor-pop-x" data-tip="去掉这个词的锚点标记（锚点和它的句子还在）" onClick={remove}>
              <X size={11} />
            </button>
          )}
        </div>
        <textarea
          ref={areaRef}
          className="nt-anchor-pop-input"
          rows={1}
          value={text}
          readOnly={readOnly || !meta}
          placeholder="这个词在这里的锚点句…（回车保存）"
          spellCheck={false}
          onChange={(e) => setText(e.target.value)}
          onFocus={() => onHold('editing', true)}
          onBlur={() => { onHold('editing', false); void save() }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void save()
            }
          }}
        />
      </div>
    </Floating>
  )
}
