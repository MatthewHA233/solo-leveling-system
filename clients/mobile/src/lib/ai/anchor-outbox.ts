// ══════════════════════════════════════════════
// 想法卡待发送队列 — 提炼结果写到桌面端，连不上时暂存、下次补发，不丢
//
// 桌面端 App.tsx 的沉淀是「建想法卡 → 想法卡自身挂锚点句」连续直写本地 API，后端把新卡记进笔记的想法卡片
// （贴着视频时带上触发它的那段原文 quote，卡片关联到那个视频的语境页；9ffeb1e 起不再往旧视频卡上建高亮绑定）。
// 手机端隔着局域网，任何一步都可能断，所以先把这几步落成一条持久化任务再发：
//   · 存在 SharedPreferences（设备本地，不走同步）；任务量小，不值得为它建表
//   · 每写成一步就落盘进度，重试时不会重复建卡
//   · 请求发出后才断的（响应丢了，桌面端可能已写入）标记 uncertain，重试前先查重
//   · 建卡不带 created_at：桌面端把带 created_at 的当成老的迁移脚本，记进旧表、不进笔记。
//     代价是暂存后补发的卡，时间是电脑收到的那一刻
//   · 更早版本排进队列的任务可能带着往视频卡上建高亮的绑定（derived），照旧发出去
// ══════════════════════════════════════════════

import { AppState, DeviceEventEmitter } from 'react-native'
import { solevupGetPref, solevupSetPref } from '../solevupdb'
import { subscribeSyncStatus } from '../syncserver'
import {
  addBinding,
  addContextCard,
  fetchCardBindings,
  fetchContextFeed,
  isDesktopUnreachable,
  type AnchorCategory,
} from '../desktop-api'
import type { DistilledThought } from './thought-distill'
import type { ContextAnchorResult } from './anchor-to-context'
import { locateSegment } from './segment-locate'

const PREF_KEY = 'distill.outbox.v1'

/** 对应 desktop 的 solevup:context-updated：想法卡写进桌面端后发出，语境相关界面据此重拉 */
export const CONTEXT_UPDATED_EVENT = 'solevup:context-updated'

interface BindingDraft {
  /** null = 绑到本任务的想法卡自身；否则是语境卡 id */
  cardId: string | null
  startPos: number
  endPos: number
  selectedText: string
  userSpeech: string
  anchors: Array<{ keyword: string; category: AnchorCategory }>
  /** true = 语境卡上的同源绑定，source_card_id 指向本任务的想法卡（删想法卡时级联） */
  derived: boolean
}

interface OutboxJob {
  /** 说话时刻，传给桌面端作为想法卡 created_at，同时是查重依据 */
  createdAt: string
  cardText: string
  sourceLabel: string | null
  sourceCardId: string | null
  /** 触发这个想法的那段原文（贴着视频时），放成卡片最上面的引用；更早版本的任务没有这个字段 */
  quote?: string | null
  /** 桌面端返回的想法卡 id；有值说明建卡这步已完成 */
  thoughtId: string | null
  /** 还没写成的绑定，按桌面端的先后顺序，写成一条移除一条 */
  bindings: BindingDraft[]
  lastError: string | null
  uncertain: boolean
}

export interface OutboxSubmitResult {
  /** true = 已写进桌面端；false = 桌面端连不上或拒绝，留在队列里等补发 */
  delivered: boolean
}

export interface OutboxFlushResult {
  sent: number
  remaining: number
}

// ── 持久化 ──

let jobs: OutboxJob[] | null = null
let loading: Promise<OutboxJob[]> | null = null
let writeChain: Promise<unknown> = Promise.resolve()

function loadJobs(): Promise<OutboxJob[]> {
  if (jobs) return Promise.resolve(jobs)
  if (!loading) {
    loading = solevupGetPref(PREF_KEY, '[]')
      .then((raw) => {
        let parsed: OutboxJob[] = []
        try {
          const value = JSON.parse(raw) as unknown
          if (Array.isArray(value)) parsed = value as OutboxJob[]
        } catch (e) {
          console.warn('[Outbox] 队列数据损坏，已清空', e)
        }
        jobs = parsed
        return parsed
      })
      .finally(() => {
        loading = null
      })
  }
  return loading
}

/** 按调用顺序串行写，快照在调用时取，保证后写的一定是更新的状态 */
function saveJobs(): Promise<void> {
  const snapshot = JSON.stringify(jobs ?? [])
  const write = writeChain
    .then(() => solevupSetPref(PREF_KEY, snapshot))
    .then((ok) => {
      if (!ok) console.warn('[Outbox] 本机存储不可用，队列只在内存里，重启会丢')
    })
    .catch((e) => console.warn('[Outbox] 队列写入失败', e))
  writeChain = write
  return write
}

// ── 投递 ──

/** 建卡请求发出去才断的：电脑上可能已经有这张了。卡上的时间是电脑收到的那一刻，只能按正文认（语境流最近的在前） */
async function findDeliveredCard(job: OutboxJob): Promise<string | null> {
  const feed = await fetchContextFeed()
  const hit = feed.find((c) => c.kind === 'thought' && c.text === job.cardText)
  return hit?.id ?? null
}

async function hasBinding(cardId: string, draft: BindingDraft): Promise<boolean> {
  const existing = await fetchCardBindings(cardId)
  return existing.some((b) =>
    b.start_pos === draft.startPos
    && b.end_pos === draft.endPos
    && b.selected_text === draft.selectedText
    && b.user_speech === draft.userSpeech)
}

