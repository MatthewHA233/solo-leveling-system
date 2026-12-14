// 手机里没有 Tauri：@tauri-apps/api/core 换成这个（vite.notes-mobile.config.ts 里换）。
//   笔记用到的命令能换成电脑的接口的就换（经 fetch，fetch 会交给手机 App 转给电脑）；
//   电脑专属的（截视频画面这类）直接报「手机上还不支持」，调用方照它原来的出错处理。

import { API_BASE } from '../../lib/local-api'

export class NotSupportedOnPhone extends Error {
  constructor(what: string) {
    super(`手机上还不支持：${what}`)
    this.name = 'NotSupportedOnPhone'
  }
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`)
  const json = (await res.json()) as { success: boolean; data?: T; error?: string }
  if (!json.success) throw new Error(json.error ?? `电脑出错（${res.status}）`)
  return json.data as T
}

export async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  switch (cmd) {
    // B 站转录的缓存文件（lib/bili-transcript.ts）：电脑端同一份数据有局域网接口
    case 'get_bili_transcripts': {
      const path = typeof args?.filePath === 'string' ? args.filePath : ''
      return getJson<T>(`/api/bilibili/transcripts?path=${encodeURIComponent(path)}`)
    }
    // 功能绑哪个模型：手机 App 答模型调用时按手机上的绑定再挑一次（shims/ask-once.ts），这里不用知道
    case 'get_feature_model':
      return null as T
    default:
      throw new NotSupportedOnPhone(cmd)
  }
}

export function convertFileSrc(filePath: string): string {
  return filePath
}

export function isTauri(): boolean {
  return false
}
