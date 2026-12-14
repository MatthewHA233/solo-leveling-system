// ══════════════════════════════════════════════
// 笔记正文的三方合并（纯函数，不碰库、不碰网络）
//   两端各一份、逐字一致：手机 clients/mobile/src/lib/notes/notes-merge.ts、
//   电脑 clients/desktop/src/components/notes/notes-merge.ts。改要两份一起改（手机端 jest 里有一条比对两份的测试）。
//
//   三份正文：基线 = 调用方改之前读到的那一版；local = 调用方这一边现在的；remote = 另一边现在的。
//   · 手机上调用：基线 = 这一页上次和电脑对齐时的版本，local = 手机上的，remote = 电脑上的（notes-sync.ts）
//   · 电脑上调用：基线 = 编辑器 / 写入方读到的那一版，local = 电脑上要存的，remote = 库里现在的
//     （手机推上来的、别处存的；components/notes/page-sync.ts）
//   块按 id 对上，每一块分两样看：自己的内容（type / props / content）和摆在哪（父块 + 兄弟里的先后）。
//
//   内容：
//   · 只有一边改了 → 用改了的那边；两边改成一样 → 一样
//   · 两边都改了、改得不一样 → 后改的赢（比时间：这一块在那一边的修改时间，拿不到就用那一页的修改时间；
//     时间一样算电脑赢：手机上调用 tie 不写 = remote 赢，电脑上调用 tie = 'local'），输的那一版交给调用方
//     放到页尾「另一边的版本」里（lost）
//   · 一边删了、另一边没动 → 删
//   · 一边删了、另一边改了 → 也比时间：删得晚就删（改过的那一版进 lost），改得晚就留改过的
//   · 新加的块两边各自留着；两边加了同一个 id 的块（上次推到一半）一样就算一块，不一样照上面比时间
//   位置：
//   · 只有一边挪了 → 照挪了的那边；两边都挪了 → 后改的那边
//   · 兄弟的先后：只有一边重排过就拿它当骨架，否则拿 remote 的；另一边新加 / 挪进来的块插在它原来前一块的后面
//   · 父块被删了、底下还有留下来的子块：子块提到父块原来的位置
//   比较内容时先抹平编辑器的小差别（空样式、默认属性、字符串和文字数组），免得没改也算改了。
// ══════════════════════════════════════════════

type Loose = Record<string, unknown>

const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)

/** 哪一边：local = 调用方这一边，remote = 另一边（见文件头） */
export type MergeSide = 'local' | 'remote'

/** 时间都是本地时间串「YYYY-MM-DD HH:MM:SS」，按字符串比 */
export interface MergeTimes {
  /** 这一块在 local 那边最后一次动的时刻 */
  readonly local: (blockId: string) => string
  /** 这一块在 remote 那边最后一次动的时刻 */
  readonly remote: (blockId: string) => string
  /** 整页的：两边都重排过兄弟顺序时比这个 */
  readonly localPage: string
  readonly remotePage: string
  /** 时间一样算哪边赢；不写 = remote */
  readonly tie?: MergeSide
}

/** a 那边的时刻比 b 那边晚（一样时看 tie 归谁） */
function laterThan(a: string, b: string, tie: MergeSide | undefined): boolean {
  return a > b || (a === b && tie === 'local')
}

/** 没合进去的一版：side = 输的是哪一边，block = 那一版（不带子块） */
export interface LostBlock {
  readonly side: MergeSide
  readonly block: Loose
  readonly reason: 'both-changed' | 'deleted'
}

/**
 * 一处冲突：两边都动了同一块、动得不一样（两边都改了，或一边删了一边改了），按时间判了一边赢。
 * 输的那一版如果是改动，同时也在 lost 里（放到页尾）；输的是删除就不进 lost（块留着，用赢的那版）。
 * 同步冲突的记录照它写（notes-conflicts.ts）
 */
export interface MergeSpot {
  readonly blockId: string
  readonly reason: 'both-changed' | 'deleted'
  readonly winner: MergeSide
  /** 两边各自的那一块（不带子块）；null = 那一边删了 */
  readonly local: Loose | null
  readonly remote: Loose | null
  /** 判的时候两边的时刻 */
  readonly localAt: string
  readonly remoteAt: string
}

