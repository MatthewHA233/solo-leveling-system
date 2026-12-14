// 笔记正文的三方合并（src/lib/notes/notes-merge.ts）：基线 / 手机 / 电脑三份正文按块合。测试数据都是编的

import { appendOtherSide, DESKTOP_SIDE_NAMES, mergeBlocks, mergeMeta, sameContent, touchedBlocks, type MergeTimes } from '../src/lib/notes/notes-merge'

type Block = { id: string; type: string; props: Record<string, unknown>; content: unknown; children: Block[] }

const p = (id: string, text: string, children: Block[] = []): Block => ({
  id, type: 'paragraph', props: {}, content: [{ type: 'text', text, styles: {} }], children,
})

/** 正文 → 「id:字」的一串，子块用括号，看着方便 */
function shape(list: readonly unknown[]): string {
  return (list as Block[]).map((b) => {
    const text = Array.isArray(b.content) ? (b.content as { text?: string }[]).map((c) => c.text ?? '').join('') : ''
    const kids = b.children?.length ? `(${shape(b.children)})` : ''
    return `${b.id.length > 8 ? '新' : b.id}:${text}${kids}`
  }).join(' ')
}

/** 手机上这几块在 at 改过，别的块拿不到时间；电脑那一页在 remoteAt 改过 */
function times(localAt: Record<string, string>, remoteAt: string, localPage = '2026-01-01 00:00:00'): MergeTimes {
  return { local: (id) => localAt[id] ?? '', remote: () => remoteAt, localPage, remotePage: remoteAt }
}

const T0 = '2026-03-01 10:00:00'
const T1 = '2026-03-01 10:05:00'
const T2 = '2026-03-01 10:10:00'

