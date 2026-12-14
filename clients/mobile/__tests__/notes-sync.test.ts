// 手机上的笔记库和电脑对齐（src/lib/notes/notes-sync.ts）：拿一个内存里的假电脑（照 notes_api.rs 的接口和版本守卫）推、拉。
// 测试数据都是编的，不碰真的电脑。

jest.mock('../src/lib/notes/notes-mirror')
jest.mock('../src/lib/syncclient', () => ({ listLinkedDevices: jest.fn(async () => [{ alias: '测试电脑' }]) }))
jest.mock('../src/lib/ai/anchor-outbox', () => ({ CONTEXT_UPDATED_EVENT: 'test:context-updated' }))
jest.mock('../src/lib/bili-transcript', () => ({ fetchBiliTranscriptSentences: jest.fn(async () => null) }))
jest.mock('../src/lib/desktop-api', () => {
  class DesktopUnreachableError extends Error {
    constructor(m: string) { super(m); this.name = 'DesktopUnreachableError' }
  }
  class DesktopApiError extends Error {
    status: number | null
    constructor(m: string, status: number | null = null) { super(m); this.name = 'DesktopApiError'; this.status = status }
  }
  return {
    DesktopUnreachableError,
    DesktopApiError,
    isDesktopUnreachable: (e: unknown) => e instanceof Error && e.name === 'DesktopUnreachableError',
    desktopRawRequest: jest.fn(),
    desktopRequest: jest.fn(),
    desktopAuthedSource: jest.fn(),
    fetchContextFeed: jest.fn(async () => []),
  }
})

type Db = typeof import('../src/lib/notes/notes-db')
type Sync = typeof import('../src/lib/notes/notes-sync')
type Server = typeof import('../src/lib/notes/notes-server')

interface RawPage {
  id: string; parent_id: string | null; kind: string; title: string; icon: string | null; sort_order: number; favorite: boolean
  created_at: string; updated_at: string; deleted_at: string | null; alias_of: string | null
  cover: string | null; full_width: boolean; content: any[]; source_kind: string | null; source_id: string | null
  context_page_id: string | null; authored_at: string | null; summary: string; aliases: string[]
}

const META_KEYS = ['id', 'parent_id', 'kind', 'title', 'icon', 'sort_order', 'favorite', 'created_at', 'updated_at', 'deleted_at', 'alias_of'] as const

/** 内存里的假电脑：只做手机同步用到的那几个接口 */
class FakeDesktop {
  pages = new Map<string, RawPage>()
  patches: { id: string; body: Record<string, unknown> }[] = []
  replays: { method: string; path: string; body: unknown }[] = []
  assets = new Map<string, string>()
  online = true
  clock = '2026-03-01 09:00:00'
  /** 下一次带版本守卫的 PATCH 到之前，电脑上先有人改了这一页（模拟推的途中电脑上又变了） */
  beforeNextPatch: ((p: RawPage) => void) | null = null
  /** 接下来几次新建页面电脑拒收 */
  rejectCreates = 0
  /** 新版本的电脑：认手机起的页面 id（写法对、没被占用才用，占用了报错）、认手机起的附件名 */
  acceptClientIds = false
  acceptClientNames = false
  /** 新版本的电脑：GET 单页带 block_times（每一块最后改内容的时刻，照 note_blocks.updated_at） */
  sendBlockTimes = false
  times = new Map<string, Record<string, string>>()
  /** 新版本的电脑：GET /api/notes/mention-mutes；null = 老版本，没有这个接口 */
  mutes: { anchor_id: string; page_id: string; block_id: string; created_at: string }[] | null = null
  /** 新版本的电脑：同步冲突的记录（GET / PUT /api/notes/conflicts，按 id，updatedAt 新的赢）；null = 老版本 */
  conflicts: any[] | null = null
  calls: string[] = []
  private seq = 0

