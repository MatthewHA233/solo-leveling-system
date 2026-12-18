// ══════════════════════════════════════════════
// queryLoop — 对话主循环
// 精简移植自 Claude Code query.ts
//
// 原版：1729行，含 tools/compact/stop_hooks/taskBudget/permission
// 我们的版本：核心 ReAct 循环 + transition 无限循环防护
//
// 关键移植点（来自原版 queryLoop）：
// 1. State 类型含 transition 字段（不是输出，是为什么继续循环的原因）
// 2. taskBudget 是 loop-local 变量不在 State 上（避免状态空间爆炸）
//    → 我们简化版无 taskBudget，但保留此设计理念（maxIterations 同理）
// 3. 每个 continue 前更新 transition，下一轮检查是否重复
// ══════════════════════════════════════════════

import { randomUUID } from './uuid'
import { queryModel } from './api'
import { noteCacheRead } from './cache-watch'
import { capToolResult } from './context-window'
import { withRetry } from './retry'
import {
  createUserMessage,
  createSystemMessage,
  getMessageText,
} from './types'
import type {
  Message,
  UserMessage,
  AssistantMessage,
  ContentBlock,
  ImageBlock,
  StopReason,
  ToolOutput,
} from './types'
import type { QueryOptions } from './api'

// ── 工具调用接口（与 OpenAI 格式对齐） ──

export interface ToolCall {
  id: string
  name: string
  arguments: string   // JSON string
  /** Gemini 的思考签名（见 gemini-stream.ts），别的模型没有 */
  signature?: string
}

export interface ToolResult {
  toolCallId: string
  name: string
  result: string
}

// ── 事件（供 UI 消费） ──

export type QueryEvent =
  | { type: 'textDelta'; delta: string; messageId: string }
  | { type: 'reasoningDelta'; delta: string; messageId: string }   // 思考模型推理流（只进 UI，不进对话历史）
  | { type: 'toolCallStarted'; call: ToolCall }
  | { type: 'toolCallDone'; call: ToolCall; result: string }
  | { type: 'turnComplete'; stopReason: StopReason }
  | { type: 'error'; message: string }

// ── 查询参数 ──

export interface QueryParams {
  messages: Message[]
  systemPrompt?: string
  apiOptions: QueryOptions
  maxIterations?: number    // 默认 8（对应 agent-loop.ts 的 maxIterations）
  onEvent?: (event: QueryEvent) => void
  /** 返回文字，或文字加几张图（图跟着工具结果给模型看，见 types.ts toolResultImages） */
  executeTool?: (call: ToolCall) => Promise<ToolOutput>
  /**
   * 每批工具跑完、下一次请求模型之前调一次：把排队的消息（主人中途说的话、后台任务通知）接进这一轮。
   * 只在工具结果之后接，不会拆开 tool_use 和它的结果（Claude Code query.ts 的 mid-turn drain）
   */
  drainQueued?: () => Message[]
  /**
   * 这一轮的实时背景（UserMessage.turnReminder 的正文）。背景消息在下一条 user 消息出现后就不再生效，
   * 工具结果也算 user 消息，所以每批工具结果后面要再附一份，模型才一直看得到
   */
  turnReminder?: string
}

// ── queryLoop 内部 State ──
//
// 注意：transition 字段是防无限循环机制，不是输出字段
// 类比 Claude Code query.ts:
//   "Why the previous iteration continued. Undefined on first iteration."
//   "Lets tests assert recovery paths fired without inspecting message contents."

type TransitionReason = 'initial' | 'next_turn' | 'completed'

type Continue = { reason: TransitionReason }

type State = {
  readonly messages: Message[]
  readonly transition: Continue | undefined
  readonly turnCount: number
}

// ── 调一次模型 ──

/** 主聊天失败时最多再试几次（不含首次），和 runSimpleQuery 原来的取值相同 */
const MAX_API_RETRIES = 3

