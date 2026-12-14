// ══════════════════════════════════════════════
// 洪流域 · 笔记（手机端）：整页一个 WebView，打开的就是电脑端那套笔记界面，代码和电脑端是同一份
//   网页是电脑端工程另打的一个入口（clients/desktop/src/notes-mobile/，npm run build:notes-web），
//   gradle 打包时自动放进 assets/notes-web/。网页里的数据请求经桥交给这里，由手机上的笔记库照电脑端的样子答
//   （lib/notes/notes-bridge.ts → notes-server.ts；消息格式 lib/notes/notes-bridge-protocol.ts）。
//   读写都在手机上，和电脑的对齐在后台（lib/notes/notes-sync.ts），界面上不显示连没连上。
//
//   原来原生画的首页和页面（components/notes/NotesHome.tsx、NotePageView.tsx、NoteBlocks.tsx）入口不用了，文件先留着。
//
//   · 返回键：网页随时报「能不能处理返回」（关浮层、关右栏、收侧栏、回到上一个看的），能就交给网页，不能就照系统的来
//   · 键盘：targetSdk 36 下 adjustResize 不生效，自己量键盘盖住了多少，给 WebView 让出来
//   · 切走 / 退到后台：叫网页把攒着没存的改动马上存掉；切回来 / 回到前台：告诉网页（电脑端当作窗口重新拿到焦点）
//   · 外链：网页里点到 http(s) 链接交给系统浏览器，WebView 不跳走
//   · 事件：手机上的库变了（拉到电脑上的改动、Fairy 改了笔记、合并过），notes-events.ts 的事件原样转给网页重读
// ══════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState, type ComponentType, type RefAttributes } from 'react'
import { AppState, BackHandler, Keyboard, Linking, StyleSheet, View } from 'react-native'
import { WebView, type WebViewMessageEvent, type WebViewProps } from 'react-native-webview'
import type { ShouldStartLoadRequest } from 'react-native-webview/lib/WebViewTypes'
import { askOnce, handleNotesRequest } from '../lib/notes/notes-bridge'
import type { HostToWeb, WebToHost } from '../lib/notes/notes-bridge-protocol'
import { onNotesEvent } from '../lib/notes/notes-events'
import { ensureNotesLoaded, syncNotes } from '../lib/notes/notes-sync'
import { getMeta } from '../lib/notes/notes-db'
import { openVideo } from '../lib/video-player'
import { videoIdForSource } from '../lib/videos'
import { theme } from '../theme'

// react-native-webview 的类型写成了 Component<WebViewProps & P>，P 默认 undefined，交起来是 never（JSX 里什么属性都报错）：换个写法用
const NotesWebView = WebView as unknown as ComponentType<WebViewProps & RefAttributes<WebView>>

const NOTES_WEB_DIR = 'file:///android_asset/notes-web/'
const NOTES_WEB_URI = `${NOTES_WEB_DIR}index.html`
/** 和网页的底色一样（白底，mobile-theme.css），加载的那一下不闪 */
const WEB_BG = theme.surface