  tick(at?: string): string {
    if (at) this.clock = at
    else {
      const d = new Date(this.clock.replace(' ', 'T'))
      d.setSeconds(d.getSeconds() + 1)
      const z = (n: number) => String(n).padStart(2, '0')
      this.clock = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`
    }
    return this.clock
  }

  add(id: string, title: string, content: any[], extra: Partial<RawPage> = {}): RawPage {
    const p: RawPage = {
      id, parent_id: null, kind: 'page', title, icon: null, sort_order: this.pages.size, favorite: false, created_at: this.clock, updated_at: this.clock,
      deleted_at: null, alias_of: null, cover: null, full_width: false, content, source_kind: null, source_id: null, context_page_id: null,
      authored_at: null, summary: '', aliases: [], ...extra,
    }
    this.pages.set(id, p)
    return p
  }

  edit(id: string, f: (content: any[]) => any[], at?: string): void {
    const p = this.pages.get(id) as RawPage
    const before = p.content
    p.content = f(JSON.parse(JSON.stringify(p.content)))
    p.updated_at = this.tick(at)
    this.touch(p, before)
  }

  /** 记下内容变了的块是什么时候变的（照 notes_index.rs：只挪了位置不算） */
  touch(p: RawPage, before: any[]): void {
    const old = new Map(before.map((b) => [b.id, JSON.stringify({ ...b, children: undefined })]))
    const t = { ...(this.times.get(p.id) ?? {}) }
    for (const b of p.content) if (old.get(b.id) !== JSON.stringify({ ...b, children: undefined })) t[b.id] = p.updated_at
    this.times.set(p.id, t)
  }

  blockTimesOf(p: RawPage): Record<string, string> {
    const t = this.times.get(p.id) ?? {}
    return Object.fromEntries(p.content.map((b) => [b.id, t[b.id] ?? p.created_at]))
  }

  meta(p: RawPage) {
    return Object.fromEntries(META_KEYS.map((k) => [k, p[k]]))
  }

  handle(method: string, path: string, body: unknown): { status: number; json: unknown } {
    const ok = (data: unknown) => ({ status: 200, json: { success: true, data, error: null } })
    const fail = (error: string) => ({ status: 200, json: { success: false, data: null, error } })
    const [pathname, qs = ''] = path.split('?')
    const seg = pathname.replace(/^\/api\/notes\/?/, '').split('/').filter(Boolean).map(decodeURIComponent)
    const b = (body ?? {}) as Record<string, any>
    if (method !== 'GET') this.calls.push(`${method} ${pathname}`)
    if (pathname === '/api/context/bindings') {
      this.replays.push({ method, path, body })
      return ok({})
    }
    if (seg[0] === 'pages' && seg.length === 1 && method === 'GET') {
      return ok([...this.pages.values()].filter((p) => p.deleted_at == null).map((p) => this.meta(p)))
    }
    if (seg[0] === 'pages' && seg.length === 1 && method === 'POST') {
      if (this.rejectCreates > 0) { this.rejectCreates -= 1; return fail('父页面不存在') }
      let id: string
      if (this.acceptClientIds && typeof b.id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(b.id)) {
        if (this.pages.has(b.id)) return fail(`页面 id 已经被占用：${b.id}`)
        id = b.id
      } else {
        // 老版本的电脑不认手机给的 id：自己起一个
        this.seq += 1
        id = `00000000-0000-4000-8000-${String(this.seq).padStart(12, '0')}`
      }
      const p = this.add(id, b.title ?? '', [], { kind: b.kind ?? 'page', parent_id: b.parent_id ?? null, created_at: this.tick(), updated_at: this.clock })
      return ok(this.meta(p))
    }
    if (seg[0] === 'trash' && method === 'GET') {
      return ok([...this.pages.values()].filter((p) => p.deleted_at != null).map((p) => this.meta(p)))
    }
    if (seg[0] === 'pages' && seg.length === 2) {
      const p = this.pages.get(seg[1])
      if (!p) return fail('页面不存在')
      if (method === 'GET') return ok(this.sendBlockTimes ? { ...p, block_times: this.blockTimesOf(p) } : p)
      if (method === 'DELETE') { p.deleted_at = this.tick(); return ok(null) }
      if (method === 'PATCH') {
        if (this.beforeNextPatch && b.base_updated_at) {
          const f = this.beforeNextPatch
          this.beforeNextPatch = null
          f(p)
        }
        if (b.base_updated_at && b.base_updated_at !== p.updated_at) {
          const page = this.sendBlockTimes ? { ...p, block_times: this.blockTimesOf(p) } : p
          return { status: 409, json: { success: false, data: { conflict: true, updated_at: p.updated_at, page }, error: '页面在这之后又改过了' } }
        }
        this.patches.push({ id: p.id, body: b })
        let bump = false
        const before = p.content
        if (b.content) { p.content = b.content; bump = true }
        if (typeof b.title === 'string') { p.title = b.title; bump = true }
        if (typeof b.icon === 'string') { p.icon = b.icon || null; bump = true }
        if (typeof b.context_page_id === 'string') p.context_page_id = b.context_page_id || null
        if (Array.isArray(b.aliases)) p.aliases = b.aliases
        if (bump) p.updated_at = this.tick()
        if (b.content) this.touch(p, before)
        return ok(this.acceptClientIds ? { vault: null, updated_at: p.updated_at } : { vault: null })
      }
    }
    if (seg[0] === 'assets' && seg.length === 1 && method === 'POST') {
      const want = new URLSearchParams(qs).get('client_name')
      let name: string
      if (this.acceptClientNames && want && /^[0-9a-f-]{36}\.[a-z0-9]+$/.test(want) && !this.assets.has(want)) {
        name = want
      } else {
        this.seq += 1
        name = `99999999-0000-4000-8000-${String(this.seq).padStart(12, '0')}.png`
      }
      this.assets.set(name, qs)
      return ok({ url: `note-asset://${name}`, name, original_name: 'x.png', mime: 'image/png', size: 1 })
    }
    if (seg[0] === 'mention-mutes' && method === 'GET' && this.mutes) return ok(this.mutes)
    if (seg[0] === 'conflicts' && seg.length === 1 && this.conflicts) {
      if (method === 'GET') return ok(this.conflicts)
      if (method === 'PUT') {
        let n = 0
        for (const rec of body as any[]) {
          const i = this.conflicts.findIndex((c) => c.id === rec.id)
          if (i >= 0 && !(rec.updatedAt > this.conflicts[i].updatedAt)) continue
          if (i >= 0) this.conflicts[i] = rec
          else this.conflicts.push(rec)
          n += 1
        }
        return ok(n)
      }
    }
    if (seg[0] === 'anchors' && seg[2] === 'mentions' && seg[3] === 'mute' && this.mutes) {
      if (method === 'POST') this.mutes.push({ anchor_id: seg[1], page_id: b.page_id, block_id: b.block_id ?? '', created_at: this.tick() })
      else this.mutes = this.mutes.filter((m) => m.anchor_id !== seg[1])
      return ok(null)
    }
    if (seg[0] === 'thoughts') return ok([])
    if (seg[0] === 'contexts') return ok([])
    if (seg[0] === 'anchors' && seg[2] === 'sentences') return ok([])
    return { status: 404, json: { success: false, data: null, error: `假电脑没有这个接口：${method} ${path}` } }
  }
}

