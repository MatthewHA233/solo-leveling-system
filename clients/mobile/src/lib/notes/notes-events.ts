// ══════════════════════════════════════════════
// 推给手机里的笔记网页的事件（NotesScreen 订阅了转进 WebView，名字照电脑端 Tauri 事件）
//   notes:pages-changed  页面树变了 → 网页重拉页面树
//   notes:index-changed  引用、锚点句、想法卡片这些从正文里对出来的东西变了 → 网页重拉
//   notes:page-replaced  { pageId } 这一页的正文被外面换了（拉到了电脑上的新版本、合并过）→ 网页先把开着的这一页攒着的改动存掉，再重读
//   notes:page-id-changed { from, to } 手机上新建的页建到电脑上换了 id → 网页开着旧 id 就换到新 id
//   notes:conflicts-changed 同步冲突的记录变了（新记了、哪一端处理了）→ 「同步冲突」那一页和左栏的数字重读
//   前两个攒 150 毫秒一起发，免得一轮同步里一页一页地刷。
//   连没连上电脑不推：两边都能写、后台对齐，界面上在线离线一个样（主人：「就不该有这个提示」）。
// ══════════════════════════════════════════════

export type NotesEventName =
  | 'notes:pages-changed'
  | 'notes:index-changed'
  | 'notes:page-replaced'
  | 'notes:page-id-changed'
  | 'notes:conflicts-changed'

type Listener = (name: NotesEventName, payload?: unknown) => void

const listeners = new Set<Listener>()
const COALESCE_MS = 150
const pendingFlags = new Set<NotesEventName>()
let timer: ReturnType<typeof setTimeout> | null = null

export function onNotesEvent(fn: Listener): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

function deliver(name: NotesEventName, payload?: unknown): void {
  for (const l of listeners) {
    try {
      l(name, payload)
    } catch (e) {
      console.warn('[Notes] 事件处理出错', e)
    }
  }
}

export function emitNotesEvent(name: NotesEventName, payload?: unknown): void {
  if (name === 'notes:pages-changed' || name === 'notes:index-changed') {
    pendingFlags.add(name)
    timer ??= setTimeout(() => {
      timer = null
      const names = [...pendingFlags]
      pendingFlags.clear()
      for (const n of names) deliver(n)
    }, COALESCE_MS)
    return
  }
  deliver(name, payload)
}
