// ══════════════════════════════════════════════
// Gemini 流式聊天（Google AI Studio，generateContent）：把内部消息转成 Gemini 格式，发请求并解析 SSE
//   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:streamGenerateContent?alt=sse
//   头：x-goog-api-key（Key 存 model_api_keys，provider = google）
//   返回的事件形状和 queryModel 一致（textDelta / reasoningDelta / toolCallDelta / done / error）
//   每次调用记进 model_call_log（api_key_id 归属这把 Key）
//
// 桌面端分在三处：gemini-stream.ts（组 body）、gemini_stream.rs（发流式请求、解析、记审计）、gemini.rs（测试连接）。
// 手机端没有 Rust 侧，都放在这个文件里。请求、代理、取消的做法同 anthropic-stream.ts（XHR + AppProxy.kt）
// ══════════════════════════════════════════════

import { Stream } from './stream'
import { explainProxyFailure, hasProxyPort, isConnectError } from '../network'
import { normalizeMessagesForAPI } from './normalize'
import { logModelUsage } from './model-usage'
import { isSolevupDbAvailable, solevupGetActiveModelApiKey } from '../solevupdb'
import type { ModelApiKeyInfo } from '../solevupdb'
import type { ApiStreamChunk, QueryOptions } from './api'
import { toolResultImages } from './types'
import type { AssistantMessage, ContentBlock, Message, UserMessage } from './types'

const PROVIDER_GOOGLE = 'google'
const MODELS_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'
/** 连接 / 读取的空闲上限，不是总时长：流式长回复可以超过它 */
const TIMEOUT_MS = 120_000
const ERROR_BODY_CHARS = 300

// ── 下面到 buildGeminiBody 为止两端逐字一致（桌面端和手机端都是 lib/llm/gemini-stream.ts），改要同时改两端 ──

/** 按模型 id 前缀识别 Gemini（gemini-*） */
export function isGeminiModel(modelId: string): boolean {
  return modelId.startsWith('gemini-')
}

/**
 * Gemini 3 / 4 调工具时会在 functionCall 那个 part 上带一段思考签名（thoughtSignature），下一次请求必须原样带回去，
 * 否则接口返回 400。签名跟着工具调用存在 ToolUseBlock.signature 上。
 * 历史里没有签名的工具调用（别的模型留下的、从库里恢复的）填这个官方给的占位串，跳过校验
 */
const SKIP_SIGNATURE = 'skip_thought_signature_validator'
/** 接口没给 id 的工具调用，Rust 侧起的本地 id 以它开头（gemini_stream.rs）：发回去时不带 id */
const LOCAL_CALL_ID = 'local_'
/** 思考也算在输出上限里：在调用方要的回复长度之外再留出这么多 */
const THINKING_HEADROOM = 8_000

type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: Record<string, unknown>; id?: string }; thoughtSignature?: string }
  | {
      functionResponse: {
        name: string
        response: Record<string, unknown>
        id?: string
        /** 工具结果带的图（Gemini 3 起支持放在 functionResponse 里） */
        parts?: { inlineData: { mimeType: string; data: string } }[]
      }
    }

interface GeminiContent {
  role: 'user' | 'model'
  parts: GeminiPart[]
}

function textOf(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('')
}

const callId = (id: string | undefined) => (id && !id.startsWith(LOCAL_CALL_ID) ? { id } : {})

/**
 * 内部消息 → Gemini contents：角色只有 user / model，同角色相邻的合并。
 * 工具调用是 model 消息里的 functionCall，结果是紧跟着的 user 消息里的 functionResponse（要带函数名）。
 * 带签名的 part 原样放回它原来的位置，不和别的 part 合并
 */