let desk: FakeDesktop
let db: Db
let sync: Sync
let server: Server
let fired: { name: string; payload?: unknown }[]

const txt = (text: string) => ({ type: 'text', text, styles: {} })
const para = (id: string, text: string) => ({ id, type: 'paragraph', props: {}, content: [txt(text)], children: [] })
const PAGE = '11111111-0000-4000-8000-000000000001'

function textsOf(content: readonly any[]): string[] {
  return content.map((b) => {
    const own = (b.content ?? []).map((c: { text: string }) => c.text).join('')
    return b.children?.length ? `${own}[${textsOf(b.children).join('|')}]` : own
  })
}

const editBlock = (content: any[], id: string, text: string) => content.map((b) => (b.id === id ? { ...b, content: [txt(text)] } : b))

/** 手机上改一块（像网页 / Fairy 那样：读、改、带基线存） */
async function phoneEdit(id: string, blockId: string, text: string): Promise<void> {
  const page = await db.readPage(id)
  await db.editPage(id, { content: editBlock(page!.content as any[], blockId, text) }, page!.content)
}

// 模块里攒事件、隔一会儿刷想法卡片用的计时器：换成假的，用例结束清掉
beforeEach(async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'Date'] })
  jest.resetModules()
  desk = new FakeDesktop()
  const desktopApi = require('../src/lib/desktop-api')
  ;(desktopApi.desktopRawRequest as jest.Mock).mockImplementation(async (method: string, path: string, opts: { body?: string | Uint8Array } = {}) => {
    if (!desk.online) throw new desktopApi.DesktopUnreachableError('桌面端不可达')
    const body = typeof opts.body === 'string' && opts.body ? JSON.parse(opts.body) : opts.body
    const r = desk.handle(method, path, body)
    return { status: r.status, headers: { 'content-type': 'application/json' }, body: { type: 'text', text: JSON.stringify(r.json) } }
  })
  db = require('../src/lib/notes/notes-db')
  sync = require('../src/lib/notes/notes-sync')
  server = require('../src/lib/notes/notes-server')
  fired = []
  require('../src/lib/notes/notes-events').onNotesEvent((name: string, payload?: unknown) => { fired.push({ name, payload }) })
  desk.add(PAGE, '周记', [para('p1', '晨跑'), para('p2', '读书'), para('p3', '写字')])
  await sync.syncNotes()
  expect(db.getMeta(PAGE)?.title).toBe('周记')
})

