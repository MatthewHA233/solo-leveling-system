// ══════════════════════════════════════════════
// 视频播放器（全屏）+ 放不了时底下那一行。挂在 App 最外层，由 lib/video-player.ts 叫出来
//   · 播放器用 react-native-video（安卓上是 ExoPlayer）：放 / 停、拖进度、当前时间、关掉；返回键关掉
//   · 放手机上的文件，或者从电脑边下边放（带令牌）；从电脑放出错了（电脑上也没有、断了）就关掉，换成底下那一行
//   · 有语境页的，画面下面跟着显示正在说的那一句转录（转录从手机上的笔记库里读，不找电脑）
//   · 底下那一行：「这个视频不在这台手机上」+「下到手机」（选上，同步时下）；不显示连没连上电脑
//   外观照手机端：黑底白字，平的，不加阴影和光
// ══════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Modal, Pressable, StyleSheet, Text, View, type GestureResponderEvent } from 'react-native'
import Svg, { Polygon, Rect } from 'react-native-svg'
import Video, { type OnLoadData, type OnProgressData, type VideoRef } from 'react-native-video'
import { useSafeAreaInsets } from 'react-native-safe-area-context'
import { alpha, fonts, theme } from '../../theme'
import { IconClose } from '../fairy/icons'
import { showTip } from '../fairy/tip'
import {
  closeVideo,
  dismissMissing,
  getPlayerState,
  streamFailed,
  subscribePlayer,
  type PlayerState,
  type VideoRequest,
} from '../../lib/video-player'
import { formatClock, lineAt, listVideos, selectVideos, transcriptLinesOf, type TranscriptLine } from '../../lib/videos'
import { allMetas, ensureNotesLoaded, getMeta, readPage } from '../../lib/notes/notes-db'

/** 底下那一行放多久自己收 */
const MISSING_LINE_MS = 8000

function usePlayer(): PlayerState {
  return useSyncExternalStore(subscribePlayer, getPlayerState, getPlayerState)
}

/** 这个视频的语境页：给了 pageId 用它，否则按 BV 号找 */
function contextPageOf(req: VideoRequest): string | null {
  if (req.pageId && getMeta(req.pageId)) return req.pageId
  const m = allMetas().find((p) => p.kind === 'context' && p.sourceKind === 'bili' && p.sourceId === req.id && !p.deletedAt)
  return m?.id ?? null
}

/** 标题和转录：标题先用叫的时候给的，再用语境页的、视频列表里的 */
function useVideoInfo(req: VideoRequest | null): { title: string; lines: readonly TranscriptLine[] } {
  const [info, setInfo] = useState<{ title: string; lines: readonly TranscriptLine[] }>({ title: '', lines: [] })
  const id = req?.id ?? null
  const pageId = req?.pageId ?? null
  const given = req?.title ?? ''
  useEffect(() => {
    setInfo({ title: given, lines: [] })
    if (!id) return
    let alive = true
    void (async () => {
      let title = given
      let lines: readonly TranscriptLine[] = []
      try {
        await ensureNotesLoaded()
        const page = contextPageOf({ id, pageId })
        if (page) {
          const full = await readPage(page)
          if (full) {
            lines = transcriptLinesOf(full.content)
            if (!title) title = full.meta.title
          }
        }
        if (!title) title = (await listVideos()).rows.find((r) => r.id === id)?.title ?? ''
      } catch {
        /* 读不到转录就不显示 */
      }
      if (alive) setInfo({ title: title || id, lines })
    })()
    return () => { alive = false }
  }, [id, pageId, given])
  return info
}

export default function VideoPlayerHost() {
  const state = usePlayer()
  return (
    <>
      <PlayerModal state={state} />
      {state.missing && <MissingLine req={state.missing} tick={state.tick} />}
    </>
  )
}

