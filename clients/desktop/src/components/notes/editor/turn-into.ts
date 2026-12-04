// 块可以「转换成」哪些种类、怎么转（块菜单 BlockActionsMenu.tsx 和右键菜单 NoteContextMenu.tsx 共用）

import type { ComponentType } from 'react'
import {
  ChevronsUpDown, Code2, FileText, Heading1, Heading2, Heading3, Lightbulb, List, ListChecks, ListOrdered, Pilcrow, Quote,
} from 'lucide-react'
import { inlineToPlainText } from './block-actions'
import type { NoteEditorInstance } from './note-schema'

type Icon = ComponentType<{ size?: number; strokeWidth?: number }>

export interface TurnIntoOption {
  readonly key: string
  readonly label: string
  readonly icon: Icon
  /** 目标块；page = 转成子页面（特殊处理） */
  readonly to: { type: string; props?: Record<string, unknown> } | 'page'
}

export const TURN_INTO: readonly TurnIntoOption[] = [
  { key: 'paragraph', label: '文本', icon: Pilcrow, to: { type: 'paragraph' } },
  { key: 'h1', label: '一级标题', icon: Heading1, to: { type: 'heading', props: { level: 1, isToggleable: false } } },
  { key: 'h2', label: '二级标题', icon: Heading2, to: { type: 'heading', props: { level: 2, isToggleable: false } } },
  { key: 'h3', label: '三级标题', icon: Heading3, to: { type: 'heading', props: { level: 3, isToggleable: false } } },
  { key: 'page', label: '页面', icon: FileText, to: 'page' },
  { key: 'bullet', label: '无序列表', icon: List, to: { type: 'bulletListItem' } },
  { key: 'numbered', label: '有序列表', icon: ListOrdered, to: { type: 'numberedListItem' } },
  { key: 'check', label: '待办清单', icon: ListChecks, to: { type: 'checkListItem' } },
  { key: 'toggle', label: '折叠列表', icon: ChevronsUpDown, to: { type: 'toggleListItem' } },
  { key: 'th1', label: '可折叠一级标题', icon: Heading1, to: { type: 'heading', props: { level: 1, isToggleable: true } } },
  { key: 'th2', label: '可折叠二级标题', icon: Heading2, to: { type: 'heading', props: { level: 2, isToggleable: true } } },
  { key: 'th3', label: '可折叠三级标题', icon: Heading3, to: { type: 'heading', props: { level: 3, isToggleable: true } } },
  { key: 'code', label: '代码', icon: Code2, to: { type: 'codeBlock' } },
  { key: 'quote', label: '引用', icon: Quote, to: { type: 'quote' } },
  { key: 'callout', label: '提示框', icon: Lightbulb, to: { type: 'callout' } },
]

const TYPE_LABEL: Record<string, string> = {
  paragraph: '文本', heading: '标题', bulletListItem: '无序列表', numberedListItem: '有序列表',
  checkListItem: '待办清单', toggleListItem: '折叠列表', codeBlock: '代码', quote: '引用', callout: '提示框',
  table: '表格', image: '图片', video: '视频', audio: '音频', file: '文件', divider: '分割线', pageLink: '页面链接',
}

export type AnyBlock = ReturnType<NoteEditorInstance['getBlock']> & object

/** 有文字可转的块（行内内容 / 代码）；表格、图片、分割线、页面链接不能「转换成」 */
export function isConvertible(block: AnyBlock): boolean {
  return Array.isArray(block.content)
}

export function blockLabel(block: AnyBlock): string {
  const props = block.props as Record<string, unknown>
  if (block.type === 'heading') return `${props.isToggleable ? '可折叠' : ''}${['一', '二', '三', '四', '五', '六'][Number(props.level) - 1] ?? ''}级标题`
  return TYPE_LABEL[block.type] ?? block.type
}

export function isCurrent(block: AnyBlock, opt: TurnIntoOption): boolean {
  if (opt.to === 'page' || opt.to.type !== block.type) return false
  if (block.type !== 'heading') return true
  const props = block.props as Record<string, unknown>
  return props.level === opt.to.props?.level && Boolean(props.isToggleable) === opt.to.props?.isToggleable
}

export function convertBlock(editor: NoteEditorInstance, block: AnyBlock, to: { type: string; props?: Record<string, unknown> }) {
  // 代码块的内容是纯文本、别的块是带样式的行内内容：两边互转要把文字显式带过去，
  // 只换 type 的话 ProseMirror 会因为内容不合格把整次更新拒掉
  const crossesPlain = to.type === 'codeBlock' || block.type === 'codeBlock'
  const update = {
    type: to.type,
    props: to.props ?? {},
    ...(crossesPlain ? { content: inlineToPlainText(block.content) } : null),
  }
  editor.updateBlock(block, update as Parameters<NoteEditorInstance['updateBlock']>[1])
}

