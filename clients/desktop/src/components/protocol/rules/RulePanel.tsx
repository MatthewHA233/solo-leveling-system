// 监督规则 · 展开一条规则来改。所有东西就在这一块里定，不用先去别处建什么：
//   名字、什么时候管（时段 + 哪些天）、碰了怎么办（强度）、管哪些（名单直接摆在这里改）。
//   名单在库里是一个全局的预设，几条规则可以用同一套：第一次往里加东西时自动建一套，名字跟着规则；
//   这套名单还被别的规则用着时会说明，可以「复制一套单独改」或者换成别的一套。
//   规则是全局的：这里改了，调用它的协议都跟着变。

import { useRef, useState } from 'react'
import { Copy, Trash2 } from 'lucide-react'
import type { ActivityPalette } from '../../../types'
import {
  clockText, parseClock, STRENGTH_META, WATCH_STRENGTHS,
  type PresetEntry, type PresetMode, type RulePatch, type WatchPreset, type WatchRule,
} from '../../../lib/watch-rules-api'
import EntryBoard from './EntryBoard'
import { DayBar } from './RuleCard'
import type { WatchLibrary } from './use-watch-library'

const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日']
const MAX_EVERY_DAYS = 60
/** 从「全天」切到定时段时先给的时段 */
const DEFAULT_START = 9 * 60
const DEFAULT_END = 18 * 60

function parseMonthDays(raw: string): number[] {
  const days = raw.split(/[^\d]+/).map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 31)
  return [...new Set(days)].sort((a, b) => a - b)
}

/** 规则用的一套名单：直接改条目；没有就在第一次加东西时建一套 */
function PresetSlot({ rule, lib, palette, mode, field, title, hint }: {
  rule: WatchRule
  lib: WatchLibrary
  palette: ActivityPalette
  mode: PresetMode
  field: 'presetId' | 'allowPresetId'
  title: string
  hint: string
}) {
  const presetId = rule[field]
  const preset = lib.presets.find((p) => p.id === presetId) ?? null
  const others = lib.presets.filter((p) => p.mode === mode && p.id !== presetId)
  const sharedWith = (preset?.usedBy ?? []).filter((name) => name !== rule.name)
  const creating = useRef(false)

  const change = async (entries: readonly PresetEntry[]) => {
    if (preset) {
      lib.patchPreset(preset.id, { entries })
      return
    }
    // 还没有名单：建一套跟着规则名的，把这次加的放进去，再让规则用它（建的过程中再点的不算，免得建出两套）
    if (creating.current) return
    creating.current = true
    try {
      const made = await lib.addPreset(`${rule.name}的名单`, mode)
      if (!made) return
      lib.patchPreset(made.id, { entries })
      lib.patchRule(rule.id, { [field]: made.id })
    } finally {
      creating.current = false
    }
  }

  const useOwnCopy = async (source: WatchPreset) => {
    const copy = await lib.copyPreset(source.id)
    if (copy) lib.patchRule(rule.id, { [field]: copy.id })
  }

  return (
    <div className="wr-block">
      <div className="wr-block-head">
        <span className="wr-block-title">{title}</span>
        <span className="pl-hint">{hint}</span>
      </div>
      <EntryBoard entries={preset?.entries ?? []} mode={mode} palette={palette} onChange={(entries) => void change(entries)} />
      {(preset || others.length > 0) && (
        <div className="wr-row wr-preset-line">
          {preset && (
            <>
              <span className="pl-hint">这套名单叫</span>
              <input
                key={`${preset.id}:${preset.name}`}
                className="wr-inline-input"
                defaultValue={preset.name}
                aria-label="名单的名字"
                onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== preset.name) lib.patchPreset(preset.id, { name: v }) }}
                onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
              />
              {sharedWith.length > 0 && (
                <>
                  <span className="pl-warn">「{sharedWith.join('」「')}」也在用，改了一起变</span>
                  <button type="button" className="ti-key wr-small" onClick={() => void useOwnCopy(preset)}>复制一套单独改</button>
                </>
              )}
            </>
          )}
          {others.length > 0 && (
            <select
              className="pl-input wr-select"
              value=""
              aria-label="换一套名单"
              onChange={(e) => { if (e.target.value) lib.patchRule(rule.id, { [field]: e.target.value }) }}
            >
              <option value="">{preset ? '换成别的一套…' : '用现成的一套…'}</option>
              {others.map((p) => <option key={p.id} value={p.id}>{p.name}（{p.entries.length} 项）</option>)}
            </select>
          )}
        </div>
      )}
    </div>
  )
}

