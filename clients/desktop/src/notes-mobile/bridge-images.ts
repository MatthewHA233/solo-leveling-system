// ══════════════════════════════════════════════
// 图片也要经 App 取：电脑端代码把附件、B 站封面画成 http://localhost:39733/api/... 的地址，
// 手机上这个地址到不了电脑，而且电脑要配对令牌，<img> 和 CSS 背景图带不上请求头。
//   办法：地址一写到 <img> 上（React 的 setAttribute、BlockNote 的 img.src = …）就拦下来，
//   先放一张透明图，经桥取回图片的字节，换成 data: 地址再放上去；CSS 背景（页面封面）由一个 MutationObserver 换。
//   取回来的按地址记着，同一张图不取第二遍。
//   电脑端组件不用改：resolveNoteAssetUrl 照旧给 http 地址。
//
//   已知没管的：视频 / 音频块（<video>、<audio> 的附件地址）在手机上放不出来，后面要的话照这里的办法加。
// ══════════════════════════════════════════════

import { bridgeRequest } from './bridge'
import { bridgedPath } from './fetch-patch'

const TRANSPARENT_GIF = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7'
/** 记着的图最多这么多张，多了丢最早的 */
const CACHE_MAX = 400
/** 取失败的隔这么久再试 */
const RETRY_AFTER_MS = 30_000

const cache = new Map<string, string>()
const inflight = new Map<string, Promise<string>>()
const failedAt = new Map<string, number>()

function remember(url: string, dataUrl: string): void {
  cache.set(url, dataUrl)
  if (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

/** 取一张要经桥的图，给 data: 地址 */
export function loadBridgedImage(url: string): Promise<string> {
  const hit = cache.get(url)
  if (hit) return Promise.resolve(hit)
  const running = inflight.get(url)
  if (running) return running
  const failed = failedAt.get(url)
  if (failed != null && Date.now() - failed < RETRY_AFTER_MS) return Promise.reject(new Error('刚取过，没取到'))
  const path = bridgedPath(url)
  if (path == null) return Promise.resolve(url)
  const p = bridgeRequest({ method: 'GET', path, headers: {}, body: { type: 'none' } })
    .then((res) => {
      if (!res.ok) throw new Error(res.error)
      if (res.status < 200 || res.status >= 300 || res.body.type !== 'base64') throw new Error(`取图失败（${res.status}）`)
      const dataUrl = `data:${res.body.mime};base64,${res.body.data}`
      remember(url, dataUrl)
      failedAt.delete(url)
      return dataUrl
    })
    .catch((e: unknown) => {
      failedAt.set(url, Date.now())
      throw e
    })
    .finally(() => { inflight.delete(url) })
  inflight.set(url, p)
  return p
}

// ── <img> ──

const BRIDGE_ATTR = 'data-bridge-src'

export function installImagePatch(): void {
  const srcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src')
  const nativeSetAttribute = Element.prototype.setAttribute
  if (!srcDesc?.set || !srcDesc.get) return
  const setSrc = srcDesc.set
  const getSrc = srcDesc.get

  const route = (img: HTMLImageElement, url: string) => {
    nativeSetAttribute.call(img, BRIDGE_ATTR, url)
    const hit = cache.get(url)
    if (hit) { setSrc.call(img, hit); return }
    setSrc.call(img, TRANSPARENT_GIF)
    loadBridgedImage(url)
      .then((dataUrl) => { if (img.getAttribute(BRIDGE_ATTR) === url) setSrc.call(img, dataUrl) })
      .catch((e: unknown) => {
        if (img.getAttribute(BRIDGE_ATTR) === url) nativeSetAttribute.call(img, 'data-bridge-failed', '1')
        console.warn('[笔记网页] 图片没取到', url, e instanceof Error ? e.message : String(e))
      })
  }

  Object.defineProperty(HTMLImageElement.prototype, 'src', {
    configurable: true,
    enumerable: srcDesc.enumerable,
    get(this: HTMLImageElement) { return getSrc.call(this) },
    set(this: HTMLImageElement, value: unknown) {
      const url = String(value)
      if (bridgedPath(url) != null) route(this, url)
      else {
        this.removeAttribute(BRIDGE_ATTR)
        setSrc.call(this, url)
      }
    },
  })

  Element.prototype.setAttribute = function setAttribute(this: Element, name: string, value: string) {
    if (this instanceof HTMLImageElement && name.toLowerCase() === 'src') {
      const url = String(value)
      if (bridgedPath(url) != null) { route(this, url); return }
      this.removeAttribute(BRIDGE_ATTR)
    }
    nativeSetAttribute.call(this, name, value)
  }
}

// ── CSS 背景图（页面封面、树状图卡片上的图）──

const STYLE_URL_RE = /url\((['"]?)(http:\/\/(?:localhost|127\.0\.0\.1):39733\/[^'")]+)\1\)/g

function fixStyle(el: Element): void {
  const css = el.getAttribute('style')
  if (!css || !css.includes(':39733/')) return
  let changed = css
  for (const m of css.matchAll(STYLE_URL_RE)) {
    const url = m[2]
    const hit = cache.get(url)
    if (hit) changed = changed.split(m[0]).join(`url("${hit}")`)
    // 取回来再换一遍；取不到就留着原样
    else loadBridgedImage(url).then(() => fixStyle(el)).catch(() => undefined)
  }
  if (changed !== css) el.setAttribute('style', changed)
}

function fixTree(root: Element): void {
  if (root.hasAttribute('style')) fixStyle(root)
  for (const el of root.querySelectorAll('[style*=":39733/"]')) fixStyle(el)
}

export function installStyleImageObserver(): void {
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === 'attributes' && r.target instanceof Element) fixStyle(r.target)
      else for (const n of r.addedNodes) if (n instanceof Element) fixTree(n)
    }
  })
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['style'] })
}
