// ══════════════════════════════════════════════
// 洪流域笔记网页的 App 这一头：网页（电脑端笔记界面另打的入口，WebView 里跑）经桥发来的请求在这里答
//   消息格式见 notes-bridge-protocol.ts（和电脑端 src/notes-mobile/bridge-protocol.ts 逐字一致）。
//
//   · 数据请求：handleNotesRequest 是唯一的分派点，交给 notes-server.ts 用手机上的笔记库照电脑端的样子答。
//     手机上的库是网页的数据源（主人：「手机也存一份单独管理的数据库」「双端都可以编写，然后实时同步」）：
//     读写都在手机上，在线离线一个样，界面上不显示连没连上；写进库以后 notes-sync.ts 在后台马上推给电脑，
//     电脑上的改动由 notes-sync.ts 拉进库、再推事件给网页重读。
//     电脑上才有的几样（锚点回溯、本地笔记文件夹、B 站转录这类）notes-server 转给电脑，连不上时在那一处说
//     「这一项要连上电脑才能看 / 做」，不出整页的提示。
//     只放行笔记用到的接口（NOTES_PATHS）：网页里要是混进了别人的脚本，也拿不到电脑上的 Key 和聊天记录。
//     出了意外也回一个 success = false 的信封（网页照它显示），不让网页的 fetch 抛「连不上本地服务」。
//   · 问模型一句（askOnce）：电脑端笔记的起梗概、出题、提议挂到哪个领域都走它，用手机自己的 Key 和模型绑定。
//   · 推事件给网页：NotesScreen 订阅 notes-events.ts 转进 WebView（名字见 notes-bridge-protocol.ts 的 HostToWeb.event）。
// ══════════════════════════════════════════════

import { getDashScopeApiKey, loadConfig } from '../agent/agent-config'
import { isAnthropicModel } from '../llm/anthropic-stream'
import { queryModel } from '../llm/api'
import { isGeminiModel } from '../llm/gemini-stream'
import { createUserMessage } from '../llm/types'
import { getFeatureModel } from '../models/model-audit'
import { solevupGetActiveModelApiKey } from '../solevupdb'
import type { BridgeAsk, BridgeRequest, BridgeResponse } from './notes-bridge-protocol'
import { serveNotesRequest } from './notes-server'

/** 笔记网页能调的接口（前缀）：笔记本身、语境流、B 站的转录 / 封面 / 历史搜索 */
const NOTES_PATHS: readonly string[] = [
  '/api/notes/',
  '/api/context/feed',
  '/api/bilibili/transcripts',
  '/api/bilibili/cover',
  '/api/bilibili/history/search',
]

export function isNotesPath(path: string): boolean {
  return NOTES_PATHS.some((p) => path.startsWith(p))
}

function jsonReply(status: number, error: string): BridgeResponse {
  return {
    ok: true,
    status,
    headers: { 'content-type': 'application/json' },
    body: { type: 'text', text: JSON.stringify({ success: false, data: null, error }) },
    source: 'local',
  }
}

/** 分派点：网页里的每个数据请求都从这里过 */
export async function handleNotesRequest(req: BridgeRequest): Promise<BridgeResponse> {
  if (!isNotesPath(req.path)) {
    console.warn('[笔记网页] 挡下一个笔记用不到的接口', req.method, req.path)
    return jsonReply(403, `手机上的笔记不能调这个接口：${req.path}`)
  }
  try {
    const res = await serveNotesRequest(req)
    return { ok: true, status: res.status, headers: res.headers, body: res.body, source: res.source }
  } catch (e) {
    console.warn('[笔记网页] 答请求出错', req.method, req.path, e)
    return jsonReply(200, e instanceof Error ? e.message : String(e))
  }
}

/** 问模型一句、拿回整段文字。失败时抛出，message 可直接给主人看 */
export async function askOnce(ask: BridgeAsk): Promise<string> {
  const config = await loadConfig()
  const model = await getFeatureModel(ask.feature, ask.model)
  const synced = await solevupGetActiveModelApiKey().catch(() => null)
  const apiKey = synced?.apiKey || getDashScopeApiKey(config) || ''
  // Claude 和 Gemini 的 Key 在 Key 库里，由各自的通道去取；只有走百炼的模型要这里给 Key
  if (!apiKey && !isAnthropicModel(model) && !isGeminiModel(model)) throw new Error('还没配百炼的 Key（模型库 → Key 里添加）')
  const timeout = new AbortController()
  const timer = ask.timeoutMs ? setTimeout(() => timeout.abort(), ask.timeoutMs) : null
  let text = ''
  try {
    const stream = queryModel([createUserMessage(ask.user)], {
      apiKey,
      apiBase: config.openaiApiBase,
      model,
      systemPrompt: ask.system,
      feature: ask.feature,
      signal: timeout.signal,
    })
    for await (const chunk of stream) {
      if (chunk.type === 'textDelta') text += chunk.delta
      else if (chunk.type === 'error') throw new Error(chunk.message)
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
  if (timeout.signal.aborted) throw new Error('模型太久没回应')
  return text.trim()
}
