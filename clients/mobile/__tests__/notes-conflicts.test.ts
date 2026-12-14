// 同步冲突的记录（src/lib/notes/notes-conflicts.ts，电脑端一份逐字一致）：生成、三种处理改页面、两端对齐。数据都是编的。
import { appendOtherSide, mergeBlocks, mergeMeta, PHONE_SIDE_NAMES } from '../src/lib/notes/notes-merge'
import {
  asRecord, buildDroppedRecord, buildMergeRecord, markResolved, mergeRecords, resolveBoth, resolveKeep, resolveSwap, tailIdsOf,
  type ConflictRecord,
} from '../src/lib/notes/notes-conflicts'

const txt = (text: string) => ({ type: 'text', text, styles: {} })
const para = (id: string, text: string) => ({ id, type: 'paragraph', props: {}, content: [txt(text)], children: [] })
const textsOf = (content: readonly any[]): string[] => content.map((b) => {
  const own = (b.content ?? []).map((c: { text: string }) => c.text).join('')
  return b.children?.length ? `${own}[${textsOf(b.children).join('|')}]` : own
})

/** 编一次撞车：手机和电脑都改了 p1，电脑改得晚；p2 手机改了、电脑删了 */
function crash() {
  const base = [para('p1', '晨跑'), para('p2', '读书'), para('p3', '写字')]
  const local = [para('p1', '手机上的晨跑'), para('p2', '读两章书'), para('p3', '写字')]
  const remote = [para('p1', '电脑上的晨跑'), para('p3', '写字')]
  const r = mergeBlocks(base, local, remote, {
    local: () => '2026-03-01 09:00:00', remote: () => '2026-03-01 10:00:00',
    localPage: '2026-03-01 09:00:00', remotePage: '2026-03-01 10:00:00',
  })
  const mm = mergeMeta({ title: '周记' }, { title: '手机改的标题' }, { title: '电脑改的标题' }, () => '2026-03-01 09:00:00', '2026-03-01 10:00:00')
  const content = appendOtherSide(r.content, r.lost, { local: mm.lostLocal, remote: mm.lostRemote }, '2026-03-01 10:00:05')
  const rec = buildMergeRecord({
    id: 'c1', pageId: 'page', pageTitle: '周记', device: 'phone', sides: PHONE_SIDE_NAMES, when: '2026-03-01 10:00:05',
    blocks: r, meta: mm, tailIds: tailIdsOf(r.content, content),
  }) as ConflictRecord
  return { r, content, rec }
}

describe('生成记录', () => {
  test('同一块两边都改了、一边删一边改、标题两边都改：一处一条，写清两边和为什么', () => {
    const { rec, content } = crash()
    expect(rec.kind).toBe('merge')
    expect(rec.tailIds).toHaveLength(1)
    expect((content[content.length - 1] as { id: string }).id).toBe(rec.tailIds[0])
    const p1 = rec.spots.find((s) => s.blockId === 'p1')!
    expect(p1).toMatchObject({ reason: 'both-changed', winner: 'remote', localText: '手机上的晨跑', remoteText: '电脑上的晨跑' })
    expect(p1.why).toBe('电脑上改得更晚：2026-03-01 10:00:00，手机上是 2026-03-01 09:00:00')
    // 删了 vs 改了：也比时间，电脑删得晚 → 删，手机改过的那一版进页尾
    const p2 = rec.spots.find((s) => s.blockId === 'p2')!
    expect(p2).toMatchObject({ reason: 'deleted', winner: 'remote', localText: '读两章书', remoteText: null })
    const title = rec.spots.find((s) => s.field === 'title')!
    expect(title).toMatchObject({ reason: 'field', winner: 'remote', localValue: '手机改的标题', remoteValue: '电脑改的标题' })
    expect(rec.summary).toBe('手机上和电脑上都改了 2 块、1 个字段')
  })

  test('没撞上（两边改的是不同的块）：不记', () => {
    const base = [para('p1', 'a'), para('p2', 'b')]
    const r = mergeBlocks(base, [para('p1', 'a1'), para('p2', 'b')], [para('p1', 'a'), para('p2', 'b1')], {
      local: () => '1', remote: () => '2', localPage: '1', remotePage: '2',
    })
    expect(buildMergeRecord({ id: 'x', pageId: 'p', pageTitle: '', device: 'desktop', sides: PHONE_SIDE_NAMES, when: 'w', blocks: r, tailIds: [] })).toBeNull()
  })

  test('没推上去的：丢掉的那一版整份在记录里', () => {
    const rec = buildDroppedRecord({
      id: 'd1', pageId: null, pageTitle: '周记', device: 'phone', sides: PHONE_SIDE_NAMES, when: '2026-03-01 10:00:00',
      what: '电脑上这一页已经删掉了', content: [para('p1', '晨跑五公里')], base: [para('p1', '晨跑')],
    })
    expect(rec.lost?.content).toEqual([para('p1', '晨跑五公里')])
    expect(rec.lost?.base).toEqual([para('p1', '晨跑')])
    expect(rec.summary).toBe('电脑上这一页已经删掉了')
  })
})

