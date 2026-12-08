// 把一个锚点词「在这里」的锚点句写进那个锚点的页面（悬浮面板和右侧栏共用）。
//   还没有句子：在锚点页末尾新建一句；已经有了：改那一句的字（旧的那版锚点页里看得到）。
//   锚点页此刻没在编辑器里打开，所以直接改它存着的正文。

import { fetchNotePage, updateNotePage } from '../../../lib/notes-api'
import { blocksToText } from '../note-model'
import { inlineToPlainText } from './block-actions'

/** 把锚点页正文里某一块的文字换掉（可能在子块里）；没找到返回 null */
function replaceBlockText(blocks: readonly unknown[], blockId: string, text: string): unknown[] | null {
  let found = false
  const walk = (list: readonly unknown[]): unknown[] => list.map((b) => {
    if (typeof b !== 'object' || b === null) return b
    const block = b as { id?: unknown; children?: unknown }
    if (block.id === blockId) {
      found = true
      return { ...block, content: [{ type: 'text', text, styles: {} }] }
    }
    return Array.isArray(block.children) ? { ...block, children: walk(block.children) } : b
  })
  const next = walk(blocks)
  return found ? next : null
}

const isEmptySentence = (b: unknown) => (
  typeof b === 'object' && b !== null
  && (b as { type?: unknown }).type === 'anchorSentence'
  && inlineToPlainText((b as { content?: unknown }).content).trim() === ''
)

/** 写一句。sentenceId 传 '' = 新建；返回这一句的块 id。category 只在新建时用（motive / view / practice，不标是 ''） */
export async function writeAnchorSentence(anchorId: string, sentenceId: string, text: string, category = ''): Promise<string> {
  const page = await fetchNotePage(anchorId)
  const id = sentenceId || crypto.randomUUID()
  const replaced = sentenceId ? replaceBlockText(page.content, sentenceId, text) : null
  // 没挂过句子、或者原来那句在锚点页里被删了：在锚点页末尾加一句（自带的空句不留）
  const content = replaced ?? [...page.content.filter((b) => !isEmptySentence(b)), {
    id, type: 'anchorSentence', props: { category }, content: [{ type: 'text', text, styles: {} }], children: [],
  }]
  await updateNotePage(anchorId, { content, contentText: blocksToText(content) })
  return id
}

/** 把一句从锚点页里拿掉（改挂到别的锚点以后，原来那句不留两份）；找不到就什么都不做 */
export async function removeAnchorSentence(anchorId: string, sentenceId: string): Promise<void> {
  const page = await fetchNotePage(anchorId)
  let found = false
  const walk = (list: readonly unknown[]): unknown[] => list.flatMap((b) => {
    if (typeof b !== 'object' || b === null) return [b]
    const block = b as { id?: unknown; children?: unknown }
    if (block.id === sentenceId) { found = true; return [] }
    return [Array.isArray(block.children) ? { ...block, children: walk(block.children) } : b]
  })
  const content = walk(page.content)
  if (found) await updateNotePage(anchorId, { content, contentText: blocksToText(content) })
}
