// ══════════════════════════════════════════════
// Fairy 的协议工具：看主人立了哪些协议、每份的章程；照主人说的立协议、改章程。
//   章程 = 来路（关联的锚点句）+ 条文 + 期限 + 循环（lib/protocol-charter-api.ts，设计见 docs/协议志梳理/05）。
//   立协议要主人开口；磨合期（写下条文起 3 天）过了以后改条文 / 期限 / 循环要带理由。
//   电子设备监督的条文调用全局的监督规则（lib/watch-rules-api.ts）：这里能看有哪些规则、让条文调用，规则本身由主人在「监督规则」页里定。
//   只有桌面端有。
// ══════════════════════════════════════════════

import { fetchAnchorSentences } from '../notes-api'
import { announceProtocolFocus, announceProtocolsChanged, createProtocol, fetchProtocols, updateProtocol, type LockProtocol } from '../protocol-api'
import {
  CLAUSE_TOOLS, ROLE_META, SOURCE_ROLES, TOOL_META, charterText, fetchCharter, saveCharter,
  type Charter, type CharterClause, type CharterRecur, type CharterSource, type CharterTerm, type ClauseTool,
} from '../protocol-charter-api'
import {
  fetchPresets, fetchRules, MODE_META, rangeText, ruleRecurText, STRENGTH_META, type WatchRule,
} from '../watch-rules-api'
import type { ToolDefinition } from '../llm/types'

export interface ProtocolTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const ROLE_DESC = SOURCE_ROLES.map((r) => `${r} ${ROLE_META[r].label}（只能关联${ROLE_META[r].categoryLabel}锚点句）`).join(' / ')
const TOOL_DESC = CLAUSE_TOOLS.map((t) => `${t} ${TOOL_META[t].label}：${TOOL_META[t].desc}`).join(' / ')

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asObject(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function intOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : null
}

function intList(value: unknown): number[] {
  return Array.isArray(value) ? value.filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).map(Math.floor) : []
}

/** 按 id 或名字找协议：名字要对上唯一一份 */
function findProtocol(list: readonly LockProtocol[], key: string): LockProtocol | string {
  const byId = list.find((p) => p.id === key)
  if (byId) return byId
  const q = key.toLowerCase()
  const hits = list.filter((p) => p.name.toLowerCase() === q)
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return `有 ${hits.length} 份协议都叫「${key}」，用 protocol_id 指明`
  return `没有叫「${key}」的协议`
}

const ruleNameMap = (rules: readonly WatchRule[]) => new Map(rules.map((r) => [r.id, r.name]))

// ── GetWatchRules ──

const getWatchRules: ProtocolTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetWatchRules',
      description:
        '看主人定了哪些监督规则和预设。监督规则是全局的，不属于哪一份协议：一条规则管一件事（比如「早睡早起」），有时段、哪些天、监控强度，用一个预设（一套黑名单或白名单）决定管哪些应用和网站。' +
        '协议里「电子设备监督」的条文靠调用这些规则来执行。要让条文调用规则、或者主人问起现在有哪些规则时先看一眼。规则和预设由主人在协议志的「监督规则」页里新建和改，你不能改。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  async execute() {
    const [rules, presets] = await Promise.all([fetchRules(), fetchPresets()])
    if (rules.length === 0 && presets.length === 0) return '主人还没有定任何监督规则和预设（在协议志的「监督规则」页里新建）'
    const presetName = new Map(presets.map((p) => [p.id, p.name]))
    const lines: string[] = ['监督规则：']
    if (rules.length === 0) lines.push('  （还没有）')
    for (const r of rules) {
      const uses = [r.presetId, r.allowPresetId].map((id) => (id ? presetName.get(id) : undefined)).filter(Boolean).join('、')
      lines.push(
        `  - ${r.name}〔${r.enabled ? '开着' : '关着'}〕${rangeText(r)}，${ruleRecurText(r.recur)}，${STRENGTH_META[r.strength].label}` +
        `${uses ? `，用预设「${uses}」` : '，还没选预设'}${r.usedBy.length > 0 ? `；被协议调用：${r.usedBy.join('、')}` : ''}`,
      )
    }
    lines.push('预设：')
    if (presets.length === 0) lines.push('  （还没有）')
    for (const p of presets) lines.push(`  - ${p.name}〔${MODE_META[p.mode].label}〕${p.entries.length} 项`)
    return lines.join('\n')
  },
}

// ── GetProtocols ──

const getProtocols: ProtocolTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetProtocols',
      description:
        '看主人立了哪些协议，以及每份的章程：来路（来源愿景 / 支持观点 / 行动指南，都是主人的锚点句）、条文（每条靠什么执行）、期限、循环、磨合期到哪天。' +
        '主人提到某份协议、要立新的、要改条文之前先看一眼。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  async execute() {
    const [list, rules] = await Promise.all([fetchProtocols(), fetchRules()])
    if (list.length === 0) return '主人还没有立任何协议'
    const names = ruleNameMap(rules)
    const blocks = await Promise.all(list.map(async (p) => {
      const view = await fetchCharter(p.id)
      return `【${p.name}】（protocol_id ${p.id}）\n${charterText(view, names)}`
    }))
    return blocks.join('\n\n')
  },
}