describe('处理', () => {
  test('保留现在这版：拿掉页尾「另一边的版本」', () => {
    const { content, rec } = crash()
    expect(textsOf(resolveKeep(content, rec))).toEqual(['电脑上的晨跑', '写字'])
  })

  test('两版都留：页尾那几块拆成普通内容', () => {
    const { content, rec } = crash()
    const out = textsOf(resolveBoth(content, rec))
    expect(out).toEqual(['电脑上的晨跑', '写字', '标题：手机改的标题', '手机上的晨跑', '读两章书'])
    expect(out.some((t) => t.startsWith('另一边的版本'))).toBe(false)
  })

  test('换成另一版：输的那一版放回原处，字段改回去，页尾拿掉', () => {
    const { content, rec } = crash()
    const out = resolveSwap(content, rec)
    // p1 换成手机那一版；p2 电脑删了（赢了）→ 手机改过的那一版插回页尾那里
    expect(textsOf(out.content)).toEqual(['手机上的晨跑', '写字', '读两章书'])
    expect(out.meta).toEqual({ title: '手机改的标题' })
  })

  test('换成另一版：改了的赢了、块还在，换成删除那一边 = 把它删掉', () => {
    const base = [para('p1', '晨跑'), para('p2', '读书')]
    const r = mergeBlocks(base, [para('p1', '晨跑'), para('p2', '读两章')], [para('p1', '晨跑')], {
      local: () => '2', remote: () => '1', localPage: '2', remotePage: '1',
    })
    const content = appendOtherSide(r.content, r.lost, {}, 'w')
    expect(textsOf(content)).toEqual(['晨跑', '读两章'])
    const rec = buildMergeRecord({ id: 'x', pageId: 'p', pageTitle: '', device: 'phone', sides: PHONE_SIDE_NAMES, when: 'w', blocks: r, tailIds: tailIdsOf(r.content, content) })!
    expect(rec.spots[0]).toMatchObject({ reason: 'deleted', winner: 'local', remoteText: null })
    expect(textsOf(resolveSwap(content, rec).content)).toEqual(['晨跑'])
  })

  test('处理了：updatedAt 往后，处理过的赢', () => {
    const { rec } = crash()
    const done = markResolved(rec, 'kept', '2026-03-02 08:00:00')
    expect(done).toMatchObject({ resolution: 'kept', resolvedAt: '2026-03-02 08:00:00', updatedAt: '2026-03-02 08:00:00' })
  })
})

describe('两端对齐', () => {
  const now = '2026-03-10 00:00:00'
  test('按 id 合，updatedAt 新的赢；一样时处理过的赢；新的在前', () => {
    const a = crash().rec
    const b = { ...a, id: 'c2', createdAt: '2026-03-02 00:00:00', updatedAt: '2026-03-02 00:00:00' }
    const resolved = markResolved(a, 'swapped', '2026-03-01 10:00:05')
    const first = mergeRecords([a], [b, resolved], now)
    expect(first.list.map((r) => r.id)).toEqual(['c2', 'c1'])
    expect(first.list[1].resolution).toBe('swapped')
    expect(first.changed.map((r) => r.id).sort()).toEqual(['c1', 'c2'])
    // 旧的未处理版本再来一次：不盖
    const again = mergeRecords(first.list, [a], now)
    expect(again.changed).toEqual([])
    expect(again.list[1].resolution).toBe('swapped')
  })

  test('处理过超过 30 天的不要了；没处理的一直留着；认不出来的跳过', () => {
    const old = markResolved({ ...crash().rec, id: 'old' }, 'kept', '2026-01-01 00:00:00')
    const open = { ...crash().rec, id: 'open', createdAt: '2026-01-01 00:00:00', updatedAt: '2026-01-01 00:00:00' }
    const out = mergeRecords([], [old, open, { id: 'bad' }, null], now)
    expect(out.list.map((r) => r.id)).toEqual(['open'])
    expect(asRecord({ id: 'x', kind: 'nope', createdAt: 'a', updatedAt: 'b' })).toBeNull()
  })
})
