// ══════════════════════════════════════════════
// 手机里的笔记（TOUCH_NOTES）：贴在键盘上面那一条工具栏里多出来的键。电脑端不出。
//   BlockNote 在手机上把选中文字时的工具条钉在键盘上面，打字时一直在（MobileFormattingToolbarController）。
//   电脑上靠鼠标和键盘的那些事，手机上从这一条里做：
//     ＋ 插入块（= 打 / 出的菜单）、@ 链接页面、# 放一个锚点（= 打【【）、锚点意图（= 顶栏那颗键）、
//     更多（= 电脑上正文的右键菜单 NoteContextMenu）、
//     上移 / 下移（= 拖块左边的 ⋮⋮，手机上拖不了）、撤销 / 重做（= Ctrl+Z / Ctrl+Y），最后是收起键盘。
//   缩进 / 反缩进（= Tab / Shift+Tab）是 BlockNote 自带的键，本来就在这一条里。
//   块左边的 ＋ ⋮⋮ 在手机上不出（窄屏上它落在屏幕外面，⋮⋮ 的拖动也不认手指），它的事都在这里和「更多」里。
// ══════════════════════════════════════════════

import { useContext } from 'react'
import { SuggestionMenu } from '@blocknote/core/extensions'
import { useBlockNoteEditor, useComponentsContext, useEditorState, useExtension } from '@blocknote/react'
import { ArrowDown, ArrowUp, AtSign, ChevronDown, Hash, MoreHorizontal, Plus, Redo2, Spline, Undo2 } from 'lucide-react'
import { NoteBlockActionsContext } from './block-actions'
import { insertAnchorIntentAndPick } from './anchor-intent'
import type { NoteEditorInstance } from './note-schema'

/** 光标所在那一块在屏幕上的位置（「更多」的菜单从这里出；窄屏上反正是贴底的面板） */
function cursorPoint(editor: NoteEditorInstance): { x: number; y: number } {
  const view = editor.prosemirrorView
  try {
    const c = view.coordsAtPos(view.state.selection.from)
    return { x: c.left, y: c.bottom }
  } catch {
    return { x: window.innerWidth / 2, y: window.innerHeight / 3 }
  }
}

/** 排在工具条最前面的：插入、链接、锚点、更多、上移下移、撤销重做 */
export function TouchEditTools() {
  const Components = useComponentsContext()
  const editor = useBlockNoteEditor() as unknown as NoteEditorInstance
  const actions = useContext(NoteBlockActionsContext)
  const suggestion = useExtension(SuggestionMenu)
  const editable = useEditorState({ editor, selector: ({ editor: ed }) => ed.isEditable })
  if (!Components || !editable) return null
  const Button = Components.FormattingToolbar.Button

  /** 和块左边的 ＋ 一样：光标在空行上就在这一行出菜单，不是空行就在后面添一行再出 */
  const insertBlock = () => {
    const block = editor.getTextCursorPosition().block
    const empty = Array.isArray(block.content) && block.content.length === 0
    if (!empty) {
      const [made] = editor.insertBlocks([{ type: 'paragraph' }], block, 'after')
      if (made) editor.setTextCursorPosition(made)
    }
    suggestion.openSuggestionMenu('/')
  }
  const move = (dir: 'up' | 'down') => {
    try {
      if (dir === 'up') editor.moveBlocksUp()
      else editor.moveBlocksDown()
    } catch {
      // 已经在最上 / 最下，挪不动
    }
  }

  return (
    <>
      <Button className="bn-button" label="插入" mainTooltip="插入一块（标题、待办、图片……）" onClick={insertBlock} icon={<Plus size={17} />} />
      <Button className="bn-button" label="链接页面" mainTooltip="链接到别的页面（= 打 @）" onClick={() => suggestion.openSuggestionMenu('@')} icon={<AtSign size={16} />} />
      <Button className="bn-button" label="放一个锚点" mainTooltip="放一个锚点（= 打 【【）" onClick={() => suggestion.openSuggestionMenu('【')} icon={<Hash size={16} />} />
      <Button className="bn-button" label="锚点意图" mainTooltip="在光标处放一个锚点意图，再把说它的句子画上线"
        onClick={() => { insertAnchorIntentAndPick(editor.prosemirrorView) }} icon={<Spline size={16} />} />
      {actions?.openMenu && (
        <Button className="bn-button" label="更多" mainTooltip="更多：剪切复制粘贴、批注、删除、副本、转换成、移动到、颜色"
          onClick={() => { const at = cursorPoint(editor); actions.openMenu?.(at.x, at.y) }} icon={<MoreHorizontal size={17} />} />
      )}
      <Button className="bn-button" label="上移" mainTooltip="这一块往上挪" onClick={() => move('up')} icon={<ArrowUp size={16} />} />
      <Button className="bn-button" label="下移" mainTooltip="这一块往下挪" onClick={() => move('down')} icon={<ArrowDown size={16} />} />
      <Button className="bn-button" label="撤销" mainTooltip="撤销" onClick={() => editor.undo()} icon={<Undo2 size={16} />} />
      <Button className="bn-button" label="重做" mainTooltip="重做" onClick={() => editor.redo()} icon={<Redo2 size={16} />} />
    </>
  )
}

/** 排在最后：收起键盘 */
export function TouchEditTail() {
  const Components = useComponentsContext()
  const editor = useBlockNoteEditor() as unknown as NoteEditorInstance
  if (!Components) return null
  return (
    <Components.FormattingToolbar.Button className="bn-button nt-touch-hide-kb" label="收起键盘" mainTooltip="收起键盘"
      onClick={() => editor.prosemirrorView.dom.blur()} icon={<ChevronDown size={18} />} />
  )
}
