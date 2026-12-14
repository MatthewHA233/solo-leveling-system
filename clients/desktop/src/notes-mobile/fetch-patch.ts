// ══════════════════════════════════════════════
// 给网页的 fetch 打补丁：电脑端代码发往 http://localhost:39733/api/... 的请求，改成交给手机 App
//   App 用手机上的笔记库答（电脑上才有的几样由 App 带令牌转给电脑），答回来再包成一个真的 Response。
//   电脑端的代码一行不用改：lib/notes-api.ts 这些照常 fetch(`${API_BASE}/api/notes/...`)。
//
//   · 请求体：文字原样；File / Blob / ArrayBuffer（上传附件）转成 base64。FormData、流不支持，直接报错
//   · App 那头万一没答上：不抛错（抛了电脑端会显示「连不上本地服务（应用后端没在运行？）」），
//     包成一个 success = false 的信封，调用方在那一处显示这句话
//   · AbortSignal：取消时这边立刻抛 AbortError；App 那头的请求不撤回，答回来丢掉
//   · keepalive 不用管：请求已经交给 App 了，网页没了 App 照样发完
// ══════════════════════════════════════════════

import { BRIDGED_ORIGINS, type BridgeBody } from './bridge-protocol'
import { bridgeRequest } from './bridge'

/** 这个地址要不要交给 App；要的话返回 /api/... 那一段 */
export function bridgedPath(url: string): string | null {
  for (const origin of BRIDGED_ORIGINS) {
    if (url.startsWith(`${origin}/`)) return url.slice(origin.length)
  }
  return null
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.href
  return input.url
}

function headersToRecord(h: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!h) return out
  new Headers(h).forEach((v, k) => { out[k] = v })
  return out
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(bin)
}

export function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i)
  return out
}

async function bodyOf(body: BodyInit | null | undefined, contentType: string | undefined): Promise<BridgeBody> {
  if (body == null) return { type: 'none' }
  if (typeof body === 'string') return { type: 'text', text: body }
  if (body instanceof URLSearchParams) return { type: 'text', text: body.toString() }
  if (body instanceof Blob) {
    const bytes = new Uint8Array(await body.arrayBuffer())
    return { type: 'base64', data: bytesToBase64(bytes), mime: body.type || contentType || 'application/octet-stream' }
  }
  if (body instanceof ArrayBuffer) {
    return { type: 'base64', data: bytesToBase64(new Uint8Array(body)), mime: contentType || 'application/octet-stream' }
  }
  if (ArrayBuffer.isView(body)) {
    const view = new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    return { type: 'base64', data: bytesToBase64(view), mime: contentType || 'application/octet-stream' }
  }
  throw new TypeError('手机上的笔记网页不支持这种请求体（FormData / 流）')
}

/** 没有响应体的状态码：Response 构造时 body 必须是 null */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304])

function toResponse(status: number, headers: Readonly<Record<string, string>>, body: BridgeBody): Response {
  const init: ResponseInit = { status: status >= 200 && status <= 599 ? status : 502, headers }
  if (NULL_BODY_STATUS.has(status) || body.type === 'none') return new Response(null, init)
  if (body.type === 'text') return new Response(body.text, init)
  return new Response(base64ToBytes(body.data), init)
}

export function installFetchPatch(): void {
  const nativeFetch = window.fetch.bind(window)
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = bridgedPath(urlOf(input))
    if (path == null) return nativeFetch(input, init)

    const fromRequest = input instanceof Request ? input : null
    const method = (init?.method ?? fromRequest?.method ?? 'GET').toUpperCase()
    const headers = { ...headersToRecord(fromRequest?.headers), ...headersToRecord(init?.headers) }
    const rawBody = init?.body !== undefined ? init.body : fromRequest && method !== 'GET' && method !== 'HEAD' ? await fromRequest.blob() : null
    const signal = init?.signal ?? fromRequest?.signal ?? null
    if (signal?.aborted) throw new DOMException('请求被取消了', 'AbortError')

    const body = await bodyOf(rawBody, headers['content-type'])
    const answer = bridgeRequest({ method, path, headers, body })
    const res = await (signal
      ? Promise.race([
          answer,
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('请求被取消了', 'AbortError')), { once: true })
          }),
        ])
      : answer)
    if (!res.ok) {
      const error = res.unreachable ? '电脑连不上' : res.error || '手机上没答上'
      return new Response(JSON.stringify({ success: false, data: null, error }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return toResponse(res.status, res.headers, res.body)
  }
}
