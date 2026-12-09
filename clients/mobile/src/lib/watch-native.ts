// ══════════════════════════════════════════════
// 手机自己执行监督规则：原生层的桥（android/app/src/main/java/com/solevup/mobile/watch/）
//   规则、预设、协议、章程都在电脑上（lib/protocol/），原生层自己经局域网拉一份存在手机上，
//   连不上电脑时照最后一份执行。每隔一会儿算一次「此刻该管什么」，只认安卓的应用条目（platform = android）。
//   拦截靠感知层那个无障碍服务：前台换到名单里的应用就回桌面、拉起拦截页。
//   轻度 = 只发通知提醒；普通 = 拦；锁屏 + 白名单 = 盖上一层关不掉的锁屏（WatchCover.kt），只能从锁屏上打开 Solevup、电话和白名单里的应用。
//   次数、时长限制按这台手机自己的用量算（不和电脑合起来）。交给 AI 管控的项手机上先放行（定了最长几分钟的用满了拦）。
//   总开关「在这台手机上执行」默认关，主人在协议志里打开才拦（锁屏强度的规则会把名单外的应用都拦掉，不能悄悄生效）。
// ══════════════════════════════════════════════

import { DeviceEventEmitter, NativeModules } from 'react-native'

export interface InstalledApp {
  /** 包名 */
  readonly pkg: string
  /** 应用名 */
  readonly label: string
}

export type PhoneStrength = 'light' | 'normal' | 'lock'

/** 此刻手机上在管的一条规则 */
export interface PhoneActiveRule {
  readonly ruleId: string
  readonly ruleName: string
  readonly strength: PhoneStrength
  /** 这一段到几点（本地时间 YYYY-MM-DD HH:MM:SS） */
  readonly until: string
  /** 名单里有几个安卓应用 */
  readonly apps: number
}

export interface PhoneBlock {
  readonly at: string
  readonly pkg: string
  readonly label: string
  readonly ruleName: string
  readonly reason: string
}

export interface WatchStatus {
  /** 原生模块在不在（旧版本没有） */
  readonly available: boolean
  /** 总开关：在这台手机上执行（默认关） */
  readonly enabled: boolean
  /** 无障碍服务开没开（拦截靠它） */
  readonly accessibility: boolean
  /** 最近一次从电脑拉到规则的时刻；从没拉到过是 null */
  readonly snapshotAt: string | null
  /** 最近一次拉取失败的原因；成功是 null */
  readonly snapshotError: string | null
  readonly active: readonly PhoneActiveRule[]
  /** 今天手机上拦了几次 */
  readonly blockedToday: number
  readonly lastBlock: PhoneBlock | null
  /** 主人在手机上结束了这一段：到这个时刻之前不再拦（本地时间）；没有是 null */
  readonly pausedUntil: string | null
}

interface WatchNative {
  listInstalledApps(): Promise<InstalledApp[]>
  setEnabled(on: boolean): Promise<void>
  refresh(): void
  getStatus(): Promise<string>
}

const native: WatchNative | undefined = NativeModules.Watch

export const WATCH_STATUS_EVENT = 'WatchStatusChanged'

const UNAVAILABLE: WatchStatus = {
  available: false, enabled: false, accessibility: false, snapshotAt: null, snapshotError: null,
  active: [], blockedToday: 0, lastBlock: null, pausedUntil: null,
}

export function isWatchAvailable(): boolean {
  return native !== undefined
}

/** 手机上装了、能从桌面打开的应用（按名字排） */
export async function listInstalledApps(): Promise<InstalledApp[]> {
  if (!native) return []
  return native.listInstalledApps()
}

/** 打开 / 关掉「在这台手机上执行」 */
export async function setWatchEnabled(on: boolean): Promise<void> {
  await native?.setEnabled(on)
}

/** 规则在别处改过了：叫原生马上重拉一份（连着叫会合成一次） */
export function refreshWatch(): void {
  native?.refresh()
}

export async function getWatchStatus(): Promise<WatchStatus> {
  if (!native) return UNAVAILABLE
  try {
    return { ...UNAVAILABLE, ...(JSON.parse(await native.getStatus()) as Partial<WatchStatus>), available: true }
  } catch {
    return { ...UNAVAILABLE, available: true }
  }
}

/** 状态变了（拉到新规则、开始或停止管、拦了一次）就回调 */
export function subscribeWatchStatus(onChange: () => void): () => void {
  const sub = DeviceEventEmitter.addListener(WATCH_STATUS_EVENT, onChange)
  return () => sub.remove()
}