// ── SaveProtocol ──

async function resolveSources(raw: unknown): Promise<CharterSource[] | string> {
  if (!Array.isArray(raw)) return 'sources 要是一个数组'
  const out: CharterSource[] = []
  for (const entry of raw) {
    const item = asObject(entry)
    const role = SOURCE_ROLES.find((r) => r === text(item.role))
    const anchorId = text(item.anchor_id)
    const sentenceId = text(item.sentence_id)
    if (!role || !anchorId || !sentenceId) return '来路的每一项都要有 role、anchor_id、sentence_id（从 FindAnchorSentences 的结果里原样拿）'
    const sentence = (await fetchAnchorSentences(anchorId)).find((s) => s.blockId === sentenceId)
    if (!sentence) return `没有找到这句锚点句（anchor_id ${anchorId}，sentence_id ${sentenceId}）`
    const meta = ROLE_META[role]
    if (sentence.category !== meta.category) {
      return `「${sentence.text}」不是${meta.categoryLabel}锚点句，不能当${meta.label}`
    }
    out.push({ role, anchorId, sentenceId, text: sentence.text })
  }
  return out
}

/** 字没变的条文沿用原来的 id（各版之间认得出是同一条）。rules 给了规则名就照名字调用，没给就沿用原来调用的 */
function resolveClauses(raw: unknown, old: readonly CharterClause[], rules: readonly WatchRule[]): CharterClause[] | string {
  if (!Array.isArray(raw)) return 'clauses 要是一个数组'
  const out: CharterClause[] = []
  for (const entry of raw) {
    const item = asObject(entry)
    const body = text(item.text)
    if (!body) continue
    const tool: ClauseTool = CLAUSE_TOOLS.find((t) => t === text(item.tool)) ?? 'none'
    const kept = old.find((c) => c.text === body && !out.some((o) => o.id === c.id))
    let ruleIds: readonly string[] = tool === 'device' ? kept?.ruleIds ?? [] : []
    if (tool === 'device' && Array.isArray(item.rules)) {
      const wanted = item.rules.map(text).filter(Boolean)
      const missing = wanted.filter((name) => !rules.some((r) => r.name === name))
      if (missing.length > 0) {
        return `没有叫「${missing.join('、')}」的监督规则。规则要主人先在「监督规则」页里建好；这一条可以先不带 rules 存下，并告诉主人还缺哪几条规则`
      }
      ruleIds = rules.filter((r) => wanted.includes(r.name)).map((r) => r.id)
    }
    out.push({ id: kept?.id ?? '', text: body, tool, ruleIds })
  }
  return out
}

function resolveTerm(raw: unknown): CharterTerm {
  const item = asObject(raw)
  return { days: intOrNull(item.days), until: text(item.until) || null }
}

function resolveRecur(raw: unknown): CharterRecur {
  const item = asObject(raw)
  return {
    daily: item.daily === true,
    weekdays: intList(item.weekdays),
    everyDays: intOrNull(item.every_days),
    monthDays: intList(item.month_days),
    perWeek: intOrNull(item.per_week),
  }
}

