// 来路句子在笔记里现在的字：句子 id → 字。
//   桌面端 CharterDocument.tsx 和 SourceColumns.tsx 里各写了一遍同样的 effect，手机端抽成一个 hook 两处共用，取法一样：
//   有来路时拉最近的 200 句锚点句（GET /api/notes/sentences），取不到（连不上、那句删了）就用关联时存下的字。

import { useEffect, useState } from 'react'
import { findSentences } from '../../../lib/notes-api'
import type { CharterSource } from '../../../lib/protocol/protocol-charter-api'

const LIVE_LIMIT = 200

export function useLiveSentences(sources: readonly CharterSource[]): ReadonlyMap<string, string> {
  const [live, setLive] = useState<ReadonlyMap<string, string>>(new Map())
  const idsKey = sources.map((s) => s.sentenceId).join(',')

  useEffect(() => {
    if (!idsKey) return
    let alive = true
    findSentences({ limit: LIVE_LIMIT })
      .then((list) => { if (alive) setLive(new Map(list.map((h) => [h.blockId, h.text]))) })
      .catch(() => { /* 取不到就用关联时存下的字 */ })
    return () => { alive = false }
  }, [idsKey])

  return live
}
