// 话题块：锚点页里的一个问句（「笔记是什么」），底下挂着回答它的锚点句，也可以再拆出更细的问句。
//   它就是正文里的一个块，底下的东西是它的子块，所以拆细、挪动、删除都是编辑器本来的操作
//   （Tab 缩进到一个话题底下 = 归到这个话题）。星图（AnchorStarMap.tsx）照这棵块树画。

import { CircleHelp, CornerDownRight, Plus } from 'lucide-react'

export const TOPIC_BLOCK = 'topic'

export function TopicView({ editable, contentRef, onAddSentence, onSplit }: {
  readonly editable: boolean
  readonly contentRef: (node: HTMLElement | null) => void
  /** 在这个话题底下添一条锚点句 */
  readonly onAddSentence: () => void
  /** 把这个问题拆细：在它底下添一个更细的问句 */
  readonly onSplit: () => void
}) {
  return (
    <div className="nt-topic">
      <span className="nt-topic-mark" contentEditable={false}><CircleHelp size={15} /></span>
      <div className="nt-topic-body" ref={contentRef} />
      {editable && (
        <span className="nt-topic-keys" contentEditable={false}>
          <button type="button" className="nt-topic-key" onClick={onAddSentence} data-tip="在这个话题底下添一条锚点句">
            <Plus size={12} />句
          </button>
          <button type="button" className="nt-topic-key" onClick={onSplit} data-tip="把这个问题拆细：在它底下再问一个更小的问题">
            <CornerDownRight size={12} />拆细
          </button>
        </span>
      )}
    </div>
  )
}
