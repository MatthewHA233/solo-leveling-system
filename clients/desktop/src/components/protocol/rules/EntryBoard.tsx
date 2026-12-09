// 监督规则 ·「管哪些」：一套名单里的条目（应用分类 / 应用 / 网站），直接摆在规则里改。
//   条目是一块块小牌：点一块，下面展开它的限制；最后一块「＋」打开挑选面板。
//   挑选面板：从应用分类和最近用过的应用里勾，不用打字；要加没出现过的应用或网站，在搜索框里写出来再点那一行。
//   应用分类 = 协议志「应用」页里给应用挂的活动标签，管的是挂了它的那几个应用；没有应用挂上的标签不列（放进来什么也管不到）。
//   一样限制都不定：黑名单里就是禁止，白名单里就是随便用。
//   安卓的应用（platform = android，手机上加的）也摆在这里，标「安」，电脑不执行它们，只原样留着。

import { useEffect, useMemo, useState } from 'react'
import { Check, Plus, X } from 'lucide-react'
import type { ActivityPalette } from '../../../types'
import { fetchAppUsage, type AppUsage } from '../../../lib/protocol-api'
import { fetchAppTags } from '../../../lib/app-tags-api'
import {
  entryName, hasLimits, limitsText, NO_LIMITS,
  type EntryKind, type EntryLimits, type EntryPlatform, type PresetEntry, type PresetMode,
} from '../../../lib/watch-rules-api'
import LimitsForm from './LimitsForm'
import AppIcon from '../../AppIcon'

const USAGE_DAYS = 7
const APPS_SHOWN = 30
const SECONDS_PER_MINUTE = 60
const MINUTES_PER_HOUR = 60

const entryKey = (kind: EntryKind, target: string, platform: EntryPlatform | null = null) =>
  `${kind}:${kind === 'app' && platform && platform !== 'windows' ? `${platform}:` : ''}${target.toLowerCase()}`
const keyOf = (e: PresetEntry) => entryKey(e.kind, e.target, e.platform)

function usageText(seconds: number): string {
  const minutes = Math.round(seconds / SECONDS_PER_MINUTE)
  if (minutes < MINUTES_PER_HOUR) return `${minutes} 分`
  return `${Math.floor(minutes / MINUTES_PER_HOUR)} 时 ${minutes % MINUTES_PER_HOUR} 分`
}

/** 标签 id → 挂了它的应用 */
function appsByTag(links: readonly { app: string; tagIds: readonly number[] }[]): ReadonlyMap<number, readonly string[]> {
  const out = new Map<number, string[]>()
  for (const l of links) for (const id of l.tagIds) out.set(id, [...(out.get(id) ?? []), l.app])
  return out
}

/** 「chrome.exe」「chrome.exe 等 3 个应用」 */
function appsText(apps: readonly string[]): string {
  return apps.length > 1 ? `${apps[0]} 等 ${apps.length} 个应用` : apps[0] ?? ''
}

/** 看起来像域名（有点、没有空格、不以 .exe 结尾） */
function looksLikeSite(text: string): boolean {
  return /^[^\s/]+\.[^\s]+$/.test(text) && !/\.exe$/i.test(text)
}

const KIND_MARK: Readonly<Record<EntryKind, string>> = { tag: '类', app: '应', site: '网' }

const MARK_SIZE = 24

/** 条目前面的标记：应用用它自己的图标，取不到、或是分类和网站，用写着字的小牌；安卓的应用写「安」 */
function Mark({ kind, target, platform = null }: { kind: EntryKind; target: string; platform?: EntryPlatform | null }) {
  if (kind === 'app' && platform === 'android') return <span className="wr-mark" data-kind={kind}>安</span>
  const plate = <span className="wr-mark" data-kind={kind}>{KIND_MARK[kind]}</span>
  return kind === 'app' ? <AppIcon app={target} size={MARK_SIZE} fallback={plate} className="wr-mark-icon" /> : plate
}

interface Candidate {
  readonly kind: EntryKind
  readonly target: string
  readonly label: string
  readonly note: string
}

