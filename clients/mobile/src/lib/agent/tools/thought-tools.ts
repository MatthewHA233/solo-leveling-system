// ══════════════════════════════════════════════
// Fairy 的想法卡片工具：查、记、改想法卡片（desktop src/lib/agent/agent-tools-thoughts.ts 的手机端）。
//   都读写笔记里的想法卡片。三种：批注（插在某一页原文里的一句话，card_id 是批注 id）、单独写的（自己一页，
//   card_id 是页面 id）、标成自己写的文章的页面（只能看，正文是模型写的梗概）。
//   记卡走旧的记卡入口（/api/context/cards + /api/context/bindings），桌面端后端转进笔记：卡片是一页「单独写的」，
//   Fairy 拟的锚点句先挂在卡片上游离着，主人整理时再归到锚点底下。改锚点句的工具在 note-tools.ts（UpdateAnchorSentence）。
// 数据来源 ② 桌面端：笔记只在桌面端，手机上有一份镜像（lib/notes/notes-sync.ts）。
//
// 和 desktop 的不同都是因为隔着局域网：
//   · GetThoughtCards 连不上电脑时读手机上的镜像，结果里写明是副本、截至哪次同步；改卡还是要连上电脑
//   · CreateThoughtCard 两步之间断开时明确告诉模型卡已经建好，别再建一张
//   · 时间按年月日时分秒自己拆，不靠 Hermes 解析「2026-12-09 10:20:00」
//   · 写完发 CONTEXT_UPDATED_EVENT（桌面端是 solevup:context-updated 窗口事件），镜像收到就拉一轮
// ══════════════════════════════════════════════

import { DeviceEventEmitter } from 'react-native'
import {
  addBinding,
  addContextCard,
  isDesktopUnreachable,
  updateContextCard,
  type AnchorCategory,
} from '../../desktop-api'
import { fetchThoughts, type CardSentence, type ThoughtCard } from '../../notes-api'
import { ensureNotesLoaded, getNotesSnapshot } from '../../notes/notes-sync'
import { rewriteThoughtOnPage } from '../../../components/notes/thought-remove'
import { CONTEXT_UPDATED_EVENT } from '../../ai/anchor-outbox'
import type { Tool } from './types'

/** 一次拉多少张（后端一页最多 500） */
const PAGE_SIZE = 500
/** 最多翻几页 */
const MAX_PAGES = 10
/** 一次最多列几张 */
const SHOW_MAX = 20
/** 涂过的原文列出来最多多少字 */
const QUOTE_SHOW = 160
/** CreateThoughtCard 一次最多挂几句锚点句 */
const MAX_SENTENCES = 3

const CATEGORY_NAME: Readonly<Record<string, string>> = { motive: '动机', view: '观点', practice: '实践' }
const VALID_CATEGORIES: readonly AnchorCategory[] = ['motive', 'view', 'practice']

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 全部想法卡片，最近的在前 */
async function fetchAllThoughts(): Promise<ThoughtCard[]> {
  const out: ThoughtCard[] = []
  let before: string | undefined
  for (let i = 0; i < MAX_PAGES; i += 1) {
    const page = await fetchThoughts({ before, limit: PAGE_SIZE })
    out.push(...page)
    if (page.length < PAGE_SIZE) break
    before = page[page.length - 1].createdAt
  }
  return out
}

