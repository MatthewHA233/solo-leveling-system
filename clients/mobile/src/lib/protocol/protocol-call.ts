// 协议志各个接口共用的一次调用，拆开 { success, data, error }。路径和形状都照电脑端 protocols_api.rs。
//   协议、章程（各版）、监督规则、预设手机上有自己的一份（原生 solevupdb/ProtocolStore.kt，跟着局域网同步和电脑互推，
//   写入时的把关也照搬了一份），这几组路径读写本机库，电脑不在也能用。
//   电脑上的「这一局」、拦截记录、应用用时、应用分类、开局（/start）只在电脑上，照旧经局域网调已配对的电脑，
//   连不上抛 DesktopUnreachableError（desktop-api.ts），调用方按需提示「电脑连不上」。

import { DesktopApiError, desktopRequest, type DesktopMethod } from '../desktop-api'
import { solevupProtocolCall } from '../solevupdb'

const LOCAL_PREFIXES = ['/api/protocols', '/api/watch-presets', '/api/watch-rules']

/** 这个路径读写手机本机的协议志（否则经局域网调电脑） */
export function isLocalProtocolPath(path: string): boolean {
  const p = path.split('?')[0]
  if (p.endsWith('/start')) return false
  return LOCAL_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`))
}

export async function protocolCall<T>(method: DesktopMethod, path: string, body?: unknown, failMessage = '协议服务出错'): Promise<T> {
  const json = isLocalProtocolPath(path)
    ? await solevupProtocolCall<T>(method, path, body)
    : await desktopRequest<T>(method, path, body)
  if (!json.success) throw new DesktopApiError(json.error || failMessage)
  return json.data as T
}
