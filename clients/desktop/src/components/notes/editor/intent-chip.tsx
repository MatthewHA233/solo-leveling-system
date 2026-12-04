// 锚点意图的图标：一条意图（批注）在正文里的把手。
//   按住它拖，整条批注（图标连同后面的话）一起挪到字里行间别的地方；点开是：在这里写批注、删掉。
//   数据和动作在 thought-marks.ts，这里只是界面。

import { useState } from 'react'
import { MessageSquareQuote, Trash2 } from 'lucide-react'
import type { EditorView } from '@tiptap/pm/view'
import PopMenu from '../PopMenu'
import { AnchorMark } from './anchor-mark'
import { beginThoughtDrag, focusThoughtWords, removeThought } from './thought-marks'

export function IntentChip({ id, editable, view }: {
  readonly id: string
  readonly editable: boolean
  readonly view: () => EditorView | undefined
}) {
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  return (
    <>
      <span
        className="nt-intent"
        role="button"
        aria-label="锚点意图"
        draggable={editable}
        onDragStart={(e) => {
          const v = view()
          if (!v || !beginThoughtDrag(v, id, e.dataTransfer)) e.preventDefault()
          setMenuAnchor(null)
        }}
        data-tip={editable ? '锚点意图：点开写批注；按住拖，整条批注一起挪' : undefined}
        onClick={(e) => {
          if (!editable) return
          const el = e.currentTarget
          setMenuAnchor((cur) => (cur ? null : el))
        }}
      >
        <AnchorMark />
      </span>
      {menuAnchor && (
        <PopMenu
          anchor={menuAnchor}
          placement="bottom-start"
          onClose={() => setMenuAnchor(null)}
          items={[
            {
              key: 'write',
              label: '在这里写批注',
              icon: MessageSquareQuote,
              onSelect: () => { const v = view(); if (v) focusThoughtWords(v, id) },
            },
            'sep',
            {
              key: 'remove',
              label: '删掉这条意图',
              icon: Trash2,
              danger: true,
              onSelect: () => { const v = view(); if (v) removeThought(v, id) },
            },
          ]}
        />
      )}
    </>
  )
}