const saveProtocol: ProtocolTool = {
  definition: {
    type: 'function',
    function: {
      name: 'SaveProtocol',
      description:
        '立一份协议，或者改一份协议的章程。主人说要立、要改，或者把协议的内容念给你、写给你的时候用。存了以后左边的协议页马上显示出来。' +
        '最要紧的一条：主人把协议内容给出来了，就先照他给的原样存下，再说别的。不要先盘问、不要等他确认、不要替他重写。磨合期里随便改，先存下来让他看到，比问清楚再存好。' +
        '你有不同看法（某条太笼统、几件事挤在一条里、某种执行方式现在还做不到），存完以后用一两句话提出来，改不改由主人定；他没说改就不改。' +
        '协议是一件事，也可以是全天的规矩（比如作息）。章程有四部分，传了哪部分就整份换掉哪部分，没传的不动：' +
        'clauses 条文：用主人的原话，他写几条就是几条，不拆、不并、不删、不改词。主人只说了大意没给条文时才由你起草：每条一句短话，三五条。' +
        `每条标一个执行方式，主人标了就照他的：${TOOL_DESC}。` +
        '电子设备监督的条文靠调用监督规则来执行（一条条文可以调用好几条规则，比如「早睡早起」「午间正点吃饭」各是一条规则）：用 GetWatchRules 看有哪些，在 rules 里写规则名；主人提到的规则还没有时，条文照存，告诉他去协议志的「监督规则」页里建。' +
        `sources 来路：关联主人已有的锚点句，${ROLE_DESC}。先用 FindAnchorSentences 找；` +
        '主人给的句子笔记里还没有时，不要卡在这里：先把条文存了，再用 ProposeNote（带 protocol）一句一句提给他认，认下的会自动关联过来。' +
        'term 期限：days 做多少天，或者 until 到哪天（YYYY-MM-DD），两样都不给 = 不设期限。主人没提就不传。' +
        'recur 循环：daily 每天；weekdays 每周哪几天（1 到 7）；every_days 每隔几天一次；month_days 每月几号——这几样可以同时给。per_week 一周几次，哪几天不事先定，由你当天来问主人。主人没提就不传。' +
        '磨合期：第一次写下条文起 3 天内随便改。过了以后改条文、期限、循环，要主人说得出理由、你也觉得有道理才改，并把理由写进 reason；你觉得没道理就不改，直说为什么。',
      parameters: {
        type: 'object',
        properties: {
          protocol: { type: 'string', description: '哪份协议：protocol_id 或协议名。要新立一份时写新名字，并带 create=true' },
          create: { type: 'boolean', description: '这个名字的协议还没有时新建（主人说了要立才带）' },
          rename: { type: 'string', description: '改名' },
          sources: {
            type: 'array',
            description: '来路，整份替换',
            items: {
              type: 'object',
              properties: {
                role: { type: 'string', enum: [...SOURCE_ROLES] },
                anchor_id: { type: 'string' },
                sentence_id: { type: 'string' },
              },
              required: ['role', 'anchor_id', 'sentence_id'],
            },
          },
          clauses: {
            type: 'array',
            description: '条文，整份替换，顺序就是编号',
            items: {
              type: 'object',
              properties: {
                text: { type: 'string' },
                tool: { type: 'string', enum: [...CLAUSE_TOOLS] },
                rules: { type: 'array', items: { type: 'string' }, description: 'tool=device 时：这一条调用哪几条监督规则，写规则名（GetWatchRules 里有）。不带 = 沿用原来的' },
              },
              required: ['text', 'tool'],
            },
          },
          term: {
            type: 'object',
            description: '期限，整份替换；空对象 = 不设期限',
            properties: { days: { type: 'number' }, until: { type: 'string' } },
          },
          recur: {
            type: 'object',
            description: '循环，整份替换',
            properties: {
              daily: { type: 'boolean' },
              weekdays: { type: 'array', items: { type: 'number' } },
              every_days: { type: 'number' },
              month_days: { type: 'array', items: { type: 'number' } },
              per_week: { type: 'number' },
            },
          },
          reason: { type: 'string', description: '为什么这样改（磨合期过了以后改条文 / 期限 / 循环必填，写主人的理由和你为什么认）' },
        },
        required: ['protocol'],
      },
    },
  },
  async execute(args) {
    const key = text(args.protocol)
    if (!key) return '请说明是哪份协议（protocol）'
    const found = findProtocol(await fetchProtocols(), key)
    let protocol: LockProtocol
    let created = false
    if (typeof found !== 'string') {
      protocol = found
    } else if (args.create === true) {
      protocol = await createProtocol(key)
      created = true
    } else {
      return `${found}。要新立一份就带 create=true（主人说了要立才带）`
    }

    const rename = text(args.rename)
    if (rename && rename !== protocol.name) protocol = await updateProtocol(protocol.id, { name: rename })

    const [current, rules] = await Promise.all([fetchCharter(protocol.id), fetchRules()])
    let next: Charter = current.charter
    if (args.sources !== undefined) {
      const sources = await resolveSources(args.sources)
      if (typeof sources === 'string') return sources
      next = { ...next, sources }
    }
    if (args.clauses !== undefined) {
      const clauses = resolveClauses(args.clauses, current.charter.clauses, rules)
      if (typeof clauses === 'string') return clauses
      next = { ...next, clauses }
    }
    if (args.term !== undefined) next = { ...next, term: resolveTerm(args.term) }
    if (args.recur !== undefined) next = { ...next, recur: resolveRecur(args.recur) }

    const view = next === current.charter ? current : await saveCharter(protocol.id, next, { via: 'fairy', reason: text(args.reason) })
    if (created || rename) announceProtocolsChanged()

    announceProtocolFocus(protocol.id)

    const notes: string[] = []
    if (!view.charter.sources.some((s) => s.role === 'vision')) {
      notes.push('还没有来源愿景：主人给过句子就用 ProposeNote（带 protocol）提给他认；没给过就问一句他为什么要立这份。')
    }
    return [
      `${created ? '立好了' : '存好了'}【${protocol.name}】（protocol_id ${protocol.id}），左边的协议页已经显示出来。`,
      charterText(view, ruleNameMap(rules)),
      ...notes,
      '用一两句话告诉主人存了什么，不用把整份再念一遍。',
    ].join('\n')
  },
}

export const PROTOCOL_TOOLS: readonly ProtocolTool[] = [getProtocols, getWatchRules, saveProtocol]
