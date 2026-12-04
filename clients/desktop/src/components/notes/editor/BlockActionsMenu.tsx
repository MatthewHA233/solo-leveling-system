// ══════════════════════════════════════════════
// 点 ⋮⋮ 弹出的块菜单（照 Notion）：
//   删除 / 创建副本 / 转换成 ▸ / 移动到 / 颜色 ▸（表格另有行列标题）
//   「转换成」里有「页面」：块文字当标题、子块当正文，原地换成子页面链接
//   菜单作用在「⋮⋮ 所在的块」；它在多选范围里时，作用在整片选区（和 Notion 一样）
// ══════════════════════════════════════════════

import { useContext, type ComponentType, type ReactNode } from 'react'
import { SideMenuExtension } from '@blocknote/core/extensions'
import {
  AddBlockButton, BlockColorsItem, DragHandleButton, SideMenu, TableColumnHeaderItem, TableRowHeaderItem,
  useBlockNoteEditor, useComponentsContext, useExtensionState, usePortalElement,
} from '@blocknote/react'
import { Copy, CornerDownRight, Palette, Repeat2, Trash2 } from 'lucide-react'
import { NoteBlockActionsContext } from './block-actions'
import { blockLabel, convertBlock, isConvertible, isCurrent, TURN_INTO, type AnyBlock } from './turn-into'
import type { NoteEditorInstance } from './note-schema'

type Icon = ComponentType<{ size?: number; strokeWidth?: number }>

function ItemLabel({ icon: IconC, text, hint }: { readonly icon: Icon; readonly text: string; readonly hint?: string }) {
  return (
    <span className="nt-bm-label">
      <IconC size={15} strokeWidth={2} />
      <span className="nt-bm-text">{text}</span>
      {hint && <span className="nt-bm-hint">{hint}</span>}
    </span>
  )
}

/** 当前 ⋮⋮ 的块；它在多选里就取整片选区 */
function useTargetBlocks(): { block: AnyBlock | undefined; targets: AnyBlock[] } {
  const editor = useBlockNoteEditor() as unknown as NoteEditorInstance
  const block = useExtensionState(SideMenuExtension, { editor, selector: (s) => s?.block }) as AnyBlock | undefined
  if (!block) return { block, targets: [] }
  const selected = editor.getSelection()?.blocks as AnyBlock[] | undefined
  const targets = selected && selected.some((b) => b.id === block.id) ? selected : [block]
  return { block, targets }
}

export function NoteDragHandleMenu({ children }: { readonly children?: ReactNode }) {
  const Components = useComponentsContext()!
  const editor = useBlockNoteEditor() as unknown as NoteEditorInstance
  const portalElement = usePortalElement()
  const actions = useContext(NoteBlockActionsContext)
  const { block, targets } = useTargetBlocks()

  if (!block) return null
  const convertible = targets.every(isConvertible)
  const multi = targets.length > 1

  return (
    <Components.Generic.Menu.Dropdown className="bn-menu-dropdown bn-drag-handle-menu nt-block-menu">
      <Components.Generic.Menu.Label className="nt-bm-head">
        {multi ? `已选 ${targets.length} 个块` : blockLabel(block)}
      </Components.Generic.Menu.Label>

      <Components.Generic.Menu.Item className="bn-menu-item" onClick={() => editor.removeBlocks(targets)}>
        <ItemLabel icon={Trash2} text="删除" />
      </Components.Generic.Menu.Item>

      {actions && (
        <Components.Generic.Menu.Item className="bn-menu-item" onClick={() => actions.duplicate(targets.map((b) => b.id))}>
          <ItemLabel icon={Copy} text="创建副本" hint="Ctrl+D" />
        </Components.Generic.Menu.Item>
      )}

      {convertible && (
        <Components.Generic.Menu.Root position="right" sub portalElement={portalElement}>
          <Components.Generic.Menu.Trigger sub>
            <Components.Generic.Menu.Item className="bn-menu-item" subTrigger>
              <ItemLabel icon={Repeat2} text="转换成" />
            </Components.Generic.Menu.Item>
          </Components.Generic.Menu.Trigger>
          <Components.Generic.Menu.Dropdown sub className="bn-menu-dropdown nt-block-menu nt-turn-into">
            {TURN_INTO.map((opt) => {
              // 转成页面一次只能一个块
              if (opt.to === 'page' && (multi || !actions)) return null
              const current = !multi && isCurrent(block, opt)
              return (
                <Components.Generic.Menu.Item
                  key={opt.key}
                  className="bn-menu-item"
                  checked={current ? true : undefined}
                  onClick={() => {
                    if (opt.to === 'page') {
                      actions?.turnIntoPage(block.id)
                      return
                    }
                    const to = opt.to
                    targets.forEach((t) => convertBlock(editor, t, to))
                  }}
                >
                  <ItemLabel icon={opt.icon} text={opt.label} />
                </Components.Generic.Menu.Item>
              )
            })}
          </Components.Generic.Menu.Dropdown>
        </Components.Generic.Menu.Root>
      )}

      {actions && (
        <Components.Generic.Menu.Item className="bn-menu-item" onClick={() => actions.openMoveTo(targets.map((b) => b.id))}>
          <ItemLabel icon={CornerDownRight} text="移动到" />
        </Components.Generic.Menu.Item>
      )}

      <Components.Generic.Menu.Divider className="nt-bm-sep" />

      <BlockColorsItem><ItemLabel icon={Palette} text="颜色" /></BlockColorsItem>
      <TableRowHeaderItem>{editor.dictionary.drag_handle.header_row_menuitem}</TableRowHeaderItem>
      <TableColumnHeaderItem>{editor.dictionary.drag_handle.header_column_menuitem}</TableColumnHeaderItem>
      {children}
    </Components.Generic.Menu.Dropdown>
  )
}

/**
 * 块左侧的「＋ ⋮⋮」。分栏里只留 ⋮⋮：右栏块的这组按钮会落在两栏之间的缝上，
 * 两个键都在就把拖缝调宽的那条线整个盖住了（加块用回车或 / 一样方便）
 */
export function NoteSideMenu() {
  const editor = useBlockNoteEditor() as unknown as NoteEditorInstance
  const block = useExtensionState(SideMenuExtension, { editor, selector: (s) => s?.block }) as AnyBlock | undefined
  const inColumn = block ? editor.getParentBlock(block.id)?.type === 'column' : false
  return (
    <SideMenu>
      {!inColumn && <AddBlockButton />}
      <DragHandleButton dragHandleMenu={NoteDragHandleMenu} />
    </SideMenu>
  )
}