function clock(ms: number): string {
  const d = new Date(ms)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${p(d.getHours())}:${p(d.getMinutes())}`
}

/** 查卡用：电脑连得上读电脑上的；连不上、手机上有副本就读副本，note 是要写在结果最前面的说明 */
async function readableThoughts(): Promise<{ cards: ThoughtCard[]; note: string }> {
  try {
    return { cards: await fetchAllThoughts(), note: '' }
  } catch (e) {
    if (!isDesktopUnreachable(e)) throw e
    await ensureNotesLoaded()
    const snap = getNotesSnapshot()
    if (snap.thoughts.length === 0) throw e
    const at = snap.status.lastSyncAt
    return {
      cards: [...snap.thoughts],
      note: `（电脑连不上，下面是手机上的副本${at ? `，截至 ${clock(at)} 那次同步` : ''}；要改卡得等连上电脑）\n\n`,
    }
  }
}

/** 按 card_id 找一张（完整 id 或前缀）；找不到或前缀撞了返回要告诉模型的话 */
async function findCard(cardId: string): Promise<ThoughtCard | string> {
  const all = await fetchAllThoughts()
  const exact = all.find((c) => c.id === cardId)
  if (exact) return exact
  const hits = all.filter((c) => c.id.startsWith(cardId))
  if (hits.length === 0) return `找不到 card_id 为 ${cardId} 的想法卡片（先用 GetThoughtCards 查）`
  if (hits.length > 1) return `card_id 前缀 ${cardId} 对上了好几张，请用完整 id`
  return hits[0]
}

/** keyword：一个字符串或一组（取并集），不分大小写的子串 */
function matchesKeyword(card: ThoughtCard, keyword: unknown): boolean {
  const words = (Array.isArray(keyword) ? keyword : [keyword])
    .filter((k): k is string => typeof k === 'string')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
  if (words.length === 0) return true
  const fields = [card.text, card.quote, card.title, card.contextTitle, card.id, ...card.sentences.map((s) => s.text)]
    .map((f) => f.toLowerCase())
  return words.some((w) => fields.some((f) => f.includes(w)))
}

/** 笔记里的时间是本地时间「2026-12-09 10:20:00」；拆开按本地时间拼，解析不了当成刚才 */
function createdMs(card: ThoughtCard): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(card.createdAt)
  if (!m) return Date.now()
  const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0)).getTime()
  return Number.isNaN(t) ? Date.now() : t
}

function whereLabel(c: ThoughtCard): string {
  if (c.origin === 'inline') return `批注，写在《${c.contextTitle || '某一页'}》里`
  if (c.origin === 'article') return `标成自己写的文章《${c.title || '没有标题'}》（下面是梗概）`
  return c.contextPageId ? `单独写的，关联《${c.contextTitle}》` : '单独写的'
}

function sentenceLine(s: CardSentence): string {
  const category = CATEGORY_NAME[s.category] ?? '没标类别'
  const where = s.anchorId ? `#${s.anchorTitle}` : '还没归到锚点'
  return `    〔${category}〕${where}：${s.text}（sentence_id ${s.id}${s.anchorId ? `，anchor_id ${s.anchorId}` : ''}）`
}

function cardBlock(c: ThoughtCard): string {
  const quote = c.quote || c.around
  const lines = [
    `card_id: ${c.id}`,
    `  ${c.createdAt.slice(0, 16)} · ${whereLabel(c)}`,
    ...(quote ? [`  对着的原文：${quote.length > QUOTE_SHOW ? `${quote.slice(0, QUOTE_SHOW)}…` : quote}`] : []),
    `  正文：${c.text || '（还没写字）'}`,
    ...(c.sentences.length > 0 ? ['  锚点句：', ...c.sentences.map(sentenceLine)] : []),
  ]
  return lines.join('\n')
}

// ── GetThoughtCards ──

