// ══════════════════════════════════════════════
// LLM Message Types
// 精简移植自 Claude Code types/message.ts
// 去掉：tools、thinking blocks、MCP、permission、compact
// 保留：核心结构 + 关键判别字段
// ══════════════════════════════════════════════

import { randomUUID } from './uuid'

// ── Content Blocks ──

export interface TextBlock {
  readonly type: 'text'
  readonly text: string
}

/** 用户发的图片。data 是 base64，不带 data: 前缀；发给哪家由 api.ts / anthropic-stream.ts 转格式 */
export interface ImageBlock {
  readonly type: 'image'
  readonly mediaType: string
  readonly data: string
}

export interface ToolUseBlock {
  readonly type: 'tool_use'
  readonly id: string
  readonly name: string
  readonly input: Record<string, unknown>
  /** Gemini 调工具时带的思考签名，下一次请求要原样带回去（见 gemini-stream.ts）。别的模型没有 */
  readonly signature?: string
}

export interface ToolResultBlock {
  readonly type: 'tool_result'
  readonly tool_use_id: string
  readonly content: string
}

export type ContentBlock = TextBlock | ImageBlock | ToolUseBlock | ToolResultBlock

/** 工具执行的返回：一段文字，或文字加几张图（图只给模型看，聊天里那一行只显示文字） */
export type ToolOutput = string | { readonly text: string; readonly images: readonly ImageBlock[] }

// ── ToolDefinition (OpenAI function calling wire format) ──

export interface ToolDefinition {
  readonly type: 'function'
  readonly function: {
    readonly name: string
    readonly description: string
    readonly parameters: Record<string, unknown>
  }
}

// ── Usage ──

export interface TokenUsage {
  readonly input_tokens: number
  readonly output_tokens: number
  readonly cache_read_input_tokens?: number
  readonly cache_creation_input_tokens?: number
}

// ── UserMessage ──
//
// 注意：type='user' 不等于"人类说的话"，需要三重判别：
//   isHumanTurn = type==='user' && !isMeta && toolUseResult===undefined
//
// - isMeta=true       → 系统注入（context 更新、reminder），不作为人类输入
// - toolUseResult     → 工具结果消息（OpenAI 格式里叫 role:'tool'，这里统一 type:'user'）
// - isVirtual=true    → 仅 UI 展示，不进入 API
// - origin=undefined  → 键盘输入；'voice' → 语音转写

export type MessageOrigin = 'voice' | 'programmatic'

export interface UserMessage {
  readonly type: 'user'
  readonly uuid: string
  readonly timestamp: string
  readonly message: {
    readonly role: 'user'
    readonly content: string | ContentBlock[]
  }
  readonly isMeta?: true
  readonly isVirtual?: true
  readonly isCompactSummary?: true
  readonly toolUseResult?: string          // 工具执行结果（tool_result 内容）
  readonly sourceToolCallId?: string       // 对应的 tool call ID（用于 OpenAI tool_call_id）
  /**
   * 这条消息发出时附带的实时背景（只在当轮有效）。只有 Claude 的新模型用：发成紧跟在这条消息后面的
   * system 消息（clear_at），留在历史里不删，前缀才能一直不变（见 anthropic-stream.ts）。
   * 别的模型不用这个字段，背景直接拼在当轮那句话前面（context-window.ts withSystemReminder）
   */
  readonly turnReminder?: string
  readonly origin?: MessageOrigin
}

// ── AssistantMessage ──
//
// 外层是我们自己的元数据（uuid/timestamp/错误信息）
// 内层 message 是 API response 的原始结构（保持接近 Anthropic SDK）

export type StopReason = 'end_turn' | 'stop_sequence' | 'max_tokens' | 'tool_use'

export interface AssistantMessage {
  readonly type: 'assistant'
  readonly uuid: string
  readonly timestamp: string
  readonly message: {
    readonly role: 'assistant'
    readonly content: ContentBlock[]
    readonly stop_reason: StopReason | null
    readonly usage: TokenUsage
    readonly model: string
  }
  readonly requestId?: string
  readonly isApiErrorMessage?: boolean
  readonly apiError?: {
    readonly status: number
    readonly message: string
  }
  readonly isVirtual?: true
}

// ── SystemMessage（UI 专用，不进入 API） ──

export type SystemMessageLevel = 'info' | 'error' | 'warning'

export interface SystemMessage {
  readonly type: 'system'
  readonly uuid: string
  readonly timestamp: string
  readonly content: string
  readonly level: SystemMessageLevel
}

