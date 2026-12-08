// 笔记里几处「问模型一句」共用的一次性调用。
//   用哪个模型在模型中心里按功能名绑（千问、Claude、Gemini 都行）；读不到绑定就用传进来的那个。

import { askModelOnce as ask } from '../../lib/llm/ask-once'
import { getFeatureModel } from '../../lib/model-audit'

const TIMEOUT_MS = 40_000

export async function askModelOnce(feature: string, fallbackModel: string, system: string, user: string): Promise<string> {
  const model = await getFeatureModel(feature, fallbackModel)
  return ask({ feature, model, system, user, timeoutMs: TIMEOUT_MS })
}