function PlayerModal({ state }: { state: PlayerState }) {
  const insets = useSafeAreaInsets()
  const playing = state.playing
  const ref = useRef<VideoRef>(null)
  const [paused, setPaused] = useState(false)
  const [duration, setDuration] = useState(0)
  const [current, setCurrent] = useState(0)
  const [dragAt, setDragAt] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const loadedRef = useRef(false)
  const endedRef = useRef(false)
  const startRef = useRef(0)
  const { title, lines } = useVideoInfo(playing)

  // 换了一个视频（或换了一份）：播放器重新装，等它装好再跳（这一段要在下面那段前面跑）
  const key = playing ? `${playing.id}\u0000${playing.source.kind}` : ''
  useEffect(() => {
    loadedRef.current = false
    setLoading(true)
    setDuration(0)
  }, [key])

  // 叫一次（换视频、同一个视频点了别的时间）：从那个时间放
  useEffect(() => {
    if (!playing) return
    startRef.current = Math.max(0, playing.sec ?? 0)
    endedRef.current = false
    setPaused(false)
    setCurrent(startRef.current)
    if (loadedRef.current) ref.current?.seek(startRef.current)
    // 只认 tick：同一个视频再叫一次也要跳
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.tick])

  const onLoad = useCallback((d: OnLoadData) => {
    loadedRef.current = true
    setLoading(false)
    setDuration(d.duration)
    if (startRef.current > 0) ref.current?.seek(startRef.current)
  }, [])

  const onProgress = useCallback((d: OnProgressData) => setCurrent(d.currentTime), [])

  const onError = useCallback(() => {
    if (playing?.source.kind === 'stream') streamFailed()
    else {
      showTip('这个视频放不了')
      closeVideo()
    }
  }, [playing])

  const seekTo = (sec: number) => {
    const t = Math.max(0, Math.min(duration || sec, sec))
    endedRef.current = false
    setCurrent(t)
    ref.current?.seek(t)
  }

  /** 放 / 停；放完了再点放从头来 */
  const togglePlay = () => {
    if (paused && endedRef.current) seekTo(0)
    setPaused((p) => !p)
  }

  const shown = dragAt ?? current
  const line = lines.length > 0 ? lineAt(lines, shown) : null

  return (
    <Modal visible={playing != null} animationType="fade" statusBarTranslucent onRequestClose={closeVideo}>
      <View style={[styles.player, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={styles.top}>
          <Pressable hitSlop={12} accessibilityRole="button" accessibilityLabel="关掉" onPress={closeVideo} style={styles.topBtn}>
            <IconClose size={20} color={PLAYER_INK} />
          </Pressable>
          <Text style={styles.title} numberOfLines={1}>{title}</Text>
          {playing?.source.kind === 'stream' && <Text style={styles.from}>电脑上的</Text>}
        </View>

        <Pressable style={styles.stage} onPress={togglePlay} accessibilityLabel={paused ? '放' : '停'}>
          {playing && (
            <Video
              key={key}
              ref={ref}
              source={playing.source.kind === 'stream'
                ? { uri: playing.source.uri, headers: { ...playing.source.headers } }
                : { uri: playing.source.uri }}
              style={StyleSheet.absoluteFill}
              resizeMode="contain"
              paused={paused}
              progressUpdateInterval={250}
              onLoad={onLoad}
              onProgress={onProgress}
              onBuffer={(b) => setLoading(b.isBuffering)}
              onEnd={() => { endedRef.current = true; setPaused(true) }}
              onError={onError}
            />
          )}
          {loading && <Text style={styles.loading}>加载中…</Text>}
        </Pressable>

        <View style={styles.lineBox}>
          {line ? <Text style={styles.line} numberOfLines={3}>{line.text}</Text> : null}
        </View>

        <View style={styles.controls}>
          <Pressable hitSlop={10} accessibilityRole="button" accessibilityLabel={paused ? '放' : '停'} onPress={togglePlay} style={styles.playBtn}>
            {paused ? <PlayGlyph /> : <PauseGlyph />}
          </Pressable>
          <Text style={styles.time}>{formatClock(shown)} / {duration > 0 ? formatClock(duration) : '--:--'}</Text>
          <SeekBar
            value={shown}
            duration={duration}
            onDrag={setDragAt}
            onSeek={(sec) => { setDragAt(null); seekTo(sec) }}
          />
        </View>
      </View>
    </Modal>
  )
}

const PLAYER_BG = '#000000'
const PLAYER_INK = '#FFFFFF'

function PlayGlyph() {
  return (
    <Svg width={18} height={18} viewBox="0 0 24 24" fill={PLAYER_INK} stroke="none">
      <Polygon points="6 3 20 12 6 21 6 3" />
    </Svg>
  )
}

function PauseGlyph() {
  return (
    <Svg width={18} height={18} viewBox="0 0 24 24" fill={PLAYER_INK} stroke="none">
      <Rect x={5} y={4} width={5} height={16} rx={1} />
      <Rect x={14} y={4} width={5} height={16} rx={1} />
    </Svg>
  )
}

/** 进度条：按住拖，松手跳过去（拖的时候时间跟着走） */
function SeekBar({ value, duration, onDrag, onSeek }: {
  value: number
  duration: number
  onDrag: (sec: number | null) => void
  onSeek: (sec: number) => void
}) {
  const widthRef = useRef(1)
  const at = (e: GestureResponderEvent) => Math.min(1, Math.max(0, e.nativeEvent.locationX / widthRef.current)) * duration
  const frac = duration > 0 ? Math.min(1, Math.max(0, value / duration)) : 0
  return (
    <View
      style={styles.seek}
      onLayout={(e) => { widthRef.current = Math.max(1, e.nativeEvent.layout.width) }}
      onStartShouldSetResponder={() => duration > 0}
      onMoveShouldSetResponder={() => duration > 0}
      onResponderTerminationRequest={() => false}
      onResponderGrant={(e) => onDrag(at(e))}
      onResponderMove={(e) => onDrag(at(e))}
      onResponderRelease={(e) => onSeek(at(e))}
      onResponderTerminate={() => onDrag(null)}
    >
      <View style={styles.track} pointerEvents="none">
        <View style={[styles.fill, { width: `${frac * 100}%` }]} />
      </View>
      <View style={[styles.knob, { left: `${frac * 100}%` }]} pointerEvents="none" />
    </View>
  )
}

/** 放不了时底下那一行：这个视频不在这台手机上 +「下到手机」 */
function MissingLine({ req, tick }: { req: VideoRequest; tick: number }) {
  const insets = useSafeAreaInsets()
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    const t = setTimeout(dismissMissing, MISSING_LINE_MS)
    return () => clearTimeout(t)
  }, [tick])
  const download = async () => {
    setBusy(true)
    try {
      await selectVideos([req.id], true)
      showTip('选上了，同步时下到手机')
      dismissMissing()
    } catch (e) {
      showTip(`没选上：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setBusy(false)
    }
  }
  return (
    <View style={[styles.missing, { bottom: insets.bottom + 72 }]}>
      <Text style={styles.missingText} numberOfLines={2}>这个视频不在这台手机上</Text>
      <Pressable accessibilityRole="button" disabled={busy} onPress={() => { void download() }} style={({ pressed }) => [styles.missingBtn, (pressed || busy) && styles.dim]}>
        <Text style={styles.missingBtnText}>下到手机</Text>
      </Pressable>
      <Pressable hitSlop={10} accessibilityRole="button" accessibilityLabel="不用了" onPress={dismissMissing}>
        <IconClose size={16} color={theme.inkSoft} />
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  dim: { opacity: 0.45 },
  player: { flex: 1, backgroundColor: PLAYER_BG },
  top: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  topBtn: { padding: 4 },
  title: { flex: 1, minWidth: 0, fontSize: 15, color: PLAYER_INK },
  from: { fontSize: 11, color: alpha(PLAYER_INK, 0.6) },
  stage: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  loading: { fontSize: 12, color: alpha(PLAYER_INK, 0.7) },
  lineBox: { minHeight: 54, paddingHorizontal: 20, justifyContent: 'center' },
  line: { fontSize: 14, lineHeight: 20, color: alpha(PLAYER_INK, 0.85), textAlign: 'center' },
  controls: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12 },
  playBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  time: { fontSize: 12, color: PLAYER_INK, fontFamily: fonts.mono },
  seek: { flex: 1, height: 32, justifyContent: 'center' },
  track: { height: 3, borderRadius: 2, backgroundColor: alpha(PLAYER_INK, 0.25), overflow: 'hidden' },
  fill: { height: 3, backgroundColor: PLAYER_INK },
  knob: { position: 'absolute', width: 12, height: 12, borderRadius: 6, marginLeft: -6, backgroundColor: PLAYER_INK },

  missing: {
    position: 'absolute', left: 12, right: 12, flexDirection: 'row', alignItems: 'center', gap: 10,
    paddingHorizontal: 14, paddingVertical: 10, borderRadius: 10, backgroundColor: theme.surface,
    borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line,
  },
  missingText: { flex: 1, fontSize: 13, color: theme.ink },
  missingBtn: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.accentSoft },
  missingBtnText: { fontSize: 12, color: theme.accent },
})
