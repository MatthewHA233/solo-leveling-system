// 一份协议的章程：读、整份保存。改动先落本地（界面立刻有反应）再写后端，后端拒绝就退回并把原因交给界面。
//   Fairy 改了章程会广播 CHARTER_CHANGED_EVENT，这里收到重拉。
//   对应 desktop components/protocol/charter/use-charter.ts；差异：事件走 DeviceEventEmitter，存好后叫原生重拉一份给手机执行用。

import { useCallback, useEffect, useState } from 'react'
import { DeviceEventEmitter } from 'react-native'
import {
  CHARTER_CHANGED_EVENT, fetchCharter, saveCharter, type Charter, type CharterView,
} from '../../../lib/protocol/protocol-charter-api'
import { refreshWatch } from '../../../lib/watch-native'

export interface CharterData {
  readonly view: CharterView | null
  readonly error: string | null
  readonly clearError: () => void
  readonly reload: () => Promise<void>
  readonly save: (next: Charter) => void
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function useCharter(protocolId: string): CharterData {
  const [view, setView] = useState<CharterView | null>(null)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      setView(await fetchCharter(protocolId))
    } catch (e) {
      setError(errorText(e))
    }
  }, [protocolId])

  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(CHARTER_CHANGED_EVENT, (id: string) => {
      if (id === protocolId) void reload()
    })
    return () => sub.remove()
  }, [protocolId, reload])

  const save = useCallback((next: Charter) => {
    setView((v) => (v ? { ...v, charter: next } : v))
    setError(null)
    saveCharter(protocolId, next)
      .then((v) => {
        setView(v)
        refreshWatch()
      })
      .catch((e) => {
        setError(errorText(e))
        void reload()
      })
  }, [protocolId, reload])

  const clearError = useCallback(() => setError(null), [])

  return { view, error, clearError, reload, save }
}
