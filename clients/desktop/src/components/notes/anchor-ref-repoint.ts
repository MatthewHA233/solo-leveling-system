// 锚点句换了锚点以后，原文里点到它的标记跟着改指新锚点。
//   原文里的标记写的是「锚点 id + 句子块 id」（anchorHl 样式的值、锚点意图和老式行内引用的 props）。
//   句子从锚点 A 的页面挪到锚点 B 的页面（树状图上跨锚点拖，2026-12-15），标记还写着 A，
//   就成了「锚点还在、句子找不到」。这里照「改挂」（editor/anchor-retarget.ts）的规矩：词和它的锚点句一起走，
//   标记里的锚点换成 B，句子 id 不变。
//   哪几页点到了它：问后端 A 的引用（note_refs，不含 A 自己那一页），按页读出来、改、存回去。

import { fetchAnchorBacklinks } from '../../lib/notes-api'
import { announceIndexChanged } from './notes-store'
import { rewritePage } from './page-sync'

const ANCHOR_STYLE = 'anchorHl'
/** 带 anchorId + sentenceId 的行内件：锚点意图、老式行内引用 */
const POINTING_INLINES = new Set(['intent', 'anchorRef'])

/** 整份正文（任意深的 JSON：块、子块、表格里的格子）里把指向 from 那几句的标记换成 to。返回新正文和改了几处 */
export function repointInContent(content: unknown, from: string, to: string, sentenceIds: ReadonlySet<string>): { content: unknown; changed: number } {
  let changed = 0
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk)
    if (!node || typeof node !== 'object') return node
    const obj = node as Record<string, unknown>
    let next: Record<string, unknown> = obj
    const styles = obj.styles as Record<string, unknown> | undefined
    const mark = styles?.[ANCHOR_STYLE]
    if (typeof mark === 'string') {
      const [a = '', s = ''] = mark.trim().split(/\s+/)
      if (a === from && s && sentenceIds.has(s)) {
        changed += 1
        next = { ...next, styles: { ...styles, [ANCHOR_STYLE]: `${to} ${s}` } }
      }
    }
    const props = obj.props as Record<string, unknown> | undefined
    if (typeof obj.type === 'string' && POINTING_INLINES.has(obj.type) && props
      && props.anchorId === from && typeof props.sentenceId === 'string' && sentenceIds.has(props.sentenceId)) {
      changed += 1
      next = { ...next, props: { ...props, anchorId: to } }
    }
    // 往下走：行内内容、子块、表格
    for (const key of ['content', 'children', 'rows', 'cells'] as const) {
      if (key in next) next = { ...next, [key]: walk(next[key]) }
    }
    return next
  }
  const out = walk(content)
  return { content: out, changed }
}

/** 把原文里点到 sentenceIds（原来挂在 from 锚点）的标记都改指 to 锚点。返回改了几处 */
export async function repointSentenceRefs(from: string, to: string, sentenceIds: readonly string[]): Promise<number> {
  if (from === to || sentenceIds.length === 0) return 0
  const wanted = new Set(sentenceIds)
  const pages = [...new Set((await fetchAnchorBacklinks(from)).filter((b) => wanted.has(b.sentenceId)).map((b) => b.pageId))]
  let total = 0
  for (const pageId of pages) {
    const { result } = await rewritePage(pageId, (page) => {
      const r = repointInContent(page.content, from, to, wanted)
      return { content: r.changed > 0 ? (r.content as readonly unknown[]) : null, result: r.changed }
    })
    total += result
  }
  if (total > 0) announceIndexChanged()
  return total
}
