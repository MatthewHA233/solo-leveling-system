// ══════════════════════════════════════════════
// Fairy 给页面 / 锚点设图标：SetPageIcon（主人 2026-12-13：「让智能体联网搜索，给图标图片，比如火纹的那些角色的头像，
//   然后在锚点树状里面，可以看到图标的」）。
//   图标可以是 emoji，也可以是一张网上的图：给图片地址直接下，给网页地址（角色的 wiki 页）取它的主图（og:image），
//   后端 notes_web_image.rs 下下来存成那一页的附件，图标存 note-asset://…，各处由 PageIcon.tsx 画（裁成方块）。
//   找图的路子：WebSearch 查到角色在 wiki 上的页面（来源里带地址），把网页地址交给这里；
//   角色一览这种列表页先用 ReadWebPage（agent-tools-webpage.ts）读出每张图的地址。手机端还没有这个工具。
// ══════════════════════════════════════════════

import { announcePagesChanged } from '../../components/notes/notes-store'
import { isImageIcon } from '../../components/notes/page-icon'
import { fetchNotePages, fetchWebImage, updateNotePage, type NotePageMeta } from '../notes-api'
import type { ToolDefinition } from '../llm/types'

export interface IconTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const ITEMS_MAX = 30
/** 同时取几张图 */
const FETCH_PARALLEL = 4
const EMOJI_MAX_CHARS = 8

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

interface IconItem {
  readonly page: string
  readonly imageUrl: string
  readonly emoji: string
  readonly clear: boolean
}

function parseItems(v: unknown): IconItem[] {
  if (!Array.isArray(v)) return []
  return v.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return []
    const o = raw as Record<string, unknown>
    const page = text(o.page).replace(/^#/, '')
    return page ? [{ page, imageUrl: text(o.image_url), emoji: text(o.emoji), clear: o.clear === true }] : []
  })
}

/** 页面：给 id 按 id 找；给名字找同名的（锚点优先），几个同名时让它带 id 再来 */
function resolvePage(key: string, pages: readonly NotePageMeta[]): NotePageMeta | string {
  const live = pages.filter((p) => p.deletedAt === null)
  const byId = live.find((p) => p.id === key)
  if (byId) return byId
  const named = live.filter((p) => p.title.trim().toLowerCase() === key.toLowerCase())
  const anchors = named.filter((p) => p.kind === 'anchor')
  const pick = anchors.length > 0 ? anchors : named
  if (pick.length === 1) return pick[0]
  if (pick.length === 0) return `没有叫「${key}」的页面或锚点（也不是 page_id）`
  const where = (p: NotePageMeta) => live.find((x) => x.id === p.parentId)?.title ?? '顶层'
  return `有 ${pick.length} 个叫「${key}」的，请带 id 再来：${pick.map((p) => `在「${where(p)}」底下的（${p.id}）`).join('、')}`
}

async function setOne(item: IconItem, pages: readonly NotePageMeta[]): Promise<string> {
  const page = resolvePage(item.page, pages)
  if (typeof page === 'string') return `✗ ${item.page}：${page}`
  const name = page.title || item.page
  if (item.clear) {
    await updateNotePage(page.id, { icon: '' })
    return `✓ ${name}：图标去掉了`
  }
  if (item.imageUrl) {
    try {
      const img = await fetchWebImage(item.imageUrl, page.id)
      await updateNotePage(page.id, { icon: img.url })
      const from = img.pageUrl ? `网页「${img.pageTitle ?? img.pageUrl}」的主图（${img.foundBy ?? '主图'}）` : '图片地址'
      const size = img.width && img.height ? `，${img.width}×${img.height}` : ''
      const tall = img.width && img.height && (img.width / img.height > 1.8 || img.height / img.width > 1.8)
        ? '；图很长，裁成方块只剩中间一块，不像头像的话换一张' : ''
      return `✓ ${name}：换成了${from}${size}${tall}`
    } catch (e) {
      return `✗ ${name}：取图失败：${e instanceof Error ? e.message : String(e)}`
    }
  }
  if (item.emoji) {
    if (isImageIcon(item.emoji) || [...item.emoji].length > EMOJI_MAX_CHARS) return `✗ ${name}：emoji 只能是一个表情；图片地址放 image_url`
    await updateNotePage(page.id, { icon: item.emoji })
    return `✓ ${name}：图标换成 ${item.emoji}`
  }
  return `✗ ${name}：没给 image_url、emoji 或 clear`
}

/** 按顺序跑完，同时最多跑 FETCH_PARALLEL 个 */
async function runLimited<T, R>(list: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(list.length)
  let next = 0
  const worker = async () => {
    while (next < list.length) {
      const i = next++
      out[i] = await fn(list[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker))
  return out
}

const setPageIconTool: IconTool = {
  definition: {
    type: 'function',
    function: {
      name: 'SetPageIcon',
      description:
        '给笔记的页面或锚点设图标，一次可以设一批（最多 30 个）。图标可以是一张网上的图（角色头像之类），也可以是 emoji，也可以去掉。' +
        'image_url 可以是图片地址，也可以是网页地址：给网页就取它的主图（og:image），比如角色在 wiki 上的页面（fandom、萌娘百科、官方角色页）。' +
        '找图的路子：先 WebSearch 查到这个角色在 wiki 上的页面，把来源里的网页地址给这里；一个取不到就换一个来源。' +
        '列表页（角色一览、图鉴）的主图不是某个角色的头像：先用 ReadWebPage 读出页面上每张图的地址和名字，再把图片地址给这里。' +
        '图在各处裁成方块显示（侧栏、标题、锚点树状图），头像、立绘的脸最合适；主人让设图标时直接设，不用先问。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: '要设图标的页面，每项给 page 和 image_url / emoji / clear 其中之一',
            items: {
              type: 'object',
              properties: {
                page: { type: 'string', description: '页面的 page_id / 锚点的 anchor_id，或者名字（同名时锚点优先）' },
                image_url: { type: 'string', description: '图片地址，或者网页地址（取它的主图）' },
                emoji: { type: 'string', description: '一个 emoji' },
                clear: { type: 'boolean', description: 'true = 去掉图标' },
              },
              required: ['page'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  async execute(args) {
    const items = parseItems(args.items)
    if (items.length === 0) return '请给出 items（每项 page + image_url / emoji / clear）'
    if (items.length > ITEMS_MAX) return `一次最多 ${ITEMS_MAX} 个，分几次设`
    const pages = await fetchNotePages()
    const lines = await runLimited(items, FETCH_PARALLEL, (it) => setOne(it, pages))
    if (lines.some((l) => l.startsWith('✓'))) announcePagesChanged()
    return lines.join('\n')
  },
}

export const ICON_TOOLS: readonly IconTool[] = [setPageIconTool]
