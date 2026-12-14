// ══════════════════════════════════════════════
// Fairy 的协议工具：看主人立了哪些协议、每份的章程；照主人说的立协议、改章程。
//   章程 = 来路（关联的锚点句）+ 条文 + 期限 + 循环（lib/protocol-charter-api.ts，设计见 docs/协议志梳理/05）。
//   立协议要主人开口；磨合期（写下条文起 3 天）过了以后改条文 / 期限 / 循环要带理由。
//   电子设备监督的条文调用全局的监督规则（lib/watch-rules-api.ts）：这里能看有哪些规则、让条文调用，
//   也能照主人说的建规则、改规则（SaveWatchRule）和改名单（SaveWatchPreset）。
//   规则和预设后端不记谁改的、不分磨合期，所以把关放在这里：被过了磨合期的协议调用着的规则 / 预设，改它要带理由，
//   和改条文同一个标准。建规则、建预设和立协议一样要主人开口。
//   desktop src/lib/agent/agent-tools-protocol.ts 的手机端：协议、章程、规则、预设读写手机本机的协议志
//   （lib/protocol/*，同名同签名；原生 solevupdb/ProtocolStore.kt，跟着局域网同步和电脑互推，写入把关两端各一份），
//   电脑不在也能用；来路的锚点句要经局域网查电脑上的笔记，连不上时由 tools/index.ts 给的 desktop 声明说明白。
//   和桌面端的差异只有这几处：
//   导入；改名用 renameProtocol（手机端的 protocol-api 只有改名）；手机端的 ProposeNote 不带协议，
//   所以来路的句子笔记里还没有时，只提给主人认、不说会自动关联；「左边的协议页」说成「协议志」；
//   找应用的 exe 名用 GetAppUsage。改工具要两端一起改。
// ══════════════════════════════════════════════

import { fetchAnchorSentences } from '../../notes-api'
import { announceProtocolFocus, announceProtocolsChanged, createProtocol, fetchProtocols, renameProtocol, type LockProtocol } from '../../protocol/protocol-api'
import {
  CLAUSE_TOOLS, ROLE_META, SOURCE_ROLES, TOOL_META, charterText, fetchCharter, saveCharter,
  type Charter, type CharterClause, type CharterRecur, type CharterSource, type CharterTerm, type ClauseTool,
} from '../../protocol/protocol-charter-api'
import {
  createPreset, createRule, ENTRY_PLATFORMS, entryName, fetchPresets, fetchRules, hasLimits, limitsText, MODE_META, NO_LIMITS,
  parseClock, PRESET_MODES, rangeText, ruleRecurText, STRENGTH_META, updatePreset, updateRule, WATCH_STRENGTHS,
  type PresetEntry, type RulePatch, type WatchPreset, type WatchRule,
} from '../../protocol/watch-rules-api'
import type { ToolDefinition } from '../../llm/types'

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

/** 按 id 或名字找规则 / 预设：名字要对上唯一一个 */
function findNamed<T extends { readonly id: string; readonly name: string }>(list: readonly T[], key: string, what: string): T | string {
  const byId = list.find((item) => item.id === key)
  if (byId) return byId
  const q = key.toLowerCase()
  const hits = list.filter((item) => item.name.toLowerCase() === q)
  if (hits.length === 1) return hits[0]
  if (hits.length > 1) return `有 ${hits.length} 个${what}都叫「${key}」，用 id 指明`
  return `没有叫「${key}」的${what}`
}

const ENTRY_LIST_MAX = 30

function entryText(e: PresetEntry, mode: WatchPreset['mode']): string {
  const name = e.kind === 'tag' ? `分类 #${e.target}` : entryName(e)
  const platform = e.kind === 'app' && e.platform && e.platform !== 'windows' ? `（${e.platform}）` : ''
  const limits = hasLimits(e.limits) ? `：${limitsText(e.limits, mode)}` : ''
  return `${name}${platform}${e.hard ? '〔硬〕' : ''}${limits}`
}

function presetLine(p: WatchPreset): string {
  const shown = p.entries.slice(0, ENTRY_LIST_MAX).map((e) => entryText(e, p.mode))
  const more = p.entries.length > ENTRY_LIST_MAX ? ` 等 ${p.entries.length} 项` : ''
  const body = shown.length > 0 ? `：${shown.join('、')}${more}` : '：还是空的'
  return `- ${p.name}（id ${p.id}）〔${MODE_META[p.mode].label}〕${body}${p.usedBy.length > 0 ? `；被规则使用：${p.usedBy.join('、')}` : ''}`
}