function toGeminiContents(messages: (UserMessage | AssistantMessage)[]): GeminiContent[] {
  const names = new Map<string, string>()
  for (const m of messages) {
    if (m.type !== 'assistant') continue
    for (const b of m.message.content) if (b.type === 'tool_use') names.set(b.id, b.name)
  }
  const out: GeminiContent[] = []
  const push = (role: GeminiContent['role'], parts: GeminiPart[]) => {
    if (parts.length === 0) return
    const last = out[out.length - 1]
    if (last && last.role === role) last.parts.push(...parts)
    else out.push({ role, parts: [...parts] })
  }
  for (const m of messages) {
    if (m.type === 'user') {
      if (m.toolUseResult !== undefined) {
        const id = m.sourceToolCallId
        const images = toolResultImages(m).map((b) => ({ inlineData: { mimeType: b.mediaType, data: b.data } }))
        push('user', [{
          functionResponse: {
            name: names.get(id ?? '') ?? 'unknown',
            response: { result: m.toolUseResult },
            ...callId(id),
            ...(images.length > 0 ? { parts: images } : {}),
          },
        }])
        continue
      }
      const parts: GeminiPart[] = []
      if (Array.isArray(m.message.content)) {
        for (const b of m.message.content) {
          if (b.type === 'image') parts.push({ inlineData: { mimeType: b.mediaType, data: b.data } })
        }
      }
      const text = textOf(m.message.content)
      if (text.trim()) parts.push({ text })
      push('user', parts)
    } else {
      const parts: GeminiPart[] = []
      const text = textOf(m.message.content)
      if (text.trim()) parts.push({ text })
      let firstCall = true
      for (const b of m.message.content) {
        if (b.type !== 'tool_use') continue
        // 一条回复里并行调几个工具时，只有第一个带签名；第一个没有就填占位串
        const signature = b.signature ?? (firstCall ? SKIP_SIGNATURE : undefined)
        firstCall = false
        parts.push({
          functionCall: { name: b.name, args: b.input, ...callId(b.id) },
          ...(signature ? { thoughtSignature: signature } : {}),
        })
      }
      push('model', parts)
    }
  }
  // 第一条要是 user
  if (out.length > 0 && out[0].role === 'model') out.unshift({ role: 'user', parts: [{ text: '请继续。' }] })
  return out
}

/** 工具参数的 schema 里 Gemini 认的那几项（OpenAPI 的一个子集），别的丢掉 */
const SCHEMA_KEYS = ['type', 'description', 'enum', 'required', 'format', 'nullable', 'minimum', 'maximum', 'minItems', 'maxItems'] as const

/** JSON Schema → Gemini 的 schema：oneOf 换成 anyOf，不认识的关键字（additionalProperties、default……）去掉 */
function toGeminiSchema(schema: unknown): Record<string, unknown> {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) return {}
  const src = schema as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const key of SCHEMA_KEYS) if (src[key] !== undefined) out[key] = src[key]
  if (typeof src.properties === 'object' && src.properties !== null) {
    out.properties = Object.fromEntries(Object.entries(src.properties as Record<string, unknown>).map(([k, v]) => [k, toGeminiSchema(v)]))
  }
  if (src.items !== undefined) out.items = toGeminiSchema(src.items)
  const anyOf = Array.isArray(src.anyOf) ? src.anyOf : Array.isArray(src.oneOf) ? src.oneOf : null
  if (anyOf) out.anyOf = anyOf.map(toGeminiSchema)
  return out
}

export function buildGeminiBody(messages: Message[], options: QueryOptions): Record<string, unknown> {
  const body: Record<string, unknown> = {
    contents: toGeminiContents(normalizeMessagesForAPI(messages)),
    generationConfig: {
      maxOutputTokens: (options.maxTokens ?? 8000) + THINKING_HEADROOM,
      // 思考摘要跟着流回来（界面上的「思考」），不进对话历史
      thinkingConfig: { includeThoughts: true },
    },
  }
  // 隐式缓存按前缀命中，顺序是 配置 → 工具定义 → 系统提示词 → 历史：这三样每轮不变，历史只往后接，就能一直命中
  if (options.systemPrompt) body.systemInstruction = { parts: [{ text: options.systemPrompt }] }
  if (options.tools && options.tools.length > 0) {
    body.tools = [{
      functionDeclarations: options.tools.map((t) => {
        const parameters = toGeminiSchema(t.function.parameters)
        const hasParams = typeof parameters.properties === 'object' && Object.keys(parameters.properties as object).length > 0
        return {
          name: t.function.name,
          description: t.function.description,
          // 没有参数的工具不带 parameters（空的 properties 接口不收）
          ...(hasParams ? { parameters } : {}),
        }
      }),
    }]
  }
  return body
}

// ── 以上两端逐字一致 ──

// ── 发请求、解析 SSE、记审计（对应桌面端 gemini.rs / gemini_stream.rs）──

interface Usage {
  /** 整次请求的输入（promptTokenCount 本身就含缓存命中的部分，再加上工具用掉的） */
  prompt: number
  /** 其中命中隐式缓存的部分 */
  cached: number
  /** 输出按「回复 + 思考」计费 */
  output: number
  aborted?: boolean
}

