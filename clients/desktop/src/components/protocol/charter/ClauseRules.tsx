// 章程 · 监督规则在制定里的两处（规则是全局的，没有单独的页面，入口就在这里）：
//   RuleShelf：制定里的「监督规则」一节，一直都在。全部规则是一张张卡片，点开就地改；
//             「新规则」点一下直接出一张并打开，名字框选中着，不用先起名字。
//   ClauseRuleChips：电子设备监督的条文下面一排小键，每条规则一个，按下去 = 这一条调用它。
//             条文能改的时候（还没立，或者在磨合期里）才能按；规则本身随时能改。

import { useRef, useState } from 'react'
import { Plus } from 'lucide-react'
import type { ActivityPalette } from '../../../types'
import type { CharterClause } from '../../../lib/protocol-charter-api'
import { rangeText } from '../../../lib/watch-rules-api'
import RuleCard from '../rules/RuleCard'
import RulePanel from '../rules/RulePanel'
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
      <span className="pl-hint">调用</span>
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
        <span className="pl-hint">{lib.rules.length === 0 ? '还没有监督规则，在下面「监督规则」里新建' : '还没有调用任何规则'}</span>
      )}
      {missing > 0 && <span className="pl-warn">有 {missing} 条调用的规则已经不在了</span>}
    </div>
  )
}

export function RuleShelf({ lib, palette }: { lib: WatchLibrary; palette: ActivityPalette }) {
  const [openId, setOpenId] = useState<string | null>(null)
  /** 刚新建的那条：打开时名字框直接选中 */
  const [freshId, setFreshId] = useState<string | null>(null)
  const creating = useRef(false)
  const openRule = lib.rules.find((r) => r.id === openId) ?? null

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

  return (
    <section className="pd-shelf">
      <div className="pd-shelf-head">
        <h3 className="pd-shelf-title">监督规则</h3>
        <span className="pl-hint">一条规则管一件事。全局的：别的协议也能调用同一条</span>
      </div>
      <div className="wr-cards">
        {lib.rules.map((r) => (
          <RuleCard
            key={r.id}
            rule={r}
            presets={lib.presets}
            open={openId === r.id}
            onOpen={() => setOpenId(openId === r.id ? null : r.id)}
            onToggle={() => lib.patchRule(r.id, { enabled: !r.enabled })}
          />
        ))}
        <button type="button" className="wr-card wr-card-new" onClick={() => void createRule()}>
          <Plus size={16} /> 新规则
        </button>
      </div>
      {lib.error && <div className="pl-warn" style={{ marginTop: 8 }}>{lib.error}</div>}
      {openRule && (
        <div style={{ marginTop: 10 }}>
          <RulePanel
            key={openRule.id}
            rule={openRule}
            lib={lib}
            palette={palette}
            autoFocusName={openRule.id === freshId}
            onClosed={() => setOpenId(null)}
          />
        </div>
      )}
    </section>
  )
}