export default function EntryBoard({ entries, mode, palette, onChange }: {
  entries: readonly PresetEntry[]
  mode: PresetMode
  palette: ActivityPalette
  onChange: (next: readonly PresetEntry[]) => void
}) {
  const [openKey, setOpenKey] = useState<string | null>(null)
  const [picking, setPicking] = useState(false)
  const [query, setQuery] = useState('')
  const [usage, setUsage] = useState<readonly AppUsage[]>([])
  const [tagApps, setTagApps] = useState<ReadonlyMap<number, readonly string[]>>(new Map())

  // 打开挑选面板时才去拿最近用过的应用和应用分类；拿不到的那样就不列
  useEffect(() => {
    if (!picking) return
    let alive = true
    fetchAppUsage(USAGE_DAYS).then((list) => { if (alive) setUsage(list) }).catch(() => { /* 只列分类 */ })
    fetchAppTags().then((links) => { if (alive) setTagApps(appsByTag(links)) }).catch(() => { /* 不列分类 */ })
    return () => { alive = false }
  }, [picking])

  const taken = useMemo(() => new Set(entries.map(keyOf)), [entries])
  const tagName = (id: string) => palette.tags.find((t) => String(t.id) === id)?.fullPath ?? `标签 ${id}（已经没有了）`
  const label = (e: PresetEntry) => (e.kind === 'tag' ? tagName(e.target) : entryName(e))

  const toggle = (kind: EntryKind, target: string, platform: EntryPlatform | null = null) => {
    const key = entryKey(kind, target, platform)
    onChange(taken.has(key)
      ? entries.filter((e) => keyOf(e) !== key)
      : [...entries, { kind, target, platform, label: null, limits: NO_LIMITS, hard: false }])
  }
  const setLimits = (e: PresetEntry, limits: EntryLimits) =>
    onChange(entries.map((x) => (keyOf(x) === keyOf(e) ? { ...x, limits } : x)))
  const setHard = (e: PresetEntry, hard: boolean) =>
    onChange(entries.map((x) => (keyOf(x) === keyOf(e) ? { ...x, hard } : x)))

  const q = query.trim().toLowerCase()
  const candidates: Candidate[] = [
    ...palette.tags
      .filter((t) => (tagApps.get(t.id)?.length ?? 0) > 0)
      .map((t) => ({ kind: 'tag' as const, target: String(t.id), label: t.fullPath, note: appsText(tagApps.get(t.id) ?? []) })),
    ...usage.slice(0, APPS_SHOWN).map((u) => ({ kind: 'app' as const, target: u.app, label: u.app, note: `近 ${USAGE_DAYS} 天 ${usageText(u.seconds)}` })),
  ].filter((c) => !q || c.label.toLowerCase().includes(q))
  // 搜的东西列表里没有：让主人把它当应用或网站加进来
  const typed = query.trim()
  const typedKind: EntryKind = looksLikeSite(typed) ? 'site' : 'app'
  const canAddTyped = typed !== '' && !candidates.some((c) => c.label.toLowerCase() === q) && !taken.has(entryKey(typedKind, typed))

  const opened = entries.find((e) => keyOf(e) === openKey) ?? null

  return (
    <div>
      <div className="wr-tiles">
        {entries.map((e) => {
          const key = keyOf(e)
          return (
            <div key={key} className="wr-tile" data-open={openKey === key ? '1' : undefined}>
              <button type="button" className="wr-tile-main" onClick={() => setOpenKey(openKey === key ? null : key)} aria-expanded={openKey === key}>
                <Mark kind={e.kind} target={e.target} platform={e.platform} />
                <span className="wr-tile-body">
                  <span className="wr-tile-name">{label(e)}</span>
                  <span className="wr-tile-limit" data-set={hasLimits(e.limits) ? '1' : undefined}>{limitsText(e.limits, mode)}{e.hard ? ' · 不许开小道' : ''}</span>
                </span>
              </button>
              <button type="button" className="pl-chip-btn" aria-label={`去掉 ${label(e)}`} onClick={() => toggle(e.kind, e.target, e.platform)}><X size={11} /></button>
            </div>
          )
        })}
        <button type="button" className="wr-tile wr-tile-add" aria-pressed={picking} onClick={() => setPicking((v) => !v)}>
          <Plus size={13} /> {entries.length === 0 ? '挑要管的应用、网站、分类' : '再挑几个'}
        </button>
      </div>

      {opened && (
        <div className="wr-under">
          <div className="wr-under-title">{label(opened)} 的限制<span className="pl-hint">　都不填 = {mode === 'block' ? '禁止使用' : '不限制'}</span></div>
          <LimitsForm
            key={keyOf(opened)}
            limits={opened.limits}
            app={opened.kind === 'app' && opened.platform !== 'android' ? opened.target : undefined}
            onChange={(limits) => setLimits(opened, limits)}
          />
          {mode === 'block' && (
            <div className="wr-row" style={{ marginTop: 10 }}>
              <button type="button" className="ti-key" data-active={opened.hard ? '1' : undefined} aria-pressed={opened.hard} style={{ height: 28, padding: '0 12px', fontSize: 12.5 }} onClick={() => setHard(opened, !opened.hard)}>
                {opened.hard ? '不许开小道' : '可以商量'}
              </button>
              <span className="pl-hint">
                {opened.hard
                  ? '锁着的时候，跟 Fairy 说什么理由它都不能放'
                  : '锁着的时候你跟 Fairy 说了理由，它可以临时放行；放行期间判断模型每分钟照理由看一次，跑偏了它会来问'}
              </span>
            </div>
          )}
        </div>
      )}

      {picking && (
        <div className="wr-under">
          <input
            className="pl-input"
            autoFocus
            value={query}
            placeholder="搜分类和应用；没出现过的应用或网站，写出来再点下面那一行"
            aria-label="搜分类和应用"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); setPicking(false) } }}
          />
          {tagApps.size === 0 && (
            <div className="pl-hint" style={{ padding: '6px 2px' }}>还没有给应用分过类。在「应用」页给应用挂上活动标签，这里就能按类一起管。</div>
          )}
          <div className="wr-picks">
            {canAddTyped && (
              <button type="button" className="wr-pick" onClick={() => { toggle(typedKind, typed); setQuery('') }}>
                <span className="wr-check" />
                <span className="wr-mark" data-kind={typedKind}>{KIND_MARK[typedKind]}</span>
                <span className="wr-pick-name">把「{typed}」当{typedKind === 'site' ? '网站' : '应用'}加进来</span>
              </button>
            )}
            {candidates.map((c) => {
              const on = taken.has(entryKey(c.kind, c.target))
              return (
                <button key={entryKey(c.kind, c.target)} type="button" className="wr-pick" aria-pressed={on} onClick={() => toggle(c.kind, c.target)}>
                  <span className="wr-check" data-on={on ? '1' : undefined}>{on && <Check size={11} strokeWidth={3} />}</span>
                  <Mark kind={c.kind} target={c.target} />
                  <span className="wr-pick-name">{c.label}</span>
                  <span className="wr-pick-note">{c.note}</span>
                </button>
              )
            })}
            {candidates.length === 0 && !canAddTyped && <div className="pl-hint" style={{ padding: 8 }}>没有找到</div>}
          </div>
        </div>
      )}
    </div>
  )
}
