// ══════════════════════════════════════════════
// Gemini 流式聊天（Google AI Studio，generateContent）：把内部消息转成 Gemini 格式，请求交给 Rust 发（走网络代理）
//   Key 在 Rust 侧从模型库读，前端不接触；返回的事件形状和 queryModel 一致（textDelta / reasoningDelta / toolCallDelta / done / error）
// ══════════════════════════════════════════════

import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { Stream } from './stream'
import { normalizeMessagesForAPI } from './normalize'
import { getModelCallLog } from '../model-audit'
import type { ApiStreamChunk, QueryOptions } from './api'
import { toolResultImages } from './types'
import type { AssistantMessage, ContentBlock, Message, UserMessage } from './types'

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

/** 发起一次 Gemini 流式请求，返回和 queryModel 同一形状的 Stream */
export function streamGemini(messages: Message[], options: QueryOptions): Stream<ApiStreamChunk> {
  let unlisten: UnlistenFn | null = null
  let finished = false
  const stop = () => {
    finished = true
    unlisten?.()
    unlisten = null
  }
  const stream = new Stream<ApiStreamChunk>(stop)
  const streamId = crypto.randomUUID()

  const finish = (chunk: ApiStreamChunk) => {
    if (finished) return
    stream.enqueue(chunk)
    stop()
    stream.done()
  }

  void (async () => {
    try {
      // Rust 记完账先推 usageLogged（带日志 id），再推 done：取回这条记录交给界面（气泡上的费用），取完才收尾
      let usageReady: Promise<void> = Promise.resolve()
      unlisten = await listen<ApiStreamChunk | { type: 'usageLogged'; id: string }>(`gemini-stream-${streamId}`, (e) => {
        const p = e.payload
        if (p.type === 'usageLogged') {
          usageReady = getModelCallLog(p.id)
            .then((row) => {
              if (!row) return
              window.dispatchEvent(new CustomEvent('model-usage-logged', { detail: row }))
              options.onUsageLogged?.(row)
            })
            .catch((err) => console.warn('[Gemini] 取调用记录失败', err))
          return
        }
        if (p.type === 'done' || p.type === 'error') void usageReady.then(() => finish(p))
        else if (!finished) stream.enqueue(p)
      })
      if (options.signal?.aborted) {
        stop()
        stream.done()
        return
      }
      options.signal?.addEventListener('abort', () => { stop(); stream.done() }, { once: true })
      await invoke('gemini_stream_start', {
        streamId,
        feature: options.feature ?? 'fairy_chat',
        model: options.model,
        body: buildGeminiBody(messages, options),
      })
    } catch (e) {
      finish({ type: 'error', status: 0, message: e instanceof Error ? e.message : String(e) })
    }
  })()

  return stream
}
