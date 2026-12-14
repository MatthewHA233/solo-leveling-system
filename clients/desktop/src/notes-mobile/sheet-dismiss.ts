// ══════════════════════════════════════════════
// 窄屏上的浮层（Floating.tsx 出的菜单、锚点浮窗、引用列表…）是贴底的整宽面板（样子在 mobile.css）。
// 点面板外面只关面板：这一下不再落到底下的东西上（不然点空白处关面板，顺手又点开了树状图上的另一个结点）。
//   电脑端 Floating 自己是在 mousedown 时关、点击照样落下去；这里在它前面拦住整个这一下，再按 Esc 关掉面板。
// ══════════════════════════════════════════════

const SHEET = '.nt-float'
/** 这些里面点的算点在面板上（面板里再弹出来的 BlockNote / Mantine 菜单、确认框） */
const INSIDE = '.nt-float, [data-floating-ui-portal], .mantine-Menu-dropdown, .mantine-Popover-dropdown, .nm-dialog-mask'

let swallowing = false

function outsideSheet(e: Event): boolean {
  if (!document.documentElement.classList.contains('nm-narrow')) return false
  if (!document.querySelector(SHEET)) return false
  const t = e.target
  return !(t instanceof Element && t.closest(INSIDE))
}

function closeSheets(): void {
  const target = document.activeElement ?? document.body
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }))
}

export function installSheetDismiss(): void {
  window.addEventListener('pointerdown', (e) => {
    swallowing = outsideSheet(e)
    if (swallowing) e.stopPropagation()
  }, true)
  // 摸屏的这一下：拦掉以后不再有 mousedown / click
  window.addEventListener('touchstart', (e) => {
    if (!swallowing) return
    e.preventDefault()
    e.stopPropagation()
  }, { capture: true, passive: false })
  for (const type of ['pointerup', 'mousedown', 'mouseup'] as const) {
    window.addEventListener(type, (e) => { if (swallowing) e.stopPropagation() }, true)
  }
  window.addEventListener('click', (e) => {
    if (!swallowing) return
    swallowing = false
    e.preventDefault()
    e.stopPropagation()
    closeSheets()
  }, true)
  window.addEventListener('touchend', () => {
    if (!swallowing) return
    swallowing = false
    closeSheets()
  }, true)
}
