// ══════════════════════════════════════════════
// 手机里的笔记网页 ↔ 手机 App（React Native）之间传的消息
//   两端各有一份，逐字一致：电脑端 src/notes-mobile/bridge-protocol.ts、手机端 src/lib/notes/notes-bridge-protocol.ts。
//   改一边要同时改另一边。
//
//   网页 → App：window.ReactNativeWebView.postMessage(JSON.stringify(消息))
//   App → 网页：injectJavaScript(`window.__notesBridge.receive(${JSON.stringify(消息)})`)
//
//   数据请求：网页里发往 http://localhost:39733/api/... 的 fetch 都被换成一条 request，
//   App 用手机上的笔记库照电脑端的样子答（手机端 lib/notes/notes-server.ts），在线离线一个样；
//   写进库以后 App 在后台推给电脑。电脑上才有的几样（锚点回溯、B 站转录这类）App 转给电脑。
// ══════════════════════════════════════════════

/** 请求体或响应体。文字原样带；二进制（图片、上传的附件）用 base64 */
export type BridgeBody =
  | { readonly type: 'none' }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'base64'; readonly data: string; readonly mime: string }

/** 一次数据请求：path 是 /api/... 加查询串（不带协议和主机） */
export interface BridgeRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: BridgeBody
}

/** 请求的结果。ok = false 是 App 那头出了意外、根本没答上（正常情况下 App 总会答，连不上电脑也由手机上的库答），和 HTTP 4xx/5xx 不是一回事 */
export type BridgeResponse =
  | {
      readonly ok: true
      readonly status: number
      readonly headers: Readonly<Record<string, string>>
      readonly body: BridgeBody
      /** 谁答的：local = 手机上的笔记库 / 缓存；desktop = 转给电脑、电脑答的（电脑上才有的那几样） */
      readonly source: 'local' | 'desktop'
    }
  | {
      readonly ok: false
      readonly error: string
      /** true = 要找电脑、电脑连不上 */
      readonly unreachable: boolean
    }

/** 问模型一句（笔记里的起梗概、出题等一次性调用），对应电脑端 lib/llm/ask-once.ts 的 AskOnce */
export interface BridgeAsk {
  readonly feature: string
  readonly model: string
  readonly system?: string
  readonly user: string
  readonly timeoutMs?: number
}

/** 网页 → App */
export type WebToHost =
  | { readonly kind: 'ready' }
  | { readonly kind: 'request'; readonly id: number; readonly request: BridgeRequest }
  | { readonly kind: 'ask'; readonly id: number; readonly ask: BridgeAsk }
  | { readonly kind: 'log'; readonly level: 'log' | 'info' | 'warn' | 'error'; readonly text: string }
  /** 返回键这会儿网页自己能不能处理（有浮层、右栏开着、侧栏开着、能回到上一个看的） */
  | { readonly kind: 'backState'; readonly canHandle: boolean }
  /** 点了语境页转录前面的时间：请 App 用原生播放器放这个视频（sourceKind + sourceId 是语境页的来源，比如 'bili' + BV 号） */
  | { readonly kind: 'playVideo'; readonly sourceKind: string; readonly sourceId: string; readonly pageId: string; readonly sec: number }

/** App → 网页 */
export type HostToWeb =
  | { readonly kind: 'response'; readonly id: number; readonly response: BridgeResponse }
  | { readonly kind: 'askResult'; readonly id: number; readonly text?: string; readonly error?: string }
  /**
   * 推一个事件给网页，等同电脑端 Tauri 的 listen(name)。约定的名字：
   *   notes:index-changed   笔记的索引变了（侧栏锚点统计、想法卡片重拉）
   *   notes:pages-changed   页面树变了（重拉页面树）
   *   notes:page-replaced   { pageId } 这一页的正文在手机的库里被换过了（拉到了电脑上的新版本、Fairy 改过、合并过）：
   *                         开着它的先把攒着的改动存掉（App 会按块合上去），再重读
   *   notes:page-id-changed { from, to } 手机上新建的页建到电脑上换了 id：开着旧 id 的换到新 id
   *   host:visible          洪流域重新显示在前面 / App 回到前台（网页当作窗口重新拿到焦点）
   */
  | { readonly kind: 'event'; readonly name: string; readonly payload?: unknown }
  /** 叫网页做一件事：flush 把攒着没存的改动马上存掉；back 处理一次返回键 */
  | { readonly kind: 'command'; readonly name: 'flush' | 'back' }

/** 网页里被转给 App 的地址前缀（电脑端代码里写死的本地服务地址） */
export const BRIDGED_ORIGINS: readonly string[] = ['http://localhost:39733', 'http://127.0.0.1:39733']
