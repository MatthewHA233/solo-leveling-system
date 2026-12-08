// 聊天栏里的选择题：Fairy 提议往笔记里记一条，主人在这里定（数据和写笔记在 lib/agent/note-proposals.ts）。
//   认下它拟的那句 / 不记 / 在输入框里写自己的一句（有字时按回车或点「记我写的」）。
//   摆在输入坞上面，一道一张；不存库，应用重开就没了。

import { useState, useSyncExternalStore } from 'react'
import {
  acceptProposal, CATEGORY_LABEL, pendingProposals, rejectProposal, roleOf, subscribeProposals, type NoteProposal,
} from '../lib/agent/note-proposals'
import { ROLE_META } from '../lib/protocol-charter-api'
import './note-proposals.css'

function question(p: NoteProposal): string {
  if (p.kind === 'thought') return '记成想法卡片？'
  return `记成${CATEGORY_LABEL[p.category ?? 'motive']}锚点句？`
}

function ProposalCard({ proposal }: { proposal: NoteProposal }) {
  const [own, setOwn] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hasOwn = own.trim().length > 0

  const accept = async (text: string) => {
    setBusy(true)
    setError(null)
    try {
      await acceptProposal(proposal.id, text)
    } catch (e) {
      // 没记成：选择题留着，让主人再点一次
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }

  return (
    <div className="np-card">
      <div className="np-head">
        <span className="np-question">{question(proposal)}</span>
        {proposal.kind === 'sentence' && proposal.anchor && <span className="np-anchor">#{proposal.anchor}</span>}
      </div>
      <div className="np-text">{proposal.text}</div>
      {proposal.protocolId && proposal.category && (
        <div className="np-link">记下后关联到《{proposal.protocolName}》· {ROLE_META[roleOf(proposal.category)].label}</div>
      )}
      <input
        className="np-input"
        value={own}
        disabled={busy}
        placeholder={proposal.kind === 'sentence' ? '我的句子（写了就用我写的）' : '我来说（写了就用我写的）'}
        aria-label="自己写一句"
        onChange={(e) => setOwn(e.target.value)}
        onKeyDown={(e) => {
          // 输入法选字时的回车不算
          if (e.key === 'Enter' && !e.nativeEvent.isComposing && hasOwn) void accept(own)
        }}
      />
      <div className="np-actions">
        <button type="button" className="ti-key ti-key-primary np-btn" disabled={busy} onClick={() => void accept(hasOwn ? own : '')}>
          {hasOwn ? '记我写的' : '记下'}
        </button>
        <button type="button" className="ti-key np-btn" disabled={busy} onClick={() => rejectProposal(proposal.id)}>
          不记
        </button>
        {error && <span className="np-error">{error}</span>}
      </div>
    </div>
  )
}

export default function NoteProposalCards() {
  const proposals = useSyncExternalStore(subscribeProposals, pendingProposals)
  if (proposals.length === 0) return null
  return (
    <div className="np-stack">
      {proposals.map((p) => <ProposalCard key={p.id} proposal={p} />)}
    </div>
  )
}