afterEach(() => {
  jest.clearAllTimers()
  jest.useRealTimers()
})

describe('推：绝不拿手机的旧副本整页盖电脑', () => {
  test('只有手机改了：推上去，带版本守卫，推完对齐到电脑', async () => {
    const base = desk.pages.get(PAGE)!.updated_at
    await phoneEdit(PAGE, 'p1', '晨跑五公里')
    expect(db.getDirty(PAGE)).not.toBeNull()
    await sync.syncNotes()
    expect(textsOf(desk.pages.get(PAGE)!.content)).toEqual(['晨跑五公里', '读书', '写字'])
    expect(desk.patches).toHaveLength(1)
    expect(desk.patches[0].body.base_updated_at).toBe(base)
    expect(db.getDirty(PAGE)).toBeNull()
    expect(db.getMeta(PAGE)?.updatedAt).toBe(desk.pages.get(PAGE)!.updated_at)
  })

  test('两边改了不同的块：都留，两边一样', async () => {
    await phoneEdit(PAGE, 'p1', '晨跑五公里')
    desk.edit(PAGE, (c) => editBlock(c, 'p3', '写两页字'))
    await sync.syncNotes()
    expect(textsOf(desk.pages.get(PAGE)!.content)).toEqual(['晨跑五公里', '读书', '写两页字'])
    expect(textsOf((await db.readPage(PAGE))!.content)).toEqual(['晨跑五公里', '读书', '写两页字'])
  })

  test('两边改了同一块、电脑改得晚：电脑赢，手机那一版留在页尾「另一边的版本」', async () => {
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    const onDesk = textsOf(desk.pages.get(PAGE)!.content)
    expect(onDesk.slice(0, 3)).toEqual(['电脑上的晨跑', '读书', '写字'])
    expect(onDesk[3]).toMatch(/^另一边的版本：手机上的这几处没合进来，电脑上改得更晚，用了电脑上的（.+ 合并）\[手机上的晨跑\]$/)
    expect(textsOf((await db.readPage(PAGE))!.content)).toEqual(onDesk)
  })

  test('两边改了同一块、手机改得晚：手机赢，电脑那一版留在页尾', async () => {
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2000-01-01 00:00:00')
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    await sync.syncNotes()
    const onDesk = textsOf(desk.pages.get(PAGE)!.content)
    expect(onDesk.slice(0, 3)).toEqual(['手机上的晨跑', '读书', '写字'])
    expect(onDesk[3]).toMatch(/^另一边的版本：电脑上的这几处没合进来，手机上改得更晚.*\[电脑上的晨跑\]$/)
  })

  test('推的那一刻电脑上又变了（409）：重新拉、重新合、再推', async () => {
    await phoneEdit(PAGE, 'p1', '晨跑五公里')
    desk.beforeNextPatch = (p) => {
      p.content = editBlock(p.content, 'p2', '读两章书')
      p.updated_at = desk.tick()
    }
    await sync.syncNotes()
    expect(textsOf(desk.pages.get(PAGE)!.content)).toEqual(['晨跑五公里', '读两章书', '写字'])
    expect(desk.patches).toHaveLength(1)
    expect(db.getDirty(PAGE)).toBeNull()
  })

  test('连不上电脑：改动留着，连上再推', async () => {
    desk.online = false
    await phoneEdit(PAGE, 'p2', '读书一小时')
    await sync.syncNotes()
    expect(db.getDirty(PAGE)).not.toBeNull()
    expect(textsOf(desk.pages.get(PAGE)!.content)).toEqual(['晨跑', '读书', '写字'])
    desk.online = true
    await sync.syncNotes()
    expect(textsOf(desk.pages.get(PAGE)!.content)).toEqual(['晨跑', '读书一小时', '写字'])
  })

  test('电脑上已经彻底删了这一页：手机的改动记一条没推上去，页面跟着删', async () => {
    await phoneEdit(PAGE, 'p1', '晨跑五公里')
    desk.pages.delete(PAGE)
    await sync.syncNotes()
    expect(db.getNotesSnapshot().status.dropped.join('')).toContain('电脑上这一页已经删掉了')
    expect(db.getMeta(PAGE)).toBeNull()
  })
})