export interface MergeResult {
  readonly content: unknown[]
  readonly lost: LostBlock[]
  readonly spots: MergeSpot[]
}

// ── 比较 ──

/** 深比较，对象不看键的先后 */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    return a.every((x, i) => deepEqual(x, b[i]))
  }
  if (isObj(a)) {
    if (!isObj(b)) return false
    const ka = Object.keys(a).filter((k) => a[k] !== undefined)
    const kb = Object.keys(b).filter((k) => b[k] !== undefined)
    if (ka.length !== kb.length) return false
    return ka.every((k) => deepEqual(a[k], b[k]))
  }
  return false
}

/** 属性里这些值和「没写」当一样（编辑器读进来会补上默认值） */
const DEFAULTISH = new Set<unknown>([undefined, null, '', 'default', 'left', false])

function normProps(props: unknown): Loose {
  if (!isObj(props)) return {}
  const out: Loose = {}
  for (const [k, v] of Object.entries(props)) if (!DEFAULTISH.has(v)) out[k] = v
  return out
}

function normStyles(styles: unknown): Loose {
  if (!isObj(styles)) return {}
  const out: Loose = {}
  for (const [k, v] of Object.entries(styles)) if (v !== undefined && v !== false && v !== '') out[k] = v
  return out
}

function normInline(content: unknown): unknown {
  if (content == null) return null
  if (typeof content === 'string') return content ? [{ type: 'text', text: content, styles: {} }] : null
  if (isObj(content) && content.type === 'tableContent') {
    const rows = Array.isArray(content.rows) ? content.rows : []
    return {
      type: 'tableContent',
      rows: rows.map((row) => {
        const cells = isObj(row) && Array.isArray(row.cells) ? row.cells : []
        return cells.map((cell) => normInline(isObj(cell) && 'content' in cell ? cell.content : cell))
      }),
    }
  }
  if (!Array.isArray(content)) return content
  const out: Loose[] = []
  for (const raw of content) {
    const item: unknown = typeof raw === 'string' ? { type: 'text', text: raw, styles: {} } : raw
    if (!isObj(item)) continue
    if (item.type === 'text') {
      const text = typeof item.text === 'string' ? item.text : ''
      if (!text) continue
      const styles = normStyles(item.styles)
      const prev = out[out.length - 1]
      // 连着两段样式一样的字：编辑器有时切开、有时并起来
      if (prev && prev.type === 'text' && deepEqual(prev.styles, styles)) {
        out[out.length - 1] = { ...prev, text: `${String(prev.text)}${text}` }
      } else {
        out.push({ type: 'text', text, styles })
      }
      continue
    }
    if (item.type === 'link') {
      out.push({ type: 'link', href: item.href, content: normInline(item.content) })
      continue
    }
    out.push({ ...item, props: normProps(item.props) })
  }
  return out.length > 0 ? out : null
}

/** 一块自己的内容（不看子块）抹平以后的样子 */
function normOwn(block: Loose): Loose {
  return {
    type: typeof block.type === 'string' ? block.type : 'paragraph',
    props: normProps(block.props),
    content: normInline(block.content),
  }
}

export function sameOwn(a: Loose, b: Loose): boolean {
  return deepEqual(normOwn(a), normOwn(b))
}

/** 两份正文是不是同一个样子（块的内容和树形都一样） */
export function sameContent(a: readonly unknown[], b: readonly unknown[]): boolean {
  const ta = asTree(a)
  const tb = asTree(b)
  if (ta.order.length !== tb.order.length) return false
  for (const id of ta.order) {
    const na = ta.nodes.get(id)
    const nb = tb.nodes.get(id)
    if (!na || !nb || na.parent !== nb.parent || !sameOwn(na.own, nb.own)) return false
    if (!sameList(ta.children(id), tb.children(id))) return false
  }
  return sameList(ta.children(null), tb.children(null))
}

const sameList = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i])

// ── 摊平 ──

interface FlatNode {
  readonly id: string
  readonly parent: string | null
  /** 不带 children 的那一块 */
  readonly own: Loose
}

