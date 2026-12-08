// 批注的图标：一条批注在正文里的把手。（以前界面上也管它叫「锚点意图」，和下面那种指向锚点的意图撞了名字，
//   2026-12-09 起界面上只叫「批注」；「锚点意图」专指下面的 AnchorIntentChip。）
//   按住它拖，整条批注（图标连同后面的话）一起挪到字里行间别的地方；点开是：在这里写批注、删掉。
//   数据和动作在 thought-marks.ts，这里只是界面。

import { useState, useSyncExternalStore } from 'react'
import { ArrowUpRight, ListChecks, MessageSquareQuote, Replace, Spline, Trash2 } from 'lucide-react'
import type { EditorView } from '@tiptap/pm/view'
import MoveToPicker from '../MoveToPicker'
import { pageTitle } from '../note-model'
import { openNotePage, useNotePagesMap } from '../notes-store'
import PopMenu from '../PopMenu'
import SentenceChooser from '../SentenceChooser'
import { PICK_LATER, drawingIntentId, removeAnchorIntent, setIntentAnchor, setIntentInk, setIntentSentence, startDrawing, subscribeDrawing, toggleDrawing } from './anchor-intent'
import { INK_KINDS, INK_NAMES, inkOf } from './intent-ink'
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
        aria-label="批注"
        draggable={editable}
        onDragStart={(e) => {
          const v = view()
          if (!v || !beginThoughtDrag(v, id, e.dataTransfer)) e.preventDefault()
          setMenuAnchor(null)
        }}
        data-tip={editable ? '批注：点开写；按住拖，整条批注一起挪' : undefined}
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
              label: '删掉这条批注',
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

// ── 指向锚点的那一种意图：显示成和原文里的锚点词一样的锚点（数据和动作在 anchor-intent.ts）──
//   点一下 = 进 / 出画线模式（这时在正文里选中一段字就给它画上线，指到这个词上）。Ctrl+点击 = 去锚点页。
//   停 1.5 秒出锚点浮窗，和原文里的锚点词同一个（AnchorHoverPanel.tsx 读这里的 data-intent-anchor / data-sentence-id）。
//   主人的话（2026-12-09）：「这里不需要这段说明，而是应该类似普通锚点句一样悬浮那个界面」「锚点都应该用那个背景」。
//   右键是别的动作：打开那个锚点、挑锚点句、换一个锚点、换线的画法、删掉。还没选锚点时，点它先去选。

export function AnchorIntentChip({ id, anchorId, ink, sentenceId = '', editable, view }: {
  readonly id: string
  readonly anchorId: string
  /** 画线的笔法（空 = 按 id 挑一种） */
  readonly ink?: string
  /** 挑的那一句锚点句（空 = 只指到锚点） */
  readonly sentenceId?: string
  readonly editable: boolean
  readonly view: () => EditorView | undefined
}) {
  const meta = useNotePagesMap().get(anchorId)
  const drawingId = useSyncExternalStore(subscribeDrawing, drawingIntentId)
  const drawing = drawingId === id
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
  const [picking, setPicking] = useState<DOMRect | null>(null)
  const inkKind = inkOf(id, ink)
  const [choosing, setChoosing] = useState<HTMLElement | null>(null)
  // 刚插进来、还没选锚点的（anchorId 是 PICK_LATER）和空的一样，都是「还没选」
  const unset = anchorId === '' || anchorId === PICK_LATER
  const missing = !unset && meta?.kind !== 'anchor'
  const label = unset ? '选一个锚点' : missing ? '已删除的锚点' : pageTitle(meta)
  return (
    <>
      <span
        className="nt-anchor-intent"
        data-intent-id={id}
        data-ink={inkKind}
        data-intent-anchor={unset || missing ? undefined : anchorId}
        data-sentence-id={sentenceId || undefined}
        role="button"
        data-on={drawing ? '1' : undefined}
        data-empty={unset || missing ? '1' : undefined}
        aria-label={`锚点意图：${label}`}
        data-tip={!editable ? undefined : unset ? '还没选锚点：点它选一个' : drawing ? '正在画线：在正文里选中一段字就画上，再点这里或按 Esc 结束' : undefined}
        onClick={(e) => {
          const v = view()
          if (!v) return
          if ((e.ctrlKey || e.metaKey) && !unset && !missing) { e.preventDefault(); openNotePage(anchorId, sentenceId || undefined); return }
          if (!editable) { if (!unset && !missing) openNotePage(anchorId); return }
          if (unset || missing) { setPicking(e.currentTarget.getBoundingClientRect()); return }
          toggleDrawing(v, id)
        }}
        onContextMenu={(e) => {
          if (!editable) return
          e.preventDefault()
          // 不让正文的右键菜单也跟着弹出来（两层菜单叠在一起）
          e.stopPropagation()
          const el = e.currentTarget
          setMenuAnchor((cur) => (cur ? null : el))
        }}
      >
        {label}
      </span>
      {/* 它画的线、指过来的箭头，和鼠标停上去时整组亮起来，都在 intent-ink.tsx 那一层画 */}
      {menuAnchor && (
        <PopMenu
          anchor={menuAnchor}
          placement="bottom-start"
          onClose={() => setMenuAnchor(null)}
          items={[
            ...(!unset && !missing ? [{ key: 'open', label: '打开这个锚点', icon: ArrowUpRight, onSelect: () => openNotePage(anchorId) }] : []),
            ...(!unset && !missing ? [{ key: 'sentence', label: sentenceId ? '换一句锚点句' : '选锚点句', icon: ListChecks, onSelect: () => setChoosing(menuAnchor) }] : []),
            { key: 'change', label: '换一个锚点', icon: Replace, onSelect: () => setPicking(menuAnchor.getBoundingClientRect()) },
            'sep' as const,
            ...INK_KINDS.map((k) => ({
              key: `ink-${k}`,
              label: `用${INK_NAMES[k]}线`,
              icon: Spline,
              checked: k === inkKind ? true : undefined,
              onSelect: () => { const v = view(); if (v) setIntentInk(v, id, k) },
            })),
            'sep' as const,
            { key: 'remove', label: '删掉这个意图和它画的线', icon: Trash2, danger: true, onSelect: () => { const v = view(); if (v) removeAnchorIntent(v, id) } },
          ]}
        />
      )}
      {choosing && (
        <SentenceChooser anchorId={anchorId} at={choosing} current={sentenceId}
          onPick={(picked) => { const v = view(); if (v) setIntentSentence(v, id, picked) }}
          onClose={() => setChoosing(null)} />
      )}
      {picking && (
        <MoveToPicker
          anchor={picking}
          excludeId=""
          title="这段话说的是哪个锚点"
          accept={(p) => p.kind === 'anchor'}
          emptyText="还没有锚点"
          onPick={(pickedId) => {
            const v = view()
            if (!v) return
            setIntentAnchor(v, id, pickedId)
            startDrawing(v, id)
          }}
          onClose={() => setPicking(null)}
        />
      )}
    </>
  )
}
