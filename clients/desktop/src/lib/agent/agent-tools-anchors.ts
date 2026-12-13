// ══════════════════════════════════════════════
// Fairy 自己整理原文、建锚点的工具（主人 2026-12-13：「都能让 fairy 在调用工具的过程中自主做完所有事」）。
//   读：ReadPageBlocks（一页按块读，带块 id 和已经标上的锚点）、GetAnchorTree（一个锚点底下的整棵树）
//   写：SaveAnchors（成批建锚点 + 锚点句 + 把原文的词标过去）、UpdateAnchor（改名、别的说法、挪位置）、
//       LinkAnchorInText（单独标一处）、ReplaceInPage（改原文里转错的字，标记跟着字走）
//   做法照主人自己整理视频的样子：领域 → 分组锚点 → 一个个锚点，锚点句是「原文说它什么」，原文那个词标到那一句；
//   原文写法和锚点名不一样时，那个写法记成锚点的别的说法（主人说的「关键词重命名」）。
//   和 ProposeNote 的分工：主人自己的想法、聊天里听出来的话还走选择题；整理原文、建锚点由 Fairy 直接写。
//   写的逻辑在 components/notes/anchor-build.ts、anchor-cite.ts、page-replace.ts。手机端还没有这一组。
// ══════════════════════════════════════════════

import { buildAnchors, linkInText, type AnchorInput, type AnchorOutcome, type SentenceInput, type SourceSpot } from '../../components/notes/anchor-build'
import { toOutline, type OutlineNode } from '../../components/notes/anchor-outline'
import { replaceInPage } from '../../components/notes/page-replace'
import { isImageIcon } from '../../components/notes/page-icon'
import { announcePageReplaced, announcePagesChanged } from '../../components/notes/notes-store'
import { fetchNotePage, fetchNotePages, moveNotePage, updateNotePage, type NotePageMeta } from '../notes-api'
import type { ToolDefinition } from '../llm/types'
import { CATEGORY_LABEL, type SentenceCategory } from './note-proposals'

export interface AnchorTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const BLOCKS_DEFAULT = 40
const BLOCKS_MAX = 100
const TREE_MAX_ANCHORS = 200
const SAVE_MAX_ANCHORS = 80
const SENTENCES_PER_ANCHOR_MAX = 8
const NAME_MAX_CHARS = 40
const SENTENCE_MAX_CHARS = 200
const CATEGORIES: readonly SentenceCategory[] = ['motive', 'view', 'practice']

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(text).filter(Boolean) : [])
const isAnchor = (p: NotePageMeta) => p.kind === 'anchor' && p.deletedAt === null

function asCategory(v: unknown): string {
  const s = text(v)
  return CATEGORIES.find((c) => c === s) ?? ''
}

function asSpot(v: unknown): SourceSpot | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const spot = { pageId: text(o.page_id), blockId: text(o.block_id), word: text(o.word) }
  return spot.pageId && spot.blockId && spot.word ? spot : null
}

/** 锚点：给 id 就按 id 找；给名字就找同名的，几个同名时让它带 id 再来 */
function resolveAnchor(key: string, pages: readonly NotePageMeta[]): NotePageMeta | string {
  const byId = pages.find((p) => p.id === key && isAnchor(p))
  if (byId) return byId
  const named = pages.filter((p) => isAnchor(p) && p.title.trim().toLowerCase() === key.toLowerCase())
  if (named.length === 1) return named[0]
  if (named.length === 0) return `没有叫「${key}」的锚点（也不是锚点的 id）。先用 SearchNotes 或 GetAnchorTree 找到它`
  const where = (p: NotePageMeta) => pages.find((x) => x.id === p.parentId)?.title ?? '顶层'
  return `有 ${named.length} 个叫「${key}」的锚点，请带 anchor_id 再调：\n${named.map((p) => `- 在「${where(p)}」底下（anchor_id ${p.id}）`).join('\n')}`
}

// ── 共用的参数形状 ──

