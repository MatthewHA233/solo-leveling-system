// 锚点目录的几样算法：哪些锚点算领域、领域里有哪些锚点、哪个领域最近添过锚点、最近新建的锚点
//   没有「结点」这个种类：归拢别的锚点的就是一个锚点。
//   顶层的锚点里，底下挂着东西的、或者还没被任何原文用到的 = 领域；
//   被原文用到了、底下又什么都没有的 = 还没归领域（刚在正文里标出来的词都是这样）。

import type { NotePageMeta } from '../../lib/notes-api'
import type { PageIndex } from './note-model'

/** 锚点 id → 被引用了几处 */
export type AnchorRefs = ReadonlyMap<string, number>

/** 引用数还没读回来时用的那一份：这时候底下没东西的顶层锚点先都不算领域，免得读回来以后跳一下 */
export const REFS_NOT_LOADED: AnchorRefs = new Map()

/** 领域的树状图那一页的选中值（和页面 id 放在同一个「当前选中」里，前面带 @ 不会和页面 id 撞） */
const MAP_PREFIX = '@map:'
export const mapViewId = (anchorId: string): string => MAP_PREFIX + anchorId
export const anchorOfMapView = (selected: string | null): string | null =>
  selected != null && selected.startsWith(MAP_PREFIX) ? selected.slice(MAP_PREFIX.length) : null

const hasKids = (page: NotePageMeta, index: PageIndex): boolean =>
  (index.children.get(page.id) ?? []).some((c) => c.kind === 'anchor' || c.kind === 'alias')

export function isDomain(page: NotePageMeta, index: PageIndex, refs: AnchorRefs): boolean {
  if (page.kind !== 'anchor' || page.parentId != null) return false
  if (hasKids(page, index)) return true
  return refs !== REFS_NOT_LOADED && (refs.get(page.id) ?? 0) === 0
}

/** 一个锚点底下所有的锚点和分身，不管套了几层 */
export function anchorsUnder(nodeId: string, index: PageIndex): NotePageMeta[] {
  const out: NotePageMeta[] = []
  const walk = (id: string) => {
    for (const child of index.children.get(id) ?? []) {
      if (child.kind === 'anchor' || child.kind === 'alias') out.push(child)
      walk(child.id)
    }
  }
  walk(nodeId)
  return out
}

/**
 * 一个锚点连着哪些语境：它自己的，加上它底下每一层的。
 * 下级的锚点句连上了某个语境，上面每一层就都算连上了它。分身按它指向的那个锚点算。
 */
export function contextsUnder(node: NotePageMeta, index: PageIndex, links: ReadonlyMap<string, readonly string[]>): string[] {
  const seen = new Set<string>()
  const walk = (page: NotePageMeta) => {
    const anchorId = page.kind === 'alias' ? page.aliasOf : page.kind === 'anchor' ? page.id : null
    for (const ctx of (anchorId ? links.get(anchorId) : undefined) ?? []) seen.add(ctx)
    if (page.kind === 'alias') return
    for (const child of index.children.get(page.id) ?? []) walk(child)
  }
  walk(node)
  return [...seen]
}

/** 这个领域最近一次添锚点（新建或放进分身）是什么时候；一个都没有就用领域自己的创建时间 */
export function domainRecency(domain: NotePageMeta, index: PageIndex): string {
  return anchorsUnder(domain.id, index).reduce((latest, a) => (a.createdAt > latest ? a.createdAt : latest), domain.createdAt)
}

/** 全部领域，最近添过锚点的排前面 */
export function domainsByRecency(index: PageIndex, refs: AnchorRefs): NotePageMeta[] {
  return (index.children.get(null) ?? [])
    .filter((p) => isDomain(p, index, refs))
    .map((d) => ({ d, at: domainRecency(d, index) }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .map((x) => x.d)
}

/** 最近新建的锚点（领域自己不算） */
export function recentAnchors(pages: readonly NotePageMeta[], index: PageIndex, refs: AnchorRefs, count: number): NotePageMeta[] {
  return pages
    .filter((p) => p.kind === 'anchor' && !isDomain(p, index, refs))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, count)
}

/** 还没归进任何领域的锚点：顶层的、被原文用到了、底下又什么都没有的 */
export function looseAnchors(index: PageIndex, refs: AnchorRefs): NotePageMeta[] {
  return (index.children.get(null) ?? []).filter((p) => p.kind === 'anchor' && !isDomain(p, index, refs))
}
