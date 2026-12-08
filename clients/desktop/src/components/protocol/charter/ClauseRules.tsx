// 章程 · 监督规则在制定里的两处（规则是全局的，没有单独的页面，入口就在这里）：
//   RuleShelf：制定里的「三、电子设备怎么管」，一直都在。全部规则是一张张卡片：
//             右上角的开关 = 这份协议用不用它（改的是条文：接到一条设备条文上，没有就加一条，见 clausesWithRule）；
//             打开时它正好在时段里，先弹一下说清楚马上会拦什么；「设置」在弹窗里改规则本身；
//             「新规则」点一下直接出一张并打开弹窗，名字框选中着，不用先起名字。
//   ClauseRuleChips：电子设备监督的条文下面一排小键，每条规则一个，按下去 = 这一条调用它。
//             条文能改的时候（还没立，或者在磨合期里）才能按；规则本身随时能改。

import { useEffect, useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import type { ActivityPalette } from '../../../types'
import type { CharterClause } from '../../../lib/protocol-charter-api'
import { rangeText, type WatchRule } from '../../../lib/watch-rules-api'
import { ruleNow, ruleNowText } from '../../../lib/watch-rule-time'
import ConfirmDialog from '../../ConfirmDialog'
import RuleCard from '../rules/RuleCard'
import RuleDialog from '../rules/RuleDialog'
import type { WatchLibrary } from '../rules/use-watch-library'
import '../rules/rules.css'

const NEW_RULE_NAME = '新规则'

export function ClauseRuleChips({ clause, lib, editable, onChange }: {
  clause: CharterClause
  lib: WatchLibrary
  editable: boolean
  onChange: (ruleIds: readonly string[]) => void
}) {
  const missing = clause.ruleIds.filter((id) => !lib.rules.some((r) => r.id === id)).length
  const shown = editable ? lib.rules : lib.rules.filter((r) => clause.ruleIds.includes(r.id))
  const toggle = (id: string) =>
    onChange(clause.ruleIds.includes(id) ? clause.ruleIds.filter((x) => x !== id) : [...clause.ruleIds, id])

  return (
    <div className="pc-rules">
      <span className="pl-hint">{clause.ruleIds.length === 0 ? '选用哪条规则（不选不会管）' : '用'}</span>
      {shown.map((r) => (
        <button
          key={r.id}
          type="button"
          className="pc-rule-chip"
          aria-pressed={clause.ruleIds.includes(r.id)}
          disabled={!editable}
          onClick={() => toggle(r.id)}
        >
          {r.name}<span className="pc-rule-chip-time">{rangeText(r)}</span>
        </button>
      ))}
      {shown.length === 0 && (
        <span className="pl-hint">{lib.rules.length === 0 ? '还没有监督规则，在下面「三」里新建' : '没选用规则'}</span>
      )}
      {missing > 0 && <span className="pl-warn">有 {missing} 条调用的规则已经不在了</span>}
    </div>
  )
}

/** 这份协议在不在用这条规则：有一条电子设备监督的条文调用了它 */
export function protocolUses(clauses: readonly CharterClause[], ruleId: string): boolean {
  return clauses.some((c) => c.tool === 'device' && c.ruleIds.includes(ruleId))
}

/** 打开 / 关上「这份协议用它」之后的条文：
 *  打开 = 接到第一条还没选规则的设备条文上，没有就接到第一条设备条文上，一条设备条文都没有就加一条；
 *  关上 = 从所有条文里拿掉 */
export function clausesWithRule(clauses: readonly CharterClause[], rule: WatchRule, on: boolean): readonly CharterClause[] {
  if (!on) return clauses.map((c) => (c.ruleIds.includes(rule.id) ? { ...c, ruleIds: c.ruleIds.filter((x) => x !== rule.id) } : c))
  const device = clauses.find((c) => c.tool === 'device' && c.ruleIds.length === 0) ?? clauses.find((c) => c.tool === 'device')
  if (device) return clauses.map((c) => (c.id === device.id ? { ...c, ruleIds: [...c.ruleIds, rule.id] } : c))
  return [...clauses, { id: crypto.randomUUID(), text: `按时执行「${rule.name}」`, tool: 'device', ruleIds: [rule.id] }]
}

/** 打开时这条规则正在它的时段里：先说清楚马上会发生什么 */
function startNowDetails(rule: WatchRule, lib: WatchLibrary, now: Date): string[] {
  const s = ruleNow(rule, now)
  if (!s.active) return []
  const listOf = (id: string | null) => lib.presets.find((p) => p.id === id)?.entries ?? []
  const names = (id: string | null) => listOf(id).map((e) => e.target)
  const lines = [`现在就在它的时段里，打开后 20 秒内开始管，${ruleNowText(rule, now).replace('正在管，', '')}。`]
  if (rule.strength === 'lock' && rule.allowPresetId) {
    const allowed = names(rule.allowPresetId)
    lines.push(`锁屏：这段时间只能用 Solevup${allowed.length > 0 ? ` 和 ${allowed.join('、')}` : ''}，别的窗口一打开就会被最小化。`)
  } else if (rule.strength === 'light') {
    lines.push('轻度：不拦，名单里的东西打开时会提醒。')
  } else {
    lines.push(`名单里的 ${listOf(rule.presetId).length} 项一打开就会被最小化。`)
  }
  return lines
}

const TICK_MS = 30_000

export function RuleShelf({ lib, palette, clauses, editable, onClauses }: {
  lib: WatchLibrary
  palette: ActivityPalette
  /** 这份协议的条文：开关就是改它 */
  clauses: readonly CharterClause[]
  editable: boolean
  onClauses: (next: readonly CharterClause[]) => void
}) {
  const [openId, setOpenId] = useState<string | null>(null)
  /** 刚新建的那条：打开时名字框直接选中 */
  const [freshId, setFreshId] = useState<string | null>(null)
  /** 等主人确认「现在就开始管」的那条 */
  const [confirming, setConfirming] = useState<WatchRule | null>(null)
  const [now, setNow] = useState(() => new Date())
  const creating = useRef(false)
  const openRule = lib.rules.find((r) => r.id === openId) ?? null

  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), TICK_MS)
    return () => window.clearInterval(t)
  }, [])

  const createRule = async () => {
    if (creating.current) return
    creating.current = true
    try {
      const made = await lib.addRule(NEW_RULE_NAME)
      if (!made) return
      setFreshId(made.id)
      setOpenId(made.id)
    } finally {
      creating.current = false
    }
  }

  const applyUse = (rule: WatchRule, on: boolean) => {
    onClauses(clausesWithRule(clauses, rule, on))
    // 规则自己的总开关界面上不再露出来；用它就顺手打开
    if (on && !rule.enabled) lib.patchRule(rule.id, { enabled: true })
  }

  const toggleUse = (rule: WatchRule) => {
    const on = !protocolUses(clauses, rule.id)
    if (on && startNowDetails(rule, lib, new Date()).length > 0) {
      setConfirming(rule)
      return
    }
    applyUse(rule, on)
  }

  const confirmDetails = confirming ? startNowDetails(confirming, lib, now) : []

  return (
    <section className="pd-shelf">
      <div className="pd-shelf-head">
        <h3 className="pd-shelf-title">三、电子设备怎么管</h3>
        <span className="pl-hint">打开一张卡片右上角的开关，这份协议就用它：到了它的时段，电脑按它的名单拦。规则是全局的，别的协议也能用同一条</span>
      </div>
      {!editable && <div className="pl-hint" style={{ marginBottom: 10 }}>磨合期过了，用哪几条规则不能直接改，要改跟 Fairy 说理由</div>}
      <div className="wr-cards">
        {lib.rules.map((r) => (
          <RuleCard
            key={r.id}
            rule={r}
            presets={lib.presets}
            used={protocolUses(clauses, r.id)}
            canUse={editable}
            now={now}
            onUse={() => toggleUse(r)}
            onSettings={() => setOpenId(r.id)}
          />
        ))}
        <button type="button" className="wr-card wr-card-new" onClick={() => void createRule()}>
          <Plus size={16} /> 新规则
        </button>
      </div>
      {lib.error && <div className="pl-warn" style={{ marginTop: 8 }}>{lib.error}</div>}
      {openRule && (
        <RuleDialog
          rule={openRule}
          lib={lib}
          palette={palette}
          autoFocusName={openRule.id === freshId}
          onClose={() => { setOpenId(null); setFreshId(null) }}
        />
      )}
      <ConfirmDialog
        open={confirming !== null}
        title="现在就会开始管"
        question={`这份协议用「${confirming?.name ?? ''}」？`}
        details={confirmDetails}
        confirmLabel="用，现在就开始"
        cancelLabel="先不用"
        onConfirm={() => { if (confirming) applyUse(confirming, true); setConfirming(null) }}
        onCancel={() => setConfirming(null)}
      />
    </section>
  )
}
