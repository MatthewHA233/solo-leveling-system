// ══════════════════════════════════════════════
// 不开编辑器改一条批注（Fairy 改批注的话、以后手机上删批注）：经局域网读出它所在那一页的正文，改完整页存回电脑。
//   照桌面端 components/notes/thought-remove.ts，块和行内件的处理逐条一致：
//   删掉 = 去掉三样东西：
//   · 批注的小图标（intent 行内件，props.id = 批注 id，没有 anchorId 的那种）
//   · 批注的话（带 thought 样式、值是这个 id 的字）
//   · 它涂过的原文上的底色（thoughtHl… 样式、值是这个 id；原文的字留着）
//   换话 = 第一段带 thought 样式的字换成新的话，后面几段去掉；还没写话的批注，新的话接在小图标后面。
//   和桌面端的不同：桌面端存之前先让开着这一页的编辑器把没存的改动存掉、存完让它重读；
//   手机这边够不着电脑上的编辑器，存完只让手机上的镜像拉一轮（syncNotes）。电脑上正开着这一页时，
//   之后再保存会盖掉这次的改动（和手机改笔记是同一个已知限制，见 lib/notes/notes-sync.ts 文件头）。
// ══════════════════════════════════════════════

import { fetchNotePage, updateNotePage } from '../../lib/notes-api'
import { syncNotes } from '../../lib/notes/notes-sync'
import { blocksToText } from './note-model'

/** 桌面端 editor/thought-marks.ts 的 THOUGHT_STYLE / THOUGHT_HL_STYLES */
const THOUGHT_STYLE = 'thought'
const THOUGHT_HL_STYLES = ['thoughtHl', 'thoughtHl2', 'thoughtHl3', 'thoughtHl4'] as const

type Json = Record<string, unknown>
/** 改一串行内内容：返回新的一串和有没有动过 */
type InlineEdit = (items: readonly unknown[]) => { items: unknown[]; hit: boolean }

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const isChip = (item: unknown, id: string): boolean =>
  isObj(item) && item.type === 'intent' && isObj(item.props) && item.props.id === id && !item.props.anchorId

const isWords = (item: unknown, id: string): boolean =>
  isObj(item) && item.type === 'text' && isObj(item.styles) && item.styles[THOUGHT_STYLE] === id

/** 一串行内内容里去掉这条批注 */
function scrubInline(items: readonly unknown[], id: string): { items: unknown[]; hit: boolean } {
  let hit = false
  const out: unknown[] = []
  for (const item of items) {
    if (!isObj(item)) { out.push(item); continue }
    if (isChip(item, id) || isWords(item, id)) { hit = true; continue }
    if (item.type === 'text' && isObj(item.styles)) {
      const styles = item.styles
      const lit = THOUGHT_HL_STYLES.filter((name) => styles[name] === id)
      if (lit.length > 0) {
        hit = true
        out.push({ ...item, styles: Object.fromEntries(Object.entries(styles).filter(([k]) => !lit.includes(k as (typeof THOUGHT_HL_STYLES)[number]))) })
        continue
      }
      out.push(item)
      continue
    }
    if (item.type === 'link' && Array.isArray(item.content)) {
      const inner = scrubInline(item.content, id)
      if (inner.hit) {
        hit = true
        if (inner.items.length > 0) out.push({ ...item, content: inner.items })
        continue
      }
    }
    out.push(item)
  }
  return { items: out, hit }
}

/** 一串行内内容里把这条批注的话换成 text；state.done 记着新的话放下了没有（只放一次） */
function replaceWords(items: readonly unknown[], id: string, text: string, state: { done: boolean }): { items: unknown[]; hit: boolean } {
  let hit = false
  const out: unknown[] = []
  for (const item of items) {
    if (isObj(item) && isWords(item, id)) {
      hit = true
      if (!state.done) {
        out.push({ ...item, text })
        state.done = true
      }
      continue
    }
    if (isObj(item) && item.type === 'link' && Array.isArray(item.content)) {
      const inner = replaceWords(item.content, id, text, state)
      if (inner.hit) {
        hit = true
        if (inner.items.length > 0) out.push({ ...item, content: inner.items })
        continue
      }
    }
    out.push(item)
  }
  return { items: out, hit }
}