export default function NotesScreen({ active = true }: {
  /** 洪流域此刻是不是显示在前面的那一页（App 切走时不卸载，网页和编辑状态都留着） */
  readonly active?: boolean
}) {
  const webRef = useRef<WebView>(null)
  const containerRef = useRef<View>(null)
  const canBackRef = useRef(false)
  const activeRef = useRef(active)
  const [webKey, setWebKey] = useState(0)
  const [keyboardPad, setKeyboardPad] = useState(0)

  const send = useCallback((msg: HostToWeb) => {
    webRef.current?.injectJavaScript(`window.__notesBridge && window.__notesBridge.receive(${JSON.stringify(msg)}); true;`)
  }, [])

  const onMessage = useCallback((e: WebViewMessageEvent) => {
    let msg: WebToHost
    try {
      msg = JSON.parse(e.nativeEvent.data) as WebToHost
    } catch {
      return
    }
    switch (msg.kind) {
      case 'request': {
        const { id } = msg
        void handleNotesRequest(msg.request).then((response) => send({ kind: 'response', id, response }))
        return
      }
      case 'ask': {
        const { id } = msg
        askOnce(msg.ask).then(
          (text) => send({ kind: 'askResult', id, text }),
          (err: unknown) => send({ kind: 'askResult', id, error: err instanceof Error ? err.message : String(err) }),
        )
        return
      }
      case 'log':
        if (msg.level === 'error') console.error('[笔记网页]', msg.text)
        else if (msg.level === 'warn') console.warn('[笔记网页]', msg.text)
        else console.log('[笔记网页]', msg.text)
        return
      case 'backState':
        canBackRef.current = msg.canHandle
        return
      case 'ready':
        console.log('[笔记网页] 已就绪')
        return
      case 'playVideo': {
        // 点了语境页转录前面的时间：用原生播放器放（手机上有放手机上的，没有从电脑边下边放；lib/video-player.ts）
        const id = videoIdForSource(msg.sourceKind, msg.sourceId)
        if (!id) return
        const sec = Number.isFinite(msg.sec) ? Math.max(0, msg.sec) : 0
        void openVideo({ id, sec, pageId: msg.pageId || null, title: getMeta(msg.pageId)?.title })
        return
      }
    }
  }, [send])

  // 切过来 / 切走
  useEffect(() => {
    activeRef.current = active
    if (active) {
      send({ kind: 'event', name: 'host:visible' })
      // 切过来时和电脑对齐一轮（后台跑，界面照常用手机上的库）
      void ensureNotesLoaded().then(() => syncNotes())
    } else {
      send({ kind: 'command', name: 'flush' })
    }
  }, [active, send])

  // 退到后台先存；回到前台再告诉网页
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') {
        if (activeRef.current) send({ kind: 'event', name: 'host:visible' })
      } else {
        send({ kind: 'command', name: 'flush' })
      }
    })
    return () => sub.remove()
  }, [send])

  // 手机上的库变了：转给网页（重拉页面树、索引，开着的页重读）
  useEffect(() => onNotesEvent((name, payload) => send({ kind: 'event', name, payload })), [send])

  // 返回键：网页说能处理才吃下
  useEffect(() => {
    if (!active) return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (!canBackRef.current) return false
      send({ kind: 'command', name: 'back' })
      return true
    })
    return () => sub.remove()
  }, [active, send])

  // 键盘盖住了这一块多少，就在底下让出多少
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', (e) => {
      const top = e.endCoordinates.screenY
      containerRef.current?.measureInWindow((_x, y, _w, h) => {
        setKeyboardPad(Math.max(0, Math.round(y + h - top)))
      })
    })
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardPad(0))
    return () => {
      show.remove()
      hide.remove()
    }
  }, [])

  const onShouldStartLoad = useCallback((req: ShouldStartLoadRequest) => {
    if (!req.isTopFrame) return true
    if (req.url.startsWith(NOTES_WEB_DIR) || req.url.startsWith('about:') || req.url.startsWith('data:') || req.url.startsWith('blob:')) return true
    if (/^https?:\/\//i.test(req.url)) void Linking.openURL(req.url).catch(() => undefined)
    return false
  }, [])

  return (
    <View ref={containerRef} style={[styles.root, { paddingBottom: keyboardPad }]} collapsable={false}>
      <NotesWebView
        key={webKey}
        ref={webRef}
        source={{ uri: NOTES_WEB_URI }}
        originWhitelist={['*']}
        style={styles.web}
        javaScriptEnabled
        domStorageEnabled
        // file:// 下页面要读自己 assets 里的字体（字体加载要过跨域检查）
        allowFileAccess
        allowFileAccessFromFileURLs
        setSupportMultipleWindows={false}
        setBuiltInZoomControls={false}
        // 网页的排版按电脑端的像素写的，不跟系统字号缩放
        textZoom={100}
        overScrollMode="never"
        mixedContentMode="never"
        webviewDebuggingEnabled={__DEV__}
        onMessage={onMessage}
        onShouldStartLoadWithRequest={onShouldStartLoad}
        // 网页进程被系统回收了：整个重开
        onRenderProcessGone={() => setWebKey((k) => k + 1)}
      />
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: WEB_BG },
  web: { flex: 1, backgroundColor: WEB_BG },
})
