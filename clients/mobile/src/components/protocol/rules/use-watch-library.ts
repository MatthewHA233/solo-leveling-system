// 监督规则和预设这两张全局单子的数据：读、增、改、复制、删。
//   写操作成功后 lib/watch-rules-api.ts 会广播 WATCH_LIBRARY_CHANGED_EVENT，这里收到重拉（别处改的也一样）。
//   后端拒绝（比如还有协议在调用的规则不让删）时把原因交给界面。
//   对应 desktop components/protocol/rules/use-watch-library.ts；差异：事件走 DeviceEventEmitter，写完叫原生重拉一份给手机执行用。

import { useCallback, useEffect, useState } from 'react'
import { DeviceEventEmitter } from 'react-native'
import {
  clonePreset, cloneRule, createPreset, createRule, deletePreset, deleteRule, fetchPresets, fetchRules, updatePreset, updateRule,
  WATCH_LIBRARY_CHANGED_EVENT,
  type PresetMode, type PresetPatch, type RulePatch, type WatchPreset, type WatchRule,
} from '../../../lib/protocol/watch-rules-api'
import { refreshWatch } from '../../../lib/watch-native'

export interface WatchLibrary {
  readonly rules: readonly WatchRule[]
  readonly presets: readonly WatchPreset[]
  readonly loading: boolean
  readonly error: string | null
  readonly clearError: () => void
  readonly reload: () => Promise<void>
  readonly addRule: (name: string) => Promise<WatchRule | null>
  readonly patchRule: (id: string, patch: RulePatch) => void
  readonly copyRule: (id: string) => Promise<WatchRule | null>
  readonly removeRule: (id: string) => Promise<boolean>
  readonly addPreset: (name: string, mode: PresetMode) => Promise<WatchPreset | null>
  readonly patchPreset: (id: string, patch: PresetPatch) => void
  readonly copyPreset: (id: string) => Promise<WatchPreset | null>
  readonly removePreset: (id: string) => Promise<boolean>
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e))

export function useWatchLibrary(): WatchLibrary {
  const [rules, setRules] = useState<readonly WatchRule[]>([])
  const [presets, setPresets] = useState<readonly WatchPreset[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  const reload = useCallback(async () => {
    try {
      const [r, p] = await Promise.all([fetchRules(), fetchPresets()])
      setRules(r)
      setPresets(p)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(WATCH_LIBRARY_CHANGED_EVENT, () => {
      void reload()
      refreshWatch()
    })
    return () => sub.remove()
  }, [reload])

  /** 做一件写操作：成功返回结果，失败记下原因返回 null */
  const attempt = useCallback(async <T,>(work: () => Promise<T>): Promise<T | null> => {
    try {
      const result = await work()
      setError(null)
      return result
    } catch (e) {
      setError(errorText(e))
      void reload()
      return null
    }
  }, [reload])

  const patchRule = useCallback((id: string, patch: RulePatch) => {
    void attempt(() => updateRule(id, patch))
  }, [attempt])

  const patchPreset = useCallback((id: string, patch: PresetPatch) => {
    // 条目先落本地：勾选、删项要立刻有反应
    setPresets((list) => list.map((p) => (p.id === id ? { ...p, ...patch } : p)))
    void attempt(() => updatePreset(id, patch))
  }, [attempt])

  return {
    rules,
    presets,
    loading,
    error,
    clearError: useCallback(() => setError(null), []),
    reload,
    addRule: useCallback((name) => attempt(() => createRule(name)), [attempt]),
    patchRule,
    copyRule: useCallback((id) => attempt(() => cloneRule(id)), [attempt]),
    removeRule: useCallback(async (id) => (await attempt(() => deleteRule(id).then(() => true))) === true, [attempt]),
    addPreset: useCallback((name, mode) => attempt(() => createPreset(name, mode)), [attempt]),
    patchPreset,
    copyPreset: useCallback((id) => attempt(() => clonePreset(id)), [attempt]),
    removePreset: useCallback(async (id) => (await attempt(() => deletePreset(id).then(() => true))) === true, [attempt]),
  }
}