interface SsePart {
  text?: unknown
  thought?: unknown
  thoughtSignature?: unknown
  functionCall?: { name?: unknown; args?: unknown; id?: unknown }
}

interface SseEvent {
  error?: { message?: unknown }
  promptFeedback?: { blockReason?: unknown }
  usageMetadata?: Record<string, unknown>
  candidates?: { finishReason?: unknown; content?: { parts?: SsePart[] } }[]
}

function endpoint(model: string, method: string): string {
  return `${MODELS_BASE}/${model.trim()}:${method}`
}

function openRequest(apiKey: string, model: string): XMLHttpRequest {
  const xhr = new XMLHttpRequest()
  xhr.open('POST', endpoint(model, 'streamGenerateContent?alt=sse'))
  xhr.setRequestHeader('Content-Type', 'application/json')
  xhr.setRequestHeader('x-goog-api-key', apiKey.trim())
  // RN 的 XHR 需要显式 text 才能在 onprogress 读 responseText
  xhr.responseType = 'text'
  return xhr
}

/** 配了代理端口时说代理，没配时提示的是系统层的 VPN / 代理 */
function explainSendError(detail: string, timedOut = false): string {
  // RN 把 OkHttp 的总时长超时报成 onerror，内容就是 timeout，不走 ontimeout
  if (timedOut || detail === 'timeout') {
    return hasProxyPort()
      ? 'Gemini 超时没响应（线路通了但对面慢，或者线路不稳）'
      : 'Gemini 超时没响应。这台手机直连不了的话，到 Fairy 设置 → 网络 填代理端口'
  }
  const proxyFailure = explainProxyFailure(detail)
  if (proxyFailure) return proxyFailure
  if (isConnectError(detail)) return `连不上 Gemini。确认手机的 VPN 或系统代理开着，或者到 Fairy 设置 → 网络 填代理端口：${detail}`
  return `请求 Gemini 失败：${detail}`
}

/** 按字符截断（不切断代理对），同 Rust 的 s.chars().take(max) */
function truncate(s: string, max: number): string {
  return Array.from(s).slice(0, max).join('')
}

/** 出错时的回复体：{"error": {"code", "message", "status"}}。取出 message，取不到就给原文的开头 */
function errorBodyText(status: number, raw: string): string {
  let message: string | null = null
  try {
    const parsed = JSON.parse(raw) as { error?: { message?: unknown } }
    if (typeof parsed.error?.message === 'string') message = parsed.error.message
  } catch {
    // 不是 JSON，用原文
  }
  return `Gemini 返回 ${status}：${truncate(message ?? raw, ERROR_BODY_CHARS)}`
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300
}

function count(meta: Record<string, unknown>, key: string): number {
  const v = meta[key]
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
}

function readUsage(usage: Usage, meta: Record<string, unknown> | undefined): void {
  if (!meta || typeof meta !== 'object') return
  usage.prompt = count(meta, 'promptTokenCount') + count(meta, 'toolUsePromptTokenCount')
  usage.cached = Math.min(count(meta, 'cachedContentTokenCount'), usage.prompt)
  usage.output = count(meta, 'candidatesTokenCount') + count(meta, 'thoughtsTokenCount')
}

async function activeGoogleKey(): Promise<ModelApiKeyInfo> {
  const key = await solevupGetActiveModelApiKey(PROVIDER_GOOGLE)
  if (!key) throw new Error('还没填 Google AI Studio 的 API Key（模型库 → Key 里添加）')
  return key
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 一个事件里 data: 那一行（可能有多行 data 时拼起来） */
function dataLine(event: string): string | null {
  const parts = event
    .split(/\r?\n/)
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trimStart())
  return parts.length > 0 ? parts.join('\n') : null
}

/**
 * 收尾时怎么算：有工具调用就是 tool_calls（Gemini 没有专门的结束原因，看 parts 里有没有 functionCall）；
 * 被截断是 length；正常结束是 stop；其余（安全拦截、工具调用格式坏了、缺思考签名……）按出错报。返回 null = 出错
 */
