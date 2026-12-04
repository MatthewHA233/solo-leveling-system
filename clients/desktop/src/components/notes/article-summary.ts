// 文章梗概：页面标成「自己写的文章」以后，让模型写一小段梗概，显示在想法卡片里（标题 + 梗概）。
//   只概括文章里已经写了的，不评价、不补充。用哪个模型在模型中心里绑（功能名 article_summary）。

import { fetchNotePage, updateNotePage } from '../../lib/notes-api'
import { blocksToText } from './note-model'
import { askModelOnce } from './notes-llm'
import { announceIndexChanged } from './notes-store'

const FEATURE = 'article_summary'
const FALLBACK_MODEL = 'qwen3.6-plus'
const ARTICLE_MAX_CHARS = 12000
const SUMMARY_MAX_CHARS = 300

const SYSTEM_PROMPT = `下面是一个人自己写的一篇文章。给它写一段梗概，让他以后扫一眼就想得起这篇写了什么。

要求：
- 只概括文章里已经写了的，尽量用文章自己的说法，不加文章里没有的意思。
- 不评价写得好不好，不给建议，不用「本文」「作者」这类说法，直接说内容。
- 一段话，不分点，不超过 120 个字。

只输出梗概本身，不要任何前后缀。`

/** 读这一页现在的正文，写一段梗概并存进去。正文是空的就什么都不做，返回 ''。 */
export async function refreshArticleSummary(pageId: string): Promise<string> {
  const page = await fetchNotePage(pageId)
  const body = blocksToText(page.content).trim()
  if (!body) return ''
  const user = `标题：${page.title || '（没写标题）'}\n\n正文：\n${body.slice(0, ARTICLE_MAX_CHARS)}`
  const raw = await askModelOnce(FEATURE, FALLBACK_MODEL, SYSTEM_PROMPT, user)
  const summary = raw.trim().slice(0, SUMMARY_MAX_CHARS)
  if (!summary) throw new Error('模型没有写出梗概')
  await updateNotePage(pageId, { summary })
  announceIndexChanged()
  return summary
}