export default function RulePanel({ rule, lib, palette, autoFocusName = false, onClosed }: {
  rule: WatchRule
  lib: WatchLibrary
  palette: ActivityPalette
  /** 刚新建的：名字框直接选中，改名不用再点 */
  autoFocusName?: boolean
  /** 规则删掉以后 */
  onClosed: () => void
}) {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const patch = (p: RulePatch) => lib.patchRule(rule.id, p)
  const allDay = rule.startMin === 0 && rule.endMin === 0
  const { recur } = rule

  const toggleWeekday = (d: number) => {
    const has = recur.weekdays.includes(d)
    patch({ recur: { ...recur, weekdays: has ? recur.weekdays.filter((x) => x !== d) : [...recur.weekdays, d].sort((a, b) => a - b) } })
  }
  const commitClock = (raw: string, current: number, key: 'startMin' | 'endMin') => {
    const m = parseClock(raw)
    if (m !== null && m !== current) patch({ [key]: m })
  }

  return (
    <div className="wr-panel">
      <div className="wr-row">
        <input
          key={`name-${rule.id}`}
          className="wr-panel-name"
          defaultValue={rule.name}
          autoFocus={autoFocusName}
          aria-label="规则名"
          onFocus={(e) => { if (autoFocusName) e.currentTarget.select() }}
          onBlur={(e) => { const v = e.target.value.trim(); if (v && v !== rule.name) patch({ name: v }) }}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
        />
        <button type="button" className="ti-key wr-small" onClick={() => void lib.copyRule(rule.id)}><Copy size={12} /> 复制</button>
        {confirmDelete ? (
          <>
            <button type="button" className="ti-key ti-key-danger wr-small" onClick={() => void lib.removeRule(rule.id).then((ok) => { if (ok) onClosed(); else setConfirmDelete(false) })}>
              确认删除
            </button>
            <button type="button" className="ti-key wr-small" onClick={() => setConfirmDelete(false)}>不删</button>
          </>
        ) : (
          <button type="button" className="ti-key wr-small" onClick={() => setConfirmDelete(true)}><Trash2 size={12} /> 删除</button>
        )}
      </div>
      {rule.usedBy.length > 0 ? (
        <div className="pl-hint">《{rule.usedBy.join('》《')}》在调用这条规则，这里改了它们都跟着变</div>
      ) : (
        <div className="pl-warn">还没有协议用这条规则，不会管。回到协议页，打开这张卡片右上角的开关。</div>
      )}

      <div className="wr-block">
        <div className="wr-block-head"><span className="wr-block-title">什么时候管</span></div>
        <div className="wr-row">
          <button type="button" className="pc-day" aria-pressed={allDay}
            onClick={() => patch(allDay ? { startMin: DEFAULT_START, endMin: DEFAULT_END } : { startMin: 0, endMin: 0 })}>
            全天
          </button>
          {!allDay && (
            <>
              <input
                key={`start-${rule.startMin}`}
                className="wr-clock"
                type="time"
                defaultValue={clockText(rule.startMin)}
                aria-label="开始时刻"
                onBlur={(e) => commitClock(e.target.value, rule.startMin, 'startMin')}
              />
              <span className="pl-hint">到{rule.endMin <= rule.startMin ? '次日' : ''}</span>
              <input
                key={`end-${rule.endMin}`}
                className="wr-clock"
                type="time"
                defaultValue={clockText(rule.endMin)}
                aria-label="结束时刻"
                onBlur={(e) => commitClock(e.target.value, rule.endMin, 'endMin')}
              />
            </>
          )}
        </div>
        <DayBar rule={rule} />
        <div className="wr-bar-ticks" aria-hidden>{[0, 6, 12, 18, 24].map((h) => <span key={h}>{h}</span>)}</div>
        <div className="wr-row" style={{ marginTop: 12 }}>
          <span className="pc-day-group" style={{ marginLeft: 0 }}>
            {WEEKDAYS.map((name, i) => (
              <button key={name} type="button" className="pc-day" aria-pressed={recur.weekdays.includes(i + 1)} onClick={() => toggleWeekday(i + 1)}>
                {name}
              </button>
            ))}
          </span>
          <span className="pl-hint">{recur.weekdays.length === 0 ? '没选 = 每天' : ''}</span>
          <span className="pl-hint" style={{ marginLeft: 'auto' }}>或者每隔</span>
          <input
            key={`every-${recur.everyDays}`}
            className="pl-input"
            type="number"
            min={2}
            max={MAX_EVERY_DAYS}
            style={{ width: 58 }}
            defaultValue={recur.everyDays ?? ''}
            placeholder="—"
            aria-label="每隔几天一次"
            onBlur={(e) => {
              const n = Math.floor(Number(e.target.value))
              const next = e.target.value.trim() !== '' && n >= 2 && n <= MAX_EVERY_DAYS ? n : null
              if (next !== recur.everyDays) patch({ recur: { ...recur, everyDays: next } })
            }}
          />
          <span className="pl-hint">天一次，每月</span>
          <input
            key={`month-${recur.monthDays.join(',')}`}
            className="pl-input"
            style={{ width: 84 }}
            defaultValue={recur.monthDays.join(', ')}
            placeholder="—"
            aria-label="每月几号"
            onBlur={(e) => {
              const days = parseMonthDays(e.target.value)
              if (days.join(',') !== recur.monthDays.join(',')) patch({ recur: { ...recur, monthDays: days } })
            }}
          />
          <span className="pl-hint">号</span>
        </div>
      </div>

      <div className="wr-block">
        <div className="wr-block-head"><span className="wr-block-title">碰了怎么办</span></div>
        <div className="wr-options">
          {WATCH_STRENGTHS.map((s) => (
            <button key={s} type="button" className="wr-option" aria-pressed={rule.strength === s} onClick={() => patch({ strength: s })}>
              <b>{STRENGTH_META[s].label}</b>
              <span>{STRENGTH_META[s].desc}</span>
            </button>
          ))}
        </div>
      </div>

      <PresetSlot rule={rule} lib={lib} palette={palette} mode="block" field="presetId" title="管哪些" hint="点一项定它的限制" />
      {rule.strength === 'lock' && (
        <PresetSlot rule={rule} lib={lib} palette={palette} mode="allow" field="allowPresetId" title="锁屏时还能用的" hint="除了这些和 Solevup，别的都用不了" />
      )}
    </div>
  )
}
