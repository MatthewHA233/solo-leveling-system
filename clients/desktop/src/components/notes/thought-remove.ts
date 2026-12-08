// ══════════════════════════════════════════════
// 不开编辑器删掉一条批注（想法卡片那一页上删）：读出它所在那一页的正文，去掉三样东西，整页存回去——
//   · 批注的小图标（intent 行内件，props.id = 批注 id，没有 anchorId 的那种）
//   · 批注的话（带 thought 样式、值是这个 id 的字）
//   · 它涂过的原文上的底色（thoughtHl… 样式、值是这个 id；原文的字留着）
//   和编辑器里的 removeThought（editor/thought-marks.ts）做的是同一件事，这里改的是存着的正文。
//   存之前先让开着这一页的编辑器把没存的改动存掉，存完让它重读（和 anchor-outline.ts 一个规矩）。
// ══════════════════════════════════════════════

import { fetchNotePage, updateNotePage } from '../../lib/notes-api'
import { THOUGHT_HL_STYLES, THOUGHT_STYLE } from './editor/thought-marks'
import { blocksToText } from './note-model'
import { announceIndexChanged, announcePageReplaced, flushOpenPage } from './notes-store'

type Json = Record<string, unknown>

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 一串行内内容里去掉这条批注；返回新的一串和有没有动过 */
function scrubInline(items: readonly unknown[], id: string): { items: unknown[]; hit: boolean } {
  let hit = false
  const out: unknown[] = []
  for (const item of items) {
    if (!isObj(item)) { out.push(item); continue }
    if (item.type === 'intent' && isObj(item.props) && item.props.id === id && !item.props.anchorId) { hit = true; continue }
    if (item.type === 'text' && isObj(item.styles)) {
      const styles = item.styles
      if (styles[THOUGHT_STYLE] === id) { hit = true; continue }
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

/** 块里的 content：一串行内内容，或者表格（rows → cells） */
function scrubContent(content: unknown, id: string): { content: unknown; hit: boolean } {
  if (Array.isArray(content)) {
    const r = scrubInline(content, id)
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
            const r = scrubInline(cell, id)
            if (r.hit) hit = true
            return r.items
          }
          if (isObj(cell) && Array.isArray(cell.content)) {
            const r = scrubInline(cell.content, id)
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

function scrubBlocks(blocks: readonly unknown[], id: string): { blocks: unknown[]; hit: boolean } {
  let hit = false
  const out = blocks.map((b) => {
    if (!isObj(b)) return b
    const c = scrubContent(b.content, id)
    const kids = Array.isArray(b.children) ? scrubBlocks(b.children, id) : { blocks: b.children, hit: false }
    if (!c.hit && !kids.hit) return b
    hit = true
    return { ...b, content: c.content, children: kids.blocks }
  })
  return { blocks: out, hit }
}

/** 删掉 pageId 这一页上 id 这条批注。那一页上找不到它就报错（可能已经在编辑器里删过了） */
export async function removeThoughtFromPage(pageId: string, id: string): Promise<void> {
  await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  const { blocks, hit } = scrubBlocks(page.content as unknown[], id)
  if (!hit) throw new Error('那一页上找不到这条批注了')
  // blocksToText 只读块的字，类型宽一点没关系
  await updateNotePage(pageId, { content: blocks, contentText: blocksToText(blocks as Parameters<typeof blocksToText>[0]) })
  announcePageReplaced(pageId)
  announceIndexChanged()
}