function stopReasonOf(finishReason: string, toolCalls: number, gotText: boolean): string | null {
  if (toolCalls > 0) return 'tool_calls'
  if (finishReason === 'MAX_TOKENS') return 'length'
  if (finishReason === '' || finishReason === 'STOP' || finishReason === 'FINISH_REASON_UNSPECIFIED') return 'stop'
  // 已经出了字又被中途拦下：把出来的留着，按正常结束
  return gotText ? 'stop' : null
}

/**
 * 发请求并解析 SSE。resolve = 正常结束或被取消（usage.aborted），reject = 失败（message 可直接展示）。
 * 超时按「多久没收到新数据」算：RN 的 xhr.timeout 是总时长，会把长回复从中间截断，所以用 JS 计时器。
 */
function run(
  apiKey: string,
  model: string,
  body: Record<string, unknown>,
  emit: (chunk: ApiStreamChunk) => void,
  onXhr: (xhr: XMLHttpRequest) => void,
): Promise<Usage> {
  return new Promise((resolve, reject) => {
    const xhr = openRequest(apiKey, model)
    onXhr(xhr)

    let buf = ''   // 事件以空行结束；RN 已按 UTF-8 解好，不会切断汉字
    let parsedIndex = 0
    const usage: Usage = { prompt: 0, cached: 0, output: 0 }
    let finishReason = ''
    let toolCalls = 0
    let gotText = false
    let settled = false
    let timedOut = false
    let idleTimer: ReturnType<typeof setTimeout> | null = null
    // 没带 id 的工具调用给一个本地的（发回结果时不带 id，见 LOCAL_CALL_ID）
    const localPrefix = `${LOCAL_CALL_ID}${Math.random().toString(16).slice(2, 10)}_`

    const clearIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = null
    }
    const armIdle = () => {
      clearIdle()
      idleTimer = setTimeout(() => {
        timedOut = true
        xhr.abort()
      }, TIMEOUT_MS)
    }
    const succeed = (value: Usage) => {
      if (settled) return
      settled = true
      clearIdle()
      resolve(value)
    }
    const fail = (message: string) => {
      if (settled) return
      settled = true
      clearIdle()
      reject(new Error(message))
    }

    const handleEvent = (ev: SseEvent) => {
      if (typeof ev.error?.message === 'string') {
        fail(`Gemini 流错误：${ev.error.message}`)
        return
      }
      if (typeof ev.promptFeedback?.blockReason === 'string') {
        fail(`Gemini 没有回复：这次的内容被拦下了（${ev.promptFeedback.blockReason}）`)
        return
      }
      readUsage(usage, ev.usageMetadata)
      const candidate = ev.candidates?.[0]
      if (typeof candidate?.finishReason === 'string') finishReason = candidate.finishReason
      for (const part of candidate?.content?.parts ?? []) {
        const call = part.functionCall
        if (call && typeof call === 'object') {
          const index = toolCalls
          toolCalls += 1
          emit({
            type: 'toolCallDelta', index,
            id: typeof call.id === 'string' && call.id ? call.id : `${localPrefix}${index}`,
            name: typeof call.name === 'string' ? call.name : null,
            argsDelta: JSON.stringify(call.args && typeof call.args === 'object' ? call.args : {}),
            signature: typeof part.thoughtSignature === 'string' ? part.thoughtSignature : null,
          })
        } else if (typeof part.text === 'string' && part.text) {
          if (part.thought === true) {
            emit({ type: 'reasoningDelta', delta: part.text })
          } else {
            gotText = true
            emit({ type: 'textDelta', delta: part.text })
          }
        }
      }
    }

    const consumeNewText = () => {
      const text = xhr.responseText
      if (text.length <= parsedIndex) return
      buf += text.slice(parsedIndex).replace(/\r\n/g, '\n')
      parsedIndex = text.length
      while (!settled) {
        const pos = buf.indexOf('\n\n')
        if (pos === -1) break
        const raw = buf.slice(0, pos + 2)
        buf = buf.slice(pos + 2)
        const data = dataLine(raw)
        if (data === null) continue
        let ev: SseEvent
        try {
          ev = JSON.parse(data) as SseEvent
        } catch {
          continue
        }
        handleEvent(ev)
      }
    }

    xhr.onprogress = () => {
      if (settled) return
      armIdle()
      if (xhr.status && !isSuccess(xhr.status)) return // 错误体留给 onload 统一处理
      consumeNewText()
    }

    xhr.onload = () => {
      if (settled) return
      if (!isSuccess(xhr.status)) {
        fail(errorBodyText(xhr.status, xhr.responseText ?? ''))
        return
      }
      consumeNewText()
      if (settled) return
      const stopReason = stopReasonOf(finishReason, toolCalls, gotText)
      if (stopReason === null) {
        fail(`Gemini 没有给出回复（${finishReason}）`)
        return
      }
      emit({
        type: 'done', stopReason,
        // 和 Claude 通道同一个口径：inputTokens 不含读缓存的部分
        inputTokens: usage.prompt - usage.cached, outputTokens: usage.output,
        cacheReadTokens: usage.cached, cacheCreationTokens: 0,
      })
      succeed(usage)
    }

    xhr.onerror = () => {
      const detail = xhr.responseText || '网络请求失败'
      // status 为 0 = 还没拿到响应头，等同 send() 失败；否则是读流时断了
      fail(xhr.status ? `读 Gemini 流失败：${detail}` : explainSendError(detail))
    }

    xhr.onabort = () => {
      if (timedOut) fail(explainSendError('', true))
      else succeed({ ...usage, aborted: true })
    }

    armIdle()
    xhr.send(JSON.stringify(body))
  })
}

