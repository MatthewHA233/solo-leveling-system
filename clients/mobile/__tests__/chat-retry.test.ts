// 重试没答上的那一轮（src/lib/agent/chat-retry.ts，和桌面端同一份规则）

jest.mock('../src/lib/chatimage', () => ({ readChatImage: jest.fn(async (id: string) => (id === 'ok' ? 'BASE64' : null)) }))

import { createUserMessage, type AssistantMessage, type Message, type UserMessage } from '../src/lib/llm/types'
import { dropTrailingErrors, planRetry, reloadImages, retryRowId } from '../src/lib/agent/chat-retry'

function reply(text: string): AssistantMessage {
  return {
    type: 'assistant', uuid: `a-${text}`, timestamp: '2026-01-01T00:00:00Z',
    message: {
      role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn',
      usage: { input_tokens: 0, output_tokens: 0 }, model: 'm',
    },
  } as AssistantMessage
}

function toolResult(): UserMessage {
  return { ...createUserMessage('结果'), toolUseResult: '结果' } as UserMessage
}

describe('planRetry', () => {
  test('答过了就不重跑', () => {
    const history: Message[] = [createUserMessage('你好'), reply('在的')]
    expect(planRetry(history)).toBeNull()
  })

  test('主人那句没答上：去掉当时的实时背景，前后分开', () => {
    const first = createUserMessage('早')
    const asked = { ...createUserMessage('今天干嘛'), turnReminder: '旧背景' } as UserMessage
    const history: Message[] = [first, reply('早上好'), asked]
    const plan = planRetry(history)!
    expect(plan.text).toBe('今天干嘛')
    expect(plan.human.turnReminder).toBeUndefined()
    expect(plan.head).toEqual([first, history[1]])
    expect(plan.tail).toEqual([])
  })

  test('工具已经跑过：工具结果留在尾巴上，报错留下的系统消息去掉', () => {
    const asked = createUserMessage('记一下')
    const calling = reply('我先查一下')
    const result = toolResult()
    const sys = { type: 'system', uuid: 's', timestamp: 't', level: 'error', content: '错误' } as unknown as Message
    const plan = planRetry([asked, calling, result, sys])!
    expect(plan.human.message.content).toBe('记一下')
    expect(plan.tail).toEqual([calling, result])
  })

  test('主人报错后又补了一句：从最后一句主人的话算', () => {
    const plan = planRetry([createUserMessage('第一句'), createUserMessage('继续')])!
    expect(plan.text).toBe('继续')
    expect(plan.head).toHaveLength(1)
  })
})

describe('报错行', () => {
  const rows = [
    { id: '1', role: 'user' as const, content: '你好' },
    { id: '2', role: 'agent' as const, content: '在' },
    { id: '3', role: 'user' as const, content: '再说' },
    { id: '4', role: 'system' as const, content: '错误：连不上' },
    { id: '5', role: 'system' as const, content: '错误: 又连不上' },
    { id: '6', role: 'system' as const, content: '工具', tool: {} },
  ]

  test('重试挂在 Fairy 最后一次回话之后的最后一个报错行', () => {
    expect(retryRowId(rows)).toBe('5')
    expect(retryRowId(rows.slice(0, 3))).toBeNull()
  })

  test('重试时只收掉回话之后的报错行', () => {
    const early = [{ id: '0', role: 'system' as const, content: '错误：更早的' }, ...rows]
    expect(dropTrailingErrors(early).map((r) => r.id)).toEqual(['0', '1', '2', '3', '6'])
  })
})

test('读回图片：读不到的跳过', async () => {
  const loaded = await reloadImages([{ id: 'ok', uri: 'file://ok.jpg' }, { id: 'gone', uri: 'file://gone.jpg' }])
  expect(loaded).toEqual([{ id: 'ok', uri: 'file://ok.jpg', block: { type: 'image', mediaType: 'image/jpeg', data: 'BASE64' } }])
})