describe('mergeBlocks', () => {
  const base = [p('a', '晨跑'), p('b', '读书'), p('c', '写字')]

  test('只有手机改了：用手机的', () => {
    const r = mergeBlocks(base, [p('a', '晨跑五公里'), p('b', '读书'), p('c', '写字')], base, times({ a: T1 }, T0))
    expect(shape(r.content)).toBe('a:晨跑五公里 b:读书 c:写字')
    expect(r.lost).toEqual([])
  })

  test('只有电脑改了：用电脑的', () => {
    const r = mergeBlocks(base, base, [p('a', '晨跑'), p('b', '读两章书'), p('c', '写字')], times({}, T1))
    expect(shape(r.content)).toBe('a:晨跑 b:读两章书 c:写字')
    expect(r.lost).toEqual([])
  })

  test('两边改了不同的块：都留', () => {
    const r = mergeBlocks(
      base,
      [p('a', '晨跑五公里'), p('b', '读书'), p('c', '写字')],
      [p('a', '晨跑'), p('b', '读两章书'), p('c', '写字')],
      times({ a: T1 }, T1),
    )
    expect(shape(r.content)).toBe('a:晨跑五公里 b:读两章书 c:写字')
    expect(r.lost).toEqual([])
  })

  test('两边改了同一块、手机改得晚：手机赢，电脑那一版进「另一边的版本」', () => {
    const r = mergeBlocks(base, [p('a', '手机上的晨跑'), p('b', '读书'), p('c', '写字')], [p('a', '电脑上的晨跑'), p('b', '读书'), p('c', '写字')], times({ a: T2 }, T1))
    expect(shape(r.content)).toBe('a:手机上的晨跑 b:读书 c:写字')
    expect(r.lost).toHaveLength(1)
    expect(r.lost[0].side).toBe('remote')
    const out = appendOtherSide(r.content, r.lost, {}, T2) as Block[]
    expect(out).toHaveLength(4)
    const tail = out[3]
    expect(tail.type).toBe('toggleListItem')
    expect(shape([tail]).startsWith('新:另一边的版本：电脑上的这几处没合进来，手机上改得更晚，用了手机上的')).toBe(true)
    expect(shape(tail.children)).toBe('新:电脑上的晨跑')
  })

  test('两边改了同一块、电脑改得晚：电脑赢，手机那一版进「另一边的版本」', () => {
    const r = mergeBlocks(base, [p('a', '手机上的晨跑'), p('b', '读书'), p('c', '写字')], [p('a', '电脑上的晨跑'), p('b', '读书'), p('c', '写字')], times({ a: T1 }, T2))
    expect(shape(r.content)).toBe('a:电脑上的晨跑 b:读书 c:写字')
    expect(r.lost.map((x) => x.side)).toEqual(['local'])
    const out = appendOtherSide(r.content, r.lost, {}, T2) as Block[]
    expect(shape([out[3]]).startsWith('新:另一边的版本：手机上的这几处没合进来，电脑上改得更晚')).toBe(true)
    expect(shape(out[3].children)).toBe('新:手机上的晨跑')
  })

  test('时间一样算电脑赢', () => {
    const r = mergeBlocks(base, [p('a', '手机'), p('b', '读书'), p('c', '写字')], [p('a', '电脑'), p('b', '读书'), p('c', '写字')], times({ a: T1 }, T1))
    expect(shape(r.content)).toBe('a:电脑 b:读书 c:写字')
    expect(r.lost.map((x) => x.side)).toEqual(['local'])
  })

  test('手机加了块、电脑也加了块：各自插在原来前一块后面', () => {
    const r = mergeBlocks(
      base,
      [p('a', '晨跑'), p('n', '手机新加'), p('b', '读书'), p('c', '写字')],
      [p('a', '晨跑'), p('b', '读书'), p('c', '写字'), p('m', '电脑新加')],
      times({ n: T1 }, T1),
    )
    expect(shape(r.content)).toBe('a:晨跑 n:手机新加 b:读书 c:写字 m:电脑新加')
    expect(r.lost).toEqual([])
  })

  test('电脑删了块、手机没动：删', () => {
    const r = mergeBlocks(base, base, [p('a', '晨跑'), p('c', '写字')], times({}, T1))
    expect(shape(r.content)).toBe('a:晨跑 c:写字')
    expect(r.lost).toEqual([])
  })

  test('电脑删了块、手机后来又改了它：留手机改过的', () => {
    const r = mergeBlocks(base, [p('a', '晨跑'), p('b', '读三章书'), p('c', '写字')], [p('a', '晨跑'), p('c', '写字')], times({ b: T2 }, T1))
    expect(shape(r.content)).toBe('a:晨跑 b:读三章书 c:写字')
  })

  test('手机先改了块、电脑后来删了它：删，手机改的那一版进「另一边的版本」', () => {
    const r = mergeBlocks(base, [p('a', '晨跑'), p('b', '读三章书'), p('c', '写字')], [p('a', '晨跑'), p('c', '写字')], times({ b: T1 }, T2))
    expect(shape(r.content)).toBe('a:晨跑 c:写字')
    expect(r.lost).toHaveLength(1)
    expect(r.lost[0]).toMatchObject({ side: 'local', reason: 'deleted' })
  })

  test('手机把一块缩进到上一块底下、电脑改了它的字：位置照手机、字照电脑', () => {
    const r = mergeBlocks(
      base,
      [p('a', '晨跑', [p('b', '读书')]), p('c', '写字')],
      [p('a', '晨跑'), p('b', '读两章书'), p('c', '写字')],
      times({ b: T1 }, T1),
    )
    expect(shape(r.content)).toBe('a:晨跑(b:读两章书) c:写字')
  })

  test('电脑删了父块、手机在它底下加了子块：子块提到父块原来的位置', () => {
    const r = mergeBlocks(
      base,
      [p('a', '晨跑'), p('b', '读书', [p('k', '手机加的子块')]), p('c', '写字')],
      [p('a', '晨跑'), p('c', '写字')],
      times({ k: T1 }, T2),
    )
    expect(shape(r.content)).toBe('a:晨跑 k:手机加的子块 c:写字')
  })

  test('手机上新建的页（基线是空的）：手机的全留', () => {
    const r = mergeBlocks([], [p('x', '第一行'), p('y', '第二行')], [], times({ x: T1, y: T1 }, T0))
    expect(shape(r.content)).toBe('x:第一行 y:第二行')
  })

  test('两边一模一样：原样', () => {
    const r = mergeBlocks(base, base, base, times({}, T0))
    expect(sameContent(r.content, base)).toBe(true)
  })
})

