// 手机上的笔记库照电脑端的样子答网页（src/lib/notes/notes-server.ts）：JSON 字段对照电脑端 notes_api.rs / notes.rs /
// notes_index.rs 的结构体，在线离线一个样；网页存页面按块合到库里现在这份上；电脑上才有的几样连不上时在那一处报。
// 测试数据都是编的；电脑一律当连不上（desktopRawRequest 抛「连不上」）。

jest.mock('../src/lib/notes/notes-mirror')
jest.mock('../src/lib/desktop-api', () => {
  class DesktopUnreachableError extends Error {
    constructor(m: string) { super(m); this.name = 'DesktopUnreachableError' }
  }
  class DesktopApiError extends Error {
    constructor(m: string) { super(m); this.name = 'DesktopApiError' }
  }
  return {
    DesktopUnreachableError,
    DesktopApiError,
    isDesktopUnreachable: (e: unknown) => e instanceof Error && e.name === 'DesktopUnreachableError',
    desktopRawRequest: jest.fn(async () => { throw new DesktopUnreachableError('桌面端不可达') }),
    desktopRequest: jest.fn(async () => { throw new DesktopUnreachableError('桌面端不可达') }),
    desktopAuthedSource: jest.fn(),
    fetchContextFeed: jest.fn(async () => { throw new DesktopUnreachableError('桌面端不可达') }),
  }
})
jest.mock('../src/lib/syncclient', () => ({ listLinkedDevices: jest.fn(async () => []) }))
jest.mock('../src/lib/ai/anchor-outbox', () => ({ CONTEXT_UPDATED_EVENT: 'test:context-updated' }))
jest.mock('../src/lib/bili-transcript', () => ({ fetchBiliTranscriptSentences: jest.fn(async () => null) }))

import type { BridgeRequest } from '../src/lib/notes/notes-bridge-protocol'

type Server = typeof import('../src/lib/notes/notes-server')
type Db = typeof import('../src/lib/notes/notes-db')
type Events = typeof import('../src/lib/notes/notes-events')
type Index = typeof import('../src/lib/notes/notes-index')
type FakeMirror = { __state: { kv: Map<string, string>; assets: Map<string, { mime: string; data: string; pinned: boolean }>; outbox: () => { op: Record<string, unknown> }[] } }

let server: Server
let db: Db
let events: Events
let mirror: FakeMirror
let fired: { name: string; payload?: unknown }[]

const ANCHOR = 'aaaaaaaa-0000-4000-8000-000000000001'
const PAGE = 'bbbbbbbb-0000-4000-8000-000000000002'
const THOUGHT_PAGE = 'cccccccc-0000-4000-8000-000000000003'
const CONTEXT = 'dddddddd-0000-4000-8000-000000000004'
const OTHER = 'eeeeeeee-0000-4000-8000-000000000005'
const T = '2026-03-01 09:00:00'

const txt = (text: string, styles: Record<string, string> = {}) => ({ type: 'text', text, styles })
const para = (id: string, content: unknown[], children: unknown[] = []) => ({ id, type: 'paragraph', props: {}, content, children })

function page(id: string, kind: string, title: string, content: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id, parentId: null, kind, title, icon: null, sortOrder: 0, favorite: false, createdAt: T, updatedAt: T, deletedAt: null, aliasOf: null,
    cover: null, fullWidth: false, content, sourceKind: null, sourceId: null, contextPageId: null, authoredAt: null, summary: '', aliases: [],
    ...extra,
  }
}

