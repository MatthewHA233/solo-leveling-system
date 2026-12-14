// ══════════════════════════════════════════════
// 手机 App 叫网页做的事、App 推来的事件，和网页往 App 报的状态
//   · 返回键：网页随时把「我这会儿能不能处理返回」报给 App（App 的返回键要当场决定吃不吃）；
//     App 吃下以后叫 back，网页按顺序处理：关浮层 → 收起左栏（抽屉）→ 关右边那一栏 → 回到上一个看的
//   · flush：App 退到后台、洪流域被切走时，把攒着没存的改动马上存掉
//   · 事件：host:visible 当作窗口重新拿到焦点（电脑端靠它重扫本地笔记；补语境页在手机上由 App 做）；
//     notes:pages-changed 重拉页面树；notes:page-replaced 开着那一页先存掉攒着的（App 按块合上去）、再重读；
//     notes:page-id-changed 手机上新建的页建到电脑上换了 id，开着旧 id 就换到新 id。
//     notes:index-changed 由 shims/tauri-event.ts 交给 NotesView 自己听
//   · 视频：语境页里点了转录前面的时间（NotePageView 发 solevup:transcript-play-video），拦下来交给 App 的原生播放器
//
//   这里靠电脑端笔记界面的类名找东西（.nt-float、.nt-nav-key…）：电脑端改了类名，这里要跟着改。
//   触屏适配那一步（长按菜单、选区工具栏）可以把这些换成正式的口子。
// ══════════════════════════════════════════════

import { announcePageReplaced, flushAllOpenPages, flushOpenPage, NOTES_PAGES_CHANGED_EVENT, openNotePage } from '../components/notes/notes-store'
import { onHostEvent, postToHost, setCommandHandler } from './bridge'

/** NotesView 记「现在开着哪一页」的键（电脑端 NotesView.tsx 的 SELECTED_KEY） */
const SELECTED_KEY = 'slu.notes.selected'

/** 浮在上面、按 Esc 能关的东西：笔记自己的浮层、BlockNote / Mantine 的菜单和面板、确认框（ConfirmDialog 认它的键） */
const POPUP_SELECTOR = [
  '.nt-float',
  '.nt-search-backdrop',
  '.mantine-Menu-dropdown',
  '.mantine-Popover-dropdown',
  '.bn-suggestion-menu',
  '.bn-formatting-toolbar',
  '.bn-link-toolbar',
  '.bn-panel',
  '.confirm-btn',
].join(', ')

function visible(el: Element | null): el is HTMLElement {
  return el instanceof HTMLElement && el.getClientRects().length > 0
}

function popupOpen(): boolean {
  return [...document.querySelectorAll(POPUP_SELECTOR)].some(visible)
}

function splitCloseKey(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>('.nt-split-pane .nt-split-keys .nt-nav-key[aria-label="关上这一栏"]')
}

/** 窄屏的左栏是抽屉（NotesView compact），开着时后面有一层遮罩，点遮罩就收 */
function drawerMask(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.nt-root[data-compact="1"] > .nt-side-mask')
}

function backKey(): HTMLButtonElement | null {
  const key = document.querySelector<HTMLButtonElement>('.nt-main-col > .nt-nav .nt-nav-key[aria-label="上一个"]')
  return key && !key.disabled ? key : null
}

function canHandleBack(): boolean {
  return popupOpen() || drawerMask() != null || splitCloseKey() != null || backKey() != null
}

function pressEscape(): void {
  const target = document.activeElement ?? document.body
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
}

function handleBack(): void {
  if (popupOpen()) { pressEscape(); return }
  const mask = drawerMask()
  if (mask) { mask.click(); return }
  const split = splitCloseKey()
  if (split) { split.click(); return }
  backKey()?.click()
}

let lastReported: boolean | null = null
let reportTimer: number | null = null

function reportBackState(): void {
  reportTimer = null
  const now = canHandleBack()
  if (now === lastReported) return
  lastReported = now
  postToHost({ kind: 'backState', canHandle: now })
}

function scheduleReport(): void {
  if (reportTimer != null) return
  reportTimer = window.setTimeout(reportBackState, 120)
}

export function installHost(): void {
  setCommandHandler((name) => {
    if (name === 'flush') void flushAllOpenPages()
    else if (name === 'back') { handleBack(); scheduleReport() }
  })
  onHostEvent('host:visible', () => { window.dispatchEvent(new Event('focus')) })
  onHostEvent('notes:pages-changed', () => { window.dispatchEvent(new CustomEvent(NOTES_PAGES_CHANGED_EVENT)) })
  // 这一页在手机的库里被换过了：先把编辑器里攒着的存掉（App 拿它和库里的新正文按块合），再叫开着它的重读
  onHostEvent('notes:page-replaced', (payload) => {
    const pageId = (payload as { pageId?: unknown } | null)?.pageId
    if (typeof pageId !== 'string') return
    void flushOpenPage(pageId).then(() => announcePageReplaced(pageId))
  })
  onHostEvent('notes:page-id-changed', (payload) => {
    const { from, to } = (payload ?? {}) as { from?: unknown; to?: unknown }
    if (typeof from !== 'string' || typeof to !== 'string') return
    let selected: string | null = null
    try { selected = localStorage.getItem(SELECTED_KEY) } catch { /* 读不到就不管 */ }
    if (selected === from) openNotePage(to)
  })
  window.addEventListener('solevup:transcript-play-video', (e) => {
    const d = (e as CustomEvent<{ sourceKind?: unknown; sourceId?: unknown; sec?: unknown; pageId?: unknown }>).detail
    if (!d || typeof d.sourceKind !== 'string' || typeof d.sourceId !== 'string' || typeof d.sec !== 'number') return
    e.preventDefault()
    postToHost({ kind: 'playVideo', sourceKind: d.sourceKind, sourceId: d.sourceId, pageId: typeof d.pageId === 'string' ? d.pageId : '', sec: d.sec })
  })
  // 界面一变就重新算一次返回键的状态（攒 120ms 一起算）
  new MutationObserver(scheduleReport).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-side-hidden', 'disabled', 'class', 'style'] })
  window.addEventListener('resize', scheduleReport)
  scheduleReport()
}
