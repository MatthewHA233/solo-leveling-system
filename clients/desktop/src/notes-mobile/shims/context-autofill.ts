// 手机里的笔记网页不自己补语境页：components/notes/context-autofill.ts 换成这个（vite.notes-mobile.config.ts 里换）。
//   电脑端在笔记第一次加载、窗口回到前台、语境库打开时补；手机上这一步只留一边，在 App 的后台同步里做
//   （手机端 src/lib/notes/notes-sync.ts 整轮的最后一步，照 context-autofill.ts 的做法），免得网页和 App 各建一遍。
//   调用方只用到下面这三个，都不看返回值：进度一直是「没在跑」。

export interface AutofillProgress {
  /** 这一趟要补的总数；0 = 没在跑 */
  readonly total: number
  readonly done: number
}

const IDLE: AutofillProgress = { total: 0, done: 0 }

export function getAutofillProgress(): AutofillProgress {
  return IDLE
}

export function subscribeAutofill(_fn: (p: AutofillProgress) => void): () => void {
  void _fn
  return () => undefined
}

export async function fillMissingContextPages(): Promise<void> {
  /* 手机上由 App 补 */
}
