// 协议页 · 这份协议带着的浮岛和日程（昼夜表上的，规则里「属于哪份协议」选了它的那几条）。
//   协议不算数的日子（过了期限、不在循环里）这几条不出现在昼夜表上；哪一条到点没做上，当天会自动往后安排（lib/islands/day-plan.ts）。
//   呈现里只列；制定里能把已有的挂进来、摘下去。新建和改时间还是去昼夜表右侧栏（浮岛的时间跟着记录漂，在那儿看得到落点）。

import { useCallback, useEffect, useState } from 'react'
import { X } from 'lucide-react'
import type { ActivityPalette } from '../../../types'
import { fetchActivityPalette } from '../../../lib/local-api'
import { fetchIslands, notifyDayNightChanged, updateIsland } from '../../../lib/islands/island-api'
import { describeFallback, describeRule } from '../../../lib/islands/island-model'
import type { Island } from '../../../lib/islands/island-model'

const EMPTY_PALETTE: ActivityPalette = { categories: [], tags: [] }

export default function BoundIslands({ protocolId, editable }: { protocolId: string; editable: boolean }) {
  const [islands, setIslands] = useState<readonly Island[] | null>(null)
  const [palette, setPalette] = useState<ActivityPalette>(EMPTY_PALETTE)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => {
    let alive = true
    Promise.all([fetchIslands(), fetchActivityPalette().catch(() => EMPTY_PALETTE)])
      .then(([list, p]) => { if (alive) { setIslands(list); setPalette(p); setError(null) } })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)) })
    return () => { alive = false }
  }, [])
  useEffect(() => load(), [load, protocolId])

  const bind = async (island: Island, to: string | null) => {
    setBusy(true)
    try {
      await updateIsland(island.id, { ...island.rule, protocolId: to })
      notifyDayNightChanged()
      load()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const mine = (islands ?? []).filter((i) => i.rule.protocolId === protocolId)
  const others = (islands ?? []).filter((i) => i.rule.protocolId !== protocolId)
  if (!editable && mine.length === 0) return null

  return (
    <div className="pd-islands">
      {error && <div className="pl-error">{error}</div>}
      {!editable && <div className="pd-islands-label">昼夜表上属于它的</div>}
      {islands && mine.length === 0 && <div className="pl-hint">还没有。挂进来以后，这几条只在协议算数的日子出现在昼夜表上</div>}
      {mine.map((i) => {
        const fallback = describeFallback(i.rule.fallback)
        return (
          <div key={i.id} className="pd-island" data-off={i.rule.enabled ? undefined : '1'}>
            <span className="pd-island-name">{i.rule.name}</span>
            <span className="pd-island-rule">
              {i.rule.kind === 'fixed' ? '日程' : '浮岛'} · {describeRule(i.rule, palette)}{i.rule.enabled ? '' : ' · 停用着'}
              {fallback && <span className="pl-hint">　{fallback}</span>}
            </span>
            {editable && (
              <button type="button" className="pl-chip-btn" disabled={busy} aria-label={`把「${i.rule.name}」从这份协议摘下去`} onClick={() => void bind(i, null)}><X size={12} /></button>
            )}
          </div>
        )
      })}
      {editable && others.length > 0 && (
        <select
          className="pl-input pd-island-pick"
          value=""
          disabled={busy}
          aria-label="把已有的浮岛或日程挂进这份协议"
          onChange={(e) => { const hit = others.find((i) => i.id === e.target.value); if (hit) void bind(hit, protocolId) }}
        >
          <option value="">把已有的浮岛 / 日程挂进来…</option>
          {others.map((i) => <option key={i.id} value={i.id}>{i.rule.name}{i.rule.protocolId ? '（现在挂在别的协议上）' : ''}</option>)}
        </select>
      )}
    </div>
  )
}
