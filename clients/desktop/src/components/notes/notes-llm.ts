// 笔记里几处「问模型一句」共用的一次性调用（走百炼的兼容接口，不流式）。
//   用哪个模型在模型中心里按功能名绑；读不到绑定就用传进来的那个。

import { getDashScopeApiKey, loadConfig } from '../../lib/agent/agent-config'
import { getFeatureModel, logModelUsage, type DashScopeUsage } from '../../lib/model-audit'

const TIMEOUT_MS = 40_000

export async function askModelOnce(feature: string, fallbackModel: string, system: string, user: string): Promise<string> {
  const config = loadConfig()
  const apiKey = getDashScopeApiKey(config)
  if (!apiKey) throw new Error('还没配百炼的 Key（Fairy 设置里）')
  const model = await getFeatureModel(feature, fallbackModel)
  const timeout = new AbortController()
  const timer = window.setTimeout(() => timeout.abort(), TIMEOUT_MS)
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  try {
    const response = await fetch(`${config.openaiApiBase}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
      signal: timeout.signal,
    })
    if (!response.ok) throw new Error(`模型接口出错 ${response.status}：${(await response.text()).slice(0, 160)}`)
    const result = await response.json() as { choices?: { message?: { content?: string } }[]; usage?: DashScopeUsage }
    if (result.usage) {
      void logModelUsage({
        feature, modelId: model, startedAt, durationMs: Date.now() - startedMs,
        usage: result.usage, success: true, metadata: { source: 'notes' },
      })
    }
    return (result.choices?.[0]?.message?.content ?? '').trim()
  } catch (e) {
    if (timeout.signal.aborted) throw new Error('模型太久没回应')
    throw e
  } finally {
    window.clearTimeout(timer)
  }
}
