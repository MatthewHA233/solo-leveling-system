// ══════════════════════════════════════════════
// 提示词取数（对应 desktop App.tsx 的 refreshSystemPrompt / activityBlocksToContextRecords / 预热定时器）
//
// 和桌面端的差异：
//   · 活动标签在手机本地库；目标、应用使用、B 站记录在桌面端，连不上就没有这几段，不算错
//   · 桌面端取数都是本机，手机隔着局域网：桌面端离线时探测要等 3 秒，每轮发送都等就太慢了，
//     所以这部分有总时限，超时当这轮没有（探测本身还在继续，地址缓存 30 秒）
//   · 预热定时器只在实时模式、App 在前台时跑：它是给 Omni 建连时热读用的，常驻会一直探测桌面端
//   · 摄像头存在感（D5）不传：手机端没有这个能力，桌面端开关也是关的
//   · 电脑上的锁（D8）和今天生效的协议（D9）都在桌面端，经局域网读，和目标一样受总时限；
//     读不到这两段就不带。今天生效的协议怎么算照 desktop lib/protocol-brief.ts，写在本文件下面
//   · 今天的方案（A → B → C）只存在电脑上，经局域网读，同样受总时限；今天换过方案（或关了自动）才带
// ══════════════════════════════════════════════

import { AppState } from 'react-native'

import type { ActivityBlock, ActivityPalette } from '../../types'
import { compactAppUsage, classifyIntent } from '../ai/context-intent'
import {
  buildConversationSummary,
  buildDynamicContext,
  buildStaticPrompt,
  type ActivityTagRecord,
  type AppUsageRecord,
  type BiliRecord,
  type GoalRecord,
  lockSourceOf,
  type LockStateRecord,
  type ProtocolBriefRecord,
} from '../ai/prompt-templates'
import { fetchBlocks, fetchPalette } from '../api'
import { desktopRequest } from '../desktop-api'
import { fetchCurrentSession, fetchProtocols } from '../protocol/protocol-api'
import { charterInForce } from '../protocol/protocol-brief'
import { fetchCharter } from '../protocol/protocol-charter-api'
import { fetchRules } from '../protocol/watch-rules-api'
import { describeDayPlan } from '../islands/day-plan'
import { fetchDayPlan } from '../islands/day-plan-api'
import { buildAsrVocabulary } from '../voice/asr-hints'
import { timestampMs } from './agent-memory'
import type { ChatCore } from './chat-core'
import { tagAliasRecords } from './tools/daynight-tools'
import { fetchBiliSpans, fetchPerceptionSpans } from './tools'

const ACTIVITY_BLOCK_MINUTES = 5
/** 桌面端数据的总时限；连得上时局域网请求远小于这个值 */
const DESKTOP_CONTEXT_DEADLINE_MS = 1500
const PREHEAT_INTERVAL_MS = 60_000

function clampMinute(minute: number): number {
  return Math.max(0, Math.min(1440, minute))
}

function hhmmFromMinute(minute: number): string {
  const m = clampMinute(minute)
  const h = Math.floor(m / 60)
  const mm = m % 60
  return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}`
}

function dayStartMs(date: Date): number {
  const d = new Date(date)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

export function activityBlocksToContextRecords(
  blocks: readonly ActivityBlock[],
  palette: ActivityPalette,
  sinceMs: number,
  day: Date,
): ActivityTagRecord[] {
  const tagById = new Map(palette.tags.map((tag) => [tag.id, tag]))
  const categoryById = new Map(palette.categories.map((category) => [category.id, category]))
  const baseMs = dayStartMs(day)
  const nowMs = Date.now()

  const sorted = blocks
    .filter((block) => {
      const startMs = baseMs + block.minute * 60_000
      const endMs = startMs + ACTIVITY_BLOCK_MINUTES * 60_000
      return endMs >= sinceMs && startMs <= nowMs
    })
    .sort((a, b) => a.minute - b.minute)

  const groups: Array<{ tagId: number; start: number; end: number }> = []
  for (const block of sorted) {
    const end = Math.min(1440, block.minute + ACTIVITY_BLOCK_MINUTES)
    const last = groups[groups.length - 1]
    if (last && last.tagId === block.tagId && last.end === block.minute) {
      last.end = end
    } else {
      groups.push({ tagId: block.tagId, start: block.minute, end })
    }
  }

  return groups.map((group) => {
    const tag = tagById.get(group.tagId)
    const category = tag ? categoryById.get(tag.categoryId) : undefined
    const parts = tag?.fullPath.split(',').map((part) => part.trim()).filter(Boolean) ?? []
    const firstPart = parts[0]
    const tagLabel = category?.name ?? firstPart ?? tag?.leafName ?? `tag#${group.tagId}`
    const restParts = parts.length > 1 ? parts.slice(1) : []
    const subTag = restParts.length > 0
      ? restParts.join(' / ')
      : tag?.leafName && tag.leafName !== tagLabel
        ? tag.leafName
        : undefined

    return {
      startTime: hhmmFromMinute(group.start),
      endTime: hhmmFromMinute(group.end),
      tag: tagLabel,
      subTag,
    }
  })
}

