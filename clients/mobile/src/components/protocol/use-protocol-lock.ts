// ══════════════════════════════════════════════
// 协议志（手机）· 协议的数据：协议列表 + 电脑上进行中的一局 + 今天的各局
//   对应桌面端 components/protocol/lock/use-protocol-lock.ts。
//   协议列表读手机本机的协议志（和电脑互相同步，电脑不在也有）；改名先落界面再写库，失败整表重拉。
//   局的状态以电脑为准（电脑执行拦截、到点结束），经局域网问电脑。
//   差异：
//     - 电脑不会把「这一局变了」推给手机：页面开着、应用在前台时每 30 秒问一次，回到前台马上问一次；
//     - 今天的感知数据（算有效时长）拿不到，不拉；
//     - 连不上电脑单独记一个 offline，界面显示「电脑连不上」和重试，协议列表照常（本机的）；
//     - 删掉协议后叫原生重拉一份（手机执行照它）。
// ══════════════════════════════════════════════

import { useCallback, useEffect, useRef, useState } from 'react'
import { AppState, DeviceEventEmitter } from 'react-native'
import {
  cancelStop, createProtocol, deleteProtocol, fetchCurrentSession, fetchProtocols, fetchSessionsForDate,
  PROTOCOLS_CHANGED_EVENT, renameProtocol, requestStop,
  type LockProtocol, type LockSession,
} from '../../lib/protocol/protocol-api'
import { isDesktopUnreachable } from '../../lib/desktop-api'
import { refreshWatch } from '../../lib/watch-native'

/** 页面开着时隔多久问一次电脑「这一局」 */
const SESSION_POLL_MS = 30_000

export interface ProtocolLockData {
  readonly protocols: readonly LockProtocol[]
  readonly session: LockSession | null
  readonly todaySessions: readonly LockSession[]
  /** 第一次读完之前 */
  readonly loading: boolean
  /** 最近一次读电脑成功的时刻（ms）；从没读到过是 null */
  readonly loadedAt: number | null
  readonly error: string | null
  /** 最近一次失败是因为连不上电脑 */
  readonly offline: boolean
  readonly clearError: () => void
  readonly reload: () => Promise<void>
  readonly create: (name: string) => Promise<LockProtocol | null>
  readonly rename: (id: string, name: string) => void
  /** 删掉返回 null；没删成返回原因 */
  readonly remove: (id: string) => Promise<string | null>
  readonly stop: () => Promise<void>
  readonly cancel: () => Promise<void>
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function useProtocolLock(): ProtocolLockData {
  const [protocols, setProtocols] = useState<readonly LockProtocol[]>([])
  const [session, setSession] = useState<LockSession | null>(null)
  const [todaySessions, setTodaySessions] = useState<readonly LockSession[]>([])
  const [loading, setLoading] = useState(true)
  const [loadedAt, setLoadedAt] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [offline, setOffline] = useState(false)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const report = useCallback((e: unknown) => {
    if (!alive.current) return
    setOffline(isDesktopUnreachable(e))
    setError(errorText(e))
  }, [])

  const succeeded = useCallback(() => {
    if (!alive.current) return
    setOffline(false)
    setLoadedAt(Date.now())
  }, [])

  const refreshSessions = useCallback(async () => {
    const [current, today] = await Promise.all([fetchCurrentSession(), fetchSessionsForDate(new Date())])
    if (!alive.current) return
    setSession(current)
    setTodaySessions(today)
  }, [])

  const reload = useCallback(async () => {
    // 列表是本机的，局要问电脑：分开等，电脑连不上不挡列表
    const [list, sessions] = await Promise.allSettled([fetchProtocols(), refreshSessions()])
    if (!alive.current) return
    if (list.status === 'fulfilled') setProtocols(list.value)
    const failed = list.status === 'rejected' ? list.reason : sessions.status === 'rejected' ? sessions.reason : null
    if (failed) report(failed)
    else {
      setError(null)
      succeeded()
    }
    setLoading(false)
  }, [refreshSessions, report, succeeded])

  useEffect(() => { void reload() }, [reload])

  // 电脑不推「这一局变了」：前台时隔一会儿问一次，回到前台马上问
  useEffect(() => {
    const poll = () => {
      if (AppState.currentState !== 'active') return
      refreshSessions().then(succeeded).catch(() => { /* 下一轮再问；连不上的提示等手动刷新时再给 */ })
    }
    const timer = setInterval(poll, SESSION_POLL_MS)
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') void reload() })
    return () => {
      clearInterval(timer)
      sub.remove()
    }
  }, [refreshSessions, reload, succeeded])

  const reloadProtocols = useCallback(() => {
    fetchProtocols()
      .then((list) => { if (alive.current) setProtocols(list) })
      .catch(report)
  }, [report])

  // 协议页之外新建或改了协议（Fairy 立的）：重拉列表
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(PROTOCOLS_CHANGED_EVENT, reloadProtocols)
    return () => sub.remove()
  }, [reloadProtocols])

  const create = useCallback(async (name: string) => {
    try {
      const p = await createProtocol(name)
      setProtocols((prev) => (prev.some((x) => x.id === p.id) ? prev : [...prev, p]))
      return p
    } catch (e) {
      report(e)
      return null
    }
  }, [report])

  const rename = useCallback((id: string, name: string) => {
    setProtocols((prev) => prev.map((p) => (p.id === id ? { ...p, name } : p)))
    renameProtocol(id, name)
      .then((saved) => { if (alive.current) setProtocols((prev) => prev.map((p) => (p.id === id ? saved : p))) })
      .catch((e) => {
        report(e)
        reloadProtocols()
      })
  }, [report, reloadProtocols])

  /** 删掉返回 null；没删成返回原因（详情页自己弹出来，列表页的横条在详情页上看不到） */
  const remove = useCallback(async (id: string): Promise<string | null> => {
    try {
      await deleteProtocol(id)
      setProtocols((prev) => prev.filter((p) => p.id !== id))
      refreshWatch()
      return null
    } catch (e) {
      return errorText(e)
    }
  }, [])

  // 局的变化都以电脑为准：调完再整体刷新一次
  const runSession = useCallback(async (action: () => Promise<unknown>) => {
    try {
      await action()
      await refreshSessions()
      succeeded()
    } catch (e) {
      report(e)
      refreshSessions().catch(() => { /* 连不上就留着原样 */ })
    }
  }, [refreshSessions, report, succeeded])

  const stop = useCallback(() => runSession(requestStop), [runSession])
  const cancel = useCallback(() => runSession(cancelStop), [runSession])
  const clearError = useCallback(() => setError(null), [])

  return {
    protocols, session, todaySessions, loading, loadedAt, error, offline, clearError, reload,
    create, rename, remove, stop, cancel,
  }
}
