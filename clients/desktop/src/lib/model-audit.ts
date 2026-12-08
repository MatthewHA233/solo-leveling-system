import { invoke } from '@tauri-apps/api/core'
import type { LogModelCallRequest, ModelApiKey, ModelCallLog, ModelDef, ModelFreeQuota, UpsertModelApiKeyRequest } from './local-api'
import { fetchModelCatalog } from './models/models-dev'

export interface DashScopeUsage {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  prompt_tokens_details?: {
    text_tokens?: number
    image_tokens?: number
    video_tokens?: number
    audio_tokens?: number
  }
  completion_tokens_details?: {
    text_tokens?: number
    audio_tokens?: number
  }
}

/**
 * Realtime API 的 usage 字段（百炼 omni-realtime 实际响应）
 * 文档：https://help.aliyun.com/zh/model-studio/realtime
 * 字段名为 input_tokens_details / output_tokens_details（复数 tokens）
 */
export interface RealtimeUsage {
  total_tokens?: number
  input_tokens?: number
  output_tokens?: number
  input_tokens_details?: {
    text_tokens?: number
    audio_tokens?: number
    image_tokens?: number
    cached_tokens?: number
  }
  output_tokens_details?: {
    text_tokens?: number
    audio_tokens?: number
  }
}

/** Realtime usage → chat-completions usage 的字段转换 */
export function realtimeUsageToDashScope(u: RealtimeUsage): DashScopeUsage {
  return {
    prompt_tokens: u.input_tokens,
    completion_tokens: u.output_tokens,
    total_tokens: u.total_tokens,
    prompt_tokens_details: u.input_tokens_details ? {
      text_tokens: u.input_tokens_details.text_tokens,
      image_tokens: u.input_tokens_details.image_tokens,
      audio_tokens: u.input_tokens_details.audio_tokens,
    } : undefined,
    completion_tokens_details: u.output_tokens_details ? {
      text_tokens: u.output_tokens_details.text_tokens,
      audio_tokens: u.output_tokens_details.audio_tokens,
    } : undefined,
  }
}

export interface LogUsageOptions {
  apiKeyId?: string | null
  feature: string
  modelId: string
  startedAt: string
  durationMs?: number | null
  usage?: DashScopeUsage | null
  success?: boolean
  errorMessage?: string | null
  metadata?: Record<string, unknown> | null
}

export interface BailianAccountInfo {
  is_login: boolean
  display_name: string | null
}

export async function getFeatureModel(feature: string, fallback: string): Promise<string> {
  try {
    const model = await invoke<string | null>('get_feature_model', { feature })
    return model || fallback
  } catch {
    return fallback
  }
}

/** 模型库里的一行（窗口、价格阶梯等）；不在库里或读不到返回 null */
export async function getModelDef(modelId: string): Promise<ModelDef | null> {
  try {
    return (await invoke<ModelDef[]>('list_models')).find((m) => m.id === modelId) ?? null
  } catch {
    return null
  }
}

/** 模型能不能看图。不在模型库里的让它试，不支持时接口会报错 */
export async function modelSeesImages(modelId: string): Promise<boolean> {
  try {
    const def = (await invoke<ModelDef[]>('list_models')).find((m) => m.id === modelId)
    if (!def) return true
    const modalities: unknown = JSON.parse(def.modalities ?? '[]')
    return Array.isArray(modalities) && modalities.includes('image')
  } catch {
    return true
  }
}

export async function setFeatureModel(feature: string, modelId: string): Promise<void> {
  await invoke('set_feature_binding', { feature, modelId })
}

export async function listModelApiKeys(): Promise<ModelApiKey[]> {
  return invoke<ModelApiKey[]>('list_model_api_keys')
}

export async function getActiveModelApiKey(): Promise<ModelApiKey | null> {
  return invoke<ModelApiKey | null>('get_active_model_api_key')
}

export async function upsertModelApiKey(req: UpsertModelApiKeyRequest): Promise<ModelApiKey> {
  return invoke<ModelApiKey>('upsert_model_api_key', { req })
}

/** 所有设备共用这一行，同步时按 LWW 合并，不会各存一条（手机端 fish-tts.ts 用同一个 id） */
const FISH_KEY_ID = 'fish-audio'

export async function getFishApiKey(): Promise<string | null> {
  const keys = await listModelApiKeys()
  return keys.find((k) => k.provider === 'fish' && k.is_active)?.api_key
    || import.meta.env.VITE_FISH_API_KEY
    || null
}

/** 空值 = 删除，删除也会同步到其他设备 */
export async function saveFishApiKey(value: string | null): Promise<void> {
  const key = value?.trim()
  if (!key) {
    await deleteModelApiKey(FISH_KEY_ID)
    return
  }
  await upsertModelApiKey({ id: FISH_KEY_ID, label: 'Fish Audio', api_key: key, is_active: true, provider: 'fish' })
}

export async function setActiveModelApiKey(id: string): Promise<void> {
  await invoke('set_active_model_api_key', { id })
}

export async function deleteModelApiKey(id: string): Promise<void> {
  await invoke('delete_model_api_key', { id })
}

export async function openBailianLogin(): Promise<void> {
  await invoke('open_bailian_login')
}

export async function openBailianModelDetail(modelCode: string): Promise<void> {
  await invoke('open_bailian_model_detail', { modelCode })
}

export async function getBailianAccount(): Promise<BailianAccountInfo> {
  return invoke<BailianAccountInfo>('bailian_get_account')
}

export async function takeBailianQuotaProgress(): Promise<unknown[]> {
  return invoke<unknown[]>('bailian_take_quota_progress')
}

