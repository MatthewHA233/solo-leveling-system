// ══════════════════════════════════════════════
// 网页这一头的桥：把消息交给手机 App，等它回话（消息格式见 bridge-protocol.ts）
//   不在手机里（比如在电脑浏览器里开这个页面调样式）时 hasHost() 是 false，调用方照常直连。
// ══════════════════════════════════════════════

import type { BridgeAsk, BridgeRequest, BridgeResponse, HostToWeb, WebToHost } from './bridge-protocol'

interface RNWebView {
  postMessage(data: string): void
}

declare global {
  interface Window {
    ReactNativeWebView?: RNWebView
    __notesBridge?: { receive(msg: HostToWeb): void }
  }
}

type EventHandler = (payload: unknown) => void
type CommandHandler = (name: 'flush' | 'back') => void

let seq = 0
const pendingRequests = new Map<number, (r: BridgeResponse) => void>()
const pendingAsks = new Map<number, { resolve: (text: string) => void; reject: (e: Error) => void }>()
const eventHandlers = new Map<string, Set<EventHandler>>()
let commandHandler: CommandHandler | null = null

export function hasHost(): boolean {
  return typeof window.ReactNativeWebView?.postMessage === 'function'
}

export function postToHost(msg: WebToHost): void {
  try {
    window.ReactNativeWebView?.postMessage(JSON.stringify(msg))
  } catch {
    /* App 那头没了：没法再说什么 */
  }
}

/** 发一个数据请求，等 App 回话（App 一定会回：连不上也回 ok = false） */
export function bridgeRequest(request: BridgeRequest): Promise<BridgeResponse> {
  seq += 1
  const id = seq
  return new Promise((resolve) => {
    pendingRequests.set(id, resolve)
    postToHost({ kind: 'request', id, request })
  })
}

/** 问模型一句，交给手机上的模型调用 */
export function bridgeAsk(ask: BridgeAsk): Promise<string> {
  seq += 1
  const id = seq
  return new Promise((resolve, reject) => {
    pendingAsks.set(id, { resolve, reject })
    postToHost({ kind: 'ask', id, ask })
  })
}

/** 听 App 推来的事件（名字见 bridge-protocol.ts 的 HostToWeb.event） */
export function onHostEvent(name: string, handler: EventHandler): () => void {
  const set = eventHandlers.get(name) ?? new Set<EventHandler>()
  set.add(handler)
  eventHandlers.set(name, set)
  return () => {
    set.delete(handler)
    if (set.size === 0) eventHandlers.delete(name)
  }
}

export function setCommandHandler(handler: CommandHandler): void {
  commandHandler = handler
}

function receive(msg: HostToWeb): void {
  switch (msg.kind) {
    case 'response': {
      const done = pendingRequests.get(msg.id)
      pendingRequests.delete(msg.id)
      done?.(msg.response)
      return
    }
    case 'askResult': {
      const done = pendingAsks.get(msg.id)
      pendingAsks.delete(msg.id)
      if (!done) return
      if (msg.error != null || msg.text == null) done.reject(new Error(msg.error ?? '模型没有回答'))
      else done.resolve(msg.text)
      return
    }
    case 'event': {
      for (const h of [...(eventHandlers.get(msg.name) ?? [])]) {
        try { h(msg.payload) } catch (e) { console.error('[笔记网页] 事件处理出错', msg.name, e) }
      }
      return
    }
    case 'command':
      commandHandler?.(msg.name)
      return
  }
}

/** 挂上 App 回话的入口；最早调用（App 回话靠它） */
export function installBridge(): void {
  window.__notesBridge = { receive }
}
