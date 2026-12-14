/**
 * Solevup — 手机端
 * 昼夜表 / 暗影体 / 洪流域 / 协议志 / 感知
 * 暗影体为全局智能体层：中央按钮短按 = 底部轻对话条（矮），dock「展开」= 聊天弹层（高）；
 * 长按 = 任意界面按住说话（上滑取消），松手发送后轻对话条浮出，不离开当前界面。
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { StatusBar, StyleSheet, View, useWindowDimensions } from 'react-native'
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context'
import TabBar from './src/components/TabBar'
import type { TabKey, VoiceGestureHandlers } from './src/components/TabBar'
import VoiceGestureOverlay, { type VoiceZone } from './src/components/VoiceGestureOverlay'
import AgentPanel from './src/components/AgentPanel'
import DayNightScreen from './src/screens/DayNightScreen'
import PerceptionScreen from './src/screens/PerceptionScreen'
import NotesScreen from './src/screens/NotesScreen'
import ProtocolScreen from './src/screens/ProtocolScreen'
import VideoPlayerHost from './src/components/video/VideoPlayerHost'
import { theme } from './src/theme'
import { stopFairyAudio } from './src/components/fairy/useAudioPlayback'
import { chatController } from './src/lib/agent/chat-controller'
import { useChatSelector } from './src/lib/agent/use-chat-controller'
// 触发 SyncServerModule 加载：它注册后 SolevupDbChanged 才能到 JS（inlineRequires 下不碰就不加载）
import './src/lib/syncserver'
import { startNotesAutoSync } from './src/lib/notes/notes-sync'

// 页面没有 props（洪流域只有一个 active）：录音计时、面板开关让 AppContent 重渲染时直接跳过它们
const StageDayNight = memo(DayNightScreen)
const StageNotes = memo(NotesScreen)
const StageProtocol = memo(ProtocolScreen)
const StagePerception = memo(PerceptionScreen)

/** 按住不到这么久松手算误触 */
const VOICE_MIN_HOLD_MS = 500

function App() {
  return (
    <SafeAreaProvider>
      <StatusBar barStyle="dark-content" backgroundColor={theme.bg} />
      <AppContent />
    </SafeAreaProvider>
  )
}

function AppContent() {
  const insets = useSafeAreaInsets()
  // 只订阅这两个值：回复每流出一段字控制器都会变，这一层不跟着重算
  const fairyState = useChatSelector((c) => c.fairyState)
  const partialText = useChatSelector((c) => c.partialText)
  const { height: H } = useWindowDimensions()
  const [tab, setTab] = useState<TabKey>('daynight')
  // 洪流域是一个 WebView（电脑端的笔记界面）：第一次切过去才建，之后切走也不卸载，网页、打开的页面和光标都留着
  const [notesVisited, setNotesVisited] = useState(false)
  if (tab === 'torrent' && !notesVisited) setNotesVisited(true)

  // ── 全局语音手势状态 ──
  const [voiceActive, setVoiceActive] = useState(false)
  const [orbAway, setOrbAway] = useState(false)
  const [voiceZone, setVoiceZone] = useState<VoiceZone>('send')
  const [recordMs, setRecordMs] = useState(0)
  const [panelOpen, setPanelOpen] = useState(false)
  const recordTimerRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const recordMsRef = useRef(0)
  const zoneRef = useRef<VoiceZone>('send')

  useEffect(() => {
    void chatController.init()
    // 笔记镜像：读进内存，之后自己按时同步（洪流域那一页打开时也会同步一轮）
    startNotesAutoSync()
  }, [])

  const zoneAt = useCallback((_x: number, y: number): VoiceZone => {
    // 手指上滑离开底部带（取消钮 bottom 30% 起算）即进入取消
    return y < H * 0.72 ? 'cancel' : 'send'
  }, [H])

  const stopTimer = () => {
    if (recordTimerRef.current) {
      clearInterval(recordTimerRef.current)
      recordTimerRef.current = null
    }
  }

  const voice: VoiceGestureHandlers = {
    onStart: () => {
      stopFairyAudio()
      setVoiceActive(true)
      setOrbAway(true)
      setVoiceZone('send')
      zoneRef.current = 'send'
      setRecordMs(0)
      recordMsRef.current = 0
      recordTimerRef.current = setInterval(() => {
        recordMsRef.current += 100
        setRecordMs(recordMsRef.current)
      }, 100)
      chatController.voicePressStart()
    },
    onMove: (x, y) => {
      const z = zoneAt(x, y)
      if (z !== zoneRef.current) {
        zoneRef.current = z
        setVoiceZone(z)
      }
    },
    onEnd: (x, y) => {
      stopTimer()
      setVoiceActive(false)
      const commit = zoneAt(x, y) !== 'cancel' && recordMsRef.current >= VOICE_MIN_HOLD_MS
      setRecordMs(0)
      recordMsRef.current = 0
      chatController.voicePressEnd(commit)
      // 松手发送 → 浮出临时面板（已展开则面板本身就是完整界面）；识别失败的提示也在里面
      if (commit) setPanelOpen(true)
    },
    onCancel: () => {
      stopTimer()
      setVoiceActive(false)
      setRecordMs(0)
      recordMsRef.current = 0
      chatController.voicePressCancel()
    },
  }

  return (
    <View style={[styles.root, { paddingTop: insets.top }]}>
      <View style={styles.body}>
        {notesVisited && (
          <View style={[StyleSheet.absoluteFill, tab !== 'torrent' && styles.offstage]} pointerEvents={tab === 'torrent' ? 'auto' : 'none'}>
            <StageNotes active={tab === 'torrent'} />
          </View>
        )}
        {tab === 'daynight' ? (
          <StageDayNight />
        ) : tab === 'torrent' ? null : tab === 'protocol' ? (
          <StageProtocol />
        ) : (
          <StagePerception />
        )}
      </View>



      <View style={{ paddingBottom: insets.bottom, backgroundColor: theme.surface }}>
        <TabBar
          active={tab}
          onChange={(k) => { setPanelOpen(false); setTab(k) }}
          onCenterPress={() => setPanelOpen((v) => !v)}
          voice={voice}
          orbAway={orbAway}
          orbState={voiceActive ? 'listening' : fairyState}
        />
      </View>

      {/* 暗影体临时面板：顶部拖拽调高，点击外部收起 */}
      <AgentPanel visible={panelOpen} onClose={() => setPanelOpen(false)} />

      {/* 视频播放器（全屏）和放不了时底下那一行：存储空间 → 视频、笔记里点转录的时间叫出来 */}
      <VideoPlayerHost />

      {/* 按住说话手势浮层（最顶层）；fairy 回家后中央球再现身 */}
      <VoiceGestureOverlay
        visible={voiceActive}
        zone={voiceZone}
        recordMs={recordMs}
        partialText={partialText}
        onReturnedHome={() => setOrbAway(false)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  body: {
    flex: 1,
    backgroundColor: theme.bg,
  },
  // 洪流域切走时：不卸载，只是看不见、点不到（别的页面画在它上面）
  offstage: {
    opacity: 0,
  },
})

export default App
