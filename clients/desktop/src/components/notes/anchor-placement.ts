// 还没归领域的锚点该挂到哪：让模型提议，你一条一条认。模型不动任何东西，只出一张单子。
//   发给模型的：每个没归领域的锚点（词 + 它底下的第一句）和现在的整棵目录（每个锚点一行，带着上面几层的名字）。
//   它回的每一行：哪个锚点 → 挂到哪个已有的锚点底下 / 新开一个领域 / 说不准。说不准的不出现在单子上。
//   用哪个模型在模型中心里绑（功能名 anchor_placement）。

import type { NotePageMeta } from '../../lib/notes-api'
import { looseAnchors, type AnchorRefs } from './anchor-domains'
import { ancestorsOf, pageTitle, type PageIndex } from './note-model'
import { askModelOnce } from './notes-llm'

const FEATURE = 'anchor_placement'
const FALLBACK_MODEL = 'qwen3.6-plus'
/** 一次最多问几个、目录最多带几行（再多提示词太长，也看不过来） */
const MAX_LOOSE = 40
const MAX_TREE_LINES = 300
const WHY_MAX_CHARS = 60

const SYSTEM_PROMPT = `有一个人在整理自己的概念目录。目录是一棵树：最上面一层是领域，往下是一层层的概念，每个概念都是他自己起的词。
现在有一批还没归类的词，请你提议每个词该挂到哪。

规则：
- 优先挂到已有目录里最贴切的那个词底下（它是那个词的一个方面、一种做法、一个例子）。
- 目录里实在没有合适的地方，但有两个以上没归类的词明显属于同一个主题，可以提议新开一个领域，名字要短（2 到 6 个字）。
- 拿不准的就写问号，不要硬凑。宁可少提议，不要乱提议。
- 理由用一句短话，说清楚它和上面那个词是什么关系。

输出格式（每个没归类的词一行，不要别的内容）：
A1 -> N3 | 理由
A2 -> 新:领域名 | 理由
A3 -> ?`

export type Placement =
  | { readonly anchorId: string; readonly to: 'node'; readonly parentId: string; readonly why: string }
  | { readonly anchorId: string; readonly to: 'new'; readonly domain: string; readonly why: string }

export interface PlacementInput {
  readonly index: PageIndex
  readonly refs: AnchorRefs
  /** 锚点 id → 它底下的第一句（没有就不带） */
  readonly firstSentence: ReadonlyMap<string, string>
}

/** 解析模型回的那几行（公开出来是为了能单独测） */
export function parsePlacements(raw: string, loose: readonly NotePageMeta[], nodes: readonly NotePageMeta[]): Placement[] {
  const out: Placement[] = []
  const seen = new Set<string>()
  for (const line of raw.split('\n')) {
    const m = line.match(/A(\d+)\s*(?:->|→|=>)\s*([^|｜]+?)\s*(?:[|｜]\s*(.*))?$/)
    if (!m) continue
    const anchor = loose[Number(m[1]) - 1]
    if (!anchor || seen.has(anchor.id)) continue
    const target = m[2].trim()
    const why = (m[3] ?? '').trim().slice(0, WHY_MAX_CHARS)
    const node = target.match(/^N(\d+)$/)
    if (node) {
      const parent = nodes[Number(node[1]) - 1]
      if (!parent || parent.id === anchor.id) continue
      seen.add(anchor.id)
      out.push({ anchorId: anchor.id, to: 'node', parentId: parent.id, why })
      continue
    }
    const fresh = target.match(/^新\s*[:：]\s*(.+)$/)
    const domain = fresh?.[1].trim().replace(/^["「『]+|["」』]+$/g, '') ?? ''
    if (domain) {
      seen.add(anchor.id)
      out.push({ anchorId: anchor.id, to: 'new', domain: domain.slice(0, 20), why })
    }
  }
  return out
}

export async function proposePlacements(input: PlacementInput): Promise<Placement[]> {
  const { index, refs } = input
  const loose = looseAnchors(index, refs).filter((a) => a.title.trim() !== '').slice(0, MAX_LOOSE)
  if (loose.length === 0) return []
  const looseIds = new Set(loose.map((a) => a.id))
  // 目录里的每个锚点一行（分身、没名字的、还没归领域的不算）
  const nodes: NotePageMeta[] = []
  const walk = (parentId: string | null) => {
    for (const page of index.children.get(parentId) ?? []) {
      if (page.kind !== 'anchor' || looseIds.has(page.id)) continue
      if (page.title.trim() !== '' && nodes.length < MAX_TREE_LINES) nodes.push(page)
      walk(page.id)
    }
  }
  walk(null)
  const path = (page: NotePageMeta) => [...ancestorsOf(page.id, index.byId).map((a) => pageTitle(a)), pageTitle(page)].join(' › ')
  const user = [
    '现在的目录：',
    nodes.length > 0 ? nodes.map((n, i) => `N${i + 1} ${path(n)}`).join('\n') : '（还是空的）',
    '',
    '还没归类的词：',
    loose.map((a, i) => {
      const s = input.firstSentence.get(a.id)
      return `A${i + 1} ${pageTitle(a)}${s ? `（他给它写的句子：${s.slice(0, 80)}）` : ''}`
    }).join('\n'),
  ].join('\n')
  return parsePlacements(await askModelOnce(FEATURE, FALLBACK_MODEL, SYSTEM_PROMPT, user), loose, nodes)
}
