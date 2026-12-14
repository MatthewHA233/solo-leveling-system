// ══════════════════════════════════════════════
// 手机里的笔记网页（洪流域）：电脑端的笔记界面原样搬进手机，代码和电脑端是同一份
//   打包：vite.notes-mobile.config.ts（npm run build:notes-web），出到手机工程的 assets/notes-web/，
//   手机 App 用 WebView 打开（clients/mobile/src/screens/NotesScreen.tsx）。
//   电脑端组件不为手机加 if：跑不了的模块（Tauri、电脑上的模型调用）在打包时换成 shims/ 里的垫片，
//   数据请求和图片经桥交给 App（fetch-patch.ts、bridge-images.ts），App 带令牌转给电脑。
//   窄屏的摆法在 mobile.css（左栏是抽屉，NotesView 的 compact 打开），外观换成手机端的白底、平面在 mobile-theme.css。
// ══════════════════════════════════════════════

import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
// 代码块用的等宽字（电脑端在 main.tsx 里引了一整套，笔记只用到这一款）
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import '../index.css'
import '../styles/titanium.css'
import { hasHost, installBridge, postToHost } from './bridge'
import { installConsoleForward } from './console-forward'
import { installFetchPatch } from './fetch-patch'
import { installImagePatch, installStyleImageObserver } from './bridge-images'
import { installHost } from './host'
import { installSheetDismiss } from './sheet-dismiss'
import { installLongPress, synthetic } from './long-press'
import { publishSelectedDay, registerSelectedDaySetter } from '../lib/selected-day'
import NotesView from '../components/notes/NotesView'
// 放在最后：手机上的样式要盖过 notes.css 和 BlockNote 的
import './mobile.css'
import './mobile-theme.css'

installBridge()
if (hasHost()) {
  installConsoleForward()
  installFetchPatch()
  installImagePatch()
  installStyleImageObserver()
}

/** 多宽以下算窄屏：左栏成抽屉、不分栏 */
const NARROW_MAX = 760
const isNarrow = () => window.innerWidth <= NARROW_MAX
// 根上挂个标记：挂到 body 上的浮层（不在 .nt-root 里面）也能按窄屏摆成贴底面板
const markNarrow = () => document.documentElement.classList.toggle('nm-narrow', isNarrow())
markNarrow()
window.addEventListener('resize', markNarrow)
installSheetDismiss()

// 窄屏第一次打开：正文右边那一栏（锚点句）先收着（之后主人开了关了，照电脑端一样记在本机）
if (isNarrow()) {
  try {
    if (localStorage.getItem('slu.notes.sideOpen') == null) localStorage.setItem('slu.notes.sideOpen', '0')
  } catch { /* 存不了就照电脑端的默认 */ }
}

/** 窄屏就让 NotesView 用抽屉式的左栏；横过来变宽了照电脑端 */
function NotesApp() {
  const [compact, setCompact] = useState(isNarrow)
  useEffect(() => {
    const onResize = () => setCompact(isNarrow())
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return <NotesView active compact={compact} />
}

// 「锚点回溯」换一天：电脑端由顶栏的日历去换，手机上没有顶栏，直接换
registerSelectedDaySetter((day) => publishSelectedDay(day))

// 长按 = 右键：电脑端的右键菜单在手机上靠长按出来（long-press.ts）
installLongPress()

// 浏览器自带的长按 / 右键菜单不出来（和电脑端 main.tsx 同一条规则）；能打字的地方留着，复制粘贴要用。
//   长按发出来的那个不管：要靠它有没有被接住，决定要不要弹说明
window.addEventListener('contextmenu', (e) => {
  if (synthetic.has(e)) return
  const el = e.target as HTMLElement | null
  if (el?.closest?.('input, textarea') || el?.isContentEditable) return
  e.preventDefault()
})

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div className="nm-shell">
      <NotesApp />
    </div>
  </StrictMode>,
)

if (hasHost()) {
  installHost()
  postToHost({ kind: 'ready' })
}
