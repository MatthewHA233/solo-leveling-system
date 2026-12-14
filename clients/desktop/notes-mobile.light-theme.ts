// ══════════════════════════════════════════════
// 手机里的笔记网页：打包时把电脑端笔记的深色、拟物样式转成浅色、平面（vite.notes-mobile.config.ts 用）
//   只改 src/ 下电脑端自己写的样式表（notes.css、titanium.css、index.css…），不动 node_modules，也不动 src/notes-mobile/ 里手机自己的。
//   电脑端源文件一个字不改，改了样式下次打包自动跟上。转不好的地方由 src/notes-mobile/mobile-theme.css 逐条盖掉。
//
//   规则（颜色以手机端 clients/mobile/src/theme.ts 为准）：
//   · 阴影：只留「一圈描边」（偏移、模糊都是 0 的那种，选中环、拖放环靠它），别的投影、高光、内阴影都去掉；文字阴影、drop-shadow 去掉
//   · 渐变：拉丝这种重复条纹、只由半透明黑白叠出来的高光 / 压暗、半透明的径向光晕，整层去掉；别的渐变只换颜色
//   · 颜色分两种用法换：
//       字（color、fill、stroke…）：浅灰字 → 深墨色，越亮的越深；彩色的亮字压暗到浅底上看得清
//       底（background、border、描边…）：深灰底 → 白 / 暖白，越深的越接近凹陷底；深色带彩的板子 → 很淡的同色调
//       半透明白（深底上的悬停、高亮）→ 半透明墨色；半透明黑（压暗、刻线）→ 很淡的墨色
//       电脑端的橙色主色 → 手机的蓝色主色
// ══════════════════════════════════════════════

interface Decl {
  prop: string
  value: string
}

interface Root {
  source?: { input?: { file?: string } }
  walkDecls(cb: (decl: Decl) => void): void
}

interface Rgba { r: number; g: number; b: number; a: number }

type Role = 'text' | 'fill'

const INK = { r: 35, g: 36, b: 42 }
const ACCENT = { r: 62, g: 99, b: 221 }

const COLOR_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|rgba?\([^()]*\)|\b(?:white|black)\b/g
const TEXT_PROPS = /^(color|fill|stroke|caret-color|-webkit-text-fill-color|text-decoration|text-decoration-color|text-emphasis-color|column-rule|column-rule-color)$/
const FILL_PROPS = /^(background|background-color|background-image|border|border-(top|right|bottom|left|block|inline)(-(start|end))?(-color)?|border-color|outline|outline-color|scrollbar-color|accent-color)$/
const SHADOW_PROPS = /^(box-shadow|-webkit-box-shadow)$/

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

function parseColor(s: string): Rgba | null {
  if (s === 'white') return { r: 255, g: 255, b: 255, a: 1 }
  if (s === 'black') return { r: 0, g: 0, b: 0, a: 1 }
  if (s.startsWith('#')) {
    let h = s.slice(1)
    if (h.length <= 4) h = [...h].map((c) => c + c).join('')
    const n = (i: number) => parseInt(h.slice(i, i + 2), 16)
    return { r: n(0), g: n(2), b: n(4), a: h.length === 8 ? n(6) / 255 : 1 }
  }
  const m = /^rgba?\(([^()]*)\)$/.exec(s)
  if (!m) return null
  const parts = m[1].split(/[\s,/]+/).filter(Boolean)
  if (parts.length < 3 || parts.slice(0, 3).some((p) => !/^[\d.]+%?$/.test(p))) return null
  const ch = (p: string) => (p.endsWith('%') ? (parseFloat(p) * 255) / 100 : parseFloat(p))
  const al = parts[3] == null ? 1 : parts[3].endsWith('%') ? parseFloat(parts[3]) / 100 : parseFloat(parts[3])
  return { r: ch(parts[0]), g: ch(parts[1]), b: ch(parts[2]), a: Number.isFinite(al) ? al : 1 }
}