const SPOT_SCHEMA = {
  type: 'object',
  description: '原文里说到它的地方',
  properties: {
    page_id: { type: 'string', description: '原文那一页的 page_id' },
    block_id: { type: 'string', description: 'ReadPageBlocks 给的块 id' },
    word: { type: 'string', description: '那一块里实际写着的字（要和原文一字不差）' },
  },
  required: ['page_id', 'block_id', 'word'],
}

const SENTENCE_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: '锚点句：原文说它什么，一句完整的短话' },
    category: { type: 'string', enum: [...CATEGORIES], description: 'motive 动机 / view 观点 / practice 实践；评价、说法多半是 view' },
    source: { ...SPOT_SCHEMA, description: '原文里说到它的那个词：标上以后那个词就点到这一句' },
  },
  required: ['text'],
}

const LEAF_PROPS = {
  name: { type: 'string', description: '锚点名：规整后的叫法（人名用查到的正确写法）' },
  aliases: { type: 'array', items: { type: 'string' }, description: '别的说法（简称、旧译名、转错的写法）；source 里的字和名字不一样时会自动记上' },
  sentences: { type: 'array', items: SENTENCE_SCHEMA, description: '挂在这个锚点底下的锚点句' },
  source: { ...SPOT_SCHEMA, description: '只把原文这个词标成这个锚点、不点到哪一句时用（比如分组名）' },
}

// ── ReadPageBlocks ──

function clock(sec: unknown): string {
  const n = typeof sec === 'number' ? sec : Number(sec)
  if (!Number.isFinite(n) || n < 0) return ''
  const s = Math.floor(n)
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

interface RawBlock {
  id?: string
  type?: string
  props?: Record<string, unknown>
  content?: unknown
  children?: RawBlock[]
}

function flatten(blocks: readonly RawBlock[], out: RawBlock[] = []): RawBlock[] {
  for (const b of blocks) {
    out.push(b)
    flatten(b.children ?? [], out)
  }
  return out
}

/** 一块的字：标了锚点的词写成【词→#锚点】，点到了句子的加「·句」 */
function blockLine(b: RawBlock, titles: ReadonlyMap<string, string>): string {
  if (!Array.isArray(b.content)) return b.content ? '（表格等，略）' : ''
  return b.content.map((c) => {
    const run = c as { type?: string; text?: unknown; styles?: Record<string, unknown>; props?: Record<string, unknown> }
    const mark = run.styles?.anchorHl
    if (run.type === 'text' && typeof mark === 'string') {
      const [anchorId, sentenceId] = mark.split(' ')
      return `【${String(run.text ?? '')}→#${titles.get(anchorId) ?? '已删的锚点'}${sentenceId ? '·句' : ''}】`
    }
    if (run.type === 'anchorRef') return `【#${titles.get(String(run.props?.anchorId ?? '')) ?? '锚点'}】`
    return typeof run.text === 'string' ? run.text : ''
  }).join('')
}

const readPageBlocksTool: AnchorTool = {
  definition: {
    type: 'function',
    function: {
      name: 'ReadPageBlocks',
      description:
        '按块读笔记里的一页（视频的语境页、文章……），每块带编号、block_id、转录的时间。已经标成锚点的词写成【词→#锚点】，点到了某句锚点句的带「·句」。' +
        '要改原文（ReplaceInPage）、标锚点（SaveAnchors / LinkAnchorInText）时用它拿 block_id。长的页分几次读：start 是从第几块开始。' +
        '注意 FindVideoTranscript 读的是转录原件，不会跟着笔记里的改动变；整理笔记看这一页。',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string', description: '页面 id（语境页的 id 可以用 SearchNotes 搜视频标题找到）' },
          start: { type: 'number', description: '从第几块开始（从 1 数），默认 1' },
          count: { type: 'number', description: `读几块，默认 ${BLOCKS_DEFAULT}，最多 ${BLOCKS_MAX}` },
        },
        required: ['page_id'],
      },
    },
  },
  async execute(args) {
    const id = text(args.page_id)
    if (!id) return '请给出页面 id（page_id）'
    const [page, pages] = await Promise.all([fetchNotePage(id), fetchNotePages()])
    const titles = new Map(pages.map((p) => [p.id, p.title]))
    const all = flatten(page.content as RawBlock[]).filter((b) => b.id)
    const start = Math.max(1, Math.floor(typeof args.start === 'number' ? args.start : 1))
    const count = Math.min(BLOCKS_MAX, Math.max(1, Math.floor(typeof args.count === 'number' ? args.count : BLOCKS_DEFAULT)))
    const slice = all.slice(start - 1, start - 1 + count)
    const source = page.sourceKind ? `，来源 ${page.sourceKind} ${page.sourceId ?? ''}` : ''
    const head = `${page.title || '（没有标题）'}（page_id ${page.id}${source}）共 ${all.length} 块`
    if (slice.length === 0) return `${head}，第 ${start} 块往后没有了`
    const lines = slice.map((b, i) => {
      const when = b.type === 'transcriptLine' ? ` ${clock(b.props?.start)}` : ''
      const kind = b.type && !['paragraph', 'transcriptLine'].includes(b.type) ? ` [${b.type}]` : ''
      return `#${start + i} {${b.id}}${when}${kind} ${blockLine(b, titles)}`
    })
    const more = start - 1 + slice.length < all.length ? `\n…后面还有，下次 start=${start + slice.length}` : ''
    return `${head}，这里是第 ${start}–${start + slice.length - 1} 块：\n${lines.join('\n')}${more}`
  },
}

