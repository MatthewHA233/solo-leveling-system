// ══════════════════════════════════════════════
// 笔记的块编辑器（BlockNote）：/ 斜杠菜单、⋮⋮ 拖拽、Tab 缩进、折叠块、待办、代码高亮、表格、图片……
//   · 每个页面一个编辑器实例（外面按页面 id 换 key），撤销历史不串页
//   · 只负责编辑：内容变了通知外面（onChange），保存节奏由页面统一管
//   · 图片 / 文件上传到本地附件目录，正文里存 note-asset://，显示时换成本地 API 地址
//   · # 引用锚点（没有就地新建）；选中文字点「批注」= 涂上这片字、在后面写下想法（Ctrl+Shift+M）
// ══════════════════════════════════════════════

import '@blocknote/mantine/style.css'
import { NOTE_EDITOR_THEME } from './editor-theme'
import { useCallback, useContext, useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { filterSuggestionItems, fragmentToBlocks, insertOrUpdateBlockForSlashMenu } from '@blocknote/core'
import { zh } from '@blocknote/core/locales'
import { syntaxHighlighter } from '@blocknote/code-block'
import { BlockNoteView } from '@blocknote/mantine'
import {
  FilePanelController, FormattingToolbar, FormattingToolbarController, getDefaultReactSlashMenuItems, getFormattingToolbarItems,
  SideMenuController, SuggestionMenuController, useBlockNoteEditor, useComponentsContext, useCreateBlockNote, useEditorState,
  type DefaultReactSuggestionItem,
} from '@blocknote/react'
import { CircleHelp, Columns2, Columns3, Columns4, Eraser, FilePlus2, FileText, Hash, Lightbulb, MessageSquareQuote, Plus, Quote } from 'lucide-react'
import { fetchNotePage, resolveNoteAssetUrl, updateNotePage, uploadNoteAsset, type NotePageMeta } from '../../../lib/notes-api'
import MoveToPicker from '../MoveToPicker'
import { makeImageFilePanel } from './ImageFilePanel'
import PageIcon from '../PageIcon'
import { ancestorsOf, blocksToText, pageTitle } from '../note-model'
import { guardSuggestionScroll } from './suggestion-scroll-guard'
import { announceIndexChanged, flushOpenPage, getNotePagesMap, openNotePage, setBlockDropHandler } from '../notes-store'
import { baseOf, saveEdited } from '../page-sync'
import { NoteSideMenu } from './BlockActionsMenu'
import { NoteContextMenu } from './NoteContextMenu'
import { AnchorHoverPanel } from './AnchorHoverPanel'
import { IntentInk } from './intent-ink'
import { markAnchor, selectionForAnchor } from './anchor-highlight'
import { AnchorMark } from './anchor-mark'
import { inlineToPlainText, NoteBlockActionsContext, withoutIds, type NoteBlockActions } from './block-actions'
import { insertColumns, noteDropCursor } from './columns'
import { noteSchema, type NoteEditorInstance, type NotePartialBlock } from './note-schema'
import { insertAnchorIntentAndPick } from './anchor-intent'
import { CJK_SLASH, isEmptyLine, withPinyinAliases } from './slash-aliases'
import { TOUCH_NOTES } from '../touch-notes'
import { TouchEditTail, TouchEditTools } from './touch-edit-tools'
import {
  insertThought, removeSelectionFromThought, removeThought,
  placeCursor, ThoughtExtension, thoughtsLightingSelection, thoughtWordsAtSelection,
} from './thought-marks'

/** 连着打两个开括号（全角 【【 或半角 [[，混着打也行）= 放一个锚点 */
const OPEN_BRACKETS = '【['

/** 正要打的这个开括号前面，是不是已经有一个开括号了 */
function afterOpenBracket(tr: { selection: { empty: boolean; $from: { nodeBefore: { text?: string | null } | null } } }): boolean {
  const before = tr.selection.$from.nodeBefore?.text ?? ''
  return tr.selection.empty && before !== '' && OPEN_BRACKETS.includes(before.slice(-1))
}

const NOTE_DICTIONARY = {
  ...zh,
  placeholders: {
    ...zh.placeholders,
    default: '输入文字；按 / 插入块，@ 链接页面，# 引用锚点',
    anchorSentence: '写一句锚点句',
    topic: '问一个问题，比如「它是什么」',
    rawMd: '',
    transcriptLine: '',
  },
}

/** @ / # 菜单最多列几条 */
const MENTION_LIMIT = 12

export interface NoteEditorProps {
  readonly pageId: string
  /** 这一页的种类：锚点页的斜杠菜单里多一项「锚点句」 */
  readonly pageKind: string
  readonly initialContent: readonly unknown[]
  readonly readOnly: boolean
  /** 内容变了（外面决定什么时候存） */
  readonly onChange: () => void
  /** 编辑器建好后交给外面（保存时读 document、标题回车时聚焦） */
  readonly onReady: (editor: NoteEditorInstance | null) => void
  /** 在当前页下建子页面（斜杠菜单「子页面」/ @ 菜单「新建」/ 块转成页面用） */
  readonly onCreateChildPage: (init?: { title?: string; icon?: string }) => Promise<NotePageMeta | null>
  /** 新建一个锚点（# 菜单里敲了个还没有的词） */
  readonly onCreateAnchor: (title: string) => Promise<NotePageMeta | null>
  /** 块菜单里跨页面的操作失败了（移动到、转成页面） */
  readonly onError: (message: string) => void
  /** 右侧栏（你的那一栏）开着没有：开着时锚点句在栏里写，不弹悬浮面板 */
  readonly sideOpen?: boolean
}

export default function NoteEditor({ pageId, pageKind, initialContent, readOnly, onChange, onReady, onCreateChildPage, onCreateAnchor, onError, sideOpen }: NoteEditorProps) {
  const editor = useCreateBlockNote({
    schema: noteSchema,
    dictionary: NOTE_DICTIONARY,
    // 空数组会让 BlockNote 报错：没内容就交给它建一个空段落
    initialContent: initialContent.length > 0 ? (initialContent as NotePartialBlock[]) : undefined,
    uploadFile: async (file: File) => (await uploadNoteAsset(file, pageId)).url,
    resolveFileUrl: async (url: string) => resolveNoteAssetUrl(url),
    extensions: [syntaxHighlighter, ThoughtExtension()],
    tabBehavior: 'prefer-indent',
    // 落点线：信号橙；拖到块的左右边缘画竖线 = 放成并排分栏（见 columns.ts）
    dropCursor: noteDropCursor,
  }, [])

  useEffect(() => {
    onReady(editor)
    return () => onReady(null)
  }, [editor, onReady])

  // 图片块的上传面板（ImageFilePanel.tsx）：组件要稳定，换页才换
  const imageFilePanel = useMemo(() => makeImageFilePanel(pageId), [pageId])

  // 提示菜单的滚动闸（见 suggestion-scroll-guard.ts）：编辑器挂上页面以后才有插件视图
  useEffect(() => {
    let dispose: (() => void) | null = null
    const install = () => {
      if (dispose || !editor.prosemirrorView) return
      dispose = guardSuggestionScroll(editor.prosemirrorView)
    }
    install()
    const offMount = editor.onMount(install)
    return () => { offMount(); dispose?.() }
  }, [editor])

  const createChildFromSlash = useCallback(async () => {
    const page = await onCreateChildPage()
    if (!page) return
    insertOrUpdateBlockForSlashMenu(editor, { type: 'pageLink', props: { pageId: page.id } })
    // 和 Notion 一样建完直接进新页面（本页的改动在离开时会存掉）
    openNotePage(page.id)
  }, [editor, onCreateChildPage])

  const getSlashItems = useCallback(async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const dict = editor.dictionary.slash_menu
    // 分页符是给导出 PDF 用的，笔记里用不上
    const base = getDefaultReactSlashMenuItems(editor)
      .filter((it) => it.title !== dict.page_break.title)
      .map(withPinyinAliases)
    const callout: DefaultReactSuggestionItem = {
      title: '提示框',
      subtext: '带图标和色调的醒目段落',
      aliases: ['callout', 'tip', 'note', 'tishi', '提示', '标注', '注意'],
      group: dict.quote.group,
      icon: <Lightbulb size={18} />,
      onItemClick: () => { insertOrUpdateBlockForSlashMenu(editor, { type: 'callout' }) },
    }
    const subPage: DefaultReactSuggestionItem = {
      title: '子页面',
      subtext: '在这一页里新建一个子页面',
      aliases: ['page', 'subpage', 'yemian', 'ziyemian', 'zym', '页面', '子页', '新页面'],
      group: '页面',
      icon: <FilePlus2 size={18} />,
      onItemClick: () => { void createChildFromSlash() },
    }
    // 提示框紧跟在「引用」后面（同组才不会被拆成两段）
    const quoteAt = base.findIndex((it) => it.title === dict.quote.title)
    const items = quoteAt >= 0
      ? [...base.slice(0, quoteAt + 1), callout, ...base.slice(quoteAt + 1)]
      : [...base, callout]
    const columnItems: DefaultReactSuggestionItem[] = ([2, 3, 4] as const).map((n) => ({
      title: `${['两', '三', '四'][n - 2]}栏`,
      subtext: `并排的 ${n} 栏；也可以把块拖到另一块的左右边缘`,
      aliases: ['column', 'columns', 'fenlan', 'fl', 'lan', `${n}lan`, '分栏', '并排', `${n}栏`],
      group: '布局',
      icon: n === 2 ? <Columns2 size={18} /> : n === 3 ? <Columns3 size={18} /> : <Columns4 size={18} />,
      onItemClick: () => insertColumns(editor, n),
    }))
    const thought: DefaultReactSuggestionItem = {
      title: '批注',
      subtext: '在这里写下你的想法（选中一片字再点工具条上的「批注」，可以连原文一起涂上）',
      aliases: ['thought', 'note', 'pizhu', 'pz', 'xiangfa', '想法', '想法卡片', '批注'],
      group: '锚点与批注',
      icon: <MessageSquareQuote size={18} />,
      onItemClick: () => { insertThought(editor.prosemirrorView) },
    }
    const sentence: DefaultReactSuggestionItem = {
      title: '锚点句',
      subtext: '这个锚点里的一条句子，可以一版版改，旧的留着',
      aliases: ['sentence', 'anchor', 'maodian', 'maodianju', 'mdj', '锚点', '句子'],
      group: '锚点与批注',
      icon: <Quote size={18} />,
      onItemClick: () => { insertOrUpdateBlockForSlashMenu(editor, { type: 'anchorSentence' }) },
    }
    const topic: DefaultReactSuggestionItem = {
      title: '话题',
      subtext: '一个问句，底下挂回答它的锚点句，还能再拆出更细的问句',
      aliases: ['topic', 'question', 'huati', 'ht', 'wenti', 'wt', '话题', '问题', '问句'],
      group: '锚点与批注',
      icon: <CircleHelp size={18} />,
      onItemClick: () => { insertOrUpdateBlockForSlashMenu(editor, { type: 'topic' }) },
    }
    const anchorIntent: DefaultReactSuggestionItem = {
      title: '锚点意图',
      subtext: '原文里没有那个词时用它：选一个锚点，再给相关的句子画上波浪线',
      aliases: ['intent', 'yitu', 'yt', 'maodianyitu', 'mdyt', '意图', '锚点意图', '画线'],
      group: '锚点与批注',
      icon: <Hash size={18} />,
      onItemClick: () => { insertAnchorIntentAndPick(editor.prosemirrorView) },
    }
    const anchorItems = pageKind === 'anchor' ? [topic, sentence, thought, anchorIntent] : [thought, anchorIntent]
    return filterSuggestionItems([...items, ...anchorItems, subPage, ...columnItems], query)
  }, [editor, createChildFromSlash, pageKind])

  const getMentionItems = useCallback(async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const pages = getNotePagesMap()
    const q = query.trim().toLowerCase()
    const matched = [...pages.values()]
      .filter((p) => p.id !== pageId && (!q || pageTitle(p).toLowerCase().includes(q)))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, MENTION_LIMIT)
    const insertMention = (id: string) => {
      editor.insertInlineContent([{ type: 'pageMention', props: { pageId: id } }, ' '])
    }
    const items: DefaultReactSuggestionItem[] = matched.map((p) => ({
      title: pageTitle(p),
      subtext: ancestorsOf(p.id, pages).map((a) => pageTitle(a)).join(' / ') || undefined,
      group: '链接到页面',
      icon: p.icon ? <span className="nt-suggest-emoji"><PageIcon icon={p.icon} /></span> : <FileText size={16} />,
      onItemClick: () => insertMention(p.id),
    }))
    if (q) {
      items.push({
        title: `新建子页面「${query.trim()}」`,
        group: '新建',
        icon: <Plus size={16} />,
        onItemClick: () => {
          void onCreateChildPage({ title: query.trim() }).then((p) => { if (p) insertMention(p.id) })
        },
      })
    }
    return items
  }, [editor, pageId, onCreateChildPage])

  // 【【 或 [[（全角半角都认）：在自己写的话里放一个锚点。列出已有的锚点；敲的词还没有，就给一项「新建锚点」。
  //   放进去的是那个词本身，带着锚点的高亮（和 Ctrl+Shift+R 标出来的一样），前面不带 #。
  const getAnchorItems = useCallback(async (query: string): Promise<DefaultReactSuggestionItem[]> => {
    const pages = getNotePagesMap()
    const q = query.trim().toLowerCase()
    const anchors = [...pages.values()].filter((p) => p.kind === 'anchor' && p.id !== pageId)
    const matched = anchors
      .filter((p) => !q || pageTitle(p).toLowerCase().includes(q))
      // 开头就对上的排前面，其次是最近动过的
      .sort((a, b) => {
        const aHead = pageTitle(a).toLowerCase().startsWith(q) ? 0 : 1
        const bHead = pageTitle(b).toLowerCase().startsWith(q) ? 0 : 1
        return aHead - bHead || b.updatedAt.localeCompare(a.updatedAt)
      })
      .slice(0, MENTION_LIMIT)
    const insertRef = (id: string, title: string) => {
      const view = editor.prosemirrorView
      if (!view) return
      // 菜单已经把第二个括号和后面敲的字删掉了，前面还剩第一个括号：一起拿掉
      const { from } = view.state.selection
      if (from > 0 && OPEN_BRACKETS.includes(view.state.doc.textBetween(from - 1, from))) {
        view.dispatch(view.state.tr.delete(from - 1, from))
      }
      // 在批注的话里放锚点：这个词仍然算批注的话
      const thought = thoughtWordsAtSelection(view.state)
      editor.insertInlineContent([{ type: 'text', text: title, styles: { anchorHl: id, ...(thought ? { thought } : {}) } }])
      announceIndexChanged()
    }
    const items: DefaultReactSuggestionItem[] = matched.map((p) => ({
      title: `#${pageTitle(p)}`,  // 菜单是文字外面：带 #，一眼看出是锚点
      subtext: ancestorsOf(p.id, pages).map((a) => pageTitle(a)).join(' / ') || undefined,
      group: '锚点',
      icon: p.icon ? <span className="nt-suggest-emoji"><PageIcon icon={p.icon} /></span> : <Hash size={16} />,
      onItemClick: () => insertRef(p.id, pageTitle(p)),
    }))
    const exact = anchors.some((p) => pageTitle(p).toLowerCase() === q)
    if (q && !exact) {
      items.push({
        title: `新建锚点「${query.trim()}」`,
        group: '新建',
        icon: <Plus size={16} />,
        onItemClick: () => {
          void onCreateAnchor(query.trim()).then((p) => { if (p) insertRef(p.id, pageTitle(p)) })
        },
      })
    }
    return items
  }, [editor, pageId, onCreateAnchor])

  // ── 块菜单（⋮⋮）里要碰页面 / 网络的动作 ──

  const [moveReq, setMoveReq] = useState<{ blockIds: readonly string[]; anchor: DOMRect } | null>(null)
  // 正文的右键菜单开在哪（手机上从键盘上面那一条的「更多」开，见 actions.openMenu）
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null)

  const duplicate = useCallback((blockIds: readonly string[]) => {
    const blocks = blockIds.map((id) => editor.getBlock(id)).filter((b) => b !== undefined)
    const last = blocks[blocks.length - 1]
    if (!last) return
    const copies = editor.insertBlocks(blocks.map(withoutIds) as NotePartialBlock[], last, 'after')
    const lastCopy = copies[copies.length - 1]
    try {
      if (lastCopy) editor.setTextCursorPosition(lastCopy, 'end')
    } catch {
      // 图片 / 分割线这类没有文字的块放不了光标，复制本身已经成了
    }
  }, [editor])

  const turnIntoPage = useCallback(async (blockId: string) => {
    const block = editor.getBlock(blockId)
    if (!block) return
    const icon = block.type === 'callout' ? block.props.emoji : undefined
    const page = await onCreateChildPage({ title: inlineToPlainText(block.content).trim(), icon })
    if (!page) return
    // 子块搬进新页面当正文；写失败就别动原块，免得内容两头都没了
    if (block.children.length > 0) {
      try {
        await updateNotePage(page.id, { content: block.children, contentText: blocksToText(block.children) })
      } catch (e) {
        onError(`转成页面失败：${e instanceof Error ? e.message : String(e)}`)
        return
      }
    }
    editor.replaceBlocks([blockId], [{ type: 'pageLink', props: { pageId: page.id } }])
  }, [editor, onCreateChildPage, onError])

  const moveBlocksTo = useCallback(async (blockIds: readonly string[], targetId: string) => {
    const blocks = blockIds.map((id) => editor.getBlock(id)).filter((b) => b !== undefined)
    if (blocks.length === 0) return
    try {
      // 追加到目标页末尾（直接改它存着的正文；开着的话先让它存掉，存的时候带着读到的那一版，见 page-sync.ts）；先写成功再从这里删
      await flushOpenPage(targetId)
      const target = await fetchNotePage(targetId)
      const content = [...target.content, ...blocks.map(withoutIds)]
      await saveEdited(targetId, baseOf(target), content)
      editor.removeBlocks(blocks.map((b) => b.id))
    } catch (e) {
      onError(`移动失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }, [editor, onError])

  // ── 把选中的词原地标成锚点（Ctrl+Shift+R）──
  //   词本身就是锚点的名字：已经有同名的锚点就用它，没有就新建一个；原文的字不变，只是被高亮。
  //   这个词在这里的锚点句不写在原文里，鼠标停在词上、在冒出来的小面板里写（AnchorHoverPanel.tsx）。
  const makeAnchorFromSelection = useCallback(async () => {
    const view = editor.prosemirrorView
    const picked = view ? selectionForAnchor(view.state) : null
    if (!view || !picked) return
    const wanted = picked.text.toLowerCase()
    const existing = [...getNotePagesMap().values()]
      .find((p) => p.kind === 'anchor' && p.id !== pageId && pageTitle(p).trim().toLowerCase() === wanted)
    const anchor = existing ?? await onCreateAnchor(picked.text)
    if (!anchor) return
    // 新建锚点要等一下：这期间正文要是变了（选的那片字不在原处了），就不标
    if (view.state.doc.textBetween(picked.from, Math.min(picked.to, view.state.doc.content.size), ' ') !== picked.text) return
    if (markAnchor(view, picked.from, picked.to, anchor.id)) announceIndexChanged()
  }, [editor, pageId, onCreateAnchor])

  // 把正在拖的块丢到侧栏某个页面上：移到那一页（拖到当前页自己身上不算）
  useEffect(() => setBlockDropHandler((targetId) => {
    if (targetId === pageId || readOnly) return
    const slice = editor.prosemirrorView.dragging?.slice
    if (!slice) return
    let ids: string[] = []
    try {
      ids = fragmentToBlocks(slice.content).map((b) => b.id)
    } catch {
      return
    }
    if (ids.length > 0) void moveBlocksTo(ids, targetId)
  }), [editor, pageId, readOnly, moveBlocksTo])

  const actions = useMemo<NoteBlockActions>(() => ({
    duplicate,
    turnIntoPage: (id) => { void turnIntoPage(id) },
    openMoveTo: (blockIds) => {
      const first = blockIds[0]
      const el = first ? document.querySelector(`.nt-editor [data-node-type="blockOuter"][data-id="${first}"]`) : null
      const anchor = el?.getBoundingClientRect() ?? new DOMRect(window.innerWidth / 2 - 170, window.innerHeight / 3, 0, 0)
      setMoveReq({ blockIds, anchor })
    },
    makeAnchorFromSelection: () => { void makeAnchorFromSelection() },
    // 手机上长按正文是系统的选字和复制粘贴，右键菜单改从键盘上面那一条的「更多」开（touch-edit-tools.tsx）
    ...(TOUCH_NOTES ? { openMenu: (x: number, y: number) => setCtxMenu({ x, y }) } : {}),
  }), [duplicate, turnIntoPage, makeAnchorFromSelection])

  // 右键：不要浏览器自带的那个菜单，换成照 Notion 的块菜单（NoteContextMenu.tsx）。
  //   点在已有的选区里面：选区不动，菜单作用在选中的东西上；点在别处：先把光标落到点的位置。
  const openContextMenu = (e: MouseEvent<HTMLDivElement>) => {
    const view = editor.prosemirrorView
    if (!view || !(e.target instanceof Node) || !view.dom.contains(e.target)) return
    e.preventDefault()
    const hit = view.posAtCoords({ left: e.clientX, top: e.clientY })
    const { from, to, empty } = view.state.selection
    const inside = hit != null && !empty && hit.pos >= from && hit.pos <= to
    if (hit && !inside) placeCursor(view, hit.pos)
    setCtxMenu({ x: e.clientX, y: e.clientY })
  }

  // Ctrl+Shift+M 批注；Ctrl+D 创建副本（Notion 的快捷键）：有多选复制整片，没有就复制光标所在的块
  const onKeyDownCapture = (e: KeyboardEvent<HTMLDivElement>) => {
    if (readOnly || !(e.ctrlKey || e.metaKey) || e.altKey) return
    // Ctrl+Shift+R：选中的词标成锚点（顺手挡住 WebView 的强制刷新）
    if (e.shiftKey && e.key.toLowerCase() === 'r') {
      e.preventDefault()
      e.stopPropagation()
      void makeAnchorFromSelection()
      return
    }
    if (e.shiftKey && e.key.toLowerCase() === 'm') {
      e.preventDefault()
      e.stopPropagation()
      insertThought(editor.prosemirrorView)
      return
    }
    if (e.shiftKey || e.key.toLowerCase() !== 'd') return
    e.preventDefault()
    e.stopPropagation()
    const selected = editor.getSelection()?.blocks
    duplicate(selected && selected.length > 0 ? selected.map((b) => b.id) : [editor.getTextCursorPosition().block.id])
  }

  return (
    <NoteBlockActionsContext.Provider value={readOnly ? null : actions}>
      {/* 手机上不接长按：那里长按是系统的选字、复制粘贴，菜单从键盘上面那一条的「更多」开 */}
      <div onKeyDownCapture={onKeyDownCapture} onContextMenu={readOnly || TOUCH_NOTES ? undefined : openContextMenu}>
        {/* 锚点意图画的线和箭头（手画的样子），叠在正文上 */}
        <IntentInk />
        <BlockNoteView
          editor={editor}
          theme={NOTE_EDITOR_THEME}
          editable={!readOnly}
          slashMenu={false}
          sideMenu={false}
          formattingToolbar={false}
          filePanel={false}
          onChange={onChange}
          className="nt-editor"
        >
          <SideMenuController sideMenu={NoteSideMenu} />
          <FilePanelController filePanel={imageFilePanel} />
          <SuggestionMenuController triggerCharacter="/" getItems={getSlashItems} />
          <SuggestionMenuController triggerCharacter={CJK_SLASH} getItems={getSlashItems} shouldOpen={isEmptyLine} />
          <SuggestionMenuController triggerCharacter="@" getItems={getMentionItems} />
          <SuggestionMenuController triggerCharacter="【" getItems={getAnchorItems} shouldOpen={afterOpenBracket} />
          <SuggestionMenuController triggerCharacter="[" getItems={getAnchorItems} shouldOpen={afterOpenBracket} />
          <FormattingToolbarController formattingToolbar={NoteFormattingToolbar} />
        </BlockNoteView>
        <AnchorHoverPanel editor={editor} pageId={pageId} readOnly={readOnly} disabled={sideOpen === true} onError={onError} />
      </div>
      {ctxMenu && (
        <NoteContextMenu
          editor={editor}
          at={ctxMenu}
          onMakeAnchor={() => { void makeAnchorFromSelection() }}
          onError={onError}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {moveReq && (
        <MoveToPicker
          anchor={moveReq.anchor}
          excludeId={pageId}
          onPick={(target) => { void moveBlocksTo(moveReq.blockIds, target) }}
          onClose={() => setMoveReq(null)}
        />
      )}
    </NoteBlockActionsContext.Provider>
  )
}

// ── 选中文字时的工具条：自带的那些键 + 「批注」 ──

function NoteFormattingToolbar() {
  return (
    <FormattingToolbar>
      {TOUCH_NOTES && <TouchEditTools key="touchTools" />}
      {TOUCH_NOTES && <AnchorButton key="anchorButton" />}
      {TOUCH_NOTES && <ThoughtButton key="thoughtButton" />}
      {getFormattingToolbarItems()}
      {!TOUCH_NOTES && <ThoughtButton key="thoughtButton" />}
      {!TOUCH_NOTES && <AnchorButton key="anchorButton" />}
      {TOUCH_NOTES && <TouchEditTail key="touchTail" />}
    </FormattingToolbar>
  )
}

/** 选中的词原地标成锚点 */
function AnchorButton() {
  const Components = useComponentsContext()
  const editor = useBlockNoteEditor()
  const actions = useContext(NoteBlockActionsContext)
  const can = useEditorState({
    editor,
    selector: ({ editor: ed }) => ed.isEditable && selectionForAnchor(ed.prosemirrorState) != null,
  })
  if (!Components || !can || !actions?.makeAnchorFromSelection) return null
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="设为锚点"
      mainTooltip="设为锚点：选中的词原地成为一个锚点，高亮出来；它在这里的锚点句，鼠标停在词上再写"
      secondaryTooltip="Ctrl+Shift+R"
      onClick={actions.makeAnchorFromSelection}
      icon={<AnchorMark size={16} />}
    />
  )
}

/**
 * 批注的键：
 *   · 批注：在这里放下一条锚点意图，接着打的字就是批注
 *   · 删掉这条批注：选中的是某条批注的话
 *   · 去掉涂色：选中的字上还留着以前涂的颜色（现在批注不再涂原文了，老的可以这样清掉）
 */
function ThoughtButton() {
  const Components = useComponentsContext()
  const editor = useBlockNoteEditor()
  const state = useEditorState({
    editor,
    selector: ({ editor: ed }) => {
      if (!ed.isEditable) return undefined
      const pm = ed.prosemirrorState
      return { words: thoughtWordsAtSelection(pm), lit: thoughtsLightingSelection(pm)[0] ?? '' }
    },
  })
  if (!Components || state === undefined) return null
  const view = editor.prosemirrorView
  const Button = Components.FormattingToolbar.Button
  if (state.words) {
    return (
      <Button
        className="bn-button"
        label="删掉这条批注"
        mainTooltip="删掉这条批注"
        isSelected
        onClick={() => removeThought(view, state.words)}
        icon={<MessageSquareQuote size={16} />}
      />
    )
  }
  return (
    <>
      <Button
        className="bn-button"
        label="批注"
        mainTooltip="批注：在这里放下一条锚点意图，写下你的想法"
        secondaryTooltip="Ctrl+Shift+M"
        onClick={() => { insertThought(view) }}
        icon={<MessageSquareQuote size={16} />}
      />
      {state.lit && (
        <Button
          className="bn-button"
          label="去掉涂色"
          mainTooltip="去掉这片字上以前涂的颜色（批注还在）"
          onClick={() => removeSelectionFromThought(view, state.lit)}
          icon={<Eraser size={16} />}
        />
      )}
    </>
  )
}
