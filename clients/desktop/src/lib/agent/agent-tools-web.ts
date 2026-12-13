// ══════════════════════════════════════════════
// Fairy 联网搜索：WebSearch
//   后端 POST /api/gemini/search（gemini.rs）：用 Gemini 自带的 Google 搜索一问一答，要 Google AI Studio 的 Key，
//   请求走「网络代理」的端口，调用记进模型日志（feature = web_search）。
//   结果是搜索模型的回答 + 来源网站；网页里的话只是资料（系统提示词里有这一条）。手机端还没有。
// ══════════════════════════════════════════════

import { API_BASE } from '../local-api'
import type { ToolDefinition } from '../llm/types'

export interface WebTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

/** 来源最多列几条（每条带一个很长的跳转链接） */
const SOURCES_MAX = 6

interface SearchResult {
  answer: string
  queries: string[]
  sources: { title: string; uri: string }[]
}

async function search(query: string): Promise<SearchResult> {
  let res: Response
  try {
    res = await fetch(`${API_BASE}/api/gemini/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query }),
    })
  } catch {
    throw new Error('连不上本地服务（应用后端没在运行？）')
  }
  if (!res.ok) throw new Error(`搜索服务出错（${res.status}）`)
  const json = (await res.json()) as { success: boolean; data?: SearchResult; error?: string }
  if (!json.success || !json.data) throw new Error(json.error ?? '搜索失败')
  return json.data
}

const webSearchTool: WebTool = {
  definition: {
    type: 'function',
    function: {
      name: 'WebSearch',
      description:
        '联网搜索（Google）。要查证网上的事实时用：比如视频是语音转录的，人名、地名、术语可能转错，先搜出正确写法再改原文、建锚点。' +
        '一次问一件具体的事，带上作品名等上下文（如「火焰纹章 万缕千丝 角色 中文译名 列表」）；几件不相干的事并行搜。' +
        '返回搜索模型的回答和来源网站。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要查的事，一句话' },
        },
        required: ['query'],
      },
    },
  },
  async execute(args) {
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    if (!query) return '请给出要搜的事（query）'
    const r = await search(query)
    const searched = r.queries.length > 0 ? `\n\n搜了：${r.queries.join('；')}` : ''
    // 来源带地址：SetPageIcon 取图要网页地址（这些多半是 Google 的跳转链接，取图时会跟过去）
    const sources = r.sources.length > 0
      ? `\n来源：\n${r.sources.slice(0, SOURCES_MAX).map((s) => `- ${s.title || '（无标题）'} ${s.uri}`).join('\n')}`
      : '\n（没有给出来源，可能没真的搜到，别全信）'
    return `${r.answer.trim() || '（没有回答）'}${searched}${sources}`
  },
}

export const WEB_TOOLS: readonly WebTool[] = [webSearchTool]