interface DesktopGoal {
  readonly title: string
  readonly tags?: string | null
}

async function fetchActiveGoals(): Promise<DesktopGoal[]> {
  const json = await desktopRequest<DesktopGoal[]>('GET', '/api/goals?status=active')
  if (!json.success || !json.data) throw new Error(json.error || '获取目标失败')
  return json.data
}

function parseGoalTags(goal: DesktopGoal): string[] {
  try {
    return JSON.parse(goal.tags ?? '[]') as string[]
  } catch {
    return []
  }
}

// ── 今天生效的协议（对应 desktop lib/protocol-brief.ts；生效的算法在 lib/protocol/protocol-brief.ts）──
//   生效 = 写了条文 + 期限没过 + 今天在循环里。设计见 docs/协议志梳理/05：
//   没有图标（靠自己）的条文不检查，由 Fairy 聊天时顺口带一句，哪一轮带是随机的。
//   差异：桌面端在 fetchProtocolBriefing 里连挑顺口那条一起做；手机端取数有总时限，
//   挑那条放到取回来以后（refreshSystemPrompt 里），否则超时丢掉的那轮也会占掉两次提醒之间的间隔

/** 两次顺口提醒至少隔多久 */
const NUDGE_GAP_MS = 30 * 60 * 1000
/** 隔够了以后，每一轮有多大可能带一句 */
const NUDGE_CHANCE = 0.35

let lastNudgeAt = 0

/** 这一轮要不要顺口提一条「靠自己」的条文；要就从里面随机挑一条 */
function pickNudge(briefs: readonly ProtocolBriefRecord[], now: number): string | null {
  if (now - lastNudgeAt < NUDGE_GAP_MS || Math.random() >= NUDGE_CHANCE) return null
  const pool = briefs.flatMap((b) => b.clauses.filter((c) => c.tool === 'none').map((c) => c.text))
  if (pool.length === 0) return null
  lastNudgeAt = now
  return pool[Math.floor(Math.random() * pool.length)]
}

/** 今天生效的协议（不含顺口提的那条，见上面的差异说明）。连不上就抛，调用方当这轮没有 */
async function fetchProtocolBriefs(now: Date): Promise<ProtocolBriefRecord[]> {
  const [protocols, rules] = await Promise.all([fetchProtocols(), fetchRules().catch(() => [])])
  const ruleNames = new Map(rules.map((r) => [r.id, r.name]))
  const views = await Promise.allSettled(protocols.map((p) => fetchCharter(p.id)))
  const briefs: ProtocolBriefRecord[] = []
  views.forEach((res, i) => {
    if (res.status !== 'fulfilled' || !charterInForce(res.value, now)) return
    const view = res.value
    briefs.push({
      name: protocols[i].name,
      visions: view.charter.sources.filter((s) => s.role === 'vision').map((s) => s.text).filter(Boolean),
      clauses: view.charter.clauses.map((c) => ({
        text: c.text,
        tool: c.tool,
        rules: c.ruleIds.map((id) => ruleNames.get(id)).filter((n): n is string => !!n),
      })),
      endsOn: view.endsOn,
      inTrial: view.open,
    })
  })
  return briefs
}

/** 超时或失败都算这轮没有（对应 desktop 的 Promise.allSettled + status 判断） */
function orNull<T>(work: Promise<T>, deadlineMs?: number): Promise<T | null> {
  const settled = work.catch(() => null)
  if (deadlineMs === undefined) return settled
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), deadlineMs)
    void settled.then((value) => {
      clearTimeout(timer)
      resolve(value)
    })
  })
}

export interface PromptFlow {
  readonly refreshSystemPrompt: (userText?: string) => Promise<string>
  /** 启动时预热一次，实时模式下每分钟刷新；返回停止函数 */
  readonly startPreheat: () => () => void
}

