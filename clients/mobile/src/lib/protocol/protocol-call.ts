// 协议志各个接口共用的一次调用：经局域网调已配对的电脑，拆开 { success, data, error }。
//   协议、章程、监督规则、预设、这一局都只在电脑上（不在同步协议里），手机经这里直接读写。
//   连不上抛 DesktopUnreachableError（desktop-api.ts），调用方按需提示「电脑连不上」。

import { DesktopApiError, desktopRequest, type DesktopMethod } from '../desktop-api'

export async function protocolCall<T>(method: DesktopMethod, path: string, body?: unknown, failMessage = '协议服务出错'): Promise<T> {
  const json = await desktopRequest<T>(method, path, body)
  if (!json.success) throw new DesktopApiError(json.error || failMessage)
  return json.data as T
}
