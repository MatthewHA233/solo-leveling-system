// 手机里没有 Tauri：@tauri-apps/api/event 换成这个（vite.notes-mobile.config.ts 里换）。
//   listen(name) 听的是手机 App 推来的同名事件（bridge-protocol.ts 的 HostToWeb.event）。
//   电脑端笔记现在只听 notes:index-changed；App 什么时候推它，见手机端 src/lib/notes/notes-events.ts。

import { onHostEvent } from '../bridge'

export type UnlistenFn = () => void
export type EventName = string

export interface Event<T> {
  readonly event: EventName
  readonly id: number
  readonly payload: T
}

export type EventCallback<T> = (event: Event<T>) => void

let seq = 0

export async function listen<T>(event: EventName, handler: EventCallback<T>): Promise<UnlistenFn> {
  return onHostEvent(event, (payload) => {
    seq += 1
    handler({ event, id: seq, payload: payload as T })
  })
}

export async function once<T>(event: EventName, handler: EventCallback<T>): Promise<UnlistenFn> {
  const off = onHostEvent(event, (payload) => {
    off()
    seq += 1
    handler({ event, id: seq, payload: payload as T })
  })
  return off
}

/** 网页往外发事件：手机上没人听，什么都不做 */
export async function emit(_event: string, _payload?: unknown): Promise<void> {
  void _event
  void _payload
}
