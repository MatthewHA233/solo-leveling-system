// ══════════════════════════════════════════════
// 正文里的右键菜单（照 Notion）：不用浏览器自带的那个。
//   上半：和文字有关的（剪切 / 复制 / 粘贴、批注、插入锚点意图、设为锚点）
//   下半：和块有关的（删除 / 创建副本 / 转换成 ▸ / 移动到），作用在光标所在的块；选中了好几块就作用在整片
//   「转换成」点开是第二层（同一个浮层里换一页），不再往旁边弹子菜单。
// ══════════════════════════════════════════════

import { useContext, useMemo, useState } from 'react'
import { ArrowLeft, ClipboardPaste, Copy, CopyPlus, CornerDownRight, MessageSquareQuote, PaintBucket, Palette, Repeat2, Scissors, Spline, Trash2 } from 'lucide-react'
import PopMenu, { type PopMenuEntry } from '../PopMenu'
import { insertAnchorIntentAndPick } from './anchor-intent'
import { AnchorMark } from './anchor-mark'
import { blockLabel, convertBlock, isConvertible, isCurrent, TURN_INTO, type AnyBlock } from './turn-into'
import { NoteBlockActionsContext } from './block-actions'
import type { NoteEditorInstance } from './note-schema'
import { insertThought } from './thought-marks'
import { keyHint, TOUCH_NOTES } from '../touch-notes'

/** 块的颜色（BlockNote 自带的那一套名字）。电脑上在块左边 ⋮⋮ 的菜单里改，手机上没有 ⋮⋮，放在这个菜单的「颜色…」里 */
const BLOCK_COLORS: readonly (readonly [string, string])[] = [
  ['default', '默认'], ['gray', '灰'], ['brown', '棕'], ['red', '红'], ['orange', '橙'],
  ['yellow', '黄'], ['green', '绿'], ['blue', '蓝'], ['purple', '紫'], ['pink', '粉'],
]

/** 剪贴板里有图（截图、浏览器里复制的图）：存成附件放一个图片块，光标在空行上就把空行换成图；没有图给 false。
 *  Ctrl+V 不走这里，BlockNote 自己接住剪贴板里的图（编辑器的 uploadFile） */
async function pasteImage(editor: NoteEditorInstance, at: AnyBlock): Promise<boolean> {
  if (!navigator.clipboard.read || !editor.uploadFile) return false
  for (const item of await navigator.clipboard.read()) {
    const type = item.types.find((t) => t.startsWith('image/'))
    if (!type) continue
    const file = new File([await item.getType(type)], `粘贴的图.${type.split('/')[1] ?? 'png'}`, { type })
    let url: unknown
    try {
      url = await editor.uploadFile(file)
    } catch (e) {
      throw new Error(`图片没存上：${e instanceof Error ? e.message : String(e)}`)
    }
    const image = { type: 'image', props: { url: String(url), name: file.name } } as never
    const empty = at.type === 'paragraph' && Array.isArray(at.content) && at.content.length === 0
    if (empty) editor.updateBlock(at, image)
    else editor.insertBlocks([image], at, 'after')
    return true
  }
  return false
}

/** 图标要是 PopMenu 认的那种组件：把锚点句的专用图标包一层 */
function IntentIcon({ size }: { readonly size?: number }) {
  return <AnchorMark size={size ?? 14} />
}

