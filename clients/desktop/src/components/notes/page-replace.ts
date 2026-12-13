// 在一页正文里把一段字换成另一段（Fairy 改语音转录里转错的人名、地名用：ReplaceInPage）。
//   只在一段段文字里面换，字的样式原样留着：已经标成锚点的「亚丝望」换成正确写法后还指向那个锚点。
//   一个词被样式切成了两段（一半标了锚点、一半没标）的不换，数出来告诉调用方。
//   不开编辑器：读出整页、改、存回；正开着的那一页先存掉没存的改动，改完让它重读。

import { fetchNotePage, updateNotePage } from '../../lib/notes-api'
import { blocksToText } from './note-model'
import { announceIndexChanged, announcePageReplaced, flushOpenPage } from './notes-store'

interface Block {
  id?: string
  content?: unknown
  children?: Block[]
}

export interface ReplaceReport {
  /** 换了几处 */
  readonly replaced: number
  /** 涉及几块 */
  readonly blocks: number
  /** 被样式切开、没换的几处 */
  readonly split: number
}

function countOf(text: string, find: string): number {
  return find ? text.split(find).length - 1 : 0
}

function replaceRuns(content: unknown[], find: string, replace: string): { content: unknown[]; replaced: number; split: number } {
  let replaced = 0
  const next = content.map((item) => {
    const run = item as { type?: unknown; text?: unknown }
    if (run?.type !== 'text' || typeof run.text !== 'string' || !run.text.includes(find)) return item
    replaced += countOf(run.text, find)
    return { ...run, text: run.text.split(find).join(replace) }
  })
  // 整块拼起来能找到、但一段段里找不到的，就是被样式切开的
  const whole = content.map((c) => (typeof (c as { text?: unknown })?.text === 'string' ? (c as { text: string }).text : '')).join('')
  const split = Math.max(0, countOf(whole, find) - replaced)
  return { content: next, replaced, split }
}

function walk(blocks: readonly Block[], find: string, replace: string, onlyId: string | null, tally: { replaced: number; blocks: number; split: number }): Block[] {
  return blocks.map((b) => {
    let out = b
    if (Array.isArray(b.content) && (onlyId === null || b.id === onlyId)) {
      const r = replaceRuns(b.content, find, replace)
      tally.split += r.split
      if (r.replaced > 0) {
        tally.replaced += r.replaced
        tally.blocks += 1
        out = { ...b, content: r.content }
      }
    }
    const kids = b.children ?? []
    return kids.length > 0 ? { ...out, children: walk(kids, find, replace, onlyId, tally) } : out
  })
}

/** blockId 给了就只换那一块；不给就整页都换 */
export async function replaceInPage(pageId: string, find: string, replace: string, blockId: string | null): Promise<ReplaceReport> {
  if (!find) throw new Error('要换掉的字是空的')
  await flushOpenPage(pageId)
  const page = await fetchNotePage(pageId)
  const tally = { replaced: 0, blocks: 0, split: 0 }
  const content = walk(page.content as Block[], find, replace, blockId, tally)
  if (tally.replaced > 0) {
    await updateNotePage(pageId, { content, contentText: blocksToText(content) })
    announcePageReplaced(pageId)
    announceIndexChanged()
  }
  return tally
}