// ── Message union ──

export type Message = UserMessage | AssistantMessage | SystemMessage

// ── Predicates ──

/**
 * 真实的人类输入。
 * 注意：不能只判断 type==='user'！
 * 历史上4个PR都因为只判断 type 而引入了 bug（工具结果/meta 注入被误当人类消息）。
 */
export function isHumanTurn(m: Message): m is UserMessage {
  return m.type === 'user' && !m.isMeta && m.toolUseResult === undefined
}

export function isToolResult(m: Message): m is UserMessage {
  return m.type === 'user' && m.toolUseResult !== undefined
}

/**
 * 工具结果里带的图片（「看视频画面」这类工具截给模型看的）。图放在 message.content 里，toolUseResult 仍是那段文字。
 * 发给哪家时各自放进工具结果里（anthropic-stream.ts、gemini-stream.ts）；OpenAI 格式的工具结果放不了图，
 * api.ts 在这一批工具结果后面另起一条 user 消息带上
 */
export function toolResultImages(m: UserMessage): ImageBlock[] {
  if (m.toolUseResult === undefined || typeof m.message.content === 'string') return []
  return m.message.content.filter((b): b is ImageBlock => b.type === 'image')
}

export function isAssistantMessage(m: Message): m is AssistantMessage {
  return m.type === 'assistant'
}

// ── Helpers ──

/** 带图片的用户消息内容：图片放在文字前面；只有图片时不留空文字 */
export function userContentWithImages(text: string, images: readonly ImageBlock[]): string | ContentBlock[] {
  if (images.length === 0) return text
  return text.trim() ? [...images, { type: 'text', text }] : [...images]
}

export function createUserMessage(
  content: string,
  opts: {
    uuid?: string
    origin?: MessageOrigin
    isMeta?: true
    isVirtual?: true
    images?: readonly ImageBlock[]
    /** 从库里恢复、或要和落库那一行对齐时传入（压缩的分界按时间找行） */
    timestamp?: string
  } = {},
): UserMessage {
  return {
    type: 'user',
    uuid: opts.uuid ?? randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    message: {
      role: 'user',
      content: opts.images?.length ? userContentWithImages(content, opts.images) : content || '(empty)',
    },
    isMeta: opts.isMeta,
    isVirtual: opts.isVirtual,
    origin: opts.origin,
  }
}

export function createAssistantMessage(
  content: string,
  opts: {
    uuid?: string
    model?: string
    usage?: TokenUsage
    stop_reason?: StopReason
    requestId?: string
    timestamp?: string
  } = {},
): AssistantMessage {
  return {
    type: 'assistant',
    uuid: opts.uuid ?? randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: content }],
      stop_reason: opts.stop_reason ?? 'end_turn',
      usage: opts.usage ?? { input_tokens: 0, output_tokens: 0 },
      model: opts.model ?? '',
    },
    requestId: opts.requestId,
  }
}

/** 带工具调用的回复（从库里恢复工具记录时用；正常对话由 query-loop 生成） */
export function createToolUseMessage(
  text: string,
  calls: readonly { id: string; name: string; input: Record<string, unknown> }[],
  opts: { timestamp?: string } = {},
): AssistantMessage {
  const content: ContentBlock[] = []
  if (text) content.push({ type: 'text', text })
  for (const c of calls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input })
  return {
    type: 'assistant',
    uuid: randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    message: {
      role: 'assistant',
      content,
      stop_reason: 'tool_use',
      usage: { input_tokens: 0, output_tokens: 0 },
      model: '',
    },
  }
}

/** 工具结果（OpenAI 格式里是 role:'tool'，这里统一是 type:'user'） */
export function createToolResultMessage(
  toolCallId: string,
  result: string,
  opts: { timestamp?: string } = {},
): UserMessage {
  return {
    type: 'user',
    uuid: randomUUID(),
    timestamp: opts.timestamp ?? new Date().toISOString(),
    message: { role: 'user', content: result },
    toolUseResult: result,
    sourceToolCallId: toolCallId,
  }
}

export function createSystemMessage(
  content: string,
  level: SystemMessageLevel = 'info',
): SystemMessage {
  return {
    type: 'system',
    uuid: randomUUID(),
    timestamp: new Date().toISOString(),
    content,
    level,
  }
}

/**
 * 从 Message 中提取文本（用于 UI 显示）
 */
export function getMessageText(m: AssistantMessage): string {
  return m.message.content
    .filter((b): b is TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('')
}
