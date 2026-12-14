// 网页里的 console 和没接住的错误也交给 App 打出来（adb logcat -s ReactNativeJS 里看得到，前缀「[笔记网页]」）。
//   原来的 console 照常输出（开着 WebView 调试时在 chrome://inspect 里也看得到）。

import { postToHost } from './bridge'

const MAX_TEXT = 4000

function show(v: unknown): string {
  if (typeof v === 'string') return v
  if (v instanceof Error) return `${v.name}: ${v.message}${v.stack ? `\n${v.stack}` : ''}`
  try { return JSON.stringify(v) } catch { return String(v) }
}

export function installConsoleForward(): void {
  for (const level of ['log', 'info', 'warn', 'error'] as const) {
    const native = console[level].bind(console)
    console[level] = (...args: unknown[]) => {
      native(...args)
      const text = args.map(show).join(' ')
      postToHost({ kind: 'log', level, text: text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text })
    }
  }
  window.addEventListener('error', (e) => {
    postToHost({ kind: 'log', level: 'error', text: `没接住的错误：${e.message} @ ${e.filename}:${e.lineno}:${e.colno}` })
  })
  window.addEventListener('unhandledrejection', (e) => {
    postToHost({ kind: 'log', level: 'error', text: `没接住的 Promise 错误：${show(e.reason)}` })
  })
}