export function NoteContextMenu({ editor, at, onMakeAnchor, onError, onClose }: {
  readonly editor: NoteEditorInstance
  /** 鼠标点下的位置（屏幕坐标） */
  readonly at: { readonly x: number; readonly y: number }
  readonly onMakeAnchor: () => void
  readonly onError: (message: string) => void
  readonly onClose: () => void
}) {
  const actions = useContext(NoteBlockActionsContext)
  const [page, setPage] = useState<'main' | 'turn' | 'color'>('main')
  const anchor = useMemo(() => new DOMRect(at.x, at.y, 0, 0), [at.x, at.y])

  const view = editor.prosemirrorView
  const hasSelection = view ? !view.state.selection.empty : false
  // 作用在哪些块上：选中了好几块就是那几块，否则是光标所在的那一块
  const selected = editor.getSelection()?.blocks as AnyBlock[] | undefined
  const current = editor.getTextCursorPosition().block as AnyBlock
  const targets: AnyBlock[] = selected && selected.length > 1 ? selected : [current]
  const block = targets[0]
  const convertible = targets.filter(isConvertible)

  const paste = async () => {
    try {
      if (await pasteImage(editor, current)) return
      const text = await navigator.clipboard.readText()
      if (text) editor.prosemirrorView?.pasteText(text)
    } catch (e) {
      onError(e instanceof Error && e.message.startsWith('图片') ? e.message : keyHint('读不到剪贴板。用 Ctrl+V 粘贴', '读不到剪贴板。长按正文粘贴'))
    } finally {
      editor.focus()
    }
  }
  // 剪切 / 复制走浏览器自己的命令：选区还在，带格式的内容也能进剪贴板
  const exec = (command: 'cut' | 'copy') => {
    editor.focus()
    document.execCommand(command)
  }

  if (page === 'color') {
    // 手机才有这一层（见 BLOCK_COLORS）：文字色、底色各一组，作用在光标所在的块或选中的几块上
    const colorItems = (prop: 'textColor' | 'backgroundColor', head: string, icon: typeof Palette): PopMenuEntry[] =>
      BLOCK_COLORS.map(([value, name]) => ({
        key: `${prop}-${value}`,
        label: `${head} · ${name}`,
        icon,
        checked: targets.length === 1 && (targets[0].props as Record<string, unknown>)[prop] === value ? true : undefined,
        onSelect: () => {
          targets.forEach((b) => {
            if (prop in (b.props as Record<string, unknown>)) editor.updateBlock(b, { props: { [prop]: value } } as never)
          })
        },
      }))
    const items: PopMenuEntry[] = [
      { key: 'back', label: '返回', icon: ArrowLeft, keepOpen: true, onSelect: () => setPage('main') },
      'sep',
      ...colorItems('textColor', '文字', Palette),
      'sep',
      ...colorItems('backgroundColor', '底色', PaintBucket),
    ]
    return <PopMenu anchor={anchor} placement="bottom-start" items={items} onClose={onClose} />
  }

  if (page === 'turn') {
    const items: PopMenuEntry[] = [
      { key: 'back', label: '返回', icon: ArrowLeft, keepOpen: true, onSelect: () => setPage('main') },
      'sep',
      ...TURN_INTO.map((opt): PopMenuEntry => ({
        key: opt.key,
        label: opt.label,
        icon: opt.icon,
        checked: convertible.length === 1 && isCurrent(convertible[0], opt) ? true : undefined,
        onSelect: () => {
          if (opt.to === 'page') {
            if (block) actions?.turnIntoPage(block.id)
          } else {
            const to = opt.to
            convertible.forEach((b) => convertBlock(editor, b, to))
          }
          onClose()
        },
      })),
    ]
    return <PopMenu anchor={anchor} placement="bottom-start" items={items} onClose={onClose} />
  }

  const items: PopMenuEntry[] = [
    ...(hasSelection ? [
      { key: 'cut', label: '剪切', icon: Scissors, hint: 'Ctrl+X', onSelect: () => exec('cut') },
      { key: 'copy', label: '复制', icon: Copy, hint: 'Ctrl+C', onSelect: () => exec('copy') },
    ] satisfies PopMenuEntry[] : []),
    { key: 'paste', label: '粘贴', icon: ClipboardPaste, hint: 'Ctrl+V', onSelect: () => { void paste() } },
    'sep',
    {
      key: 'thought',
      label: '在这里批注',
      icon: MessageSquareQuote,
      hint: 'Ctrl+Shift+M',
      onSelect: () => { if (editor.prosemirrorView) insertThought(editor.prosemirrorView) },
    },
    {
      key: 'intent',
      label: '在这里插入锚点意图',
      icon: Spline,
      onSelect: () => { if (editor.prosemirrorView) insertAnchorIntentAndPick(editor.prosemirrorView) },
    },
    ...(hasSelection ? [
      { key: 'anchor', label: '设为锚点', icon: IntentIcon, hint: 'Ctrl+Shift+R', onSelect: onMakeAnchor },
    ] satisfies PopMenuEntry[] : []),
    'sep',
    { key: 'delete', label: targets.length > 1 ? `删除这 ${targets.length} 块` : `删除这一块（${blockLabel(block)}）`, icon: Trash2, danger: true, onSelect: () => editor.removeBlocks(targets) },
    ...(actions ? [
      { key: 'duplicate', label: '创建副本', icon: CopyPlus, hint: 'Ctrl+D', onSelect: () => actions.duplicate(targets.map((b) => b.id)) },
    ] satisfies PopMenuEntry[] : []),
    ...(convertible.length > 0 ? [
      { key: 'turn', label: '转换成…', icon: Repeat2, keepOpen: true, onSelect: () => setPage('turn') },
    ] satisfies PopMenuEntry[] : []),
    ...(actions ? [
      { key: 'move', label: '移动到…', icon: CornerDownRight, onSelect: () => actions.openMoveTo(targets.map((b) => b.id)) },
    ] satisfies PopMenuEntry[] : []),
    ...(TOUCH_NOTES && targets.some((b) => 'textColor' in (b.props as Record<string, unknown>) || 'backgroundColor' in (b.props as Record<string, unknown>)) ? [
      { key: 'color', label: '颜色…', icon: Palette, keepOpen: true, onSelect: () => setPage('color') },
    ] satisfies PopMenuEntry[] : []),
  ]
  return <PopMenu anchor={anchor} placement="bottom-start" items={items} onClose={onClose} />
}