interface FlatTree {
  readonly nodes: ReadonlyMap<string, FlatNode>
  /** 文档里的先后（深度优先） */
  readonly order: readonly string[]
  children(parent: string | null): readonly string[]
}

function asTree(list: readonly unknown[]): FlatTree {
  const nodes = new Map<string, FlatNode>()
  const kids = new Map<string | null, string[]>()
  const order: string[] = []
  let anon = 0
  const walk = (items: readonly unknown[], parent: string | null) => {
    const mine: string[] = []
    kids.set(parent, mine)
    for (const raw of items) {
      if (!isObj(raw)) continue
      let id = typeof raw.id === 'string' && raw.id ? raw.id : ''
      // 没有 id 或者页内重复：两边对不上，当成各自新加的
      if (!id || nodes.has(id)) id = `\u0000anon${(anon += 1)}`
      const own: Loose = { ...raw }
      delete own.children
      nodes.set(id, { id, parent, own })
      order.push(id)
      mine.push(id)
      walk(Array.isArray(raw.children) ? raw.children : [], id)
    }
  }
  walk(list, null)
  return { nodes, order, children: (p) => kids.get(p) ?? [] }
}

// ── 合并 ──

export function mergeBlocks(
  base: readonly unknown[],
  local: readonly unknown[],
  remote: readonly unknown[],
  times: MergeTimes,
): MergeResult {
  const B = asTree(base)
  const L = asTree(local)
  const R = asTree(remote)
  const lost: LostBlock[] = []
  const spots: MergeSpot[] = []
  const localWins = (id: string) => laterThan(times.local(id), times.remote(id), times.tie)
  const spot = (id: string, reason: MergeSpot['reason'], winner: MergeSide, l: Loose | null, r: Loose | null) => {
    spots.push({ blockId: id, reason, winner, local: l, remote: r, localAt: times.local(id), remoteAt: times.remote(id) })
  }

  // 1. 每一块留不留、留哪一版的内容
  const own = new Map<string, Loose>()
  const ids: string[] = []
  const seen = new Set<string>()
  for (const id of [...R.order, ...L.order, ...B.order]) {
    if (seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  for (const id of ids) {
    const b = B.nodes.get(id)
    const l = L.nodes.get(id)
    const r = R.nodes.get(id)
    if (b) {
      const lMod = l != null && !sameOwn(b.own, l.own)
      const rMod = r != null && !sameOwn(b.own, r.own)
      if (!l && !r) continue
      if (!l && r) {
        if (!rMod) continue
        // local 删了、remote 改了
        if (localWins(id)) {
          lost.push({ side: 'remote', block: r.own, reason: 'deleted' })
          spot(id, 'deleted', 'local', null, r.own)
        } else {
          own.set(id, r.own)
          spot(id, 'deleted', 'remote', null, r.own)
        }
        continue
      }
      if (l && !r) {
        if (!lMod) continue
        if (localWins(id)) {
          own.set(id, l.own)
          spot(id, 'deleted', 'local', l.own, null)
        } else {
          lost.push({ side: 'local', block: l.own, reason: 'deleted' })
          spot(id, 'deleted', 'remote', l.own, null)
        }
        continue
      }
      if (l && r) {
        if (!lMod) own.set(id, r.own)
        else if (!rMod || sameOwn(l.own, r.own)) own.set(id, rMod ? r.own : l.own)
        else if (localWins(id)) {
          own.set(id, l.own)
          lost.push({ side: 'remote', block: r.own, reason: 'both-changed' })
          spot(id, 'both-changed', 'local', l.own, r.own)
        } else {
          own.set(id, r.own)
          lost.push({ side: 'local', block: l.own, reason: 'both-changed' })
          spot(id, 'both-changed', 'remote', l.own, r.own)
        }
      }
      continue
    }
    if (l && r) {
      if (sameOwn(l.own, r.own)) own.set(id, r.own)
      else if (localWins(id)) {
        own.set(id, l.own)
        lost.push({ side: 'remote', block: r.own, reason: 'both-changed' })
        spot(id, 'both-changed', 'local', l.own, r.own)
      } else {
        own.set(id, r.own)
        lost.push({ side: 'local', block: l.own, reason: 'both-changed' })
        spot(id, 'both-changed', 'remote', l.own, r.own)
      }
    } else if (l) own.set(id, l.own)
    else if (r) own.set(id, r.own)
  }

  // 2. 每一块挂在谁底下
  const versionOf = (id: string): FlatTree => {
    const b = B.nodes.get(id)
    const l = L.nodes.get(id)
    const r = R.nodes.get(id)
    if (l && !r) return L
    if (r && !l) return R
    if (!b || !l || !r) return R
    const lMoved = l.parent !== b.parent
    const rMoved = r.parent !== b.parent
    if (lMoved && !rMoved) return L
    if (rMoved && !lMoved) return R
    if (lMoved && rMoved) return localWins(id) ? L : R
    return R
  }
  const parentIn = (tree: FlatTree, id: string): string | null => {
    let p = tree.nodes.get(id)?.parent ?? null
    // 父块没留下来：往上找第一个留下来的
    while (p != null && !own.has(p)) p = tree.nodes.get(p)?.parent ?? null
    return p
  }
  const parent = new Map<string, string | null>()
  const source = new Map<string, FlatTree>()
  for (const id of own.keys()) {
    const v = versionOf(id)
    source.set(id, v)
    parent.set(id, parentIn(v, id))
  }
  // 两边各挪一下挪出了环（A 挪进 B、B 挪进 A）：环上的块改照 remote 那边挂
  for (let guard = 0; guard < 4; guard += 1) {
    let fixed = false
    for (const id of own.keys()) {
      const visited = new Set<string>([id])
      let p = parent.get(id) ?? null
      while (p != null && !visited.has(p)) {
        visited.add(p)
        p = parent.get(p) ?? null
      }
      if (p === id) {
        const fallback = R.nodes.has(id) ? R : B.nodes.has(id) ? B : L
        const next = parentIn(fallback, id)
        parent.set(id, next === id ? null : next)
        fixed = true
      }
    }
    if (!fixed) break
  }

  // 3. 每个父块底下的先后
  const childrenOf = new Map<string | null, Set<string>>()
  for (const [id, p] of parent) {
    const set = childrenOf.get(p) ?? new Set<string>()
    set.add(id)
    childrenOf.set(p, set)
  }
  const expand = (tree: FlatTree, g: string | null, finals: ReadonlySet<string>): string[] => {
    const out: string[] = []
    const visit = (list: readonly string[]) => {
      for (const x of list) {
        if (finals.has(x)) out.push(x)
        // 这一块没留下来：它底下提上来的子块站在它的位置
        else if (!own.has(x)) visit(tree.children(x))
      }
    }
    if (g == null || tree.nodes.has(g)) visit(tree.children(g))
    return out
  }
  const reordered = (seq: readonly string[], baseSeq: readonly string[]) => {
    const inBase = new Set(baseSeq)
    const inSeq = new Set(seq)
    const a = seq.filter((x) => inBase.has(x))
    const b = baseSeq.filter((x) => inSeq.has(x))
    return !sameList(a, b)
  }
  const orderOf = (g: string | null): string[] => {
    const finals = childrenOf.get(g) ?? new Set<string>()
    if (finals.size === 0) return []
    const seqB = expand(B, g, finals)
    const seqL = expand(L, g, finals)
    const seqR = expand(R, g, finals)
    const lRe = reordered(seqL, seqB)
    const rRe = reordered(seqR, seqB)
    const useLocal = lRe && (!rRe || laterThan(times.localPage, times.remotePage, times.tie))
    const backbone = useLocal ? seqL : seqR
    const result: string[] = []
    for (const x of backbone) if (!result.includes(x)) result.push(x)
    for (const seq of useLocal ? [seqR, seqL] : [seqL, seqR]) {
      seq.forEach((x, i) => {
        if (result.includes(x)) return
        let j = i - 1
        while (j >= 0 && !result.includes(seq[j])) j -= 1
        if (j >= 0) {
          result.splice(result.indexOf(seq[j]) + 1, 0, x)
          return
        }
        let k = i + 1
        while (k < seq.length && !result.includes(seq[k])) k += 1
        if (k < seq.length) result.splice(result.indexOf(seq[k]), 0, x)
        else result.push(x)
      })
    }
    for (const x of finals) if (!result.includes(x)) result.push(x)
    return result
  }

  const build = (g: string | null, path: Set<string>): unknown[] =>
    orderOf(g).filter((id) => !path.has(id)).map((id) => {
      const next = new Set(path)
      next.add(id)
      const block = own.get(id) as Loose
      return { ...block, children: build(id, next) }
    })

  return { content: build(null, new Set()), lost, spots }
}

// ── 页面的元信息 ──

/** 页面上跟着正文一起合并的字段（和 PATCH /api/notes/pages/{id} 能改的那几样对应） */
export const META_FIELDS = ['title', 'icon', 'cover', 'favorite', 'fullWidth', 'contextPageId', 'authoredAt', 'summary', 'aliases'] as const
export type MetaField = (typeof META_FIELDS)[number]
export type MetaValues = { readonly [K in MetaField]?: unknown }

/** icon / cover / contextPageId 的 '' 和 null 一样 */
function normField(v: unknown): unknown {
  return v === '' || v === undefined ? null : v
}

export interface MetaMerge {
  /** 要采用的值（只列和 remote 不一样的） */
  readonly patch: { [K in MetaField]?: unknown }
  /** 输掉的 local 那边的值：字段 → 值（放进「另一边的版本」） */
  readonly lostLocal: { [K in MetaField]?: unknown }
  /** 输掉的 remote 那边的值 */
  readonly lostRemote: { [K in MetaField]?: unknown }
  /** 两边都改了、改得不一样的字段：谁赢了、两边各是什么值（同步冲突的记录照它写） */
  readonly spots: MetaSpot[]
}

export interface MetaSpot {
  readonly field: MetaField
  readonly winner: MergeSide
  readonly local: unknown
  readonly remote: unknown
  readonly localAt: string
  readonly remoteAt: string
}

/** 逐个字段三方合并。两边都改了、改得不一样：比时间，后改的赢（一样时看 tie，不写 = remote） */
export function mergeMeta(
  base: MetaValues,
  local: MetaValues,
  remote: MetaValues,
  localTime: (field: MetaField) => string,
  remoteTime: string,
  tie?: MergeSide,
): MetaMerge {
  const patch: { [K in MetaField]?: unknown } = {}
  const lostLocal: { [K in MetaField]?: unknown } = {}
  const lostRemote: { [K in MetaField]?: unknown } = {}
  const spots: MetaSpot[] = []
  for (const f of META_FIELDS) {
    const b = normField(base[f])
    const l = normField(local[f])
    const r = normField(remote[f])
    if (deepEqual(l, b) || deepEqual(l, r)) continue
    if (deepEqual(r, b)) {
      patch[f] = l
      continue
    }
    const localWon = laterThan(localTime(f), remoteTime, tie)
    if (localWon) {
      patch[f] = l
      lostRemote[f] = r
    } else {
      lostLocal[f] = l
    }
    spots.push({ field: f, winner: localWon ? 'local' : 'remote', local: l, remote: r, localAt: localTime(f), remoteAt: remoteTime })
  }
  return { patch, lostLocal, lostRemote, spots }
}

// ── 输掉的那一版放到页尾 ──

/** BlockNote 的块 id 是 uuid v4 */
export function newId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16)
  })
}

