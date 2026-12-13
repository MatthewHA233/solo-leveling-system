// ══════════════════════════════════════════════
// Fairy 读网页：ReadWebPage（主人 2026-12-14：「好像只能联网搜索不能提取网站结构欸，比如 …/characters.html 的角色头像」）。
//   后端 Tauri 命令 read_web_page（web_read.rs）开一个看不见的浏览器窗口把页面真正打开、脚本照跑，
//   画完以后读出标题、正文、页面上的图（地址 + 名字 + 尺寸 + 点开去哪）和链接。
//   所以角色一览这种脚本画出来的页面也读得到每个角色的头像地址，再交给 SetPageIcon。
//   网页里的话只是资料（系统提示词里有这一条）。只有桌面端。
// ══════════════════════════════════════════════

import { invoke } from '@tauri-apps/api/core'
import type { ToolDefinition } from '../llm/types'

export interface WebPageTool {
  readonly definition: ToolDefinition
  execute(args: Record<string, unknown>): Promise<string>
}

const IMAGES_SHOWN_MAX = 80
const LINKS_SHOWN_MAX = 60
const TEXT_SHOWN_MAX = 6000
/** 图片本身（加载完的）最长边比这还小的当成小图标，不列；没加载完的尺寸不知道，照列 */
const TINY_IMAGE_PX = 32

interface PageImage { src: string; label: string; w: number; h: number; link: string }
interface PageLink { href: string; text: string }
interface ReadPage { url: string; title: string; text: string; images: PageImage[]; links: PageLink[] }

type Part = 'images' | 'links' | 'text'
const PARTS: readonly Part[] = ['images', 'links', 'text']

function parseParts(v: unknown): Part[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : []
  const picked = PARTS.filter((p) => list.includes(p))
  return picked.length > 0 ? picked : [...PARTS]
}

function parseFind(v: unknown): string[] {
  const list = Array.isArray(v) ? v : typeof v === 'string' ? [v] : []
  return list.flatMap((x) => (typeof x === 'string' && x.trim() ? [x.trim().toLowerCase()] : []))
}

const hits = (find: readonly string[], ...fields: string[]): boolean =>
  find.length === 0 || fields.some((f) => find.some((k) => f.toLowerCase().includes(k)))

function imagesSection(page: ReadPage, find: readonly string[]): string {
  const real = page.images.filter((i) => !(i.w > 0 && i.h > 0 && Math.max(i.w, i.h) < TINY_IMAGE_PX))
  const matched = real.filter((i) => hits(find, i.label, i.src))
  const shown = matched.slice(0, IMAGES_SHOWN_MAX)
  const head = `图片：页面上 ${page.images.length} 张` +
    (real.length < page.images.length ? `（去掉 ${page.images.length - real.length} 张小图标）` : '') +
    (find.length > 0 ? `，对上 find 的 ${matched.length} 张` : '') +
    (shown.length < matched.length ? `，列出前 ${shown.length} 张` : '')
  if (shown.length === 0) return `${head}\n（没有）`
  const lines = shown.map((i) => {
    const size = i.w > 0 && i.h > 0 ? ` | ${i.w}×${i.h}` : ''
    const link = i.link ? ` | 点开去 ${i.link}` : ''
    return `- ${i.label || '（没有名字）'} | ${i.src}${size}${link}`
  })
  return `${head}\n${lines.join('\n')}`
}

function linksSection(page: ReadPage, find: readonly string[]): string {
  const matched = page.links.filter((l) => hits(find, l.text, l.href))
  const shown = matched.slice(0, LINKS_SHOWN_MAX)
  const head = `链接：${page.links.length} 个` +
    (find.length > 0 ? `，对上 find 的 ${matched.length} 个` : '') +
    (shown.length < matched.length ? `，列出前 ${shown.length} 个` : '')
  if (shown.length === 0) return `${head}\n（没有）`
  return `${head}\n${shown.map((l) => `- ${l.text} ${l.href}`).join('\n')}`
}

function textSection(page: ReadPage): string {
  const cut = page.text.length > TEXT_SHOWN_MAX
  return `正文（${cut ? `前 ${TEXT_SHOWN_MAX} 字，共 ${page.text.length} 字` : `${page.text.length} 字`}）：\n${page.text.slice(0, TEXT_SHOWN_MAX) || '（空）'}`
}

const readWebPageTool: WebPageTool = {
  definition: {
    type: 'function',
    function: {
      name: 'ReadWebPage',
      description:
        '打开一个网页读它的内容：像浏览器一样把页面真正打开（脚本照跑），读出标题、正文、页面上的图片（地址、名字、尺寸、点开去哪）和链接。' +
        '用在：WebSearch 找到了页面要细看；角色一览、图鉴这种列表页要拿每一项的头像地址（之后把图片地址交给 SetPageIcon）；顺着链接进详情页。' +
        '图片的名字取自 alt，没有时取它所在那一块的文字。图片多时用 find 只列名字或地址里带这些词的（比如一串角色名）。' +
        '一次十来秒；本机和内网地址不读。',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: '网页地址（http / https）' },
          find: {
            type: 'array',
            items: { type: 'string' },
            description: '只列名字或地址里带这些词的图片和链接（不分大小写，对上一个就算）；不给就全列',
          },
          parts: {
            type: 'array',
            items: { type: 'string', enum: ['images', 'links', 'text'] },
            description: '要哪几部分：images 图片、links 链接、text 正文；不给就都要',
          },
        },
        required: ['url'],
      },
    },
  },
  async execute(args) {
    const url = typeof args.url === 'string' ? args.url.trim() : ''
    if (!/^https?:\/\//i.test(url)) return '请给出网页地址（url，http / https 开头）'
    const find = parseFind(args.find)
    const parts = parseParts(args.parts)
    let page: ReadPage
    try {
      page = await invoke<ReadPage>('read_web_page', { url })
    } catch (e) {
      return `读不了：${e instanceof Error ? e.message : String(e)}`
    }
    const sections = parts.map((p) => (p === 'images' ? imagesSection(page, find) : p === 'links' ? linksSection(page, find) : textSection(page)))
    const moved = page.url && page.url !== url ? `（跳到了 ${page.url}）` : ''
    return [`网页「${page.title || '（无标题）'}」${moved}`, ...sections].join('\n\n')
  },
}

export const WEBPAGE_TOOLS: readonly WebPageTool[] = [readWebPageTool]