async function deliver(job: OutboxJob): Promise<void> {
  if (!job.thoughtId) {
    const existing = job.uncertain ? await findDeliveredCard(job) : null
    job.thoughtId = existing ?? await addContextCard(
      job.cardText,
      job.sourceLabel ?? undefined,
      undefined,
      job.sourceCardId ?? undefined,
      job.quote ?? undefined,
    )
    job.uncertain = false
    await saveJobs()
  }
  const thoughtId = job.thoughtId

  while (job.bindings.length > 0) {
    const draft = job.bindings[0]
    const cardId = draft.cardId ?? thoughtId
    const alreadyThere = job.uncertain && await hasBinding(cardId, draft)
    if (!alreadyThere) {
      await addBinding({
        card_id: cardId,
        start_pos: draft.startPos,
        end_pos: draft.endPos,
        selected_text: draft.selectedText,
        user_speech: draft.userSpeech,
        anchors: draft.anchors,
        ...(draft.derived && { source_card_id: thoughtId }),
      })
    }
    job.uncertain = false
    job.bindings.shift()
    await saveJobs()
  }
}

async function runFlush(): Promise<OutboxFlushResult> {
  const queue = await loadJobs()
  let sent = 0
  for (const job of [...queue]) {
    try {
      await deliver(job)
      queue.splice(queue.indexOf(job), 1)
      await saveJobs()
      sent += 1
    } catch (e) {
      job.lastError = e instanceof Error ? e.message : String(e)
      if (isDesktopUnreachable(e)) {
        // 连不上就停，后面的也不用试
        if (e.requestSent) job.uncertain = true
        await saveJobs()
        break
      }
      // 桌面端明确拒绝的只留下这一条，不挡后面的任务
      console.warn('[Outbox] 桌面端拒绝写入，留在队列里', job.lastError)
      await saveJobs()
    }
  }
  if (sent > 0) DeviceEventEmitter.emit(CONTEXT_UPDATED_EVENT)
  return { sent, remaining: queue.length }
}

let flushing: Promise<OutboxFlushResult> | null = null
let rerun = false

/** 补发队列。同一时刻只跑一轮，期间新来的请求合并成再跑一轮。不抛错，结果看返回值。 */
export function flushThoughtOutbox(): Promise<OutboxFlushResult> {
  if (flushing) {
    rerun = true
    return flushing
  }
  flushing = (async () => {
    let sent = 0
    let remaining = 0
    try {
      do {
        rerun = false
        const r = await runFlush()
        sent += r.sent
        remaining = r.remaining
      } while (rerun)
    } catch (e) {
      console.warn('[Outbox] 补发失败', e)
      remaining = jobs?.length ?? 0
    } finally {
      flushing = null
    }
    return { sent, remaining }
  })()
  return flushing
}

/**
 * 启动补发：立刻试一轮，之后每次同步成功（说明桌面端在线）和回到前台时再试。
 * App 启动时调一次，返回值用于解除监听。
 */
export function startThoughtOutbox(): () => void {
  void flushThoughtOutbox()
  const unsubscribeSync = subscribeSyncStatus((event) => {
    if (!event.syncing && event.ok) void flushThoughtOutbox()
  })
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') void flushThoughtOutbox()
  })
  return () => {
    unsubscribeSync()
    appState.remove()
  }
}

export async function getThoughtOutboxStatus(): Promise<{ pending: number; lastError: string | null }> {
  const queue = await loadJobs()
  const failed = queue.find((j) => j.lastError)
  return { pending: queue.length, lastError: failed?.lastError ?? null }
}

// ── 提交（对应 desktop App.tsx handleSend 的两条沉淀分支）──

async function enqueueAndFlush(
  cardText: string,
  sourceLabel: string | null,
  sourceCardId: string | null,
  quote: string | null,
  bindings: BindingDraft[],
): Promise<boolean> {
  const queue = await loadJobs()
  const job: OutboxJob = {
    createdAt: new Date().toISOString(),
    cardText,
    sourceLabel,
    sourceCardId,
    quote,
    thoughtId: null,
    bindings,
    lastError: null,
    uncertain: false,
  }
  queue.push(job)
  await saveJobs()
  await flushThoughtOutbox()
  return !queue.includes(job)
}

/** 日常聊天 → 独立想法卡 + 整卡绑定 */
export async function submitDistilledThought(speech: string, distilled: DistilledThought): Promise<OutboxSubmitResult> {
  const delivered = await enqueueAndFlush(distilled.cardText, null, null, null, [{
    cardId: null,
    startPos: 0,
    endPos: distilled.cardText.length,
    selectedText: distilled.cardText,
    userSpeech: speech,
    anchors: distilled.anchors,
    derived: false,
  }])
  return { delivered }
}

/**
 * 对着语境卡聊天 → 想法卡（标签带语境标题，cardId 是视频的 BV 号，后端拿它关联到那个视频的语境页）
 * + 想法卡自身挂锚点句。触发这个想法的那段原文作 quote：模型复制常悄悄改标点/空白，能在原文里定位到就用原文的字。
 * target.text 是语境全文，只在这里用来定位，不进队列。
 */
export async function submitContextAnchor(
  target: { cardId: string; text: string; title: string },
  result: ContextAnchorResult,
): Promise<OutboxSubmitResult> {
  const span = result.segment ? locateSegment(target.text, result.segment) : null
  const quote = span ? target.text.slice(span.start, span.end) : (result.segment ?? '')
  // 锚点句挂到卡片上游离着，主人整理时再归到锚点底下
  const delivered = await enqueueAndFlush(result.thought, `语境·${target.title}`, target.cardId, quote || null, [{
    cardId: null,
    startPos: 0,
    endPos: result.thought.length,
    selectedText: result.thought,
    userSpeech: result.thought,
    anchors: result.anchors,
    derived: false,
  }])
  return { delivered }
}