/** 编一份「从电脑上拉下来过」的笔记：一个锚点、一页引用了它带批注的、一张单独写的卡片、一个语境页、一页提到锚点名字但没标的 */
async function seed(): Promise<void> {
  await db.ensureNotesLoaded()
  await db.adoptRemote(page(ANCHOR, 'anchor', '晨跑', [
    { id: 's1', type: 'anchorSentence', props: { category: 'view' }, content: [txt('每天跑一点就够了')], children: [] },
  ]))
  await db.adoptRemote(page(PAGE, 'page', '周记', [
    para('p1', [txt('早上去'), txt('晨跑', { anchorHl: `${ANCHOR} s1` }), txt('了')]),
    para('p2', [txt('风很大', { thoughtHl: 't1' }), txt('下次早点出门', { thought: 't1' })]),
    para('p3', [txt('晚上读书')]),
  ]))
  await db.adoptRemote(page(THOUGHT_PAGE, 'thought', '', [para('q1', [txt('慢慢来比较快')])], { sortOrder: 1 }))
  await db.adoptRemote(page(CONTEXT, 'context', '一个视频', [para('c1', [txt('原文第一句')])], { sortOrder: 2, sourceKind: 'bili', sourceId: 'BV1test' }))
  await db.adoptRemote(page(OTHER, 'page', '随手记', [para('o1', [txt('明天晨跑去公园')])], { sortOrder: 3 }))
}

function request(method: string, path: string, body?: unknown, raw?: BridgeRequest['body']): BridgeRequest {
  return {
    method,
    path,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: raw ?? (body !== undefined ? { type: 'text', text: JSON.stringify(body) } : { type: 'none' }),
  }
}

async function call(method: string, path: string, body?: unknown): Promise<{ success: boolean; data: any; error: string | null }> {
  const res = await server.serveNotesRequest(request(method, path, body))
  expect(res.status).toBe(200)
  if (res.body.type !== 'text') throw new Error('不是文字')
  return JSON.parse(res.body.text)
}

async function data(method: string, path: string, body?: unknown): Promise<any> {
  const env = await call(method, path, body)
  expect(env).toMatchObject({ success: true, error: null })
  return env.data
}

const keys = (o: object) => Object.keys(o).sort()

// 电脑端结构体的字段（notes.rs / notes_index.rs / notes_loose.rs，serde 默认 snake_case 原样）
const META = ['id', 'parent_id', 'kind', 'title', 'icon', 'sort_order', 'favorite', 'created_at', 'updated_at', 'deleted_at', 'alias_of']
const PAGE_FIELDS = [...META, 'cover', 'full_width', 'content', 'source_kind', 'source_id', 'context_page_id', 'authored_at', 'summary', 'aliases']

// 模块里攒事件、隔一会儿刷想法卡片用的计时器：换成假的，用例结束清掉
beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'Date'] })
  jest.resetModules()
  server = require('../src/lib/notes/notes-server')
  db = require('../src/lib/notes/notes-db')
  events = require('../src/lib/notes/notes-events')
  mirror = require('../src/lib/notes/notes-mirror')
  fired = []
  events.onNotesEvent((name, payload) => { fired.push({ name, payload }) })
  await seed()
})

afterEach(() => {
  jest.clearAllTimers()
  jest.useRealTimers()
})

describe('从正文对出索引（notes-index.ts）', () => {
  test('锚点词、锚点句、批注', () => {
    const index: Index = require('../src/lib/notes/notes-index')
    const r = index.indexContent([
      para('p1', [txt('早上去'), txt('晨跑', { anchorHl: `${ANCHOR} s1` }), txt('了'), txt('晨跑', { anchorHl: `${ANCHOR} s1` })]),
      para('p2', [txt('风很大', { thoughtHl: 't1' }), txt('下次早点出门', { thought: 't1' })]),
      { id: 's9', type: 'anchorSentence', props: { category: 'motive' }, content: [txt('想跑得更久')], children: [] },
    ])
    expect(r.refs).toEqual([{ blockId: 'p1', anchorId: ANCHOR, sentenceId: 's1', thoughtId: '', word: '晨跑', count: 2 }])
    expect(r.thoughts).toEqual([{ id: 't1', blockId: 'p2', quoteBlocks: ['p2'], text: '下次早点出门', quote: '风很大' }])
    expect(r.blocks.map((b) => [b.id, b.type, b.text])).toEqual([
      ['p1', 'paragraph', '早上去晨跑了晨跑'],
      ['p2', 'paragraph', '风很大下次早点出门'],
      ['s9', 'anchorSentence', '想跑得更久'],
    ])
  })
})