describe('手机上新建的', () => {
  test('新建一页：建到电脑上，电脑给了别的 id 就换过来，正文接着推；旧 id 照样认', async () => {
    const made = await db.createPage({ parentId: PAGE, title: '子页', content: [para('n1', '离线写的第一行')] })
    await sync.syncNotes()
    const onDesk = [...desk.pages.values()].find((p) => p.title === '子页')!
    expect(onDesk.id).not.toBe(made.id)
    expect(onDesk.parent_id).toBe(PAGE)
    expect(textsOf(onDesk.content)).toEqual(['离线写的第一行'])
    expect(db.resolveId(made.id)).toBe(onDesk.id)
    expect(db.getMeta(made.id)?.id).toBe(onDesk.id)
    expect(db.getDirty(onDesk.id)).toBeNull()
    expect(fired.find((e) => e.name === 'notes:page-id-changed')?.payload).toEqual({ from: made.id, to: onDesk.id })
  })

  test('一条被电脑拒收：后面的动作等它，不抢先发；下次按原来的先后推', async () => {
    const made = await db.createPage({ parentId: null, title: '先建' })
    await db.trashPage(made.id)
    // 一整轮里推两回（推、拉之前再推一回），两回都被拒
    desk.rejectCreates = 2
    await sync.syncNotes()
    expect(desk.calls).toEqual(['POST /api/notes/pages', 'POST /api/notes/pages'])
    expect(db.getNotesSnapshot().status.dropped).toEqual([])
    await sync.syncNotes()
    const real = db.resolveId(made.id)
    expect(desk.calls.slice(2)).toEqual(['POST /api/notes/pages', `DELETE /api/notes/pages/${real}`])
    expect(desk.pages.get(real)!.deleted_at).not.toBeNull()
  })

  test('建了又彻底删掉、还没推上去：什么都不发', async () => {
    const made = await db.createPage({ parentId: null, title: '草稿' })
    await db.trashPage(made.id)
    await db.purgePage(made.id)
    await sync.syncNotes()
    expect([...desk.pages.values()].some((p) => p.title === '草稿')).toBe(false)
  })

  test('排着补发的请求里手机起的 id 换成电脑上的（Fairy 记卡挂锚点句）', async () => {
    const card = await db.createPage({ parentId: null, kind: 'thought', content: [para('k1', '慢慢来')] })
    await db.queueReplay('POST', '/api/context/bindings', JSON.stringify({ card_id: card.id, anchors: [{ keyword: '慢慢来比较快', category: 'view' }] }))
    await sync.syncNotes()
    const real = db.resolveId(card.id)
    expect(real).not.toBe(card.id)
    expect(desk.replays).toEqual([{ method: 'POST', path: '/api/context/bindings', body: { card_id: real, anchors: [{ keyword: '慢慢来比较快', category: 'view' }] } }])
  })

  test('离线加的图：先传图，电脑给的名字换进正文，再推正文', async () => {
    desk.online = false
    const res = await server.serveNotesRequest({
      method: 'POST', path: `/api/notes/assets?name=a.png&page_id=${PAGE}`, headers: { 'content-type': 'image/png' },
      body: { type: 'base64', data: 'iVBORw0KGgo=', mime: 'image/png' },
    })
    const local = JSON.parse((res.body as { text: string }).text).data.name as string
    const page = await db.readPage(PAGE)
    const withImage = [...page!.content, { id: 'img1', type: 'image', props: { url: `note-asset://${local}` }, children: [] }]
    await db.editPage(PAGE, { content: withImage }, page!.content)
    desk.online = true
    await sync.syncNotes()
    const [real] = [...desk.assets.keys()]
    expect(real).not.toBe(local)
    const img = desk.pages.get(PAGE)!.content.find((b) => b.id === 'img1')
    expect(img.props.url).toBe(`note-asset://${real}`)
    // 手机上用旧名字、新名字都读得到
    for (const name of [local, real]) {
      const got = await server.serveNotesRequest({ method: 'GET', path: `/api/notes/assets/${name}`, headers: {}, body: { type: 'none' } })
      expect(got.status).toBe(200)
    }
  })
})

