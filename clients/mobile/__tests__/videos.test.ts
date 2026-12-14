// 视频：id、语境页来源 → 视频、时间写法、转录行、下载进度、状态文字、放哪一份（原生层的规则测试在 android/.../videos/VideoSyncTest.kt）
import {
  applyProgress,
  formatClock,
  isVideoId,
  lineAt,
  transcriptLinesOf,
  videoIdForSource,
  videoStatusText,
  type VideoRow,
} from '../src/lib/videos'
import {
  closeVideo,
  getPlayerState,
  openVideo,
  resolveSource,
  streamFailed,
  type SourceDeps,
} from '../src/lib/video-player'

const row = (over: Partial<VideoRow>): VideoRow => ({
  id: 'BV1xx411c7mD',
  title: '一个视频',
  bytes: 1000,
  time: 1,
  durationSec: 60,
  transcribed: false,
  contextPageId: null,
  bvid: 'BV1xx411c7mD',
  here: false,
  peer: true,
  selected: false,
  partBytes: 0,
  status: 'desktop',
  progress: null,
  ...over,
})

const deps = (local: string | null, remoteOk: boolean): SourceDeps & { paths: string[] } => {
  const paths: string[] = []
  return {
    paths,
    localUri: async () => local,
    remote: async (path) => {
      paths.push(path)
      if (!remoteOk) throw new Error('连不上')
      return { uri: `http://192.168.1.2:39733${path}`, headers: { Authorization: 'Bearer t' } }
    },
  }
}

describe('videos', () => {
  it('id 只认字母、数字、- 和 _', () => {
    expect(isVideoId('BV1xx411c7mD')).toBe(true)
    expect(isVideoId('a_b-c')).toBe(true)
    expect(isVideoId('')).toBe(false)
    expect(isVideoId('../x')).toBe(false)
    expect(isVideoId('a/b')).toBe(false)
    expect(isVideoId('x'.repeat(65))).toBe(false)
  })

  it('语境页来源 → 视频 id：只有 B 站，BV 号就是 id', () => {
    expect(videoIdForSource('bili', 'BV1xx411c7mD')).toBe('BV1xx411c7mD')
    expect(videoIdForSource('ai-doc', 'docs/a.md')).toBeNull()
    expect(videoIdForSource('bili', '../etc')).toBeNull()
    expect(videoIdForSource(null, 'BV1')).toBeNull()
  })

  it('时间的写法', () => {
    expect(formatClock(0)).toBe('0:00')
    expect(formatClock(62.9)).toBe('1:02')
    expect(formatClock(3723)).toBe('1:02:03')
    expect(formatClock(Number.NaN)).toBe('0:00')
  })

  it('转录行：只要带时间的 transcriptLine，按时间排；放到第几秒显示哪一行', () => {
    const blocks = [
      { type: 'heading', content: [{ type: 'text', text: '标题' }] },
      { type: 'transcriptLine', props: { start: 30 }, content: [{ type: 'text', text: '第二句' }] },
      { type: 'transcriptLine', props: { start: 5 }, content: [{ type: 'text', text: '第一' }, { type: 'text', text: '句' }] },
      { type: 'transcriptLine', props: { start: -1 }, content: [{ type: 'text', text: '没有时间' }] },
      { type: 'paragraph', content: [], children: [{ type: 'transcriptLine', props: { start: 60 }, content: '第三句' }] },
    ]
    const lines = transcriptLinesOf(blocks)
    expect(lines).toEqual([{ start: 5, text: '第一句' }, { start: 30, text: '第二句' }, { start: 60, text: '第三句' }])
    expect(lineAt(lines, 0)).toBeNull()
    expect(lineAt(lines, 5)?.text).toBe('第一句')
    expect(lineAt(lines, 29.9)?.text).toBe('第一句')
    expect(lineAt(lines, 45)?.text).toBe('第二句')
    expect(lineAt(lines, 9999)?.text).toBe('第三句')
    expect(lineAt([], 3)).toBeNull()
  })

  it('下载进度合进那一行，清掉的去掉进度', () => {
    const rows = [row({ selected: true, status: 'queued' }), row({ id: 'other' })]
    const a = applyProgress(rows, { type: 'progress', id: 'BV1xx411c7mD', done: 400, total: 1000, state: 'downloading', error: null })
    expect(a[0].progress).toEqual({ done: 400, total: 1000, state: 'downloading', error: null })
    expect(a[0].partBytes).toBe(400)
    expect(a[1]).toBe(rows[1])
    const b = applyProgress(a, { type: 'progress', id: 'BV1xx411c7mD', cleared: true })
    expect(b[0].progress).toBeNull()
    expect(applyProgress(rows, { type: 'changed' })).toBe(rows)
  })

  it('状态那几个字', () => {
    expect(videoStatusText(row({ here: true, peer: true }))).toBe('手机和电脑都有')
    expect(videoStatusText(row({ here: true, peer: false }))).toBe('只在手机上')
    expect(videoStatusText(row({}))).toBe('在电脑上')
    expect(videoStatusText(row({ selected: true }))).toBe('同步时下到手机')
    expect(videoStatusText(row({ selected: true, partBytes: 250 }))).toBe('下了 25%，同步时接着下')
    expect(videoStatusText(row({ selected: true, progress: { done: 999, total: 1000, state: 'downloading', error: null } }))).toBe('正在下 99%')
    expect(videoStatusText(row({ selected: true, progress: { done: 0, total: 1000, state: 'waitWifi', error: null } }))).toBe('等 Wi-Fi 再下')
    expect(videoStatusText(row({ selected: true, peer: false }))).toBe('电脑上已经没有了')
  })
})

describe('video-player', () => {
  afterEach(() => {
    closeVideo()
  })

  it('放哪一份：手机上的 → 电脑上的（带令牌、id 编码进地址）→ 都没有', async () => {
    expect(await resolveSource('BV1', deps('file:///data/videos/BV1.mp4', true))).toEqual({ kind: 'local', uri: 'file:///data/videos/BV1.mp4' })
    const d = deps(null, true)
    expect(await resolveSource('BV1', d)).toEqual({
      kind: 'stream',
      uri: 'http://192.168.1.2:39733/api/sync/videos/BV1',
      headers: { Authorization: 'Bearer t' },
    })
    expect(d.paths).toEqual(['/api/sync/videos/BV1'])
    expect(await resolveSource('BV1', deps(null, false))).toBeNull()
  })

  it('叫出来、放不了出那一行、从电脑放出错也换成那一行', async () => {
    await openVideo({ id: 'BV1', sec: 12 }, deps(null, true))
    let s = getPlayerState()
    expect(s.playing?.source.kind).toBe('stream')
    expect(s.playing?.sec).toBe(12)
    expect(s.missing).toBeNull()

    streamFailed()
    s = getPlayerState()
    expect(s.playing).toBeNull()
    expect(s.missing?.id).toBe('BV1')

    await openVideo({ id: 'BV2' }, deps(null, false))
    s = getPlayerState()
    expect(s.playing).toBeNull()
    expect(s.missing?.id).toBe('BV2')

    // 同一个视频再叫一次：tick 加一（播放器靠它跳到新的时间）
    const before = getPlayerState().tick
    await openVideo({ id: 'BV3', sec: 1 }, deps('file:///x.mp4', false))
    await openVideo({ id: 'BV3', sec: 9 }, deps('file:///x.mp4', false))
    s = getPlayerState()
    expect(s.tick).toBe(before + 2)
    expect(s.playing?.sec).toBe(9)
    expect(s.missing).toBeNull()
  })
})