/** 还没写话的批注：新的话接在它的小图标后面 */
function appendAfterChip(items: readonly unknown[], id: string, text: string, state: { done: boolean }): { items: unknown[]; hit: boolean } {
  if (state.done) return { items: [...items], hit: false }
  const at = items.findIndex((item) => isChip(item, id))
  if (at < 0) return { items: [...items], hit: false }
  state.done = true
  const words = { type: 'text', text, styles: { [THOUGHT_STYLE]: id } }
  return { items: [...items.slice(0, at + 1), words, ...items.slice(at + 1)], hit: true }
}

/** 块里的 content：一串行内内容，或者表格（rows → cells） */
function mapContent(content: unknown, edit: InlineEdit): { content: unknown; hit: boolean } {
  if (Array.isArray(content)) {
    const r = edit(content)
    return { content: r.items, hit: r.hit }
  }
  if (isObj(content) && content.type === 'tableContent' && Array.isArray(content.rows)) {
    let hit = false
    const rows = content.rows.map((row) => {
      if (!isObj(row) || !Array.isArray(row.cells)) return row
      return {
        ...row,
        cells: row.cells.map((cell) => {
          if (Array.isArray(cell)) {
            const r = edit(cell)
            if (r.hit) hit = true
            return r.items
          }
          if (isObj(cell) && Array.isArray(cell.content)) {
            const r = edit(cell.content)
            if (r.hit) hit = true
            return { ...cell, content: r.items }
          }
          return cell
        }),
      }
    })
    return { content: { ...content, rows }, hit }
  }
  return { content, hit: false }
}

function mapBlocks(blocks: readonly unknown[], edit: InlineEdit): { blocks: unknown[]; hit: boolean } {
  let hit = false
  const out = blocks.map((b) => {
    if (!isObj(b)) return b
    const c = mapContent(b.content, edit)
    const kids = Array.isArray(b.children) ? mapBlocks(b.children, edit) : { blocks: b.children, hit: false }
    if (!c.hit && !kids.hit) return b
    hit = true
    return { ...b, content: c.content, children: kids.blocks }
  })
  return { blocks: out, hit }
}

async function savePage(pageId: string, blocks: unknown[]): Promise<void> {
  // blocksToText 只读块的字，类型宽一点没关系
  await updateNotePage(pageId, { content: blocks, contentText: blocksToText(blocks as Parameters<typeof blocksToText>[0]) })
  void syncNotes()
}

/** 删掉 pageId 这一页上 id 这条批注。那一页上找不到它就报错（可能已经在电脑上删过了） */
export async function removeThoughtFromPage(pageId: string, id: string): Promise<void> {
  const page = await fetchNotePage(pageId)
  const { blocks, hit } = mapBlocks(page.content as unknown[], (items) => scrubInline(items, id))
  if (!hit) throw new Error('那一页上找不到这条批注了')
  await savePage(pageId, blocks)
}

/** 把 pageId 这一页上 id 这条批注的话换成 text（涂过的原文不动） */
export async function rewriteThoughtOnPage(pageId: string, id: string, text: string): Promise<void> {
  const words = text.trim()
  if (!words) throw new Error('批注的话不能是空的')
  const page = await fetchNotePage(pageId)
  const state = { done: false }
  let { blocks } = mapBlocks(page.content as unknown[], (items) => replaceWords(items, id, words, state))
  if (!state.done) blocks = mapBlocks(blocks, (items) => appendAfterChip(items, id, words, state)).blocks
  if (!state.done) throw new Error('那一页上找不到这条批注了')
  await savePage(pageId, blocks)
}