describe('拉', () => {
  test('电脑上新建的、改了的拉下来，彻底删了的手机也删，进回收站的跟着进', async () => {
    const other = '22222222-0000-4000-8000-000000000002'
    const gone = '33333333-0000-4000-8000-000000000003'
    desk.add(gone, '要删的', [para('g1', '再见')])
    await sync.syncNotes()
    expect(db.getMeta(gone)).not.toBeNull()
    desk.add(other, '新的一页', [para('o1', '电脑上写的')])
    desk.edit(PAGE, (c) => editBlock(c, 'p2', '读三章书'))
    desk.pages.delete(gone)
    fired = []
    await sync.requestPull([])
    expect(db.getMeta(other)?.title).toBe('新的一页')
    expect(textsOf((await db.readPage(PAGE))!.content)).toEqual(['晨跑', '读三章书', '写字'])
    expect(db.getMeta(gone)).toBeNull()
    expect(fired.filter((e) => e.name === 'notes:page-replaced').map((e) => e.payload)).toEqual(expect.arrayContaining([{ pageId: PAGE }]))
    desk.pages.get(other)!.deleted_at = desk.tick()
    await sync.requestPull([])
    expect(db.getMeta(other)?.deletedAt).toBe(desk.clock)
  })

  test('手机上刚删进回收站、还没推上去：拉的时候不被电脑上的旧状态盖回来', async () => {
    desk.online = false
    await db.trashPage(PAGE)
    desk.online = true
    await sync.requestPull([])
    expect(db.getMeta(PAGE)?.deletedAt).not.toBeNull()
    expect(desk.pages.get(PAGE)!.deleted_at).not.toBeNull()
  })
})

