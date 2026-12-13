// ══════════════════════════════════════════════
// Fairy 的笔记工具：读笔记（搜、读一页、找锚点句）+ 提议往笔记里记一条（主人在聊天栏里的选择题上定）
//   + 主人明确让它改某一句锚点句时直接改（UpdateAnchorSentence）。
//   笔记是所有文字的底座（components/notes/，后端 notes.rs）。主人自己的想法记不记、记成哪句由主人定（ProposeNote）；
//   整理原文（视频、文章）、建锚点、写「原文说它什么」的锚点句由 Fairy 直接写，工具在 agent-tools-anchors.ts。
//   手机端是 mobile lib/agent/tools/note-tools.ts：读的三个连不上电脑时读手机上的笔记镜像，ProposeNote 不带协议。
// ══════════════════════════════════════════════

import { blocksToText } from '../../components/notes/note-model'
import { fetchAnchorSentences, fetchNotePage, findSentences, searchNotes, updateLooseSentence } from '../notes-api'
import { retitleOutlineBlock } from '../../components/notes/anchor-outline'
import { fetchProtocols } from '../protocol-api'
import type { ToolDefinition } from '../llm/types'
import { CATEGORY_LABEL, proposeNote, type SentenceCategory } from './note-proposals'

export interface NoteTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const SEARCH_LIMIT = 12
const PAGE_MAX_CHARS = 6000
const FIND_DEFAULT = 30
const FIND_MAX = 80

const KIND_LABEL: Readonly<Record<string, string>> = {
  page: '页面',
  anchor: '锚点',
  thought: '想法卡片',
  context: '语境',
}

const CATEGORIES: readonly SentenceCategory[] = ['motive', 'view', 'practice']
const CATEGORY_DESC = 'motive 动机（想要什么）/ view 观点（怎么看）/ practice 实践（怎么做）'

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asCategory(value: unknown): SentenceCategory | null {
  const s = text(value)
  return CATEGORIES.find((c) => c === s) ?? null
}

// ── SearchNotes ──

const searchNotesTool: NoteTool = {
  definition: {
    type: 'function',
    function: {
      name: 'SearchNotes',
      description:
        '在主人的笔记里全文搜索。笔记里有：主人写的页面、想法卡片（主人自己的话）、锚点（一个词一页，底下是锚点句）、语境页（视频转录等原文）。' +
        '主人问「我以前怎么说的」「我记过什么」时用它。只要锚点句用 FindAnchorSentences 更准。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要找的字' },
        },
        required: ['query'],
      },
    },
  },
  async execute(args) {
    const query = text(args.query)
    if (!query) return '请给出要找的字（query）'
    const hits = (await searchNotes(query)).filter((h) => h.deletedAt === null).slice(0, SEARCH_LIMIT)
    if (hits.length === 0) return `笔记里没有找到「${query}」`
    return hits
      .map((h) => `- [${KIND_LABEL[h.kind] ?? h.kind}] ${h.title || '（没有标题）'}（page_id ${h.id}）\n  ${h.snippet.replace(/\s+/g, ' ').trim()}`)
      .join('\n')
  },
}

// ── ReadNotePage ──

const readNotePageTool: NoteTool = {
  definition: {
    type: 'function',
    function: {
      name: 'ReadNotePage',
      description: '读笔记里的一页正文（纯文字）。page_id 从 SearchNotes 或 FindAnchorSentences 的结果里拿。太长的页面只给开头一段。',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string', description: '页面 id' },
        },
        required: ['page_id'],
      },
    },
  },
  async execute(args) {
    const id = text(args.page_id)
    if (!id) return '请给出页面 id（page_id）'
    const page = await fetchNotePage(id)
    const body = blocksToText(page.content)
    const clipped = body.length > PAGE_MAX_CHARS ? `${body.slice(0, PAGE_MAX_CHARS)}\n…（后面还有 ${body.length - PAGE_MAX_CHARS} 字没列）` : body
    return `[${KIND_LABEL[page.kind] ?? page.kind}] ${page.title || '（没有标题）'}\n\n${clipped || '（这一页还没有字）'}`
  },
}