/** 调用日志的 metadata：键名和 Claude 通道一样，SolevupDb.kt computeCost 按 cacheReadMultiplier 的倍率折 */
function usageMetadata(u: Usage): Record<string, unknown> | null {
  const meta: Record<string, unknown> = {}
  if (u.aborted) meta.aborted = true
  if (u.cached > 0) meta.cacheReadTokens = u.cached
  return Object.keys(meta).length > 0 ? meta : null
}

/** 对应 gemini_stream.rs 的 start_stream：跑完这条流，用量记进 model_call_log，失败时推一个 error */
async function startStream(
  key: ModelApiKeyInfo,
  feature: string,
  model: string,
  body: Record<string, unknown>,
  emit: (chunk: ApiStreamChunk) => void,
  onXhr: (xhr: XMLHttpRequest) => void,
  onUsageLogged: QueryOptions['onUsageLogged'],
): Promise<void> {
  const startedAt = new Date().toISOString()
  const t0 = Date.now()
  let usage: Usage | null = null
  let failure: string | null = null
  try {
    usage = await run(key.apiKey, model, body, emit, onXhr)
  } catch (e) {
    failure = errorText(e)
  }
  const durationMs = Date.now() - t0

  // 取消时一个 token 都没看到就不记：请求大概率还没到对面
  const nothingToLog = usage?.aborted === true && usage.prompt === 0 && usage.output === 0
  if (!nothingToLog) {
    const call = await logModelUsage({
      apiKeyId: key.id,
      feature,
      modelId: model,
      startedAt,
      durationMs,
      usage: { prompt_tokens: usage?.prompt ?? 0, completion_tokens: usage?.output ?? 0 },
      success: failure === null,
      errorMessage: failure,
      metadata: usage ? usageMetadata(usage) : null,
    })
    if (call) onUsageLogged?.(call)
  }

  if (failure !== null) emit({ type: 'error', status: 0, message: failure })
}

/** 发起一次 Gemini 流式请求，返回和 queryModel 同一形状的 Stream */
export function streamGemini(messages: Message[], options: QueryOptions): Stream<ApiStreamChunk> {
  let xhr: XMLHttpRequest | null = null
  let finished = false
  const stop = () => {
    finished = true
  }
  const stream = new Stream<ApiStreamChunk>(() => {
    stop()
    xhr?.abort()
  })

  const finish = (chunk: ApiStreamChunk) => {
    if (finished) return
    stream.enqueue(chunk)
    stop()
    stream.done()
  }

  void (async () => {
    try {
      if (!isSolevupDbAvailable()) throw new Error('数据库还没就绪')
      const key = await activeGoogleKey()
      if (options.signal?.aborted) {
        stop()
        stream.done()
        return
      }
      options.signal?.addEventListener('abort', () => {
        stop()
        stream.done()
        xhr?.abort()
      }, { once: true })
      await startStream(
        key,
        options.feature ?? 'fairy_chat',
        options.model,
        buildGeminiBody(messages, options),
        (p) => {
          if (p.type === 'done' || p.type === 'error') finish(p)
          else if (!finished) stream.enqueue(p)
        },
        (x) => { xhr = x },
        options.onUsageLogged,
      )
    } catch (e) {
      finish({ type: 'error', status: 0, message: errorText(e) })
    }
  })()

  return stream
}
