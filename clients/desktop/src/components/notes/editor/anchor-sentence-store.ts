// 把一个锚点词「在这里」的锚点句写进那个锚点的页面（悬浮面板和右侧栏共用）。
//   还没有句子：在锚点页末尾新建一句；已经有了：改那一句的字（旧的那版锚点页里看得到）。
//   直接改锚点页存着的正文：那一页要是正开着，先让它把没存的存掉；存的时候带着读到的那一版（期间别处改过就合并，
//   page-sync.ts），存完开着它的编辑器跟着重读。

import { fetchNotePage } from '../../../lib/notes-api'
import { flushOpenPage } from '../notes-store'
import { baseOf, saveEdited } from '../page-sync'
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
  await flushOpenPage(anchorId)
  const page = await fetchNotePage(anchorId)
  const id = sentenceId || crypto.randomUUID()
  const replaced = sentenceId ? replaceBlockText(page.content, sentenceId, text) : null
  // 没挂过句子、或者原来那句在锚点页里被删了：在锚点页末尾加一句（自带的空句不留）
  const content = replaced ?? [...page.content.filter((b) => !isEmptySentence(b)), {
    id, type: 'anchorSentence', props: { category }, content: [{ type: 'text', text, styles: {} }], children: [],
  }]
  await saveEdited(anchorId, baseOf(page), content)
  return id
}

/** 把一句从锚点页里拿掉（改挂到别的锚点以后，原来那句不留两份）；找不到就什么都不做 */
export async function removeAnchorSentence(anchorId: string, sentenceId: string): Promise<void> {
  await flushOpenPage(anchorId)
  const page = await fetchNotePage(anchorId)
  let found = false
  const walk = (list: readonly unknown[]): unknown[] => list.flatMap((b) => {
    if (typeof b !== 'object' || b === null) return [b]
    const block = b as { id?: unknown; children?: unknown }
    if (block.id === sentenceId) { found = true; return [] }
    return [Array.isArray(block.children) ? { ...block, children: walk(block.children) } : b]
  })
  const content = walk(page.content)
  if (found) await saveEdited(anchorId, baseOf(page), content)
}