export const getThoughtCards: Tool = {
  desktop: { read: '想法卡片' },
  definition: {
    type: 'function',
    function: {
      name: 'GetThoughtCards',
      description:
        '查询主人的想法卡片（主人也可能叫它 memo / 想法 / 沉淀 / 卡片，都是同一个东西，存在笔记的「想法卡片」里，不是文件）。' +
        '三种都在：批注（插在某一页原文里的一句话，带着它对着的那段原文）、单独写的、标成自己写的文章的页面。' +
        '返回每张卡的 card_id、时间、在哪、正文，和卡片下面的锚点句（带 sentence_id / anchor_id，改锚点句时原样用）。' +
        '主人说"改一下我那条想法/memo"时，先用这个找到目标卡，再用 UpdateThoughtCard 修改。' +
        '已知 card_id（如系统提示里"主人当前选中的卡片"）就传 card_id 直查，不要把 id 塞进 keyword。' +
        'keyword 可传字符串或字符串数组（取并集）。返回"没有匹配的想法卡片"则换更宽泛的词试一次，仍没有就如实告知。',
      parameters: {
        type: 'object',
        properties: {
          card_id: { type: 'string', description: '按 card_id 直查单张卡（完整 id 或前缀）。已知 id 时优先用这个' },
          keyword: {
            description: '按正文、对着的原文、锚点句、所在页面的标题过滤（不分大小写的子串）。可以是字符串或字符串数组（数组取并集）',
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
          },
          days: { type: 'number', description: '只看最近 N 天，缺省看全部' },
        },
        required: [],
      },
    },
  },
  async execute(args) {
    const loaded = await readableThoughts()
    let cards = loaded.cards
    if (typeof args.days === 'number' && args.days > 0) {
      const cutoff = Date.now() - args.days * 86_400_000
      cards = cards.filter((c) => createdMs(c) >= cutoff)
    }
    const cardId = text(args.card_id)
    if (cardId) cards = cards.filter((c) => c.id.startsWith(cardId))
    cards = cards.filter((c) => matchesKeyword(c, args.keyword))
    if (cards.length === 0) return `${loaded.note}没有匹配的想法卡片`
    const more = cards.length > SHOW_MAX ? `\n\n（共 ${cards.length} 张，只列了最近的 ${SHOW_MAX} 张，可用 keyword 或 days 缩小范围）` : ''
    return loaded.note + cards.slice(0, SHOW_MAX).map(cardBlock).join('\n\n') + more
  },
}

// ── CreateThoughtCard ──

export const createThoughtCard: Tool = {
  desktop: { write: '记想法卡片' },
  definition: {
    type: 'function',
    function: {
      name: 'CreateThoughtCard',
      description:
        '把主人刚说的某段值得长期记的话，主动沉淀成一张想法卡（存进笔记的「想法卡片」）。' +
        '日常聊天里会有后台自动沉淀，但当主人明确要求"帮我记下来 / 总结成想法卡 / 沉淀一下"、' +
        '或主人追问为何没记时，用本工具主动创建。' +
        '正文保持主人的原话风格、贴近原意，不要替换术语或加你的评论。' +
        'anchors 是从这段话提取的锚点句：10~30 字带姿态的完整短句（不是名词碎片、不带触发条件前缀），' +
        '按说话姿态归三类——motive(刺激·动机) / view(观点·看法) / practice(教程·实践)。锚点句先挂在卡片上，主人整理时再归到锚点底下。' +
        '只有真的调用本工具并收到"已记成"结果后，才能告诉主人记好了——绝不允许只口头宣称。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '想法卡正文（贴近主人原话，轻润色通顺即可）' },
          anchors: {
            type: 'array',
            description: `锚点句列表（0~${MAX_SENTENCES} 条）`,
            items: {
              type: 'object',
              properties: {
                keyword: { type: 'string', description: '10~30 字带姿态的完整锚点句' },
                category: { type: 'string', enum: [...VALID_CATEGORIES], description: '锚点三类' },
              },
              required: ['keyword', 'category'],
            },
          },
          source_card_id: { type: 'string', description: '可选：这段话源于哪个 B 站视频，传它的 BV 号（系统提示里"主人当前选中的卡片"是视频时，它的 card_id 就是 BV 号）。传了卡片会关联到那个视频的语境页' },
          quote: { type: 'string', description: '可选：主人是听到 / 看到哪段原文才这么说的（视频转录里的一两句，照原文抄），放在卡片最上面' },
        },
        required: ['text'],
      },
    },
  },
  async execute(args) {
    const body = text(args.text)
    if (!body) return '缺少参数：text'
    const sourceCardId = text(args.source_card_id) || undefined
    const quote = text(args.quote) || undefined
    const anchors = Array.isArray(args.anchors)
      ? args.anchors.flatMap((x) => {
          if (!x || typeof x !== 'object') return []
          const o = x as Record<string, unknown>
          const keyword = text(o.keyword)
          const category = o.category as AnchorCategory
          return keyword && VALID_CATEGORIES.includes(category) ? [{ keyword, category }] : []
        }).slice(0, MAX_SENTENCES)
      : []

    const cardId = await addContextCard(body, undefined, undefined, sourceCardId, quote)
    if (anchors.length > 0) {
      // 后端把这些句子挂到卡片上游离着
      try {
        await addBinding({ card_id: cardId, start_pos: 0, end_pos: body.length, selected_text: body, user_speech: body, anchors })
      } catch (e) {
        // 卡已经建好了。这里按普通失败返回的话，模型会以为没记上再建一张
        DeviceEventEmitter.emit(CONTEXT_UPDATED_EVENT)
        const reason = e instanceof Error ? e.message : String(e)
        return `已记成想法卡片 ${cardId.slice(0, 8)}，但挂锚点句时失败（${reason}），锚点句可能没有挂上。不要重复记这张卡，如实告诉主人。正文：\n${body}`
      }
    }
    DeviceEventEmitter.emit(CONTEXT_UPDATED_EVENT)
    const kw = anchors.map((a) => a.keyword).join('、')
    return `已记成想法卡片 ${cardId.slice(0, 8)}${kw ? `（锚点句：${kw}）` : ''}，正文：\n${body}`
  },
}

