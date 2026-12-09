// ══════════════════════════════════════════════
// 监督规则 · 改一条规则的底部弹层：卡片上的「设置」（或点卡片）打开，里面就是 RulePanel。
//   对应 desktop components/protocol/rules/RuleDialog.tsx（桌面端是居中的弹窗）。
//   改动随手存，所以只有「完成」，没有「保存」。关掉时正在输入的框没交的字照常存下
//   （rule-ui 的 CommitInput 被拿走时自己交出去，对应桌面端关之前先让输入框失焦）。
//   差异：底部弹层（rule-ui RuleSheetFrame），系统返回键 = 完成；没有 Esc。
// ══════════════════════════════════════════════

import { Keyboard } from 'react-native'
import type { ActivityPalette } from '../../../types'
import type { WatchRule } from '../../../lib/protocol/watch-rules-api'
import RulePanel from './RulePanel'
import { RuleSheetFrame } from './rule-ui'
import type { WatchLibrary } from './use-watch-library'

export default function RuleSheet({ rule, lib, palette, autoFocusName, onClose }: {
  rule: WatchRule
  lib: WatchLibrary
  palette: ActivityPalette
  autoFocusName: boolean
  onClose: () => void
}) {
  const close = () => {
    Keyboard.dismiss()
    onClose()
  }
  return (
    <RuleSheetFrame title="监督规则" subtitle="规则是全局的，几份协议能用同一条" height="90%" onClose={close}>
      <RulePanel key={rule.id} rule={rule} lib={lib} palette={palette} autoFocusName={autoFocusName} onClosed={close} />
    </RuleSheetFrame>
  )
}
