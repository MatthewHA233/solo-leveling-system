// ══════════════════════════════════════════════
// 重发：报错那一行的「重试」、长按主人那句的「重新发送」（对应 desktop lib/agent/chat-retry.ts）。
//   一轮没答上（接口报错、连不上代理、被停掉、工具轮数到顶）时，历史末尾是主人的话或工具结果，
//   不是 Fairy 的回复。这时重发不再加一遍主人的话，而是接着历史把这一轮重跑：
//     · 主人那句换上这一刻的实时背景再发
//     · 这一轮已经跑过的工具调用和结果留着（工具已经执行过，重跑一遍可能重复写）
//     · 报错留下的系统消息去掉（它们本来也不发给模型）
//   主人在报错后又补了几句（比如「继续」），这几句都还没答，一起算进这一轮。
//   已经答过的那句再点「重新发送」，就当主人把这句话又说了一遍，接在最后（chat-controller.ts resendMessage）。
//
// 和桌面端的差异：
//   · 读回图片走手机的 ChatImage 原生模块（桌面端是 Tauri 命令 read_chat_image），附件字段叫 uri（桌面端 url）
//   · 其余（planRetry、报错行的判断）逐字一致，改要两端一起改
// ══════════════════════════════════════════════

import { readChatImage, type PickedImage } from '../chatimage'
import { isHumanTurn, type ImageBlock, type Message, type UserMessage } from '../llm/types'

export interface RetryPlan {
  /** 这一轮主人那句之前的历史 */
  readonly head: readonly Message[]
  /** 这一轮最后一句主人的话（或发起这一轮的后台通知），去掉了当时的实时背景 */
  readonly human: UserMessage
  /** 这一轮在它后面已经跑出来的工具调用和结果 */
  readonly tail: readonly Message[]
  /** 那句话的字（不带实时背景） */
  readonly text: string
  readonly images: readonly ImageBlock[]
}

const EMPTY_CONTENT = '(empty)'

function splitContent(m: UserMessage): { text: string; images: ImageBlock[] } {
  const c = m.message.content
  if (typeof c === 'string') return { text: c === EMPTY_CONTENT ? '' : c, images: [] }
  return {
    text: c.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    images: c.filter((b): b is ImageBlock => b.type === 'image'),
  }
}

/**
 * 这一轮还没答上就给出重跑的办法，答过了给 null。
 * 判断：去掉末尾的系统消息后，最后一条是 user（主人的话或工具结果）就是没答上；是 Fairy 的话就是答过了
 * （停在半截的工具调用上也算 Fairy 的话：那些调用没执行，没有结果可以接）
 */
export function planRetry(history: readonly Message[]): RetryPlan | null {
  let end = history.length
  while (end > 0 && history[end - 1].type === 'system') end--
  if (end === 0 || history[end - 1].type !== 'user') return null
  let k = end - 1
  while (k >= 0 && !isHumanTurn(history[k])) k--
  if (k < 0) return null
  const found = history[k] as UserMessage
  const { text, images } = splitContent(found)
  return {
    head: history.slice(0, k),
    human: { ...found, turnReminder: undefined },
    tail: history.slice(k + 1, end).filter((m) => m.type !== 'system'),
    text,
    images,
  }
}

// ── 聊天里的报错行（chat-send.ts 在接口报错时加的那一行，只在界面上，不入库）──

interface ChatRow {
  readonly id: string
  readonly role: 'user' | 'agent' | 'system'
  readonly content: string
  readonly tool?: unknown
  readonly context?: unknown
  readonly summary?: string
}

export function isErrorRow(m: ChatRow): boolean {
  return m.role === 'system' && !m.tool && !m.context && !m.summary && m.content.startsWith('错误')
}

function lastAgentIndex(list: readonly ChatRow[]): number {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === 'agent') return i
  return -1
}

/** 「重试」键挂在哪一行：Fairy 最后一次回话之后的最后一个报错行；没有就是 null */
export function retryRowId(list: readonly ChatRow[]): string | null {
  const after = lastAgentIndex(list)
  for (let i = list.length - 1; i > after; i--) if (isErrorRow(list[i])) return list[i].id
  return null
}

/** 重试时收掉 Fairy 最后一次回话之后的报错行 */
export function dropTrailingErrors<T extends ChatRow>(list: readonly T[]): T[] {
  const after = lastAgentIndex(list)
  return list.filter((m, i) => i <= after || !isErrorRow(m))
}

/** 已经发过的图片读回来，好再发一次。读不到的（被清理、还没同步过来）跳过 */
export async function reloadImages(images: readonly { id: string; uri: string }[]): Promise<PickedImage[]> {
  const loaded = await Promise.all(images.map(async ({ id, uri }) => {
    const data = await readChatImage(id).catch(() => null)
    return data ? { id, uri, block: { type: 'image', mediaType: 'image/jpeg', data } as ImageBlock } : null
  }))
  return loaded.filter((x): x is PickedImage => x !== null)
}
