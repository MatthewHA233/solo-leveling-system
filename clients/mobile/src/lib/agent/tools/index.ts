// ══════════════════════════════════════════════
// Agent Tools — Fairy 可调用的工具（desktop src/lib/agent/agent-tools.ts 的手机端）
// 工具集合和顺序与 desktop 一致，按领域拆在同目录的文件里，数据来源分类见 ./types.ts
// ══════════════════════════════════════════════

import { isDesktopUnreachable } from '../../desktop-api'
import type { ToolDefinition } from '../../llm/types'
import { getActivityTags } from './activity-tools'
import { DAYNIGHT_TOOLS } from './daynight-tools'
import { DAY_PLAN_TOOLS } from './dayplan-tools'
import { getBiliHistory } from './bili-tools'
import { editFile, readFile, writeFile } from './file-tools'
import { getAppUsage, getComputerStatus } from './perception-tools'
import { NOTE_TOOLS } from './note-tools'
import { PROTOCOL_TOOLS } from './protocol-tools'
import { THOUGHT_TOOLS } from './thought-tools'
import { TRANSCRIBE_TOOLS } from './transcribe-tools'
import { desktopOfflineText, type Tool } from './types'

export type { Tool } from './types'
export { fetchBiliSpans, type BiliSpan } from './bili-tools'
export { fetchPerceptionSpans, type PerceptionSpan } from './perception-tools'
export { fetchActivityTagSpansRange, type ActivityTagSpan } from './activity-tools'
export {
  fetchBiliTranscriptPlain,
  fetchBiliTranscriptSentences,
  jsonlToPlain,
  jsonlToSentences,
  type TranscriptSentence,
} from './bili-transcript'

// ── Registry ──

// 和 desktop 的不同：desktop 还有 APP_TOOLS（电脑上各应用用了多久、给应用分类）、PASS_TOOLS（开小道，放行的是电脑上的锁），
// 这两组只在桌面端，手机端不带
// 当天的方案只存在电脑上：两个工具标上 desktop，连不上时照 desktopOfflineText 说（读不到 / 没改成）
const [getDayPlanTool, adjustDayPlanTool] = DAY_PLAN_TOOLS
const DAY_PLAN_ON_DESKTOP: readonly Tool[] = [
  { ...getDayPlanTool, desktop: { read: '今天的方案' } },
  { ...adjustDayPlanTool, desktop: { write: '重排今天的安排' } },
]

// 协议、章程、监督规则也只在电脑上：读的两个、写的三个分别标上 desktop
const PROTOCOL_DESKTOP_USE: Readonly<Record<string, Tool['desktop']>> = {
  GetProtocols: { read: '协议' },
  GetWatchRules: { read: '监督规则' },
  SaveProtocol: { write: '立协议 / 改章程' },
  SaveWatchRule: { write: '建 / 改监督规则' },
  SaveWatchPreset: { write: '改预设名单' },
}
const PROTOCOL_ON_DESKTOP: readonly Tool[] = PROTOCOL_TOOLS.map((t) => ({
  ...t,
  desktop: PROTOCOL_DESKTOP_USE[t.definition.function.name],
}))

const ALL_TOOLS: readonly Tool[] = [
  getAppUsage,
  getActivityTags,
  getComputerStatus,
  getBiliHistory,
  ...THOUGHT_TOOLS,
  readFile,
  writeFile,
  editFile,
  ...DAYNIGHT_TOOLS,
  ...TRANSCRIBE_TOOLS,
  ...DAY_PLAN_ON_DESKTOP,
  ...NOTE_TOOLS,
  ...PROTOCOL_ON_DESKTOP,
]

/** 发给 AI 的工具定义列表（OpenAI function calling 格式） */
export const TOOL_DEFINITIONS: readonly ToolDefinition[] = ALL_TOOLS.map(t => t.definition)

/** 按名称执行工具，返回结果字符串 */
export async function executeAgentTool(name: string, argsJson: string): Promise<string> {
  const tool = ALL_TOOLS.find(t => t.definition.function.name === name)
  if (!tool) return `未知工具：${name}`

  try {
    const args = argsJson ? (JSON.parse(argsJson) as Record<string, unknown>) : {}
    return await tool.execute(args)
  } catch (err) {
    if (tool.desktop && isDesktopUnreachable(err)) return desktopOfflineText(tool.desktop, err)
    return `工具执行失败：${err instanceof Error ? err.message : String(err)}`
  }
}