describe('JSON 的样子和电脑端一样', () => {
  test('页面树、单页、回收站、搜索', async () => {
    const list = await data('GET', '/api/notes/pages')
    expect(list).toHaveLength(5)
    for (const m of list) expect(keys(m)).toEqual([...META].sort())
    const one = await data('GET', `/api/notes/pages/${PAGE}`)
    expect(keys(one)).toEqual([...PAGE_FIELDS].sort())
    expect(one).toMatchObject({ id: PAGE, kind: 'page', title: '周记', parent_id: null, deleted_at: null, alias_of: null, full_width: false, aliases: [] })
    const hits = await data('GET', `/api/notes/search?q=${encodeURIComponent('读书')}`)
    expect(hits.map((h: { id: string }) => h.id)).toEqual([PAGE])
    expect(keys(hits[0])).toEqual([...META, 'snippet'].sort())
    expect(await data('GET', '/api/notes/trash')).toEqual([])
    const missing = await call('GET', '/api/notes/pages/nope')
    expect(missing).toEqual({ success: false, data: null, error: '页面不存在' })
  })

  test('锚点：统计、连着的语境、锚点句、跨锚点找句子、谁引用了它、提到它的地方', async () => {
    expect(await data('GET', '/api/notes/anchor-stats')).toEqual([{ anchor_id: ANCHOR, refs: 1, sentences: 1 }])
    expect(await data('GET', '/api/notes/anchor-contexts')).toEqual([{ anchor_id: ANCHOR, page_id: PAGE }])
    const sentences = await data('GET', `/api/notes/anchors/${ANCHOR}/sentences`)
    expect(sentences).toEqual([{ block_id: 's1', text: '每天跑一点就够了', category: 'view', version: 1, refs: 1, created_at: T, updated_at: T }])
    const found = await data('GET', `/api/notes/sentences?q=${encodeURIComponent('跑')}&category=view`)
    expect(found).toEqual([{ anchor_id: ANCHOR, anchor_title: '晨跑', block_id: 's1', text: '每天跑一点就够了', category: 'view', updated_at: T }])
    const links = await data('GET', `/api/notes/anchors/${ANCHOR}/backlinks`)
    expect(links).toHaveLength(1)
    expect(keys(links[0])).toEqual(['block_id', 'block_text', 'created_at', 'page_icon', 'page_id', 'page_kind', 'page_title', 'sentence_id', 'thought_id', 'thought_quote', 'thought_text', 'word'])
    expect(links[0]).toMatchObject({ page_id: PAGE, block_id: 'p1', block_text: '早上去晨跑了', sentence_id: 's1', word: '晨跑' })
    expect(await data('GET', `/api/notes/anchors/${ANCHOR}/origins`)).toEqual([])
    const mentions = await data('GET', `/api/notes/anchors/${ANCHOR}/mentions`)
    expect(keys(mentions)).toEqual(['items', 'muted', 'total', 'words'])
    expect(mentions).toMatchObject({ total: 1, muted: 0, words: ['晨跑'] })
    expect(keys(mentions.items[0])).toEqual(['block_id', 'block_text', 'marked', 'page_icon', 'page_id', 'page_kind', 'page_title', 'source_kind', 'updated_at', 'word'])
    expect(mentions.items[0]).toMatchObject({ page_id: OTHER, block_id: 'o1', word: '晨跑', marked: false })
  })

  test('屏蔽一处提到：手机上马上不列，排队补发给电脑', async () => {
    await data('POST', `/api/notes/anchors/${ANCHOR}/mentions/mute`, { page_id: OTHER, block_id: 'o1' })
    const mentions = await data('GET', `/api/notes/anchors/${ANCHOR}/mentions`)
    expect(mentions).toMatchObject({ total: 0, muted: 1, items: [] })
    expect(mirror.__state.outbox().map((o) => o.op)).toEqual([
      { kind: 'replay', method: 'POST', path: `/api/notes/anchors/${ANCHOR}/mentions/mute`, body: JSON.stringify({ page_id: OTHER, block_id: 'o1' }) },
    ])
  })

  test('想法卡片、热力图、语境页', async () => {
    const cards = await data('GET', '/api/notes/thoughts?limit=50')
    expect(cards.map((c: { id: string; origin: string }) => [c.id, c.origin]).sort()).toEqual([['t1', 'inline'], [THOUGHT_PAGE, 'page']].sort())
    const fields = ['anchors', 'around', 'block_id', 'context_icon', 'context_kind', 'context_page_id', 'context_title', 'created_at', 'id', 'origin', 'page_id', 'quote', 'sentences', 'text', 'title', 'updated_at']
    for (const c of cards) expect(keys(c)).toEqual(fields)
    const inline = cards.find((c: { id: string }) => c.id === 't1')
    expect(inline).toMatchObject({ text: '下次早点出门', quote: '风很大', page_id: PAGE, block_id: 'p2', context_page_id: PAGE, context_title: '周记', context_kind: 'page' })
    expect(await data('GET', '/api/notes/thoughts/heatmap?since=2026-01-01')).toEqual([{ day: '2026-03-01', count: 2 }])
    const contexts = await data('GET', '/api/notes/contexts')
    expect(contexts).toEqual([{ id: CONTEXT, title: '一个视频', icon: null, source_kind: 'bili', source_id: 'BV1test', thoughts: 0, created_at: T, updated_at: T }])
    // 已经有的语境页手机上直接答，不找电脑
    expect(await data('POST', '/api/notes/contexts/ensure', { source_kind: 'bili', source_id: 'BV1test', title: '一个视频' })).toMatchObject({ id: CONTEXT })
  })
})