// ── FindAnchorSentences ──

const findAnchorSentencesTool: NoteTool = {
  definition: {
    type: 'function',
    function: {
      name: 'FindAnchorSentences',
      description:
        '在主人已经写下的锚点句里找。锚点句是主人用自己的话写的一句完整意思，挂在某个锚点（词）底下，分三类：' +
        `${CATEGORY_DESC}。` +
        '给协议找来源愿景（动机）、支持观点（观点）、行动指南（实践）时用它；想知道主人对某件事想要什么、怎么看、怎么做也用它。' +
        '结果里的 anchor_id 和 sentence_id 在关联到协议时要原样用。',
      parameters: {
        type: 'object',
        properties: {
          category: { type: 'string', enum: [...CATEGORIES], description: `只要哪一类；不填 = 三类都要。${CATEGORY_DESC}` },
          query: { type: 'string', description: '按字筛：句子里或锚点名里有这几个字的。不填 = 不筛，最近改过的在前' },
          limit: { type: 'number', description: `最多要几句，默认 ${FIND_DEFAULT}，最多 ${FIND_MAX}` },
        },
        required: [],
      },
    },
  },
  async execute(args) {
    const category = asCategory(args.category)
    const query = text(args.query)
    const limit = Math.min(FIND_MAX, Math.max(1, Math.floor(typeof args.limit === 'number' ? args.limit : FIND_DEFAULT)))
    const hits = await findSentences({ category: category ?? undefined, query: query || undefined, limit })
    if (hits.length === 0) {
      const scope = [category ? `${CATEGORY_LABEL[category]}类` : '', query ? `带「${query}」的` : ''].filter(Boolean).join('、')
      return `没有找到${scope}锚点句`
    }
    return hits
      .map((h) => {
        const label = asCategory(h.category)
        return `- 〔${label ? CATEGORY_LABEL[label] : '没标类别'}〕#${h.anchorTitle}：${h.text}（anchor_id ${h.anchorId}，sentence_id ${h.blockId}）`
      })
      .join('\n')
  },
}

// ── UpdateAnchorSentence ──

const updateAnchorSentenceTool: NoteTool = {
  definition: {
    type: 'function',
    function: {
      name: 'UpdateAnchorSentence',
      description:
        '改一句锚点句的字（整句换掉）。只在主人明确让你改某一句时用。' +
        'sentence_id 和 anchor_id 从 GetThoughtCards（卡片下面的锚点句）或 FindAnchorSentences 的结果里拿：' +
        '已经归到锚点底下的句子两个都要传；还没归到锚点的（结果里写着「还没归到锚点」）只传 sentence_id。' +
        '锚点句是一句带姿态的完整短句，用主人的词，不拔高、不加他没说的意思。改完把新句子念给主人确认。',
      parameters: {
        type: 'object',
        properties: {
          sentence_id: { type: 'string', description: '要改的那一句的 sentence_id' },
          anchor_id: { type: 'string', description: '它在哪个锚点底下（anchor_id）；还没归到锚点的不传' },
          new_text: { type: 'string', description: '改好的整句' },
        },
        required: ['sentence_id', 'new_text'],
      },
    },
  },
  async execute(args) {
    const sentenceId = text(args.sentence_id)
    const anchorId = text(args.anchor_id)
    const newText = text(args.new_text)
    if (!sentenceId || !newText) return '缺少参数：sentence_id 或 new_text'
    if (!anchorId) {
      try {
        await updateLooseSentence(sentenceId, { text: newText })
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e)
        return `没改成：${why}。如果这一句已经归到锚点底下，带上它的 anchor_id 再调一次`
      }
      return `已改好这句（还没归到锚点）：${newText}`
    }
    const sentences = await fetchAnchorSentences(anchorId)
    if (!sentences.some((s) => s.blockId === sentenceId)) {
      return '这个锚点底下没有这一句（可能挪走或删掉了）。先用 FindAnchorSentences 重新找到它的 anchor_id 和 sentence_id'
    }
    await retitleOutlineBlock(anchorId, sentenceId, newText)
    return `已改好这句锚点句：${newText}`
  },
}

