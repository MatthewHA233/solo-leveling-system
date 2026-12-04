// 又遇到一个以前写过句子的锚点：先凭记忆说一遍，说完才把以前写的摊开来对照。
//   · 还是旧的那句：这一处就挂到那一句上，刚说的不留
//   · 改成我刚说的：那一句换成刚说的（旧的那版在锚点页里还看得到）
//   · 另算一句新的：这个词在这里是另一个意思，锚点底下多一句
//   没说、直接看了的（attempt 为 null）只能挑一句旧的，或者另写。

import { Check, PenLine, Plus } from 'lucide-react'

export interface OldSentence {
  readonly blockId: string
  readonly text: string
}

export default function SideRecall({ attempt, olds, onSame, onRevise, onNew, onWriteFresh, onClose }: {
  /** 刚才凭记忆说的那一遍；null = 没说，直接看的 */
  readonly attempt: string | null
  readonly olds: readonly OldSentence[]
  readonly onSame: (old: OldSentence) => void
  readonly onRevise: (old: OldSentence) => void
  readonly onNew: () => void
  /** 没说就看了以后，想另写一句 */
  readonly onWriteFresh: () => void
  readonly onClose: () => void
}) {
  return (
    <div className="nt-recall">
      {attempt != null && (
        <div className="nt-recall-mine">
          <span className="nt-recall-label">你刚说的</span>
          <span className="nt-recall-words">{attempt}</span>
        </div>
      )}
      <div className="nt-recall-label">以前写的</div>
      {olds.map((old) => (
        <div key={old.blockId} className="nt-recall-old">
          <span className="nt-recall-words">{old.text}</span>
          <span className="nt-recall-keys">
            <button type="button" className="nt-recall-key" onClick={() => onSame(old)}>
              <Check size={11} />{attempt != null ? '还是这句' : '就是这句'}
            </button>
            {attempt != null && (
              <button type="button" className="nt-recall-key" data-tip="这一句换成你刚说的；旧的那版在锚点页里还看得到" onClick={() => onRevise(old)}>
                <PenLine size={11} />改成我刚说的
              </button>
            )}
          </span>
        </div>
      ))}
      <div className="nt-recall-foot">
        {attempt != null ? (
          <button type="button" className="nt-recall-key" data-tip="这个词在这里是另一个意思：锚点底下多一句" onClick={onNew}>
            <Plus size={11} />另算一句新的
          </button>
        ) : (
          <button type="button" className="nt-recall-key" onClick={onWriteFresh}>
            <Plus size={11} />另写一句
          </button>
        )}
        <button type="button" className="nt-recall-key" data-quiet="1" onClick={onClose}>先不挂</button>
      </div>
    </div>
  )
}