describe('在手机上改：先写进库、排着推给电脑', () => {
  test('新建页面：手机起 id，排一条「建到电脑上」', async () => {
    const meta = await data('POST', '/api/notes/pages', { parent_id: PAGE, title: '子页', kind: 'page' })
    expect(keys(meta)).toEqual([...META].sort())
    expect(meta).toMatchObject({ parent_id: PAGE, title: '子页', kind: 'page' })
    expect(meta.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(mirror.__state.outbox().map((o) => o.op)).toEqual([
      { kind: 'create', pageId: meta.id, parentId: PAGE, pageKind: 'page', title: '子页', icon: null, aliasOf: null },
    ])
    const again = await data('GET', `/api/notes/pages/${meta.id}`)
    expect(again.content).toEqual([])
  })

  test('网页存页面：按网页读到的那一版合，库在那之后被别处改的块不被盖掉', async () => {
    const opened = await data('GET', `/api/notes/pages/${PAGE}`)
    // 网页开着这一页的时候，Fairy 改了 p3
    const now = await db.readPage(PAGE)
    const fairy = (now!.content as any[]).map((b) => (b.id === 'p3' ? { ...b, content: [txt('晚上读两章书')] } : b))
    await db.editPage(PAGE, { content: fairy }, now!.content)
    expect(fired.some((e) => e.name === 'notes:page-replaced')).toBe(true)
    fired = []
    // 网页手里还是打开时那份，改了 p1 存回来
    const mine = (opened.content as any[]).map((b) => (b.id === 'p1' ? { ...b, content: [txt('早上去'), txt('晨跑', { anchorHl: `${ANCHOR} s1` }), txt('了五公里')] } : b))
    expect(await data('PATCH', `/api/notes/pages/${PAGE}`, { content: mine, content_text: 'x' })).toEqual({ vault: null })
    const saved = await data('GET', `/api/notes/pages/${PAGE}`)
    const text = (id: string) => (saved.content as any[]).find((b) => b.id === id).content.map((c: { text: string }) => c.text).join('')
    expect(text('p1')).toBe('早上去晨跑了五公里')
    expect(text('p3')).toBe('晚上读两章书')
    // 合过：叫网页重读
    expect(fired.filter((e) => e.name === 'notes:page-replaced').map((e) => e.payload)).toEqual([{ pageId: PAGE }])
    expect(db.getDirty(PAGE)).toMatchObject({ created: false, baseUpdatedAt: T })
  })

  test('网页存的正文和读到的一样：什么都不做', async () => {
    const opened = await data('GET', `/api/notes/pages/${PAGE}`)
    await data('PATCH', `/api/notes/pages/${PAGE}`, { content: opened.content })
    expect(db.getDirty(PAGE)).toBeNull()
  })

  test('改标题、别的说法：只改元信息', async () => {
    await data('PATCH', `/api/notes/pages/${ANCHOR}`, { title: '慢跑', aliases: ['跑步', ' 跑步 ', ''] })
    const got = await data('GET', `/api/notes/pages/${ANCHOR}`)
    expect(got).toMatchObject({ title: '慢跑', aliases: ['跑步'] })
    expect(db.getDirty(ANCHOR)?.metaTimes).toHaveProperty('title')
  })

  test('删进回收站、恢复、挪位置', async () => {
    await data('DELETE', `/api/notes/pages/${OTHER}`)
    expect((await data('GET', '/api/notes/trash')).map((m: { id: string }) => m.id)).toEqual([OTHER])
    expect((await data('POST', `/api/notes/pages/${OTHER}/restore`)).deleted_at).toBeNull()
    await data('POST', `/api/notes/pages/${OTHER}/move`, { parent_id: PAGE, index: 0 })
    expect((await data('GET', `/api/notes/pages/${OTHER}`)).parent_id).toBe(PAGE)
    expect(mirror.__state.outbox().map((o) => o.op.kind)).toEqual(['trash', 'restore', 'move'])
  })

  test('记练习：排队补发，返回和电脑端一样是个数', async () => {
    expect(await data('POST', '/api/notes/practice', { kind: 'recall', anchor_id: ANCHOR, outcome: 'same' })).toBe(0)
    expect(mirror.__state.outbox()[0].op).toMatchObject({ kind: 'replay', method: 'POST', path: '/api/notes/practice' })
  })

  test('单独写一张想法卡片', async () => {
    const meta = await data('POST', '/api/notes/thoughts', { text: '先写下来\n再说' })
    expect(meta).toMatchObject({ kind: 'thought', parent_id: null })
    const page2 = await data('GET', `/api/notes/pages/${meta.id}`)
    expect(page2.content.map((b: any) => b.content[0].text)).toEqual(['先写下来', '再说'])
  })
})

describe('附件', () => {
  test('网页加的图存进手机的缓存（钉住），排队传给电脑；读的时候从缓存答', async () => {
    const res = await server.serveNotesRequest(request('POST', `/api/notes/assets?name=${encodeURIComponent('照片.png')}&page_id=${PAGE}`, undefined, { type: 'base64', data: 'iVBORw0KGgo=', mime: 'image/png' }))
    const asset = JSON.parse((res.body as { text: string }).text).data
    expect(keys(asset)).toEqual(['mime', 'name', 'original_name', 'size', 'url'])
    expect(asset).toMatchObject({ original_name: '照片.png', mime: 'image/png', size: 8 })
    expect(asset.name).toMatch(/^[0-9a-f-]{36}\.png$/)
    expect(asset.url).toBe(`note-asset://${asset.name}`)
    expect(mirror.__state.assets.get(`/api/notes/assets/${asset.name}`)).toMatchObject({ pinned: true, mime: 'image/png' })
    expect(mirror.__state.outbox().map((o) => o.op)).toEqual([{ kind: 'asset', name: asset.name, pageId: PAGE, originalName: '照片.png', mime: 'image/png' }])
    const got = await server.serveNotesRequest(request('GET', `/api/notes/assets/${asset.name}`))
    expect(got).toMatchObject({ status: 200, source: 'local', body: { type: 'base64', data: 'iVBORw0KGgo=', mime: 'image/png' } })
  })

  test('缓存里没有、电脑也连不上：404（网页里那张图空着）', async () => {
    const got = await server.serveNotesRequest(request('GET', '/api/notes/assets/00000000-0000-4000-8000-000000000000.png'))
    expect(got.status).toBe(404)
  })
})

describe('电脑上才有的：连不上时在那一处说', () => {
  test('读：锚点回溯、本地笔记、语境流', async () => {
    for (const path of ['/api/notes/anchor-timeline?limit=20', '/api/notes/vault', '/api/notes/vault/files', '/api/context/feed']) {
      expect(await call('GET', path)).toEqual({ success: false, data: null, error: '这一项要连上电脑才能看' })
    }
  })

  test('读：之前存过的用缓存', async () => {
    const { textToBase64 } = require('../src/lib/notes/notes-bytes')
    mirror.__state.assets.set('/api/notes/vault', { mime: 'application/json', data: textToBase64(JSON.stringify({ success: true, data: { root: 'D:/笔记' }, error: null })), pinned: false })
    expect(await data('GET', '/api/notes/vault')).toEqual({ root: 'D:/笔记' })
  })

  test('锚点句各版没存过：拿手机上这一版顶上', async () => {
    expect(await data('GET', `/api/notes/sentences/${ANCHOR}/s1/versions`)).toEqual([{ version: 1, text: '每天跑一点就够了', created_at: T, updated_at: T }])
  })

  test('写：从网上取图、改游离句子、新建语境页、扫描本地笔记', async () => {
    const writes: [string, string, unknown][] = [
      ['POST', '/api/notes/assets/from-url', { url: 'https://example.com/a.png' }],
      ['PATCH', '/api/notes/loose-sentences/x1', { text: '改一句' }],
      ['POST', '/api/notes/contexts/ensure', { source_kind: 'bili', source_id: 'BV1new', title: '新视频' }],
      ['POST', '/api/notes/vault/scan', {}],
    ]
    for (const [m, p, b] of writes) {
      expect(await call(m, p, b)).toEqual({ success: false, data: null, error: '这一项要连上电脑才能做' })
    }
  })
})

describe('桥（notes-bridge.ts）', () => {
  test('笔记以外的接口挡下；出了意外也回信封、不让网页的 fetch 抛错', async () => {
    jest.doMock('../src/lib/agent/agent-config', () => ({}))
    jest.doMock('../src/lib/llm/anthropic-stream', () => ({}))
    jest.doMock('../src/lib/llm/api', () => ({}))
    jest.doMock('../src/lib/llm/gemini-stream', () => ({}))
    jest.doMock('../src/lib/llm/types', () => ({}))
    jest.doMock('../src/lib/models/model-audit', () => ({}))
    jest.doMock('../src/lib/solevupdb', () => ({}))
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const bridge = require('../src/lib/notes/notes-bridge')
    const blocked = await bridge.handleNotesRequest(request('GET', '/api/keys'))
    expect(blocked).toMatchObject({ ok: true, status: 403 })
    const answered = await bridge.handleNotesRequest(request('GET', '/api/notes/pages'))
    expect(answered).toMatchObject({ ok: true, status: 200, source: 'local' })
    const broken = await bridge.handleNotesRequest({ ...request('PATCH', `/api/notes/pages/${PAGE}`), body: { type: 'text', text: '{不是 JSON' } })
    expect(broken.ok).toBe(true)
    expect(JSON.parse(broken.body.text)).toMatchObject({ success: false })
  })
})
