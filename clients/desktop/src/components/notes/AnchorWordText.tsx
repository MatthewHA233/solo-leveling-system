// 一段引用的原文，把里面的那个锚点词画成和正文里一样的高亮（蓝到紫的小药丸）。
//   锚点页下面的「引用」、领域树状图上点开的引用原文，都用它。
//   老的行内引用在摘录里是「#词」的样子，那个 # 一起收进药丸里不再显示。

import { Fragment } from 'react'

export default function AnchorWordText({ text, word }: { readonly text: string; readonly word: string }) {
  const needle = word.trim().toLowerCase()
  if (!needle) return <>{text}</>
  const lower = text.toLowerCase()
  const parts: Array<{ text: string; hit: boolean }> = []
  let cursor = 0
  for (;;) {
    const at = lower.indexOf(needle, cursor)
    if (at < 0) break
    // 前面紧挨着的 #（老的行内引用）不单独显示
    const head = at > cursor && text[at - 1] === '#' ? at - 1 : at
    if (head > cursor) parts.push({ text: text.slice(cursor, head), hit: false })
    parts.push({ text: text.slice(at, at + needle.length), hit: true })
    cursor = at + needle.length
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return (
    <>
      {parts.map((p, i) => (p.hit
        ? <span key={i} className="nt-anchor-word">{p.text}</span>
        : <Fragment key={i}>{p.text}</Fragment>))}
    </>
  )
}