describe('sameContent / touchedBlocks', () => {
  test('编辑器补上的默认属性、空样式不算改动', () => {
    const plain = [{ id: 'a', type: 'paragraph', props: {}, content: '晨跑', children: [] }]
    const filled = [{ id: 'a', type: 'paragraph', props: { textAlignment: 'left', textColor: 'default' }, content: [{ type: 'text', text: '晨跑', styles: {} }], children: [] }]
    expect(sameContent(plain, filled)).toBe(true)
    expect(touchedBlocks(plain, filled)).toEqual([])
  })

  test('改字、新加、删掉、换父块都记成动过', () => {
    const before = [p('a', '一'), p('b', '二'), p('c', '三')]
    const after = [p('a', '一改'), p('c', '三', [p('b', '二')]), p('d', '四')]
    expect(touchedBlocks(before, after).sort()).toEqual(['a', 'b', 'd'])
    expect(touchedBlocks(before, [p('a', '一')]).sort()).toEqual(['b', 'c'])
  })
})

describe('mergeMeta', () => {
  test('手机改了标题、电脑改了图标：都要（patch 只列和电脑不一样的）', () => {
    const r = mergeMeta({ title: '旧', icon: null }, { title: '新标题', icon: null }, { title: '旧', icon: '🌱' }, () => T1, T1)
    expect(r.patch).toEqual({ title: '新标题' })
    expect(r.lostLocal).toEqual({})
    expect(r.lostRemote).toEqual({})
  })

  test('两边都改了标题：后改的赢，输的记下来', () => {
    const later = mergeMeta({ title: '旧' }, { title: '手机' }, { title: '电脑' }, () => T2, T1)
    expect(later.patch).toEqual({ title: '手机' })
    expect(later.lostRemote).toEqual({ title: '电脑' })
    const earlier = mergeMeta({ title: '旧' }, { title: '手机' }, { title: '电脑' }, () => T0, T1)
    expect(earlier.patch).toEqual({})
    expect(earlier.lostLocal).toEqual({ title: '手机' })
    const out = appendOtherSide([], [], { local: earlier.lostLocal }, T1) as Block[]
    expect(shape(out[0].children)).toBe('新:标题：手机')
  })

  test('icon 的空串和 null 一样', () => {
    const r = mergeMeta({ icon: null }, { icon: '' }, { icon: null }, () => T1, T0)
    expect(r.patch).toEqual({})
  })
})

describe('电脑上调用（tie = local、电脑的叫法）', () => {
  const base = [p('a', '一'), p('b', '二')]
  test('同一块两边都改、时间一样：tie = local 时这边赢，不写 tie 时另一边赢', () => {
    const at = '2026-05-01 10:00:00'
    const t: MergeTimes = { local: () => at, remote: () => at, localPage: at, remotePage: at }
    const local = [p('a', '这边'), p('b', '二')]
    const remote = [p('a', '那边'), p('b', '二')]
    expect(shape(mergeBlocks(base, local, remote, { ...t, tie: 'local' }).content).split(' ').slice(0, 2)).toEqual(['a:这边', 'b:二'])
    expect(shape(mergeBlocks(base, local, remote, t).content).split(' ').slice(0, 2)).toEqual(['a:那边', 'b:二'])
  })

  test('标题两边都改、时间一样：tie = local 时这边赢', () => {
    const at = '2026-05-01 10:00:00'
    const r = mergeMeta({ title: '旧' }, { title: '这边' }, { title: '那边' }, () => at, at, 'local')
    expect(r.patch.title).toBe('这边')
    expect(r.lostRemote.title).toBe('那边')
  })

  test('「另一边的版本」用电脑上的叫法', () => {
    const out = appendOtherSide([], [{ side: 'remote', block: p('x', '手机推上来的'), reason: 'both-changed' }], {}, '2026-05-01 10:00:00', DESKTOP_SIDE_NAMES) as { content: { text: string }[] }[]
    expect(out[0].content[0].text).toBe('另一边的版本：另一端的这几处没合进来，这台电脑上改得更晚，用了这台电脑上的（2026-05-01 10:00:00 合并）')
  })
})
