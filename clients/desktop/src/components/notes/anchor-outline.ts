// 一个锚点页里的话题和锚点句，读成一棵小树；还有不开编辑器就改这棵树的几个动作。
//   领域的树状图（DomainView.tsx）用它：在图上直接问问题、把问题拆细、写句子、改字、删掉。
//   结构就是正文的块树（topic 块 / anchorSentence 块，底下的是子块）。改的时候读出整页正文、
//   动其中一块、整页存回去，所以正在别处开着编辑的那一页不要同时在这里改（图上看不到正文，不会撞）。

import { fetchNotePage, updateNotePage } from '../../lib/notes-api'
import { blocksToText } from './note-model'
import { announceIndexChanged } from './notes-store'

export type OutlineKind = 'topic' | 'sentence'

export interface OutlineNode {
  readonly id: string
  readonly kind: OutlineKind
  readonly text: string
  /** 锚点句的类别（motive / view / practice / 空） */
  readonly category: string
  /** 这一句产生了哪几个词（锚点 id）；话题没有 */
  readonly yields: readonly string[]
  readonly kids: readonly OutlineNode[]
}

interface Block {
  id?: string
  type?: string
  props?: Record<string, unknown>
  content?: unknown
  children?: Block[]
}

const BLOCK_TYPE: Readonly<Record<OutlineKind, string>> = { topic: 'topic', sentence: 'anchorSentence' }

function plain(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('').trim()
}

function toOutline(blocks: readonly Block[]): OutlineNode[] {
  const out: OutlineNode[] = []
  for (const b of blocks) {
    const kids = toOutline(b.children ?? [])
    if (b.type === 'topic' && b.id) {
      out.push({ id: b.id, kind: 'topic', text: plain(b.content), category: '', yields: [], kids })
    } else if (b.type === 'anchorSentence' && b.id) {
      const text = plain(b.content)
      const yields = String(b.props?.yields ?? '').split(',').map((x) => x.trim()).filter(Boolean)
      if (text || kids.length > 0) out.push({ id: b.id, kind: 'sentence', text, category: String(b.props?.category ?? ''), yields, kids })
    } else {
      // 别的块（段落、分栏……）自己不上图，但它底下挂着的话题和句子照样算
      out.push(...kids)
    }
  }
  return out
}

export async function fetchOutline(anchorId: string): Promise<OutlineNode[]> {
  return toOutline((await fetchNotePage(anchorId)).content as Block[])
}

/** 在整页的块里找到某一块，换成 change 给的结果（null = 删掉）。返回新的块数组和有没有找到 */
function mapBlock(blocks: readonly Block[], id: string, change: (b: Block) => Block | null): { blocks: Block[]; hit: boolean } {
  let hit = false
  const out: Block[] = []
  for (const b of blocks) {
    if (b.id === id) {
      hit = true
      const next = change(b)
      if (next) out.push(next)
      continue
    }
    const inner = mapBlock(b.children ?? [], id, change)
    if (inner.hit) {
      hit = true
      out.push({ ...b, children: inner.blocks })
    } else {
      out.push(b)
    }
  }
  return { blocks: out, hit }
}

const textContent = (text: string) => (text ? [{ type: 'text', text, styles: {} }] : [])

async function saveBlocks(anchorId: string, blocks: Block[]): Promise<void> {
  await updateNotePage(anchorId, { content: blocks, contentText: blocksToText(blocks) })
  announceIndexChanged()
}

/** 添一个话题 / 一条锚点句：挂在某一块底下，parentBlockId 是 null 就放在这一页的最后。返回新块的 id */
export async function addOutlineBlock(anchorId: string, parentBlockId: string | null, kind: OutlineKind, text: string): Promise<string> {
  const page = await fetchNotePage(anchorId)
  const blocks = page.content as Block[]
  const added: Block = { id: crypto.randomUUID(), type: BLOCK_TYPE[kind], props: {}, content: textContent(text.trim()), children: [] }
  if (parentBlockId == null) {
    await saveBlocks(anchorId, [...blocks, added])
    return added.id as string
  }
  const next = mapBlock(blocks, parentBlockId, (b) => ({ ...b, children: [...(b.children ?? []), added] }))
  if (!next.hit) throw new Error('要挂上去的那一块已经不在了')
  await saveBlocks(anchorId, next.blocks)
  return added.id as string
}

/** 改一块的字（整块换成纯文字：图上改的是一句短话，不保留里面的样式） */
export async function retitleOutlineBlock(anchorId: string, blockId: string, text: string): Promise<void> {
  const page = await fetchNotePage(anchorId)
  const next = mapBlock(page.content as Block[], blockId, (b) => ({ ...b, content: textContent(text.trim()) }))
  if (!next.hit) throw new Error('这一块已经不在了')
  await saveBlocks(anchorId, next.blocks)
}

/** 改一条锚点句「产生了哪几个词」（整份换掉） */
export async function setOutlineYields(anchorId: string, blockId: string, ids: readonly string[]): Promise<void> {
  const page = await fetchNotePage(anchorId)
  const next = mapBlock(page.content as Block[], blockId, (b) => ({ ...b, props: { ...b.props, yields: ids.join(',') } }))
  if (!next.hit) throw new Error('这一句已经不在了')
  await saveBlocks(anchorId, next.blocks)
}

/** 删掉一块，连同它底下挂着的 */
export async function removeOutlineBlock(anchorId: string, blockId: string): Promise<void> {
  const page = await fetchNotePage(anchorId)
  const next = mapBlock(page.content as Block[], blockId, () => null)
  if (!next.hit) return
  await saveBlocks(anchorId, next.blocks)
}

export function countOutline(nodes: readonly OutlineNode[]): number {
  return nodes.reduce((n, x) => n + 1 + countOutline(x.kids), 0)
}