// ── GetAnchorTree ──

function outlineLines(nodes: readonly OutlineNode[], pad: string): string[] {
  return nodes.flatMap((n) => {
    const label = n.kind === 'topic'
      ? `？${n.text}（topic_id ${n.id}）`
      : `· ${CATEGORY_LABEL[n.category as SentenceCategory] ? `[${CATEGORY_LABEL[n.category as SentenceCategory]}] ` : ''}${n.text}（sentence_id ${n.id}）`
    return [`${pad}${label}`, ...outlineLines(n.kids, `${pad}  `)]
  })
}

async function treeLines(anchor: NotePageMeta, pages: readonly NotePageMeta[], pad: string, budget: { left: number }): Promise<string[]> {
  if (budget.left <= 0) return [`${pad}…（锚点太多，后面没列）`]
  budget.left -= 1
  const page = await fetchNotePage(anchor.id)
  const also = page.aliases.length > 0 ? ` 也叫：${page.aliases.join('、')}` : ''
  const icon = !anchor.icon ? '' : isImageIcon(anchor.icon) ? ' 图标：图片' : ` 图标：${anchor.icon}`
  const lines = [`${pad}#${anchor.title}（anchor_id ${anchor.id}）${also}${icon}`, ...outlineLines(toOutline(page.content as never), `${pad}    `)]
  const kids = pages.filter((p) => p.parentId === anchor.id && isAnchor(p)).sort((a, b) => a.sortOrder - b.sortOrder)
  for (const k of kids) lines.push(...await treeLines(k, pages, `${pad}  `, budget))
  return lines
}

const getAnchorTreeTool: AnchorTool = {
  definition: {
    type: 'function',
    function: {
      name: 'GetAnchorTree',
      description:
        '看一个锚点（或一个领域）底下的整棵树：下级锚点、各自的别的说法、话题（？问句）和锚点句（·句子），都带 id。' +
        '要照主人的样子往一个领域里补锚点前，先用它看主人已经建好的几个是什么样（分组怎么叫、锚点句写多长、用哪一类），再照着补，别重复建。',
      parameters: {
        type: 'object',
        properties: {
          anchor: { type: 'string', description: '锚点的 anchor_id 或名字（领域就是顶层的锚点）' },
        },
        required: ['anchor'],
      },
    },
  },
  async execute(args) {
    const key = text(args.anchor)
    if (!key) return '请给出锚点（anchor）'
    const pages = await fetchNotePages()
    const anchor = resolveAnchor(key, pages)
    if (typeof anchor === 'string') return anchor
    const lines = await treeLines(anchor, pages, '', { left: TREE_MAX_ANCHORS })
    return lines.join('\n')
  },
}