describe('新版本的电脑（认手机起的 id、附件名，带 block_times，能读屏蔽列表）', () => {
  test('新建一页：电脑认手机起的 id，两边一样，不换 id', async () => {
    desk.acceptClientIds = true
    const made = await db.createPage({ parentId: PAGE, title: '子页', content: [para('n1', '离线写的第一行')] })
    await sync.syncNotes()
    const onDesk = desk.pages.get(made.id)!
    expect(onDesk.title).toBe('子页')
    expect(textsOf(onDesk.content)).toEqual(['离线写的第一行'])
    expect(db.resolveId(made.id)).toBe(made.id)
    expect(fired.some((e) => e.name === 'notes:page-id-changed')).toBe(false)
  })

  test('新建的回音没收到（电脑上这个 id 已经有了）：直接用那一页，不建第二页', async () => {
    desk.acceptClientIds = true
    const made = await db.createPage({ parentId: null, title: '只建一次', content: [para('n1', '第一行')] })
    // 上次其实建成了：电脑上已经有这个 id 的空页
    desk.add(made.id, '只建一次', [])
    await sync.syncNotes()
    expect([...desk.pages.values()].filter((p) => p.title === '只建一次')).toHaveLength(1)
    expect(textsOf(desk.pages.get(made.id)!.content)).toEqual(['第一行'])
    expect(db.getDirty(made.id)).toBeNull()
    expect(db.getNotesSnapshot().status.dropped).toEqual([])
  })

  test('离线加的图：电脑认手机起的名字，正文不用换', async () => {
    desk.acceptClientNames = true
    desk.online = false
    const res = await server.serveNotesRequest({
      method: 'POST', path: `/api/notes/assets?name=a.png&page_id=${PAGE}`, headers: { 'content-type': 'image/png' },
      body: { type: 'base64', data: 'iVBORw0KGgo=', mime: 'image/png' },
    })
    const local = JSON.parse((res.body as { text: string }).text).data.name as string
    const page = await db.readPage(PAGE)
    await db.editPage(PAGE, { content: [...page!.content, { id: 'img1', type: 'image', props: { url: `note-asset://${local}` }, children: [] }] }, page!.content)
    desk.online = true
    await sync.syncNotes()
    expect([...desk.assets.keys()]).toEqual([local])
    expect(desk.pages.get(PAGE)!.content.find((b) => b.id === 'img1').props.url).toBe(`note-asset://${local}`)
  })

  test('按块比时间：电脑上这一块改得早、别的块改得晚，同一块手机改得晚 → 手机赢这一块', async () => {
    desk.sendBlockTimes = true
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2000-01-01 00:00:00')
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p3', '写两页字'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    const onDesk = textsOf(desk.pages.get(PAGE)!.content)
    expect(onDesk.slice(0, 3)).toEqual(['手机上的晨跑', '读书', '写两页字'])
    expect(onDesk[3]).toMatch(/^另一边的版本：电脑上的这几处没合进来，手机上改得更晚.*\[电脑上的晨跑\]$/)
  })

  test('不带 block_times 时同样的改动按整页的时刻比：电脑赢（对照上一条）', async () => {
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2000-01-01 00:00:00')
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p3', '写两页字'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    expect(textsOf(desk.pages.get(PAGE)!.content).slice(0, 3)).toEqual(['电脑上的晨跑', '读书', '写两页字'])
  })

  test('电脑上屏蔽过的提到整轮时对过来；手机上屏蔽的推上去也在', async () => {
    desk.mutes = [{ anchor_id: 'anchor-a', page_id: PAGE, block_id: 'p1', created_at: desk.clock }]
    await db.addMute('anchor-b', PAGE, 'p2', '/api/notes/anchors/anchor-b/mentions/mute', JSON.stringify({ page_id: PAGE, block_id: 'p2' }))
    await sync.syncNotes()
    expect(db.getMutes('anchor-a')).toEqual([{ pageId: PAGE, blockId: 'p1' }])
    expect(db.getMutes('anchor-b')).toEqual([{ pageId: PAGE, blockId: 'p2' }])
    // 电脑上恢复了 anchor-a 的全部提到
    desk.mutes = desk.mutes!.filter((m) => m.anchor_id !== 'anchor-a')
    await sync.syncNotes()
    expect(db.getMutes('anchor-a')).toEqual([])
  })

  test('手机上屏蔽了、还没发给电脑：对电脑的屏蔽列表时留着手机上的', async () => {
    desk.online = false
    await db.addMute('anchor-c', PAGE, 'p3', '/api/notes/anchors/anchor-c/mentions/mute', JSON.stringify({ page_id: PAGE, block_id: 'p3' }))
    expect(await db.adoptDesktopMutes([{ anchorId: 'anchor-d', pageId: PAGE, blockId: '' }])).toBe(true)
    expect(db.getMutes('anchor-c')).toEqual([{ pageId: PAGE, blockId: 'p3' }])
    expect(db.getMutes('anchor-d')).toEqual([{ pageId: PAGE, blockId: '' }])
  })

  test('老版本的电脑没有屏蔽列表接口：手机上的屏蔽不动', async () => {
    await db.addMute('anchor-e', PAGE, 'p1', '/api/notes/anchors/anchor-e/mentions/mute', JSON.stringify({ page_id: PAGE, block_id: 'p1' }))
    await sync.syncNotes()
    expect(db.getMutes('anchor-e')).toEqual([{ pageId: PAGE, blockId: 'p1' }])
  })
})

