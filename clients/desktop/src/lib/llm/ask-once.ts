// ══════════════════════════════════════════════
// 问模型一句、拿回整段文字（不带工具、不留历史）：起标题、笔记里的梗概和出题这类一次性的调用共用。
// 走 queryModel，所以绑成哪家的模型都行：千问走百炼的兼容接口，Claude / Gemini 走各自的官方接口（网络代理的端口）。
// 用量由 queryModel 那一层按 feature 记账，这里不再记
// ══════════════════════════════════════════════

import { getDashScopeApiKey, loadConfig } from '../agent/agent-config'
import { isAnthropicModel } from './anthropic-stream'
import { queryModel } from './api'
import { isGeminiModel } from './gemini-stream'
import { createUserMessage } from './types'

export interface AskOnce {
  /** 模型中心里的功能名，记账也按它 */
  readonly feature: string
  readonly model: string
  readonly system?: string
  readonly user: string
  /** 多久没答完就放弃，不传 = 不限 */
  readonly timeoutMs?: number
}

/** 失败时抛出，message 可直接展示 */
export async function askModelOnce(ask: AskOnce): Promise<string> {
  const config = loadConfig()
  const apiKey = getDashScopeApiKey(config) ?? ''
  // Claude 和 Gemini 的 Key 在 Key 库里，由各自的通道去取；只有走百炼的模型要这里给 Key
  if (!apiKey && !isAnthropicModel(ask.model) && !isGeminiModel(ask.model)) throw new Error('还没配百炼的 Key（模型库 → Key 里添加）')
  const timeout = new AbortController()
  const timer = ask.timeoutMs ? setTimeout(() => timeout.abort(), ask.timeoutMs) : null
  let text = ''
  try {
    const stream = queryModel([createUserMessage(ask.user)], {
      apiKey,
      apiBase: config.openaiApiBase,
      model: ask.model,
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