interface ModelReply {
  text: string
  pendingCalls: Map<number, { id: string; name: string; args: string; signature?: string }>
  stopReason: StopReason
  /** 接口返回的真实用量：压缩按它算历史体量（见 context-window.ts） */
  inputTokens: number
  outputTokens: number
  /** 提示缓存读到、写入的部分；inputTokens 只是断点之后没进缓存的那一截 */
  cacheReadTokens: number
  cacheCreationTokens: number
}

/** 把一次流消费完。流里报错就抛出，由 withRetry 决定要不要重来；主人打断时流只是提前结束，不算错误 */
async function consumeModelStream(
  messages: Message[],
  options: QueryOptions,
  messageId: string,
  onEvent: QueryParams['onEvent'],
  onOutput: () => void,
): Promise<ModelReply> {
  let text = ''
  const pendingCalls = new Map<number, { id: string; name: string; args: string; signature?: string }>()
  let stopReason: StopReason = 'end_turn'
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheCreationTokens = 0
  let failure: string | null = null

  // Stream 消费（对应 Claude Code 中的 for await (const part of streamResponse)）
  for await (const chunk of queryModel(messages, options)) {
    switch (chunk.type) {
      case 'textDelta':
        text += chunk.delta
        onOutput()
        onEvent?.({ type: 'textDelta', delta: chunk.delta, messageId })
        break

      case 'reasoningDelta':
        // 推理流只供 UI 展示；不计入 text（思考不属于对话历史/TTS）
        onOutput()
        onEvent?.({ type: 'reasoningDelta', delta: chunk.delta, messageId })
        break

      case 'toolCallDelta': {
        const existing = pendingCalls.get(chunk.index)
        if (!existing) {
          pendingCalls.set(chunk.index, {
            id: chunk.id ?? `call_${randomUUID().slice(0, 8)}`,
            name: chunk.name ?? '',
            args: '',
          })
        }
        const entry = pendingCalls.get(chunk.index)!
        if (chunk.id) entry.id = chunk.id
        if (chunk.name) entry.name = chunk.name
        if (chunk.argsDelta) entry.args += chunk.argsDelta
        if (chunk.signature) entry.signature = chunk.signature
        break
      }

      case 'done':
        stopReason = (chunk.stopReason as StopReason) ?? 'end_turn'
        inputTokens = chunk.inputTokens ?? 0
        outputTokens = chunk.outputTokens ?? 0
        cacheReadTokens = chunk.cacheReadTokens ?? 0
        cacheCreationTokens = chunk.cacheCreationTokens ?? 0
        break

      case 'error':
        failure = chunk.message
        break
    }
  }

  if (failure !== null) throw new Error(failure)
  return { text, pendingCalls, stopReason, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens }
}

// ── 主函数 ──

/**
 * 运行对话主循环，返回更新后的消息列表。
 *
 * Loop 结构（对应 Claude Code queryLoop while(true)）：
 *   1. API 调用 → stream 消费（文本 + 工具调用）
 *   2. 保存 AssistantMessage
 *   3. 无工具调用 → 退出
 *   4. 执行工具 → 保存 tool result 消息
 *   5. 更新 state（transition = 'next_turn'） → continue
 *
 * 无限循环防护：
 *   - maxIterations 硬限制（原版 maxTurns 参数）
 *   - transition 检查（原版 collapse_drain_retry 检测）
 *     → 连续2次同一 reason 且不是 next_turn，中止
 */