function ruleLine(r: WatchRule, presets: readonly WatchPreset[]): string {
  const presetName = (id: string | null) => (id ? presets.find((p) => p.id === id)?.name : undefined)
  const block = presetName(r.presetId)
  const allow = presetName(r.allowPresetId)
  const uses = [block && `用预设「${block}」`, allow && `锁屏时白名单「${allow}」`].filter(Boolean).join('，')
  return `- ${r.name}（id ${r.id}）〔${r.enabled ? '开着' : '关着'}〕${rangeText(r)}，${ruleRecurText(r.recur)}，` +
    `${STRENGTH_META[r.strength].label}${uses ? `，${uses}` : '，还没选预设'}` +
    `${r.usedBy.length > 0 ? `；被协议调用：${r.usedBy.join('、')}` : '；还没有协议调用（不会执行）'}`
}

/** 这些协议里已经过了磨合期的：它们调用着的规则 / 预设，改起来要带理由 */
async function settledProtocols(names: readonly string[]): Promise<string[]> {
  if (names.length === 0) return []
  const hits = (await fetchProtocols()).filter((p) => names.includes(p.name))
  const views = await Promise.all(hits.map((p) => fetchCharter(p.id)))
  return hits.filter((_, i) => views[i].since !== null && !views[i].open).map((p) => p.name)
}

function settledRefusal(what: string, protocols: readonly string[]): string {
  return `${what}被过了磨合期的协议「${protocols.join('、')}」调用着：改它要主人说得出理由、你也觉得有道理，并把理由写进 reason；你觉得没道理就不改，直说为什么`
}

// ── GetWatchRules ──

const getWatchRules: ProtocolTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetWatchRules',
      description:
        '看主人定了哪些监督规则和预设。监督规则是全局的，不属于哪一份协议：一条规则管一件事（比如「早睡早起」），有时段、哪些天、监控强度，用一个预设（一套黑名单或白名单）决定管哪些应用和网站。' +
        '协议里「电子设备监督」的条文靠调用这些规则来执行；规则开着、又有今天生效的协议调用它，到了时段电脑才会拦。' +
        '要让条文调用规则、要建或改规则和预设、或者主人问起现在有哪些规则时先看一眼。',
      parameters: { type: 'object', properties: {}, required: [] },
    },
  },
  async execute() {
    const [rules, presets] = await Promise.all([fetchRules(), fetchPresets()])
    if (rules.length === 0 && presets.length === 0) return '主人还没有定任何监督规则和预设'
    const lines: string[] = ['监督规则：']
    if (rules.length === 0) lines.push('  （还没有）')
    for (const r of rules) lines.push(`  ${ruleLine(r, presets)}`)
    lines.push('预设：')
    if (presets.length === 0) lines.push('  （还没有）')
    for (const p of presets) lines.push(`  ${presetLine(p)}`)
    return lines.join('\n')
  },
}

// ── SaveWatchPreset ──