function format(c: Rgba): string {
  const r = Math.round(clamp(c.r, 0, 255))
  const g = Math.round(clamp(c.g, 0, 255))
  const b = Math.round(clamp(c.b, 0, 255))
  if (c.a >= 0.999) return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`
  return `rgba(${r}, ${g}, ${b}, ${Math.round(c.a * 1000) / 1000})`
}

function toHsl({ r, g, b }: Rgba): [number, number, number] {
  const R = r / 255, G = g / 255, B = b / 255
  const max = Math.max(R, G, B), min = Math.min(R, G, B)
  const l = (max + min) / 2
  if (max === min) return [0, 0, l]
  const d = max - min
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min)
  let h = max === R ? (G - B) / d + (G < B ? 6 : 0) : max === G ? (B - R) / d + 2 : (R - G) / d + 4
  h *= 60
  return [h, s, l]
}

function fromHsl(h: number, s: number, l: number, a: number): Rgba {
  const k = (n: number) => (n + h / 30) % 12
  const q = s * Math.min(l, 1 - l)
  const f = (n: number) => l - q * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return { r: f(0) * 255, g: f(8) * 255, b: f(4) * 255, a }
}

function isOverlay(c: Rgba): boolean {
  if (c.a >= 1) return false
  const max = Math.max(c.r, c.g, c.b), min = Math.min(c.r, c.g, c.b)
  return min >= 225 || max <= 30
}

/** 一个颜色按用法换成浅色主题里的颜色 */
function mapColor(c: Rgba, role: Role): Rgba {
  if (c.a === 0) return c
  const [h, s, l] = toHsl(c)
  const max = Math.max(c.r, c.g, c.b), min = Math.min(c.r, c.g, c.b)
  const chroma = (max - min) / 255
  // 电脑端的橙色主色 → 手机的蓝色主色
  if (s > 0.55 && h >= 8 && h <= 36 && l >= 0.4 && l <= 0.85) return { ...ACCENT, a: c.a }
  // 半透明白：深底上的悬停、高亮
  if (min >= 225 && c.a < 1) return { ...INK, a: role === 'text' ? c.a : c.a * 0.5 }
  // 半透明黑：压暗、刻线
  if (max <= 30 && c.a < 1) return role === 'text' ? { r: 255, g: 255, b: 255, a: c.a } : { ...INK, a: c.a * 0.1 }
  if (chroma > 0.12) {
    if (role === 'text') return l > 0.5 ? fromHsl(h, Math.min(s, 0.75), 0.4, c.a) : c
    if (c.a < 1) return c
    if (l < 0.3) return fromHsl(h, 0.3, 0.93 + l * 0.15, c.a)
    return c
  }
  if (role === 'text') return fromHsl(h, s * 0.3, l >= 0.35 ? clamp(1.04 - l, 0.14, 0.72) : 0.97, c.a)
  return fromHsl(h, s * 0.35, l < 0.5 ? Math.min(1, 0.91 + l * 0.9) : 1 - l, c.a)
}

/** 值里的颜色逐个换掉（url(...) 里面的不碰） */
function mapColorsIn(value: string, role: Role): string {
  const urls: string[] = []
  const held = value.replace(/url\([^)]*\)/g, (m) => { urls.push(m); return `\u0000${urls.length - 1}\u0000` })
  const out = held.replace(COLOR_RE, (m) => {
    const c = parseColor(m)
    return c ? format(mapColor(c, role)) : m
  })
  return out.replace(/\u0000(\d+)\u0000/g, (_, i: string) => urls[Number(i)])
}

/** 按最外层的逗号切开（括号里的逗号不算） */
function splitTop(value: string): string[] {
  const out: string[] = []
  let depth = 0, start = 0
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === ',' && depth === 0) { out.push(value.slice(start, i).trim()); start = i + 1 }
  }
  out.push(value.slice(start).trim())
  return out.filter(Boolean)
}

function colorsOf(layer: string): Rgba[] {
  const list = (layer.match(COLOR_RE) ?? []).map(parseColor).filter((c): c is Rgba => c != null)
  if (/\btransparent\b/.test(layer)) list.push({ r: 0, g: 0, b: 0, a: 0 })
  return list
}

/** 阴影：只留偏移、模糊都是 0 的描边圈 */
function mapShadow(value: string): string {
  if (/^\s*(none|inherit|initial|unset)\s*$/.test(value)) return value
  const kept = splitTop(value).filter((layer) => {
    if (/^var\([^()]*\)$/.test(layer)) return true
    const lengths = layer
      .replace(COLOR_RE, ' ')
      .replace(/\binset\b/g, ' ')
      .split(/\s+/)
      .filter((t) => /^-?[\d.]+(px|em|rem)?$/.test(t))
      .map((t) => parseFloat(t))
    if (lengths.length < 3) return false
    const [x, y, blur, spread = 0] = lengths
    return x === 0 && y === 0 && blur === 0 && spread > 0
  })
  return kept.length > 0 ? kept.map((l) => mapColorsIn(l, 'fill')).join(', ') : 'none'
}

/** 背景：去掉拉丝条纹、黑白高光、半透明光晕，剩下的换颜色 */
function mapBackground(value: string, prop: string): string {
  if (!/gradient\(|var\(--ti-(brushed|hex)\)/.test(value)) return mapColorsIn(value, 'fill')
  const kept = splitTop(value).filter((layer) => {
    if (/var\(--ti-(brushed|hex)\)/.test(layer)) return false
    if (/^repeating-/.test(layer)) return false
    if (!/gradient\(/.test(layer)) return true
    const colors = colorsOf(layer)
    if (colors.length > 0 && colors.every((c) => c.a === 0 || isOverlay(c))) return false
    if (/^radial-gradient/.test(layer) && colors.length > 0 && colors.every((c) => c.a < 1)) return false
    return true
  })
  if (kept.length === 0) return prop === 'background-image' ? 'none' : 'transparent'
  return kept.map((l) => mapColorsIn(l, 'fill')).join(', ')
}

function customRole(name: string): Role {
  return /text|ink|fg|side-menu|-led|-ok|-sys|-ice/.test(name) ? 'text' : 'fill'
}

function transform(prop: string, value: string): string | null {
  if (prop === 'text-shadow') return 'none'
  if (prop === 'filter' || prop === '-webkit-filter') {
    if (!/drop-shadow\(/.test(value)) return null
    const rest = value.replace(/drop-shadow\((?:[^()]|\([^()]*\))*\)/g, '').trim()
    return rest || 'none'
  }
  if (SHADOW_PROPS.test(prop)) return mapShadow(value)
  if (TEXT_PROPS.test(prop)) return mapColorsIn(value, 'text')
  if (/^background(-image)?$/.test(prop)) return mapBackground(value, prop)
  if (FILL_PROPS.test(prop)) return mapColorsIn(value, 'fill')
  if (prop.startsWith('--')) {
    if (/gradient\(/.test(value)) return mapBackground(value, 'background')
    if (/shadow|bevel|glow|raised|sunk/.test(prop) && /\d(px|em)\s/.test(value)) return mapShadow(value)
    return mapColorsIn(value, customRole(prop))
  }
  return null
}

/** srcDir：电脑端的 src/；skipDir：手机自己的样式所在（src/notes-mobile/），不转 */
export function lightFlatTheme(srcDir: string, skipDir: string) {
  const norm = (p: string) => p.replace(/\\/g, '/')
  const src = norm(srcDir).replace(/\/?$/, '/')
  const skip = norm(skipDir).replace(/\/?$/, '/')
  return {
    postcssPlugin: 'notes-mobile-light-flat-theme',
    // 每个样式表只转一遍（用 Declaration 的话，改过的声明会被再访问一次，颜色就又被换回去了）
    Once(root: Root) {
      const file = norm(root.source?.input?.file ?? '')
      if (!file.startsWith(src) || file.startsWith(skip) || file.includes('/node_modules/')) return
      root.walkDecls((decl) => {
        const next = transform(decl.prop.toLowerCase(), decl.value)
        if (next != null && next !== decl.value) decl.value = next
      })
    },
  }
}
