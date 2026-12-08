// ══════════════════════════════════════════════
// Fairy 的小道工具：锁着的时候，主人开口说了理由，临时放行某一个应用 / 网站；收回；看今天开过哪些。
//   规则在后端 src-tauri/src/protocol_pass.rs 的文件头。只有桌面端有。
//   主人没开口、没说理由，Fairy 不能自己开；主人标了「不许开小道」的后端会拒绝。
// ══════════════════════════════════════════════

import type { ToolDefinition } from '../llm/types'
import { PASS_CLOSE_TEXT, closePass, fetchPasses, openPass } from '../protocol-pass'
import type { ProtocolPass } from '../protocol-pass'

export interface PassTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

const today = (): string => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function passLine(p: ProtocolPass): string {
  const state = p.closedAt ? `${p.closedAt.slice(11, 16)} ${PASS_CLOSE_TEXT[p.closeReason ?? ''] ?? '已收回'}` : '还开着'
  const drift = p.driftCount > 0 ? `，被看成跑偏 ${p.driftCount} 次` : ''
  return `- ${p.target}（id ${p.id}）：${p.openedAt.slice(11, 16)} 开，${state}${drift}。理由：${p.reason}`
}

const openSidePath: PassTool = {
  definition: {
    type: 'function',
    function: {
      name: 'OpenSidePath',
      description:
        '开小道：电脑上有锁在执行时，临时放行被锁住的某一个应用或网站。' +
        '只有主人自己开口要用、并且说了为什么现在要用它，才能调；主人没说理由就先问理由，不要替主人编。' +
        '放行期间判断模型每分钟照这个理由看一次主人在看什么，跑偏了系统会通知你去问主人。' +
        '主人标了「不许开小道」的会被拒绝，照实告诉主人，不要换个说法再试。' +
        '同一样东西已经开着小道时再调一次 = 换成更准的理由（主人解释了为什么刚才那段内容是正当的）。每条小道都记着理由，主人晚上复盘看得到。',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: '放行什么：应用写 exe 名（如 chat-app.exe），网站写域名（如 video.example.com）。锁着哪些看背景里「电脑上现在的锁」' },
          reason: { type: 'string', description: '主人说的理由，照主人的原意写具体（要用它做哪件事），判断模型拿它当标准' },
          kind: { type: 'string', enum: ['app', 'site'], description: '应用还是网站；不传会按 target 的样子猜' },
        },
        required: ['target', 'reason'],
      },
    },
  },
  async execute(args) {
    const target = text(args.target)
    const reason = text(args.reason)
    if (!target || !reason) throw new Error('要有 target 和 reason')
    const kind = args.kind === 'app' || args.kind === 'site' ? args.kind : undefined
    const pass = await openPass(target, reason, kind)
    return `小道开着了：${pass.target}（id ${pass.id}），理由「${pass.reason}」。判断模型会每分钟照这个理由看一次；主人用完了，用 CloseSidePath 收回。`
  },
}

const closeSidePath: PassTool = {
  definition: {
    type: 'function',
    function: {
      name: 'CloseSidePath',
      description: '收回一条开着的小道，那个应用 / 网站重新锁上。主人说用完了、或问过以后理由说不通时用。',
      parameters: {
        type: 'object',
        properties: { target: { type: 'string', description: '小道的 id，或放行的那个应用 / 网站的名字' } },
        required: ['target'],
      },
    },
  },
  async execute(args) {
    const ref = text(args.target).toLowerCase()
    if (!ref) throw new Error('要说收回哪一条')
    const open = await fetchPasses()
    const hit = open.find((p) => p.id === ref) ?? open.find((p) => p.target.toLowerCase() === ref) ?? open.find((p) => p.target.toLowerCase().includes(ref))
    if (!hit) return open.length === 0 ? '现在没有开着的小道' : `没找到「${ref}」。开着的有：\n${open.map(passLine).join('\n')}`
    const pass = await closePass(hit.id)
    return `已收回：${pass.target} 重新锁上了`
  },
}

const getSidePaths: PassTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetSidePaths',
      description: '看某一天开过哪些小道：放行了什么、理由、开了多久、怎么收的、被判断模型看成跑偏几次。复盘时用。',
      parameters: {
        type: 'object',
        properties: { date: { type: 'string', description: '日期 YYYY-MM-DD，不传 = 今天' } },
      },
    },
  },
  async execute(args) {
    const day = text(args.date) || today()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('date 要写成 YYYY-MM-DD')
    const list = await fetchPasses(day)
    return list.length === 0 ? `${day} 没开过小道` : `${day} 开过的小道：\n${list.map(passLine).join('\n')}`
  },
}

export const PASS_TOOLS: readonly PassTool[] = [openSidePath, closeSidePath, getSidePaths]
