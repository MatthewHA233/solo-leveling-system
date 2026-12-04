// 把原文里一个被标出来的词「改挂」到另一个锚点上。
//   按 Ctrl+Shift+R 时，默认是拿选中的那几个字当锚点的名字。可原文里的字和你心里的那个锚点常常不是一回事：
//   英文里是变了形的词（原文 runs，锚点是 run）；或者这一段在讲某个主题，字面上却根本没出现那个词。
//   这时候把它改挂过去：原文里标着的字不变，它指向的锚点换了；已经写了的那句锚点句跟着搬过去。
//   原来那个默认建出来的锚点要是因此没人用了，由外面（NotesView）收掉。

import type { EditorView } from '@tiptap/pm/view'
import { fetchAnchorSentences } from '../../../lib/notes-api'
import { announceAnchorUnused, announceIndexChanged } from '../notes-store'
import { anchorUsedIn, formatAnchorHl, setAnchorHlValue } from './anchor-highlight'
import { removeAnchorSentence, writeAnchorSentence } from './anchor-sentence-store'

export async function retargetAnchorWord(opts: {
  readonly view: EditorView
  /** 这个词在文档里的范围 */
  readonly from: number
  readonly to: number
  readonly oldAnchorId: string
  readonly oldSentenceId: string
  readonly newAnchorId: string
  /** 正在看的这一页 */
  readonly pageId: string
}): Promise<void> {
  const { view, from, to, oldAnchorId, oldSentenceId, newAnchorId, pageId } = opts
  if (newAnchorId === oldAnchorId) return
  // 已经写了的那一句：搬到新锚点底下（在那边新建一句，再把原来那句从老锚点里拿掉）
  let newSentenceId = ''
  if (oldSentenceId) {
    const text = (await fetchAnchorSentences(oldAnchorId)).find((x) => x.blockId === oldSentenceId)?.text.trim() ?? ''
    if (text) {
      newSentenceId = await writeAnchorSentence(newAnchorId, '', text)
      await removeAnchorSentence(oldAnchorId, oldSentenceId)
    }
  }
  setAnchorHlValue(view, from, to, formatAnchorHl({ anchorId: newAnchorId, sentenceId: newSentenceId }))
  announceIndexChanged()
  // 老锚点在这一页上没有了：交给外面看要不要收掉（默认建出来、里面什么都没有的，直接收）
  if (!anchorUsedIn(view.state, oldAnchorId)) announceAnchorUnused(oldAnchorId, pageId, true)
}