export async function runQueryLoop(params: QueryParams): Promise<Message[]> {
  const {
    systemPrompt,
    apiOptions,
    maxIterations = 8,
    onEvent,
    executeTool,
    drainQueued,
    turnReminder,
  } = params

  // Loop-local（不在 State 上，和 taskBudget 的设计理念相同：
  // 如果放在 State 上每个不同值都是不同状态，状态空间爆炸）
  const assistantMsgId = randomUUID()

  let state: State = {
    messages: [...params.messages],
    transition: undefined,
    turnCount: 0,
  }

  while (true) {
    const { messages, transition, turnCount } = state

    // ── 硬上限（原版 maxTurns 检查） ──
    if (turnCount >= maxIterations) {
      onEvent?.({
        type: 'error',
        message: `已达到最大迭代次数（${maxIterations}）`,
      })
      break
    }

    // ── transition 无限循环防护 ──
    // 对应 Claude Code 中 transition?.reason !== 'collapse_drain_retry' 的检测
    // 我们的简化：连续2次同一 non-initial reason 且不是正常 next_turn → 中止
    if (
      transition?.reason !== undefined &&
      transition.reason !== 'next_turn' &&
      transition.reason !== 'initial'
    ) {
      onEvent?.({ type: 'error', message: `检测到异常循环：${transition.reason}` })
      break
    }

    // ── API 调用 ──
    const currentMsgId = turnCount === 0 ? assistantMsgId : randomUUID()
    let reply: ModelReply = {
      text: '', pendingCalls: new Map(), stopReason: 'end_turn',
      inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    }
    // 主人已经看到字就不能重来：屏幕和历史里都会重复一遍。工具调用参数还没执行，丢掉重来没有影响
    let showedOutput = false

    try {
      reply = await withRetry(
        () => consumeModelStream(
          messages,
          { ...apiOptions, systemPrompt, _iteration: turnCount },
          currentMsgId,
          onEvent,
          () => { showedOutput = true },
        ),
        MAX_API_RETRIES,
        apiOptions.signal,
        () => !showedOutput,
      )
    } catch (err) {
      // 打断落在退避等待里：和流提前结束一样收尾，不算错误
      if (!apiOptions.signal?.aborted) {
        const apiError = err instanceof Error ? err.message : String(err)
        onEvent?.({ type: 'error', message: apiError })
        return [...messages, createSystemMessage(apiError, 'error')]
      }
    }

    const { text: accText, pendingCalls, stopReason, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens } = reply
    // 用了提示缓存的请求：读到的量比上一次掉了一截就在控制台留一行（cache-watch.ts）
    if (cacheReadTokens + cacheCreationTokens > 0) noteCacheRead(cacheReadTokens)

    // ── 构建 AssistantMessage ──
    // 主人打断时流只是提前结束、不报错：已收到的工具调用（可能只有半截参数）不能再执行，也不进历史
    const toolCalls: ToolCall[] = apiOptions.signal?.aborted ? [] : [...pendingCalls.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, v]) => ({
        id: v.id || `call_${randomUUID().slice(0, 8)}`,
        name: v.name,
        arguments: v.args,
        signature: v.signature,
      }))

    // 构建 content blocks：文本 + tool_use（OpenAI 要求 assistant 消息含 tool_use blocks）
    const contentBlocks: ContentBlock[] = []
    if (accText) contentBlocks.push({ type: 'text', text: accText })
    for (const call of toolCalls) {
      let input: Record<string, unknown> = {}
      try { input = JSON.parse(call.arguments || '{}') } catch { /* ignore */ }
      contentBlocks.push({ type: 'tool_use', id: call.id, name: call.name, input, ...(call.signature ? { signature: call.signature } : {}) })
    }

    const assistantMsg: AssistantMessage = {
      type: 'assistant',
      uuid: currentMsgId,
      timestamp: new Date().toISOString(),
      message: {
        role: 'assistant',
        content: contentBlocks.length > 0 ? contentBlocks : [{ type: 'text', text: '' }],
        stop_reason: stopReason as StopReason,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          ...(cacheReadTokens > 0 && { cache_read_input_tokens: cacheReadTokens }),
          ...(cacheCreationTokens > 0 && { cache_creation_input_tokens: cacheCreationTokens }),
        },
        model: apiOptions.model,
      },
    }

    const newMessages: Message[] = [...messages, assistantMsg]

    // ── 无工具调用 → 本次对话完成 ──
    if (toolCalls.length === 0 || stopReason === 'stop_sequence') {
      onEvent?.({ type: 'turnComplete', stopReason })
      return newMessages
    }

    // ── 无工具执行器 → 也退出（不能继续循环） ──
    if (!executeTool) {
      onEvent?.({ type: 'turnComplete', stopReason })
      return newMessages
    }

    // ── 执行工具调用（对应 Claude Code toolOrchestration） ──
    const toolResultMessages: UserMessage[] = []

    for (const call of toolCalls) {
      let result: string
      let images: readonly ImageBlock[] = []
      if (apiOptions.signal?.aborted) {
        // 执行到一半被打断：剩下的不再执行，但每个 tool_use 都要有结果，否则下一轮接口报错
        result = '已被主人打断，未执行'
      } else {
        onEvent?.({ type: 'toolCallStarted', call })
        try {
          const out = await executeTool(call)
          if (typeof out === 'string') {
            result = out
          } else {
            result = out.text
            images = out.images
          }
        } catch (err) {
          result = `工具执行错误: ${err instanceof Error ? err.message : String(err)}`
        }
        onEvent?.({ type: 'toolCallDone', call, result })
      }

      // tool result 作为 user message（OpenAI 格式：role='tool', tool_call_id=call.id）
      // 单条结果太大只留头尾，免得一次查询就把上下文顶满
      result = capToolResult(result)
      const toolResultMsg: UserMessage = {
        type: 'user',
        uuid: randomUUID(),
        timestamp: new Date().toISOString(),
        message: {
          role: 'user',
          // 带图的结果：图放在 content 里，toolUseResult 仍是文字
          content: images.length > 0 ? [...images, { type: 'text', text: result }] : result,
        },
        toolUseResult: result,
        sourceToolCallId: call.id,
      }

      toolResultMessages.push(toolResultMsg)
    }

    if (apiOptions.signal?.aborted) return [...newMessages, ...toolResultMessages]

    const queued = drainQueued?.() ?? []

    // 实时背景附在这一批的最后一条上（工具结果和排队的话会合成一条 user 消息，背景消息接在它后面）
    const appended: Message[] = [...toolResultMessages, ...queued]
    const lastAppended = appended[appended.length - 1]
    const batch = turnReminder && lastAppended?.type === 'user'
      ? [...appended.slice(0, -1), { ...lastAppended, turnReminder }]
      : appended

    // ── 更新 State → 下一轮（对应 Claude Code L1715-1727 的 state = next; continue） ──
    state = {
      messages: [...newMessages, ...batch],
      transition: { reason: 'next_turn' },
      turnCount: turnCount + 1,
    }
    // 继续循环（while(true) 的 continue 是隐式的，直接进入下一轮）
  }

  return state.messages
}

// ── 便捷函数（供 App.tsx 直接调用，替换 runAgentLoop） ──

export interface SimpleQueryResult {
  messages: Message[]
  finalText: string
}

/**
 * 单次对话（无工具调用），返回最终文本。
 * 适合大多数聊天场景。
 */
export async function runSimpleQuery(
  userInput: string,
  conversationHistory: Message[],
  options: QueryOptions & { systemPrompt?: string },
  onTextDelta?: (delta: string, messageId: string) => void,
): Promise<SimpleQueryResult> {
  const userMsg = createUserMessage(userInput)
  const messages: Message[] = [...conversationHistory, userMsg]

  const result = await runQueryLoop({
    messages,
    systemPrompt: options.systemPrompt,
    apiOptions: options,
    maxIterations: 1,  // 简单聊天不需要工具循环
    onEvent: (event) => {
      if (event.type === 'textDelta' && onTextDelta) {
        onTextDelta(event.delta, event.messageId)
      }
    },
  })

  const lastAssistant = result.filter(
    (m): m is AssistantMessage => m.type === 'assistant',
  ).at(-1)

  const finalText = lastAssistant ? getMessageText(lastAssistant) : ''

  return { messages: result, finalText }
}
