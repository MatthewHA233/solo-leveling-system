// ══════════════════════════════════════════════
// 字节、base64、UTF-8 互转（不靠 atob / btoa / TextEncoder：类型声明里没有，老一点的引擎也不一定有）
//   桥上传的二进制是 base64；附件缓存（原生按 base64 收）里也存电脑上才有的那几样 JSON，要把文字转成 base64。
// ══════════════════════════════════════════════

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64_INDEX = new Map([...B64].map((c, i) => [c.charCodeAt(0), i]))

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/[^A-Za-z0-9+/]/g, '')
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4))
  let o = 0
  for (let i = 0; i < clean.length; i += 4) {
    const a = B64_INDEX.get(clean.charCodeAt(i)) ?? 0
    const b = B64_INDEX.get(clean.charCodeAt(i + 1)) ?? 0
    const c = B64_INDEX.get(clean.charCodeAt(i + 2))
    const d = B64_INDEX.get(clean.charCodeAt(i + 3))
    out[o++] = (a << 2) | (b >> 4)
    if (c !== undefined) out[o++] = ((b & 15) << 4) | (c >> 2)
    if (c !== undefined && d !== undefined) out[o++] = ((c & 3) << 6) | d
  }
  return o === out.length ? out : out.subarray(0, o)
}

export function bytesToBase64(bytes: Uint8Array): string {
  let out = ''
  let i = 0
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2]
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63]
  }
  if (i < bytes.length) {
    const n = (bytes[i] << 16) | ((i + 1 < bytes.length ? bytes[i + 1] : 0) << 8)
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63]
    out += i + 1 < bytes.length ? B64[(n >> 6) & 63] : '='
    out += '='
  }
  return out
}

export function utf8Encode(text: string): Uint8Array {
  const out: number[] = []
  for (const ch of text) {
    const c = ch.codePointAt(0) as number
    if (c < 0x80) out.push(c)
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63))
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63))
  }
  return Uint8Array.from(out)
}

export function utf8Decode(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length;) {
    const b = bytes[i]
    let c: number
    if (b < 0x80) { c = b; i += 1 }
    else if (b >= 0xf0) { c = ((b & 7) << 18) | ((bytes[i + 1] & 63) << 12) | ((bytes[i + 2] & 63) << 6) | (bytes[i + 3] & 63); i += 4 }
    else if (b >= 0xe0) { c = ((b & 15) << 12) | ((bytes[i + 1] & 63) << 6) | (bytes[i + 2] & 63); i += 3 }
    else if (b >= 0xc0) { c = ((b & 31) << 6) | (bytes[i + 1] & 63); i += 2 }
    else { c = 0xfffd; i += 1 }
    out += String.fromCodePoint(c)
  }
  return out
}

export const textToBase64 = (text: string) => bytesToBase64(utf8Encode(text))
export const base64ToText = (b64: string) => utf8Decode(base64ToBytes(b64))
