// 锚点页的「星图」：把这一页的块树画成一棵从左往右展开的图。
//   锚点 → 话题（问句）→ 更细的问句 / 回答它的锚点句。没归到话题底下的锚点句直接挂在锚点上。
//   只看不改：点一格回到文档里那一块去改。结构本身就是正文的块树（topic 块的子块），这里不另存一份。

import { useMemo } from 'react'
import { CircleHelp } from 'lucide-react'
import { asSentenceCategory, SENTENCE_CATEGORY_COLOR, SENTENCE_CATEGORY_LABEL } from './note-visuals'
import { AnchorMark } from './editor/anchor-mark'
import { resolveNoteAssetUrl } from '../../lib/notes-api'

type NodeKind = 'topic' | 'sentence' | 'note'

interface StarNode {
  readonly id: string
  readonly kind: NodeKind
  readonly text: string
  readonly category: string
  /** 这一句配的画面（底下第一张图） */
  readonly picture: string | null
  readonly kids: readonly StarNode[]
}

interface RawBlock {
  readonly id?: string
  readonly type?: string
  readonly props?: Record<string, unknown>
  readonly content?: unknown
  readonly children?: readonly RawBlock[]
}

const NOTE_MAX_CHARS = 90

function plainText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : ''))
    .join('')
    .trim()
}

function pictureOf(children: readonly RawBlock[]): string | null {
  for (const c of children) {
    const url = c.type === 'image' ? c.props?.url : null
    if (typeof url === 'string' && url) return url
  }
  return null
}

/** 一块变成图上的一格；空的、图片这类不成一格的返回 null（图片算它上面那一句的画面） */
function toNode(block: RawBlock): StarNode | null {
  const children = block.children ?? []
  const kids = children.map(toNode).filter((n): n is StarNode => n != null)
  const text = plainText(block.content)
  const id = block.id ?? ''
  if (block.type === 'topic') {
    return { id, kind: 'topic', text: text || '（还没写的问题）', category: '', picture: null, kids }
  }
  if (block.type === 'anchorSentence') {
    const picture = pictureOf(children)
    if (!text && !picture && kids.length === 0) return null
    return { id, kind: 'sentence', text, category: String(block.props?.category ?? ''), picture, kids }
  }
  if (!text && kids.length === 0) return null
  if (!text) return null
  const clipped = text.length > NOTE_MAX_CHARS ? `${text.slice(0, NOTE_MAX_CHARS)}…` : text
  return { id, kind: 'note', text: clipped, category: '', picture: null, kids }
}

function count(nodes: readonly StarNode[], kind: NodeKind): number {
  return nodes.reduce((n, x) => n + (x.kind === kind ? 1 : 0) + count(x.kids, kind), 0)
}

function Branch({ node, onOpen }: { readonly node: StarNode; readonly onOpen: (blockId: string) => void }) {
  const category = asSentenceCategory(node.category)
  return (
    <div className="sm-branch">
      <button
        type="button"
        className="sm-card"
        data-kind={node.kind}
        data-kids={node.kids.length > 0 ? '1' : undefined}
        style={node.kind === 'sentence' ? { ['--cat' as string]: SENTENCE_CATEGORY_COLOR[category] } : undefined}
        onClick={() => onOpen(node.id)}
      >
        {node.kind === 'topic' && <CircleHelp size={14} className="sm-card-mark" />}
        {node.kind === 'sentence' && (
          <span className="sm-card-cat"><AnchorMark className="nt-sentence-mark" />{SENTENCE_CATEGORY_LABEL[category]}</span>
        )}
        {node.picture && <img className="sm-card-pic" src={resolveNoteAssetUrl(node.picture)} alt="" draggable={false} />}
        {node.text && <span className="sm-card-text">{node.text}</span>}
      </button>
      {node.kids.length > 0 && (
        <div className="sm-kids">
          {node.kids.map((k) => <Branch key={k.id} node={k} onOpen={onOpen} />)}
        </div>
      )}
    </div>
  )
}

export default function AnchorStarMap({ title, blocks, onOpen }: {
  readonly title: string
  /** 这一页现在的正文（编辑器里的块数组） */
  readonly blocks: readonly unknown[]
  /** 点了一格：回到文档里那一块 */
  readonly onOpen: (blockId: string) => void
}) {
  const nodes = useMemo(
    () => (blocks as readonly RawBlock[]).map(toNode).filter((n): n is StarNode => n != null),
    [blocks],
  )
  const topics = count(nodes, 'topic')
  const sentences = count(nodes, 'sentence')
  if (nodes.length === 0) {
    return (
      <div className="sm-empty">
        这个锚点底下还没有话题和锚点句。回到文档，先问一个问题（「它是什么」），再在问题底下写回答它的句子。
      </div>
    )
  }
  return (
    <div className="sm-wrap">
      <div className="sm-meta">{topics} 个话题 · {sentences} 条锚点句 · 点一格回到文档里改</div>
      <div className="sm-scroll">
        <div className="sm-branch sm-root">
          <div className="sm-card" data-kind="root" data-kids="1">{title}</div>
          <div className="sm-kids">
            {nodes.map((n) => <Branch key={n.id} node={n} onOpen={onOpen} />)}
          </div>
        </div>
      </div>
    </div>
  )
}