// ── SaveAnchors ──

function parseSentences(v: unknown): SentenceInput[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((s) => {
    const o = (s && typeof s === 'object' ? s : {}) as Record<string, unknown>
    const t = text(o.text).slice(0, SENTENCE_MAX_CHARS)
    return t ? [{ text: t, category: asCategory(o.category), source: asSpot(o.source) }] : []
  }).slice(0, SENTENCES_PER_ANCHOR_MAX)
}

function parseItems(v: unknown, depth: number): AnchorInput[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((raw) => {
    const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const name = text(o.name).replace(/^#/, '').slice(0, NAME_MAX_CHARS)
    if (!name) return []
    return [{
      name,
      aliases: strings(o.aliases),
      sentences: parseSentences(o.sentences),
      source: asSpot(o.source),
      children: depth < 2 ? parseItems(o.children, depth + 1) : [],
    }]
  })
}

const countItems = (items: readonly AnchorInput[]): number => items.reduce((n, i) => n + 1 + countItems(i.children), 0)

function outcomeLines(list: readonly AnchorOutcome[], pad: string, errors: string[]): string[] {
  return list.flatMap((o) => {
    const state = o.created ? '新建' : '原来就有'
    const sentences = o.sentenceIds.length > 0 ? ` 句子 ${o.sentenceIds.join('、')}${o.reused > 0 ? `（${o.reused} 句原来就有）` : ''}` : ''
    const also = o.aliasesAdded.length > 0 ? ` 记上别的说法：${o.aliasesAdded.join('、')}` : ''
    const linked = o.linked > 0 ? ` 原文标上 ${o.linked} 处` : ''
    errors.push(...o.linkErrors.map((e) => `#${o.name} ${e}`))
    return [`${pad}- #${o.name}（${state}，anchor_id ${o.id}）${sentences}${linked}${also}`, ...outcomeLines(o.children, `${pad}  `, errors)]
  })
}

const saveAnchorsTool: AnchorTool = {
  definition: {
    type: 'function',
    function: {
      name: 'SaveAnchors',
      description:
        '在笔记里成批建锚点、写锚点句，并把原文里说到它的词标过去。主人让你整理一个视频 / 一篇文章、建锚点、补锚点句时直接用，不用一条条问，做完把建了什么简单说一下。' +
        '照主人的样子来（先 GetAnchorTree 看他建好的那几个）：' +
        '锚点 = 一个词一页，名字用规整后的叫法（人名地名用查到的正确写法，分组沿用主人已经在用的叫法）；上下级靠 parent 和 children。' +
        '锚点句 = 原文在这里说它什么，一句完整的短话，只写原文的意思、不加原文没有的。' +
        'source = 原文里说到它的地方（page_id + ReadPageBlocks 给的 block_id + 那一块里一字不差的 word）：标上后原文那个词就指向这一句。' +
        'word 和锚点名不一样时（原文「C分级」、锚点「Rank C角色」），word 自动记成锚点的别的说法，不用另外写进 aliases。' +
        '同一个上级底下已有同名锚点会接着用、已有一模一样的句子不会再写一遍，所以分几次调、重调都安全。' +
        `一次最多 ${SAVE_MAX_ANCHORS} 个锚点（children 算在内）；原文很长就按分组分几次调。` +
        '原文里的人名是语音转错的，先 WebSearch 查对、用 ReplaceInPage 把原文改对，再用改对的字当 word。',
      parameters: {
        type: 'object',
        properties: {
          parent: { type: 'string', description: '挂在哪个锚点底下（anchor_id 或名字，领域就是顶层锚点）；不给 = 建成新的领域' },
          items: {
            type: 'array',
            description: '要建 / 补的锚点',
            items: {
              type: 'object',
              properties: {
                ...LEAF_PROPS,
                children: { type: 'array', description: '下级锚点（再往下一层；更深的另调一次，parent 填这一层的锚点）', items: { type: 'object', properties: LEAF_PROPS, required: ['name'] } },
              },
              required: ['name'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  async execute(args) {
    const items = parseItems(args.items, 1)
    if (items.length === 0) return '没有要建的锚点（items 里每一项至少要有 name）'
    const total = countItems(items)
    if (total > SAVE_MAX_ANCHORS) return `一次最多 ${SAVE_MAX_ANCHORS} 个锚点，这次有 ${total} 个。按分组分几次调`
    const parentKey = text(args.parent)
    let parentId: string | null = null
    let parentTitle = '顶层'
    if (parentKey) {
      const parent = resolveAnchor(parentKey, await fetchNotePages())
      if (typeof parent === 'string') return parent
      parentId = parent.id
      parentTitle = parent.title
    }
    const outcomes = await buildAnchors(parentId, items)
    const errors: string[] = []
    const lines = outcomeLines(outcomes, '', errors)
    const fresh = (list: readonly AnchorOutcome[]): number => list.reduce((n, o) => n + (o.created ? 1 : 0) + fresh(o.children), 0)
    const head = `在「${parentTitle}」底下处理了 ${total} 个锚点（新建 ${fresh(outcomes)} 个）：`
    const tail = errors.length > 0 ? `\n\n没标上的（核对 block_id 和 word 后可以用 LinkAnchorInText 补）：\n${errors.map((e) => `- ${e}`).join('\n')}` : ''
    return `${head}\n${lines.join('\n')}${tail}`
  },
}

// ── UpdateAnchor ──

const updateAnchorTool: AnchorTool = {
  definition: {
    type: 'function',
    function: {
      name: 'UpdateAnchor',
      description:
        '改一个锚点：改名（比如查到了人名的正确写法）、加减别的说法、挪到别的锚点底下。' +
        '改名时旧名字默认留作别的说法（keep_old_name），原文里还写着旧名字的地方照样找得到；原文的字要改用 ReplaceInPage。',
      parameters: {
        type: 'object',
        properties: {
          anchor: { type: 'string', description: '锚点的 anchor_id 或名字' },
          name: { type: 'string', description: '新名字；不改就不填' },
          keep_old_name: { type: 'boolean', description: '改名时旧名字记成别的说法，默认 true' },
          add_aliases: { type: 'array', items: { type: 'string' }, description: '加上的别的说法' },
          remove_aliases: { type: 'array', items: { type: 'string' }, description: '去掉的别的说法' },
          parent: { type: 'string', description: '挪到哪个锚点底下（anchor_id 或名字）；不挪就不填' },
        },
        required: ['anchor'],
      },
    },
  },
  async execute(args) {
    const pages = await fetchNotePages()
    const anchor = resolveAnchor(text(args.anchor), pages)
    if (typeof anchor === 'string') return anchor
    const page = await fetchNotePage(anchor.id)
    const name = text(args.name).replace(/^#/, '').slice(0, NAME_MAX_CHARS)
    const renamed = !!name && name !== page.title
    const extra = [...strings(args.add_aliases), ...(renamed && args.keep_old_name !== false ? [page.title] : [])]
    const drop = new Set(strings(args.remove_aliases).map((a) => a.toLowerCase()))
    const title = renamed ? name : page.title
    const aliases = [...page.aliases, ...extra]
      .filter((a, i, all) => a.toLowerCase() !== title.toLowerCase() && !drop.has(a.toLowerCase()) && all.findIndex((x) => x.toLowerCase() === a.toLowerCase()) === i)
    const aliasesChanged = aliases.join('\n') !== page.aliases.join('\n')
    if (renamed || aliasesChanged) {
      await updateNotePage(anchor.id, { ...(renamed ? { title } : {}), ...(aliasesChanged ? { aliases } : {}) })
      announcePageReplaced(anchor.id)
    }
    let moved = ''
    const parentKey = text(args.parent)
    if (parentKey) {
      const parent = resolveAnchor(parentKey, pages)
      if (typeof parent === 'string') return parent
      if (parent.id === anchor.id) return '不能挪到自己底下'
      const siblings = pages.filter((p) => p.parentId === parent.id && p.deletedAt === null).length
      await moveNotePage(anchor.id, parent.id, siblings)
      moved = `，挪到了「${parent.title}」底下`
    }
    if (renamed || moved) announcePagesChanged()
    if (!renamed && !aliasesChanged && !moved) return '没有要改的'
    return `已改好 #${title}（anchor_id ${anchor.id}）${renamed ? `，原名「${page.title}」` : ''}，别的说法：${aliases.join('、') || '（没有）'}${moved}`
  },
}

// ── LinkAnchorInText ──

const linkAnchorInTextTool: AnchorTool = {
  definition: {
    type: 'function',
    function: {
      name: 'LinkAnchorInText',
      description:
        '把原文某一块里的一个词标到已有的锚点上，可以点到它的某一句锚点句。补 SaveAnchors 没标上的、或者把原来只标了锚点（没点到句子、点到的句子已删）的词改指到某一句时用。' +
        'word 和锚点名不一样时自动记成锚点的别的说法。',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string', description: '原文那一页的 page_id' },
          block_id: { type: 'string', description: 'ReadPageBlocks 给的块 id' },
          word: { type: 'string', description: '那一块里一字不差的字' },
          anchor_id: { type: 'string', description: '标到哪个锚点' },
          sentence_id: { type: 'string', description: '点到这个锚点的哪一句；不填 = 只标锚点' },
        },
        required: ['page_id', 'block_id', 'word', 'anchor_id'],
      },
    },
  },
  async execute(args) {
    const spot = asSpot(args)
    const anchorId = text(args.anchor_id)
    if (!spot || !anchorId) return '缺少参数：page_id、block_id、word、anchor_id'
    const alias = await linkInText(spot, anchorId, text(args.sentence_id))
    return `已标上「${spot.word}」${text(args.sentence_id) ? '，点到了那一句' : ''}${alias ? `；「${alias}」记成了这个锚点的别的说法` : ''}`
  },
}

// ── ReplaceInPage ──

const replaceInPageTool: AnchorTool = {
  definition: {
    type: 'function',
    function: {
      name: 'ReplaceInPage',
      description:
        '把笔记一页里的一段字换成另一段：改语音转录里转错的人名、地名、术语（先 WebSearch 查到正确写法）。' +
        '已经标成锚点的字换了以后照样指向那个锚点。不给 block_id 就整页都换，所以 find 要够具体（至少两个字），别误伤别的词。' +
        '只改笔记里这一页，转录原件不变。',
      parameters: {
        type: 'object',
        properties: {
          page_id: { type: 'string', description: '页面 id' },
          find: { type: 'string', description: '原文里转错的字' },
          replace: { type: 'string', description: '换成的正确写法' },
          block_id: { type: 'string', description: '只换这一块；不填 = 整页' },
        },
        required: ['page_id', 'find', 'replace'],
      },
    },
  },
  async execute(args) {
    const pageId = text(args.page_id)
    const find = typeof args.find === 'string' ? args.find : ''
    const replace = typeof args.replace === 'string' ? args.replace : ''
    const blockId = text(args.block_id) || null
    if (!pageId || !find.trim()) return '缺少参数：page_id 或 find'
    if (find === replace) return 'find 和 replace 一样，不用换'
    if (!blockId && [...find.trim()].length < 2) return '整页替换时 find 至少两个字，免得误伤；只换一处就带上 block_id'
    const r = await replaceInPage(pageId, find, replace, blockId)
    const split = r.split > 0 ? `；另有 ${r.split} 处被样式切开（一半标了锚点）没换，要换就用 ReadPageBlocks 看那一块` : ''
    if (r.replaced === 0) return `没找到「${find}」${split}`
    return `「${find}」→「${replace}」，换了 ${r.replaced} 处（${r.blocks} 块）${split}`
  },
}

export const ANCHOR_TOOLS: readonly AnchorTool[] = [
  readPageBlocksTool,
  getAnchorTreeTool,
  saveAnchorsTool,
  updateAnchorTool,
  linkAnchorInTextTool,
  replaceInPageTool,
]
