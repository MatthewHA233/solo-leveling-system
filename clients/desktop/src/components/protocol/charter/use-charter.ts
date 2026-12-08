// 一份协议的章程：读、整份保存。改动先落本地（界面立刻有反应）再写后端，后端拒绝就退回并把原因交给界面。
//   Fairy 改了章程会广播 CHARTER_CHANGED_EVENT，这里收到重拉。

import { useCallback, useEffect, useState } from 'react'
import {
  CHARTER_CHANGED_EVENT, fetchCharter, saveCharter, type Charter, type CharterView,
} from '../../../lib/protocol-charter-api'

export interface CharterData {
  readonly view: CharterView | null
  readonly error: string | null
  readonly clearError: () => void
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
    const onChanged = (e: Event) => {
      if ((e as CustomEvent<string>).detail === protocolId) void reload()
    }
    window.addEventListener(CHARTER_CHANGED_EVENT, onChanged)
    return () => window.removeEventListener(CHARTER_CHANGED_EVENT, onChanged)
  }, [protocolId, reload])

  const save = useCallback((next: Charter) => {
    setView((v) => (v ? { ...v, charter: next } : v))
    setError(null)
    saveCharter(protocolId, next)
      .then(setView)
      .catch((e) => {
        setError(errorText(e))
        void reload()
      })
  }, [protocolId, reload])

  const clearError = useCallback(() => setError(null), [])

  return { view, error, clearError, save }
}
