// 一个锚点页里的话题和锚点句，读成一棵小树；还有不开编辑器就改这棵树的几个动作。
//   领域的树状图（DomainView.tsx）用它：在图上直接问问题、把问题拆细、写句子、改字、删掉。
//   结构就是正文的块树（topic 块 / anchorSentence 块，底下的是子块）。改的时候读出整页正文、
//   动其中一块、整页存回去，所以正在别处开着编辑的那一页不要同时在这里改（图上看不到正文，不会撞）。

import { fetchNotePage } from '../../lib/notes-api'
import { announceIndexChanged, flushOpenPage } from './notes-store'
import { repointSentenceRefs } from './anchor-ref-repoint'
import { baseOf, saveEdited, type PageBase } from './page-sync'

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

export function toOutline(blocks: readonly Block[]): OutlineNode[] {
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

/** 存回去：带着读的时候那一版当版本守卫，期间别处改过就合并再存（page-sync.ts）；开着这一页的编辑器跟着重读 */
async function saveBlocks(anchorId: string, base: PageBase, blocks: Block[]): Promise<void> {
  await saveEdited(anchorId, base, blocks)
  announceIndexChanged()
}

/** 读出一页的正文来改：先让开着的那一页把没存的改动存掉，读到的才是最新的。base = 读到的那一版（存的时候带上） */
async function readForEdit(pageId: string): Promise<{ blocks: Block[]; base: PageBase }> {
  await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  return { blocks: page.content as Block[], base: baseOf(page) }
}

/** 添一个话题 / 一条锚点句：挂在某一块底下，parentBlockId 是 null 就放在这一页的最后。返回新块的 id */
export async function addOutlineBlock(anchorId: string, parentBlockId: string | null, kind: OutlineKind, text: string, category = ''): Promise<string> {
  const { blocks, base } = await readForEdit(anchorId)
  // category：锚点句的类别（motive / view / practice），话题不用
  const props = kind === 'sentence' && category ? { category } : {}
  const added: Block = { id: crypto.randomUUID(), type: BLOCK_TYPE[kind], props, content: textContent(text.trim()), children: [] }
  if (parentBlockId == null) {
    await saveBlocks(anchorId, base, [...blocks, added])
    return added.id as string
  }
  const next = mapBlock(blocks, parentBlockId, (b) => ({ ...b, children: [...(b.children ?? []), added] }))
  if (!next.hit) throw new Error('要挂上去的那一块已经不在了')
  await saveBlocks(anchorId, base, next.blocks)
  return added.id as string
}

/** 改一块的字（整块换成纯文字：图上改的是一句短话，不保留里面的样式） */
export async function retitleOutlineBlock(anchorId: string, blockId: string, text: string): Promise<void> {
  const read = await readForEdit(anchorId)
  const next = mapBlock(read.blocks, blockId, (b) => ({ ...b, content: textContent(text.trim()) }))
  if (!next.hit) throw new Error('这一块已经不在了')
  await saveBlocks(anchorId, read.base, next.blocks)
}

/** 改一条锚点句「产生了哪几个词」（整份换掉） */
export async function setOutlineYields(anchorId: string, blockId: string, ids: readonly string[]): Promise<void> {
  const read = await readForEdit(anchorId)
  const next = mapBlock(read.blocks, blockId, (b) => ({ ...b, props: { ...b.props, yields: ids.join(',') } }))
  if (!next.hit) throw new Error('这一句已经不在了')
  await saveBlocks(anchorId, read.base, next.blocks)
}

/** 删掉一块，连同它底下挂着的 */
export async function removeOutlineBlock(anchorId: string, blockId: string): Promise<void> {
  const read = await readForEdit(anchorId)
  const next = mapBlock(read.blocks, blockId, () => null)
  if (!next.hit) return
  await saveBlocks(anchorId, read.base, next.blocks)
}

/** 把 added 插到 refId 那一块的前面或后面（在它所在的那一层） */
function insertBeside(blocks: readonly Block[], refId: string, added: Block, place: 'before' | 'after'): { blocks: Block[]; hit: boolean } {
  let hit = false
  const out: Block[] = []
  for (const b of blocks) {
    if (b.id === refId) {
      hit = true
      if (place === 'before') out.push(added, b)
      else out.push(b, added)
      continue
    }
    const inner = insertBeside(b.children ?? [], refId, added, place)
    if (inner.hit) {
      hit = true
      out.push({ ...b, children: inner.blocks })
    } else {
      out.push(b)
    }
  }
  return { blocks: out, hit }
}

/**
 * 挪一个话题 / 一条锚点句（连同它底下的）：可以在同一个锚点里换位置，也可以挪到别的锚点里。
 * to.beside 给了就排到那一块的前面 / 后面；否则挂到 to.parent 那一块底下的最后；都没给就放在那个锚点的最后。
 * 挪到别的锚点时先存目标那一页、再存原来那一页：中途断了最多是两边各有一份，不会丢。
 * 挪到别的锚点以后，原文里点到挪走的这几句的标记跟着改指新锚点（anchor-ref-repoint.ts），句子 id 不变。
 * （锚点句的各版记在原来那一页名下，挪到别的锚点后，它以前的版本在锚点回溯里仍算在原来的锚点上。）
 */
export async function moveOutlineBlock(
  from: { readonly anchorId: string; readonly blockId: string },
  to: { readonly anchorId: string; readonly parent?: string | null; readonly beside?: { readonly blockId: string; readonly place: 'before' | 'after' } },
): Promise<void> {
  const source = await readForEdit(from.anchorId)
  let moved: Block | null = null
  const without = mapBlock(source.blocks, from.blockId, (b) => { moved = b; return null })
  if (!moved) throw new Error('要挪的那一块已经不在了')
  const block: Block = moved
  const same = from.anchorId === to.anchorId
  const target = same ? { blocks: without.blocks, base: source.base } : await readForEdit(to.anchorId)
  const into = target.blocks
  let next: { blocks: Block[]; hit: boolean }
  if (to.beside) next = insertBeside(into, to.beside.blockId, block, to.beside.place)
  else if (to.parent) next = mapBlock(into, to.parent, (b) => ({ ...b, children: [...(b.children ?? []), block] }))
  else next = { blocks: [...into, block], hit: true }
  if (!next.hit) throw new Error('要挪过去的地方已经不在了')
  await saveBlocks(to.anchorId, target.base, next.blocks)
  if (same) return
  await saveBlocks(from.anchorId, source.base, without.blocks)
  await repointSentenceRefs(from.anchorId, to.anchorId, sentenceIdsIn(block))
}

/** 一块连同它底下挂着的里面，所有锚点句的块 id（挪一个问题时，问题底下的句子一起算） */
function sentenceIdsIn(block: Block): string[] {
  const own = block.type === BLOCK_TYPE.sentence && block.id ? [block.id] : []
  return [...own, ...(block.children ?? []).flatMap(sentenceIdsIn)]
}

export function countOutline(nodes: readonly OutlineNode[]): number {
  return nodes.reduce((n, x) => n + 1 + countOutline(x.kids), 0)
}