export async function scanBailianFreeQuota(modelCodes: string[]): Promise<ModelFreeQuota[]> {
  return invoke<ModelFreeQuota[]>('scan_bailian_free_quota', { modelCodes })
}

export async function listModelFreeQuotas(): Promise<ModelFreeQuota[]> {
  return invoke<ModelFreeQuota[]>('list_model_free_quotas')
}

export async function getModelCallLog(id: string): Promise<ModelCallLog | null> {
  return invoke<ModelCallLog | null>('get_model_call_log', { id })
}

export function usageToLogRequest(options: LogUsageOptions): LogModelCallRequest {
  const usage = options.usage
  const details = usage?.prompt_tokens_details
  const completionDetails = usage?.completion_tokens_details
  const promptTotal = usage?.prompt_tokens ?? 0

  const prompt_text_tokens = details?.text_tokens
    ?? Math.max(0, promptTotal - (details?.image_tokens ?? 0) - (details?.video_tokens ?? 0) - (details?.audio_tokens ?? 0))
  const completionAudioTokens = completionDetails?.audio_tokens ?? 0
  const completionTextTokens = completionDetails
    ? (completionDetails.text_tokens ?? Math.max(0, (usage?.completion_tokens ?? 0) - completionAudioTokens))
    : (usage?.completion_tokens ?? 0)

  return {
    api_key_id: options.apiKeyId ?? null,
    feature: options.feature,
    model_id: options.modelId,
    started_at: options.startedAt,
    duration_ms: options.durationMs ?? null,
    prompt_text_tokens,
    prompt_image_tokens: details?.image_tokens ?? 0,
    prompt_video_tokens: details?.video_tokens ?? 0,
    prompt_audio_tokens: details?.audio_tokens ?? 0,
    completion_text_tokens: completionTextTokens,
    completion_audio_tokens: completionAudioTokens,
    success: options.success ?? true,
    error_message: options.errorMessage ?? null,
    metadata: options.metadata ? JSON.stringify(options.metadata) : null,
  }
}

export async function logModelUsage(options: LogUsageOptions): Promise<ModelCallLog | null> {
  try {
    const apiKeyId = options.apiKeyId !== undefined
      ? options.apiKeyId
      : (await getActiveModelApiKey())?.id ?? null
    const id = await invoke<string>('log_model_call', {
      req: usageToLogRequest({ ...options, apiKeyId }),
    })
    const row = await getModelCallLog(id)
    if (row) {
      window.dispatchEvent(new CustomEvent('model-usage-logged', { detail: row }))
    }
    return row
  } catch (e) {
    console.warn('[ModelAudit] log_model_call failed:', e)
    return null
  }
}

/** 从 models.dev 拉 Anthropic 和 Gemini 的模型清单和价目写进模型库，返回写入的行数。失败时抛出，message 可直接展示 */
export async function pullCatalogModels(): Promise<number> {
  const rows = await fetchModelCatalog(() => invoke<string>('fetch_models_dev'))
  for (const def of rows) await invoke('upsert_model', { def })
  // 模型库变了：已经打开的模型下拉（聊天栏）跟着重读
  window.dispatchEvent(new CustomEvent('model-catalog-updated'))
  return rows.length
}

// ── 一句话的合计 ──

/** metadata 里要按请求相加的项（提示缓存的读写量和省下的钱） */
const SUMMED_METADATA_KEYS = ['cacheReadTokens', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'cacheSavedCost'] as const

function parseCallMetadata(metadata: string | null): Record<string, unknown> {
  if (!metadata) return {}
  try {
    const parsed: unknown = JSON.parse(metadata)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function sumCallMetadata(a: string | null, b: string | null): string {
  const left = parseCallMetadata(a)
  const right = parseCallMetadata(b)
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const merged: Record<string, unknown> = { ...left, ...right, requests: (num(left.requests) || 1) + 1 }
  for (const key of SUMMED_METADATA_KEYS) {
    if (key in left || key in right) merged[key] = num(left[key]) + num(right[key])
  }
  return JSON.stringify(merged)
}

/**
 * 一句话调了工具会发好几次请求，每次各记一条账。把这一轮的几条加成一条给气泡用：
 * 只看最后一条会漏掉前面的（比如第一次请求写缓存多付的钱），显示成省了其实是亏的。
 * 两端各有一份（桌面端 lib/model-audit.ts、手机端 lib/models/model-audit.ts），逐字一致
 */
export function sumModelCalls(total: ModelCallLog | null, call: ModelCallLog): ModelCallLog {
  if (!total) return call
  const add = (a: number | null | undefined, b: number | null | undefined) =>
    a == null && b == null ? null : (a ?? 0) + (b ?? 0)
  return {
    ...call,
    started_at: total.started_at,
    duration_ms: add(total.duration_ms, call.duration_ms),
    prompt_text_tokens: total.prompt_text_tokens + call.prompt_text_tokens,
    prompt_image_tokens: total.prompt_image_tokens + call.prompt_image_tokens,
    prompt_video_tokens: total.prompt_video_tokens + call.prompt_video_tokens,
    prompt_audio_tokens: total.prompt_audio_tokens + call.prompt_audio_tokens,
    completion_text_tokens: total.completion_text_tokens + call.completion_text_tokens,
    completion_audio_tokens: total.completion_audio_tokens + call.completion_audio_tokens,
    cost_cny: add(total.cost_cny, call.cost_cny),
    cost_usd: add(total.cost_usd, call.cost_usd),
    free_quota_tokens: total.free_quota_tokens + call.free_quota_tokens,
    free_quota_saved_cny: total.free_quota_saved_cny + call.free_quota_saved_cny,
    success: total.success && call.success,
    metadata: sumCallMetadata(total.metadata, call.metadata),
  }
}