/** 抄一份不带索引记号的：锚点词、批注、锚点意图的标记都去掉，锚点句、问题换成普通段落（免得多出一处引用、一句锚点句） */
const INDEX_STYLES = new Set(['anchorHl', 'thought', 'thoughtHl', 'thoughtHl2', 'thoughtHl3', 'thoughtHl4'])

function scrubInline(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  const out: unknown[] = []
  for (const item of content) {
    if (!isObj(item)) { out.push(item); continue }
    if (item.type === 'anchorRef' || item.type === 'intent') continue
    if (item.type === 'text' && isObj(item.styles)) {
      const styles = Object.fromEntries(Object.entries(item.styles).filter(([k]) => !INDEX_STYLES.has(k)))
      out.push({ ...item, styles })
      continue
    }
    if (item.type === 'link') { out.push({ ...item, content: scrubInline(item.content) }); continue }
    out.push(item)
  }
  return out
}

function plainCopy(block: Loose): Loose {
  const type = typeof block.type === 'string' ? block.type : 'paragraph'
  const toParagraph = type === 'anchorSentence' || type === 'topic'
  const content = isObj(block.content) && block.content.type === 'tableContent'
    ? block.content
    : scrubInline(block.content)
  return {
    ...block,
    id: newId(),
    type: toParagraph ? 'paragraph' : type,
    props: toParagraph ? {} : block.props ?? {},
    content,
    children: [],
  }
}