// ── ProposeNote ──

const proposeNoteTool: NoteTool = {
  definition: {
    type: 'function',
    function: {
      name: 'ProposeNote',
      description:
        '提议把主人的一句话记进笔记。调用后聊天栏里出现一道选择题，主人自己定：认下这句、不记，或者自己写一句。你不用等结果，主人选了会有通知。' +
        '整理一个视频 / 一篇文章、建锚点、补锚点句不用它，用 SaveAnchors 直接写。' +
        '两种时候用：' +
        '（一）主人自己把句子给出来了（比如念了一份协议，里面列了来源愿景、支持观点）：有几句提几句，text 用主人的原话，一个字不改、不嫌长、不合并。' +
        '（二）聊天里你听出主人说了属于他自己的东西——想要什么、对一件事怎么看、打算怎么做——而且值得以后再用到：这时一轮最多提一两条，拿不准就不提；闲聊、转述别人的话、一次性的安排不提。' +
        'kind=thought 记成想法卡片：text 用主人的原话，可以去掉口头语。' +
        'kind=sentence 记成锚点句：主人没给现成句子时由你拟一句完整的话（用他的词，不拔高、不加他没说的意思）；' +
        `category 选一类（${CATEGORY_DESC}）；anchor 是这句话挂在哪个词底下（两到六个字，有现成的锚点就用它的名字）。` +
        '这句话是某份协议的来路时带上 protocol（协议名或 protocol_id）：主人认下以后它自动关联到那份协议（动机 = 来源愿景，观点 = 支持观点，实践 = 行动指南），不用你再调 SaveProtocol。',
      parameters: {
        type: 'object',
        properties: {
          kind: { type: 'string', enum: ['thought', 'sentence'], description: 'thought 想法卡片 / sentence 锚点句' },
          text: { type: 'string', description: '要记的那句话' },
          category: { type: 'string', enum: [...CATEGORIES], description: `锚点句的类别（kind=sentence 必填）。${CATEGORY_DESC}` },
          anchor: { type: 'string', description: '锚点句挂在哪个词底下（kind=sentence 必填）' },
          protocol: { type: 'string', description: '认下后关联成哪份协议的来路（协议名或 protocol_id）；不是协议的来路就不填' },
        },
        required: ['kind', 'text'],
      },
    },
  },
  async execute(args) {
    const kind = text(args.kind) === 'sentence' ? 'sentence' : 'thought'
    const protocolKey = kind === 'sentence' ? text(args.protocol) : ''
    let protocol: { id: string; name: string } | null = null
    if (protocolKey) {
      const list = await fetchProtocols()
      protocol = list.find((p) => p.id === protocolKey) ?? list.find((p) => p.name.toLowerCase() === protocolKey.toLowerCase()) ?? null
      if (!protocol) return `没有叫「${protocolKey}」的协议。先用 SaveProtocol 把协议立起来（create=true），再提这一句`
    }
    const result = proposeNote({
      kind,
      text: text(args.text),
      category: kind === 'sentence' ? asCategory(args.category) ?? undefined : undefined,
      anchor: kind === 'sentence' ? text(args.anchor).replace(/^#/, '') : undefined,
      protocolId: protocol?.id,
      protocolName: protocol?.name,
    })
    if (typeof result === 'string') return result
    return '选择题已经摆在聊天栏里了（认下 / 不记 / 自己写一句）。不用把句子再念一遍，也不用等；主人选了以后你会收到通知。'
  },
}

export const NOTE_TOOLS: readonly NoteTool[] = [searchNotesTool, readNotePageTool, findAnchorSentencesTool, updateAnchorSentenceTool, proposeNoteTool]
