// ══════════════════════════════════════════════
// 把库里存的正文抹成编辑器读进来的样子（补默认属性、行内写法统一）
//   合并时三份正文要用同一种写法比，免得没改的块因为写法不同被当成改过（components/notes/page-sync.ts）。
//   做法：拿笔记的 schema 起一个不挂到页面上的编辑器，把正文放进去再读出来。读不了（正文里有它不认识的东西）就原样返回。
// ══════════════════════════════════════════════

import { BlockNoteEditor } from '@blocknote/core'
import { noteSchema, type NotePartialBlock } from './note-schema'

export function normalizeNoteBlocks(blocks: readonly unknown[]): readonly unknown[] {
  if (blocks.length === 0) return blocks
  try {
    const ed = BlockNoteEditor.create({ schema: noteSchema, initialContent: blocks as NotePartialBlock[] })
    return ed.document
  } catch (e) {
    console.warn('[Notes] 正文抹平失败，按原样比', e)
    return blocks
  }
}
