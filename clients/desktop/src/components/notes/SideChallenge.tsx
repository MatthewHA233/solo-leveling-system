// 「考我一下」在右侧栏里的那一块：一道题、一个可写可不写的回答、三个去向。
//   回头改句子：这道题让你发现句子得改（接着就打开那一句让你改）；不改：句子扛住了；这题不好：题出偏了。
//   三种都只是记一笔过程，题目本身不留在页面上。

import { useEffect, useState } from 'react'
import { askChallenge, type ChallengeInput } from './anchor-challenge'

export type ChallengeOutcome = 'revised' | 'kept' | 'dismissed'

export default function SideChallenge({ input, onOutcome, onClose }: {
  readonly input: ChallengeInput
  readonly onOutcome: (outcome: ChallengeOutcome, question: string, answer: string) => void
  readonly onClose: () => void
}) {
  const [question, setQuestion] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [answer, setAnswer] = useState('')

  useEffect(() => {
    let alive = true
    askChallenge(input)
      .then((q) => { if (alive) setQuestion(q) })
      .catch((e: unknown) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
    // 题只出一次：这一块是按「哪一句」挂载的，句子变了会整块重挂
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (error) {
    return (
      <div className="nt-challenge" data-error="1">
        <span>没出成题：{error}</span>
        <button type="button" className="nt-recall-key" data-quiet="1" onClick={onClose}>知道了</button>
      </div>
    )
  }
  if (question == null) return <div className="nt-challenge" data-loading="1">正在出题…</div>
  return (
    <div className="nt-challenge">
      <div className="nt-challenge-q">{question}</div>
      <textarea className="nt-side-input nt-challenge-a" rows={2} value={answer} spellCheck={false}
        placeholder="你怎么看（写不写都行）"
        onChange={(e) => setAnswer(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onClose() } }} />
      <div className="nt-recall-foot">
        <button type="button" className="nt-recall-key" onClick={() => onOutcome('revised', question, answer)}>回头改句子</button>
        <button type="button" className="nt-recall-key" onClick={() => onOutcome('kept', question, answer)}>不改，句子扛得住</button>
        <button type="button" className="nt-recall-key" data-quiet="1" onClick={() => onOutcome('dismissed', question, answer)}>这题不好</button>
      </div>
    </div>
  )
}
