// ══════════════════════════════════════════════
// 气泡语音回放（桌面端是每个气泡一个 <audio>；手机端全局一个 MediaPlayer）
//
// 原生层换一条播放时不会给上一条发 playback_end，这里记住「谁在放」，
// 别的气泡开始放时把自己复位。
//
// 别的设备录的语音，消息先同步过来（带 audio_path），录音文件随后由原生层另外拉
// （SyncClient.kt pullChatAudio，规则见 desktop chat_audio.rs）。文件还没到时
// playAudioFile 会 reject。这不是错误，记下来后这条气泡就只显示提示，不再报错；
// 原生层拉到新的录音文件（SolevupDbChanged 的 changed.chatAudio > 0）就把记下的清掉，可以再试。
// 点播放时文件不在：先去已配对的设备取回（存储空间里清理过的也是这样取回来，规则见 android/.../storage/ChatMedia.kt），
// 取回了接着放，取不回才提示「不在这台设备上」。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState } from 'react'
import { DeviceEventEmitter } from 'react-native'
import { fetchBackChatMedia } from '../../lib/storage'
import { playAudioFile, stopAudioPlayback } from '../../lib/voice/voice-native'

export const AUDIO_NOT_ON_DEVICE = '这条语音不在这台设备上'
export const AUDIO_FETCHING = '正在从别的设备取回…'
export const AUDIO_PLAY_FAILED = '播放失败'

/** 录音的相对路径「<会话 id>/<文件名>.wav」（取回用）；传进来的可能是绝对路径。形状同 SyncProtocol.isChatAudioPath */
export function chatAudioKey(path: string): string | null {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length < 2) return null
  const rel = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`
  return /^[A-Za-z0-9_-]+\/[0-9][A-Za-z0-9_+-]*\.wav$/.test(rel) ? rel : null
}

type Owner = object

let activeOwner: Owner | null = null
const ownerListeners = new Set<(owner: Owner | null) => void>()
/** 这次运行里已经确认不存在的文件：气泡重新挂载也不用再试一次 */
const missingPaths = new Set<string>()

function setActiveOwner(owner: Owner | null) {
  activeOwner = owner
  for (const fn of ownerListeners) fn(owner)
}

function safeStop() {
  stopAudioPlayback().catch(() => {})
}

/**
 * 从气泡外面停掉正在放的语音（开始录音、关闭面板时用）。
 * 原生 stop 不发 playback_end，直接调 stopAudioPlayback 的话气泡会一直显示「在放」。
 */
export function stopFairyAudio(): void {
  if (activeOwner) setActiveOwner(null)
  safeStop()
}

export interface AudioPlayback {
  readonly playing: boolean
  /** 不能播放的原因（文件不在本机 / 播放失败）；能播放时为 null */
  readonly problem: string | null
  /** 放 / 停切换。桌面端是暂停续播，原生层只有 stop，所以停了再放是从头开始 */
  readonly toggle: (pathOverride?: string) => void
}

export function useAudioPlayback(path: string | null | undefined): AudioPlayback {
  const [playing, setPlaying] = useState(false)
  const [problem, setProblem] = useState<string | null>(
    path && missingPaths.has(path) ? AUDIO_NOT_ON_DEVICE : null,
  )
  const owner = useRef<Owner>({}).current
  const currentPath = useRef<string | null>(null)

  useEffect(() => {
    const onOwner = (next: Owner | null) => {
      if (next !== owner) setPlaying(false)
    }
    ownerListeners.add(onOwner)
    const sub = DeviceEventEmitter.addListener('voice://playback_end', (e: { path?: string; error?: string }) => {
      if (activeOwner !== owner || e?.path !== currentPath.current) return
      activeOwner = null
      setPlaying(false)
      if (e.error) setProblem(AUDIO_PLAY_FAILED)
    })
    // 同步拉到了新的录音文件：之前「不在这台设备上」的可以再试
    const arrived = DeviceEventEmitter.addListener(
      'SolevupDbChanged',
      (e: { changed?: { chatAudio?: number } } | null) => {
        if ((e?.changed?.chatAudio ?? 0) <= 0) return
        missingPaths.clear()
        setProblem((prev) => (prev?.startsWith(AUDIO_NOT_ON_DEVICE) ? null : prev))
      },
    )
    return () => {
      ownerListeners.delete(onOwner)
      sub.remove()
      arrived.remove()
      // 气泡卸载（切会话）：自己在放就停掉
      if (activeOwner === owner) {
        activeOwner = null
        safeStop()
      }
    }
  }, [owner])

  const fetching = useRef(false)

  const start = useCallback((target: string, allowFetch: boolean) => {
    currentPath.current = target
    setProblem(null)
    setActiveOwner(owner)
    setPlaying(true)
    // 包一层 Promise：native 模块缺失时 requireVoiceNative 是同步抛错
    Promise.resolve()
      .then(() => playAudioFile(target))
      .catch((e: unknown) => {
        const message = e instanceof Error ? e.message : String(e)
        const notHere = message.includes('不存在')
        if (notHere) missingPaths.add(target)
        if (activeOwner === owner) activeOwner = null
        setPlaying(false)
        if (notHere && allowFetch) fetchBackThenPlay(target)
        else setProblem(notHere ? AUDIO_NOT_ON_DEVICE : AUDIO_PLAY_FAILED)
      })
    // fetchBackThenPlay 和 start 互相调用，用函数声明提升
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner])

  function fetchBackThenPlay(target: string) {
    const key = chatAudioKey(target)
    if (!key) {
      setProblem(AUDIO_NOT_ON_DEVICE)
      return
    }
    if (fetching.current) return
    fetching.current = true
    setProblem(AUDIO_FETCHING)
    fetchBackChatMedia('audio', key)
      .then((r) => {
        fetching.current = false
        if (r.ok) {
          missingPaths.delete(target)
          start(target, false)
        } else {
          setProblem(r.reason ? `${AUDIO_NOT_ON_DEVICE}（${r.reason}）` : AUDIO_NOT_ON_DEVICE)
        }
      })
      .catch(() => {
        fetching.current = false
        setProblem(AUDIO_NOT_ON_DEVICE)
      })
  }

  const toggle = useCallback((pathOverride?: string) => {
    if (activeOwner === owner) {
      setActiveOwner(null)
      setPlaying(false)
      safeStop()
      return
    }
    const target = pathOverride ?? path
    if (!target) {
      setProblem(AUDIO_NOT_ON_DEVICE)
      return
    }
    if (missingPaths.has(target)) {
      fetchBackThenPlay(target)
      return
    }
    start(target, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [owner, path, start])

  return { playing, problem, toggle }
}