// ── UpdateThoughtCard ──

export const updateThoughtCard: Tool = {
  desktop: { write: '改想法卡片' },
  definition: {
    type: 'function',
    function: {
      name: 'UpdateThoughtCard',
      description:
        '修改一张想法卡的话（全文替换）。先用 GetThoughtCards 找到目标卡拿到 card_id，' +
        '然后提供修改后的完整新正文——保持主人的原话风格，只改主人要求改的部分，不要顺手润色其他内容。' +
        '批注改的是它在原文里的那句话，它对着的原文不动；单独写的卡片最上面的引用不动；标成文章的页面不能用这个改。' +
        '修改正文不会自动更新锚点句（要改锚点句用 UpdateAnchorSentence）。' +
        '重要：只有真的调用本工具并收到"已更新"结果后，才能告诉主人改好了——绝不允许只口头宣称已修改。',
      parameters: {
        type: 'object',
        properties: {
          card_id: { type: 'string', description: '目标想法卡的 card_id（GetThoughtCards 返回的完整 id 或其前缀）' },
          new_text: { type: 'string', description: '修改后的完整新正文（全文替换）' },
        },
        required: ['card_id', 'new_text'],
      },
    },
  },
  async execute(args) {
    const cardId = text(args.card_id)
    const newText = text(args.new_text)
    if (!cardId || !newText) return '缺少参数：card_id 或 new_text'
    const card = await findCard(cardId)
    if (typeof card === 'string') return card
    if (card.origin === 'article') {
      return `这张是主人标成自己写的文章的页面《${card.title || '没有标题'}》，卡片上显示的是梗概，不能用这个改；要改文章请主人在那一页里改`
    }
    if (card.origin === 'inline') {
      await rewriteThoughtOnPage(card.pageId, card.id, newText)
    } else {
      await updateContextCard(card.id, newText)
    }
    DeviceEventEmitter.emit(CONTEXT_UPDATED_EVENT)
    return `已更新想法卡片 ${card.id.slice(0, 8)}（${whereLabel(card)}），新正文：\n${newText}`
  },
}

export const THOUGHT_TOOLS: readonly Tool[] = [getThoughtCards, createThoughtCard, updateThoughtCard]