const textBlock = (text: string, type = 'paragraph'): Loose => ({
  id: newId(),
  type,
  props: {},
  content: text ? [{ type: 'text', text, styles: {} }] : [],
  children: [],
})

const FIELD_LABEL: Readonly<Record<MetaField, string>> = {
  title: '标题', icon: '图标', cover: '封面', favorite: '收藏', fullWidth: '全宽',
  contextPageId: '关联的语境', authoredAt: '标成文章', summary: '梗概', aliases: '别的说法',
}

/** 「标题：xxx」这样一行（页尾「另一边的版本」、同步冲突的记录里用） */
export function fieldLine(f: MetaField, v: unknown): string {
  if (v == null) return `${FIELD_LABEL[f]}：（空）`
  if (Array.isArray(v)) return `${FIELD_LABEL[f]}：${v.join('、')}`
  if (typeof v === 'boolean') return `${FIELD_LABEL[f]}：${v ? '是' : '否'}`
  return `${FIELD_LABEL[f]}：${String(v)}`
}

/** 「另一边的版本」那一行里两边怎么称呼 */
export interface SideNames {
  readonly local: string
  readonly remote: string
}

/** 手机上调用：local = 手机，remote = 电脑 */
export const PHONE_SIDE_NAMES: SideNames = { local: '手机上', remote: '电脑上' }
/** 电脑上调用：local = 电脑上要存的，remote = 库里现在的（多半是手机推上来的，也可能是别处存的） */
export const DESKTOP_SIDE_NAMES: SideNames = { local: '这台电脑上', remote: '另一端' }