/** 网站只留域名：去掉协议头、路径和端口 */
function cleanSite(raw: string): string {
  return raw.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split(/[/?#]/)[0].split(':')[0].replace(/^www\./, '')
}

const entryKey = (e: Pick<PresetEntry, 'kind' | 'platform' | 'target'>) =>
  `${e.kind}|${e.kind === 'app' ? e.platform ?? 'windows' : ''}|${e.target.toLowerCase()}`

function resolveAdds(raw: unknown): PresetEntry[] | string {
  if (!Array.isArray(raw)) return 'add 要是一个数组'
  const out: PresetEntry[] = []
  for (const entry of raw) {
    const item = asObject(entry)
    const kind = text(item.kind)
    if (kind !== 'app' && kind !== 'site') return 'add 的每一项 kind 只能是 app 或 site'
    const target = kind === 'site' ? cleanSite(text(item.target)) : text(item.target)
    if (!target) return 'add 的每一项都要有 target（应用写 exe 名，安卓写包名；网站写域名）'
    let platform: PresetEntry['platform'] = null
    if (kind === 'app') {
      const p = text(item.platform) || 'windows'
      const found = ENTRY_PLATFORMS.find((x) => x === p)
      if (!found) return `platform 只能是 ${ENTRY_PLATFORMS.join(' / ')}`
      platform = found
    }
    out.push({ kind, target, platform, label: text(item.label) || null, limits: NO_LIMITS, hard: false })
  }
  return out
}

const saveWatchPreset: ProtocolTool = {
  definition: {
    type: 'function',
    function: {
      name: 'SaveWatchPreset',
      description:
        '建一个预设，或者往预设的名单里加、减应用和网站。预设 = 一套黑名单（只管名单里的）或白名单（名单之外的都拦），由监督规则来用。' +
        '主人说了要建、要加要减才用；建新预设要主人开口。应用写 exe 名（比如 GenshinImpact.exe，不确定就先用 GetAppUsage 看主人电脑上它叫什么），安卓应用写包名并带 platform=android；网站写域名（比如 bilibili.com）。' +
        '加进去的项不带限制（黑名单里就是禁止）；次数、时长、AI 管控这些限制由主人在协议志里设，已有的项再加一次不会动它的限制。' +
        '被过了磨合期的协议调用着的预设，改它要主人说得出理由，写进 reason。',
      parameters: {
        type: 'object',
        properties: {
          preset: { type: 'string', description: '哪个预设：id 或名字。要新建时写新名字，并带 create=true' },
          create: { type: 'boolean', description: '这个名字的预设还没有时新建（主人说了要建才带）' },
          mode: { type: 'string', enum: [...PRESET_MODES], description: 'block 黑名单 / allow 白名单。新建时不给 = block' },
          rename: { type: 'string', description: '改名' },
          add: {
            type: 'array',
            description: '要加进名单的项',
            items: {
              type: 'object',
              properties: {
                kind: { type: 'string', enum: ['app', 'site'] },
                target: { type: 'string', description: '应用 = exe 名 / 安卓包名；网站 = 域名' },
                platform: { type: 'string', enum: [...ENTRY_PLATFORMS], description: '只有应用要写；不写 = windows' },
                label: { type: 'string', description: '显示的名字，安卓包名不好认时写' },
              },
              required: ['kind', 'target'],
            },
          },
          remove: { type: 'array', items: { type: 'string' }, description: '要从名单里去掉的项：写 target 或显示的名字' },
          reason: { type: 'string', description: '为什么这样改（改被过了磨合期的协议调用着的预设时必填）' },
        },
        required: ['preset'],
      },
    },
  },
  async execute(args) {
    const key = text(args.preset)
    if (!key) return '请说明是哪个预设（preset）'
    const [presets, rules] = await Promise.all([fetchPresets(), fetchRules()])
    const found = findNamed(presets, key, '预设')
    if (typeof found === 'string' && args.create !== true) return `${found}。要新建就带 create=true（主人说了要建才带）`
    const existing = typeof found === 'string' ? null : found

    const modeRaw = text(args.mode)
    const mode = modeRaw ? PRESET_MODES.find((m) => m === modeRaw) : undefined
    if (modeRaw && !mode) return 'mode 只能是 block 或 allow'
    const adds = args.add === undefined ? [] : resolveAdds(args.add)
    if (typeof adds === 'string') return adds
    const removes = Array.isArray(args.remove) ? args.remove.map(text).filter(Boolean).map((s) => s.toLowerCase()) : []
    const rename = text(args.rename)

    if (existing) {
      const users = rules.filter((r) => existing.usedBy.includes(r.name)).flatMap((r) => r.usedBy)
      const settled = await settledProtocols([...new Set(users)])
      if (settled.length > 0 && !text(args.reason)) return settledRefusal(`预设「${existing.name}」经规则`, settled)
    }

    let preset = existing ?? await createPreset(key, mode ?? 'block')
    const notFound = removes.filter((r) => !preset.entries.some((e) => e.target.toLowerCase() === r || entryName(e).toLowerCase() === r))
    const kept = preset.entries.filter((e) => !removes.includes(e.target.toLowerCase()) && !removes.includes(entryName(e).toLowerCase()))
    const seen = new Set(kept.map(entryKey))
    const added: PresetEntry[] = []
    for (const e of adds) {
      if (seen.has(entryKey(e))) continue
      seen.add(entryKey(e))
      added.push(e)
    }
    const entries = [...kept, ...added]
    const entriesChanged = entries.length !== preset.entries.length || added.length > 0
    const nameChanged = rename !== '' && rename !== preset.name
    const modeChanged = existing !== null && mode !== undefined && mode !== preset.mode
    if (entriesChanged || nameChanged || modeChanged) {
      preset = await updatePreset(preset.id, {
        name: nameChanged ? rename : undefined,
        mode: modeChanged ? mode : undefined,
        entries: entriesChanged ? entries : undefined,
      })
    }
    return [
      `${existing ? '存好了' : '建好了'}预设：`,
      presetLine(preset),
      notFound.length > 0 ? `名单里本来就没有：${notFound.join('、')}` : '',
      preset.usedBy.length === 0 ? '还没有规则用它：用 SaveWatchRule 让某条规则用它才会生效。' : '',
      '用一两句话告诉主人改了什么。',
    ].filter(Boolean).join('\n')
  },
}

// ── SaveWatchRule ──

type MutablePatch = { -readonly [K in keyof RulePatch]: RulePatch[K] }

function resolvePresetRef(raw: unknown, presets: readonly WatchPreset[], field: string, wantMode?: WatchPreset['mode']): string | { error: string } {
  const key = text(raw)
  if (!key) return ''
  const found = findNamed(presets, key, '预设')
  if (typeof found === 'string') return { error: `${field}：${found}。预设要先用 SaveWatchPreset 建好` }
  if (wantMode && found.mode !== wantMode) return { error: `${field}要用${MODE_META[wantMode].label}预设，「${found.name}」是${MODE_META[found.mode].label}` }
  return found.id
}

const saveWatchRule: ProtocolTool = {
  definition: {
    type: 'function',
    function: {
      name: 'SaveWatchRule',
      description:
        '建一条监督规则，或者改一条：开关、时段、哪些天、监控强度、用哪个预设。主人说了要建、要改、要停、要挪时间才用；建新规则要主人开口。' +
        '规则要开着、并且有今天生效的协议调用它（SaveProtocol 里电子设备监督的条文 rules 写规则名），到了时段电脑才会拦；只建规则不调用，不会执行。' +
        '时段 start / end 写 HH:mm，end 早于或等于 start 就是跨过半夜（比如 23:30 到 07:00），全天写 00:00 和 00:00。' +
        `监控强度：${WATCH_STRENGTHS.map((s) => `${s} ${STRENGTH_META[s].label}（${STRENGTH_META[s].desc}）`).join(' / ')}。lock 要配一个白名单预设（allow_preset），只许用名单里的。` +
        '开着的规则必须选了预设。主人的作息每天在挪（比如每晚提前一点睡）时，按协议说好的节奏改这条规则的时段，不要每天新建一条。' +
        '被过了磨合期的协议调用着的规则，改它（包括关掉、挪时间、换强度）要主人说得出理由、你也觉得有道理，写进 reason；你觉得没道理就不改，直说为什么。',
      parameters: {
        type: 'object',
        properties: {
          rule: { type: 'string', description: '哪条规则：id 或名字。要新建时写新名字，并带 create=true' },
          create: { type: 'boolean', description: '这个名字的规则还没有时新建（主人说了要建才带）' },
          rename: { type: 'string', description: '改名' },
          enabled: { type: 'boolean', description: '开 / 关' },
          start: { type: 'string', description: '时段开始，HH:mm；和 end 一起给' },
          end: { type: 'string', description: '时段结束，HH:mm；和 start 一起给' },
          recur: {
            type: 'object',
            description: '哪些天，整份替换；全空 = 每天',
            properties: {
              weekdays: { type: 'array', items: { type: 'number' }, description: '每周哪几天，1 到 7' },
              every_days: { type: 'number', description: '每隔几天一次（2 到 60）' },
              month_days: { type: 'array', items: { type: 'number' }, description: '每月几号' },
            },
          },
          strength: { type: 'string', enum: [...WATCH_STRENGTHS] },
          preset: { type: 'string', description: '用哪个预设（名字或 id）；空字符串 = 不用' },
          allow_preset: { type: 'string', description: 'lock 强度时的白名单预设（名字或 id）；空字符串 = 不用' },
          reason: { type: 'string', description: '为什么这样改（改被过了磨合期的协议调用着的规则时必填）' },
        },
        required: ['rule'],
      },
    },
  },
  async execute(args) {
    const key = text(args.rule)
    if (!key) return '请说明是哪条规则（rule）'
    const [rules, presets] = await Promise.all([fetchRules(), fetchPresets()])
    const found = findNamed(rules, key, '监督规则')
    if (typeof found === 'string' && args.create !== true) return `${found}。要新建就带 create=true（主人说了要建才带）`
    const existing = typeof found === 'string' ? null : found

    const patch: MutablePatch = {}
    const rename = text(args.rename)
    if (rename && rename !== existing?.name) patch.name = rename
    if (typeof args.enabled === 'boolean') patch.enabled = args.enabled
    if (args.start !== undefined || args.end !== undefined) {
      const start = parseClock(text(args.start))
      const end = parseClock(text(args.end))
      if (start === null || end === null) return '时段要同时给 start 和 end，写成 HH:mm（比如 22:30、06:00）；全天写 00:00 和 00:00'
      patch.startMin = start
      patch.endMin = end
    }
    if (args.recur !== undefined) {
      const r = asObject(args.recur)
      patch.recur = { weekdays: intList(r.weekdays), everyDays: intOrNull(r.every_days), monthDays: intList(r.month_days) }
    }
    if (args.strength !== undefined) {
      const strength = WATCH_STRENGTHS.find((s) => s === text(args.strength))
      if (!strength) return `strength 只能是 ${WATCH_STRENGTHS.join(' / ')}`
      patch.strength = strength
    }
    if (args.preset !== undefined) {
      const ref = resolvePresetRef(args.preset, presets, 'preset')
      if (typeof ref !== 'string') return ref.error
      patch.presetId = ref
    }
    if (args.allow_preset !== undefined) {
      const ref = resolvePresetRef(args.allow_preset, presets, 'allow_preset', 'allow')
      if (typeof ref !== 'string') return ref.error
      patch.allowPresetId = ref
    }

    if (existing && Object.keys(patch).length > 0) {
      const settled = await settledProtocols(existing.usedBy)
      if (settled.length > 0 && !text(args.reason)) return settledRefusal(`规则「${existing.name}」`, settled)
    }

    let rule = existing ?? await createRule(key)
    if (Object.keys(patch).length > 0) {
      try {
        rule = await updateRule(rule.id, patch)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        return existing ? `没改成：${msg}` : `规则「${rule.name}」建好了，但设置没存上：${msg}（现在是关着的）`
      }
    }
    return [
      `${existing ? '存好了' : '建好了'}监督规则：`,
      ruleLine(rule, presets),
      rule.enabled ? '' : '现在是关着的，不会拦。',
      rule.usedBy.length === 0 ? '还没有协议调用它：用 SaveProtocol 让某条电子设备监督的条文调用它（rules 写规则名）才会执行。' : '',
      '用一两句话告诉主人改了什么。',
    ].filter(Boolean).join('\n')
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
        return `没有叫「${missing.join('、')}」的监督规则。主人要的话先用 SaveWatchRule 建好再调用；或者这一条先不带 rules 存下，并告诉主人还缺哪几条规则`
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
        '立一份协议，或者改一份协议的章程。主人说要立、要改，或者把协议的内容念给你、写给你的时候用。存了以后协议志马上切过去显示出来。' +
        '最要紧的一条：主人把协议内容给出来了，就先照他给的原样存下，再说别的。不要先盘问、不要等他确认、不要替他重写。磨合期里随便改，先存下来让他看到，比问清楚再存好。' +
        '你有不同看法（某条太笼统、几件事挤在一条里、某种执行方式现在还做不到），存完以后用一两句话提出来，改不改由主人定；他没说改就不改。' +
        '协议是一件事，也可以是全天的规矩（比如作息）。章程有四部分，传了哪部分就整份换掉哪部分，没传的不动：' +
        'clauses 条文：用主人的原话，他写几条就是几条，不拆、不并、不删、不改词。主人只说了大意没给条文时才由你起草：每条一句短话，三五条。' +
        `每条标一个执行方式，主人标了就照他的：${TOOL_DESC}。` +
        '电子设备监督的条文靠调用监督规则来执行（一条条文可以调用好几条规则，比如「早睡早起」「午间正点吃饭」各是一条规则）：用 GetWatchRules 看有哪些，在 rules 里写规则名；主人提到的规则还没有时，条文照存，问他要不要你用 SaveWatchRule 建（时段、管哪些应用和网站要他说）。' +
        `sources 来路：关联主人已有的锚点句，${ROLE_DESC}。先用 FindAnchorSentences 找；` +
        '主人给的句子笔记里还没有时，不要卡在这里：先把条文存了，再用 ProposeNote 一句一句提给他认，认下以后再用 FindAnchorSentences 找到它关联过来。' +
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
    if (rename && rename !== protocol.name) protocol = await renameProtocol(protocol.id, rename)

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
      notes.push('还没有来源愿景：主人给过句子就用 ProposeNote 提给他认；没给过就问一句他为什么要立这份。')
    }
    return [
      `${created ? '立好了' : '存好了'}【${protocol.name}】（protocol_id ${protocol.id}），协议志已经显示出来。`,
      charterText(view, ruleNameMap(rules)),
      ...notes,
      '用一两句话告诉主人存了什么，不用把整份再念一遍。',
    ].join('\n')
  },
}

export const PROTOCOL_TOOLS: readonly ProtocolTool[] = [getProtocols, getWatchRules, saveProtocol, saveWatchRule, saveWatchPreset]