describe('同步冲突的记录', () => {
  type Store = typeof import('../src/lib/notes/notes-conflict-store')
  let store: Store
  beforeEach(() => {
    store = require('../src/lib/notes/notes-conflict-store')
    desk.conflicts = []
  })

  test('两边改了同一块：记一条，写清两边、谁赢、为什么，推给电脑', async () => {
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    const list = await store.listConflicts()
    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ kind: 'merge', pageId: PAGE, pageTitle: '周记', device: 'phone', resolution: null })
    expect(list[0].spots[0]).toMatchObject({ blockId: 'p1', winner: 'remote', localText: '手机上的晨跑', remoteText: '电脑上的晨跑' })
    expect(list[0].spots[0].why).toContain('电脑上改得更晚：2099-01-01 00:00:00')
    // 页尾「另一边的版本」那一块的 id 记着（处理的时候拿掉 / 拆开它）
    const tail = desk.pages.get(PAGE)!.content.at(-1)
    expect(list[0].tailIds).toEqual([tail.id])
    expect(desk.conflicts!.map((c) => c.id)).toEqual([list[0].id])
    expect(await store.pendingConflicts()).toEqual([])
    expect(fired.some((e) => e.name === 'notes:conflicts-changed')).toBe(true)
  })

  test('两边改的是不同的块：不记', async () => {
    await phoneEdit(PAGE, 'p1', '晨跑五公里')
    desk.edit(PAGE, (c) => editBlock(c, 'p3', '写两页字'))
    await sync.syncNotes()
    expect(await store.listConflicts()).toEqual([])
  })

  test('电脑上彻底删了这一页：没推上去的改动整份记一条（不指向页面，能恢复成一页）', async () => {
    await phoneEdit(PAGE, 'p1', '晨跑五公里')
    desk.pages.delete(PAGE)
    await sync.syncNotes()
    const [rec] = await store.listConflicts()
    expect(rec).toMatchObject({ kind: 'dropped', pageId: null, pageTitle: '周记' })
    expect(textsOf(rec.lost!.content as any[])).toEqual(['晨跑五公里', '读书', '写字'])
    expect(textsOf(rec.lost!.base as any[])).toEqual(['晨跑', '读书', '写字'])
    expect(rec.lost!.what).toContain('电脑上这一页已经删掉了')
  })

  test('电脑拒收三次的新建：作废，那一页手机上的正文整份记下来', async () => {
    const made = await db.createPage({ parentId: null, title: '离线写的', content: [para('n1', '第一行')] })
    desk.rejectCreates = 3
    await sync.syncNotes()
    await sync.syncNotes()
    const rec = (await store.listConflicts()).find((r) => r.kind === 'dropped')!
    expect(rec.pageId).toBeNull()
    expect(rec.lost!.what).toContain('电脑拒收了 3 次')
    expect(textsOf(rec.lost!.content as any[])).toEqual(['第一行'])
    expect(made.id).toBeTruthy()
  })

  test('电脑上处理了：拉回来，手机上也算处理了', async () => {
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    desk.conflicts = desk.conflicts!.map((c) => ({ ...c, resolution: 'kept', resolvedAt: '2099-01-02 00:00:00', updatedAt: '2099-01-02 00:00:00' }))
    await sync.syncNotes()
    const [rec] = await store.listConflicts()
    expect(rec).toMatchObject({ resolution: 'kept', resolvedAt: '2099-01-02 00:00:00' })
    expect(await store.pendingConflicts()).toEqual([])
  })

  test('手机上（网页里）处理了：经本地服务存进来，推给电脑', async () => {
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    const listed = await server.serveNotesRequest({ id: 1, method: 'GET', path: '/api/notes/conflicts', headers: {}, body: { type: 'none' } } as any)
    const rec = JSON.parse((listed.body as { text: string }).text).data[0]
    const done = { ...rec, resolution: 'swapped', resolvedAt: '2099-01-03 00:00:00', updatedAt: '2099-01-03 00:00:00' }
    const res = await server.serveNotesRequest({ id: 2, method: 'PUT', path: '/api/notes/conflicts', headers: {}, body: { type: 'text', text: JSON.stringify([done]) } } as any)
    expect(JSON.parse((res.body as { text: string }).text).data).toBe(1)
    expect((await store.pendingConflicts()).map((r) => r.id)).toEqual([rec.id])
    await sync.syncNotes()
    expect(desk.conflicts!.find((c) => c.id === rec.id)?.resolution).toBe('swapped')
    expect(await store.pendingConflicts()).toEqual([])
  })

  test('老版本的电脑（没有这个接口）：记录留在手机上，不报错，等电脑升级再推', async () => {
    desk.conflicts = null
    await phoneEdit(PAGE, 'p1', '手机上的晨跑')
    desk.edit(PAGE, (c) => editBlock(c, 'p1', '电脑上的晨跑'), '2099-01-01 00:00:00')
    await sync.syncNotes()
    expect(db.getNotesSnapshot().status.error).toBeNull()
    expect(await store.pendingConflicts()).toHaveLength(1)
  })

  test('网页存的时候库里刚变过、改的是同一块：合并也记一条', async () => {
    const page = await db.readPage(PAGE)
    desk.edit(PAGE, (c) => editBlock(c, 'p2', '电脑上读书'))
    await sync.syncNotes()
    await db.editPage(PAGE, { content: editBlock(page!.content as any[], 'p2', '网页里读书') }, page!.content, 'web')
    const rec = (await store.listConflicts()).find((r) => r.kind === 'merge')!
    expect(rec.spots[0]).toMatchObject({ blockId: 'p2', winner: 'local', localText: '网页里读书', remoteText: '电脑上读书' })
    expect(rec.sides.local).toBe('编辑器里')
  })
})