/**
 * 输掉的那几版放到页尾：每一边一个可以折起来的块，标明「另一边的版本」、哪一边的、什么时候合的，
 * 底下是那几块（抄一份、换新 id）和输掉的标题这类字段。没有输的就原样返回。names 不给 = 手机上的叫法。
 */
export function appendOtherSide(
  content: readonly unknown[],
  lost: readonly LostBlock[],
  lostMeta: { readonly local?: { [K in MetaField]?: unknown }; readonly remote?: { [K in MetaField]?: unknown } },
  when: string,
  names: SideNames = PHONE_SIDE_NAMES,
): unknown[] {
  const out = [...content]
  for (const side of ['local', 'remote'] as const) {
    const blocks = lost.filter((x) => x.side === side).map((x) => plainCopy(x.block))
    const fields = lostMeta[side] ?? {}
    const lines = (Object.keys(fields) as MetaField[]).map((f) => textBlock(fieldLine(f, fields[f])))
    if (blocks.length === 0 && lines.length === 0) continue
    const other = side === 'local' ? 'remote' : 'local'
    out.push({
      ...textBlock(`另一边的版本：${names[side]}的这几处没合进来，${names[other]}改得更晚，用了${names[other]}的（${when} 合并）`, 'toggleListItem'),
      children: [...lines, ...blocks],
    })
  }
  return out
}

// ── 记下这一边哪几块是什么时候动的 ──

/**
 * 比一页改动前后，返回动过的块（改了内容、新加、删掉、换了父块）。合并时「后改的赢」按块比时间就靠它。
 */
export function touchedBlocks(before: readonly unknown[], after: readonly unknown[]): string[] {
  const a = asTree(before)
  const b = asTree(after)
  const out: string[] = []
  for (const id of b.order) {
    const x = a.nodes.get(id)
    const y = b.nodes.get(id) as FlatNode
    if (!x || x.parent !== y.parent || !sameOwn(x.own, y.own)) out.push(id)
  }
  for (const id of a.order) if (!b.nodes.has(id)) out.push(id)
  return out.filter((id) => !id.startsWith('\u0000'))
}