export function createPromptFlow(core: ChatCore): PromptFlow {
  const refreshSystemPrompt = async (userText?: string) => {
    const cfg = core.config
    const oneHourAgo = Date.now() - 60 * 60 * 1000
    const today = new Date()
    const toHHmm = (s: string) => s.slice(11, 16)

    // 意图驱动：有 userText 按意图裁剪上下文段；无（定时/Omni 热读）则全量
    const intent = userText ? classifyIntent(userText) : null
    const wantActivity = !intent || intent.activity
    const wantBili = !intent || intent.bili
    const wantGoals = !intent || intent.goals

    const [goalsRes, perceptionSpans, activityBlocksRes, activityPaletteRes, biliSpans, lockRes, briefsRes, dayPlanRes] = await Promise.all([
      orNull(fetchActiveGoals(), DESKTOP_CONTEXT_DEADLINE_MS),
      orNull(fetchPerceptionSpans(today), DESKTOP_CONTEXT_DEADLINE_MS),
      orNull(fetchBlocks(today)),
      orNull(fetchPalette()),
      orNull(fetchBiliSpans(today), DESKTOP_CONTEXT_DEADLINE_MS),
      orNull(fetchCurrentSession(), DESKTOP_CONTEXT_DEADLINE_MS),
      orNull(fetchProtocolBriefs(today), DESKTOP_CONTEXT_DEADLINE_MS),
      orNull(fetchDayPlan(today), DESKTOP_CONTEXT_DEADLINE_MS),
    ])
    // 今天生效的协议；读不到就不带这一段。顺口提的那条在取回来以后再挑
    const briefing = briefsRes ? { protocols: briefsRes, nudge: pickNudge(briefsRes, Date.now()) } : null
    // 电脑上此刻正在执行的锁（手动开的协议、浮岛带的或监督规则开的），没有就不带这一段
    const lockSession = lockRes && !lockRes.endedAt ? lockRes : null
    const lockState: LockStateRecord | undefined = lockSession
      ? {
          name: lockSession.protocolName,
          source: lockSourceOf(lockSession.protocolId),
          mode: lockSession.mode,
          apps: [...lockSession.apps],
          sites: [...lockSession.sites],
          startedAt: toHHmm(lockSession.startedAt),
          endAt: lockSession.plannedEndAt ? toHHmm(lockSession.plannedEndAt) : null,
          interceptCount: lockSession.interceptCount,
          stopRequested: !!lockSession.stopRequestedAt,
        }
      : undefined

    const goals: GoalRecord[] = goalsRes
      ? goalsRes.map((g) => ({ title: g.title, tags: parseGoalTags(g) }))
      : []
    const perceptionData = perceptionSpans ?? []

    const todayBlocks = activityBlocksRes ?? []
    const currentPalette = activityPaletteRes ?? { categories: [], tags: [] }
    const activityTags = activityBlocksToContextRecords(todayBlocks, currentPalette, oneHourAgo, today)

    const appUsageRaw: AppUsageRecord[] = perceptionData
      // span 时间是带空格的本地时间，这种写法 ES 规范没有定义，不能直接交给 Hermes 的 Date；NaN 会把整段背景滤光
      .filter((s) => s.track === 'apps' && timestampMs(s.end_at) >= oneHourAgo)
      .map((s) => ({ startTime: toHHmm(s.start_at), endTime: toHHmm(s.end_at), appName: s.title, windowTitle: s.group_name ?? '' }))
    // 瘦身：去终端 spinner 噪音、合并连续同进程段、限量
    const appUsage = compactAppUsage(appUsageRaw)

    const biliHistory: BiliRecord[] = biliSpans
      ? biliSpans
          .filter((s) => timestampMs(s.start_at) >= oneHourAgo)
          .map((s) => ({ time: toHHmm(s.start_at), title: s.title, url: `https://www.bilibili.com/video/${s.bvid}` }))
      : []

    const staticPrompt = buildStaticPrompt(cfg.agentName, cfg.agentPersona, cfg.agentCallUser, cfg.mainQuest)
    // 按意图选择性注入；传 undefined 的段 buildDynamicContext 会自动跳过
    const dynamicContext = buildDynamicContext({
      goals: wantGoals ? goals : undefined,
      activityTags: wantActivity ? activityTags : undefined,
      appUsage: wantActivity ? appUsage : undefined,
      biliHistory: wantBili ? biliHistory : undefined,
      // 锁定卡不走意图裁剪：体量小且主人随时可能说"这张卡片"
      focusedCard: core.focusedCard ?? undefined,
      // 标签说法也不裁剪：「刚吃完饭」这种话不一定被认成活动意图，而记标签正要用它
      tagAliases: tagAliasRecords(currentPalette),
      // 锁的状态也不裁剪：主人随时可能问「怎么打不开」
      lockState,
      // 协议也不裁剪：条文是主人给自己立的规矩，哪一轮都可能用上
      protocols: briefing?.protocols,
      protocolNudge: briefing?.nudge,
      // 今天换过方案（或关了自动）才带
      dayPlan: dayPlanRes && (dayPlanRes.versions.length > 0 || dayPlanRes.autoOff) ? describeDayPlan(dayPlanRes) : undefined,
    })
    core.promptParts = { staticPrompt, dynamicContext }
    core.asrVocabulary = buildAsrVocabulary({
      agentName: cfg.agentName,
      goalTitles: goals.map((g) => g.title),
      appNames: appUsage.map((a) => a.appName),
    })
    // Omni 实时会话每次都是新连接，要靠 instructions 带上动态背景和最近对话摘要；
    // 文字模式不用它（历史就在消息里），只用 promptParts
    const history = buildConversationSummary(
      core.messages.map((m) => ({ role: m.role, content: m.content || m.audio?.transcript || '' })),
    )
    const base = `${staticPrompt}\n\n${dynamicContext}`
    core.systemPrompt = history ? `${base}\n\n${history}` : base
    return core.systemPrompt
  }

  const startPreheat = () => {
    refreshSystemPrompt().catch(() => {})
    const timer = setInterval(() => {
      if (core.config.aiMode !== 'omni' || AppState.currentState !== 'active') return
      refreshSystemPrompt().catch(() => {})
    }, PREHEAT_INTERVAL_MS)
    return () => clearInterval(timer)
  }

  return { refreshSystemPrompt, startPreheat }
}
