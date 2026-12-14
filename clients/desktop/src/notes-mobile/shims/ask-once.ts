// 手机里的笔记网页问模型一句：替换 lib/llm/ask-once.ts（vite.notes-mobile.config.ts 里换）。
//   电脑端那份走 queryModel，底下要 Tauri 和电脑上的 Key；手机上交给 App，用手机自己的模型调用和 Key
//   （手机端 src/lib/notes/notes-bridge.ts 的 askOnce）。签名和电脑端那份一样。

import { bridgeAsk, hasHost } from '../bridge'

export interface AskOnce {
  /** 模型中心里的功能名，记账也按它 */
  readonly feature: string
  readonly model: string
  readonly system?: string
  readonly user: string
  /** 多久没答完就放弃，不传 = 不限 */
  readonly timeoutMs?: number
}

/** 失败时抛出，message 可直接展示 */
export async function askModelOnce(ask: AskOnce): Promise<string> {
  if (!hasHost()) throw new Error('这里问不了模型（不在手机 App 里）')
  return (await bridgeAsk({ ...ask })).trim()
}
