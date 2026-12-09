// ══════════════════════════════════════════════
// 协议志 · 协议的制定：改这份协议的地方（对应桌面端 components/protocol/charter/CharterSection.tsx，文字一致）。
//   最上面「现在」（ProtocolNow）：这份协议在哪一步、今天算不算数、电脑此刻在管什么。
//   下面按顺序四步，每步一个标题和一句说明：
//     一、为什么：来路（每种角色的「＋」挑锚点句）
//     二、约定哪几条：条文，每条三选一定靠什么执行，电脑管的条文下面选用规则
//     三、电子设备怎么管：全部监督规则的卡片（RuleShelf，在 ClauseRules.tsx），开关 = 这份协议用不用它
//     四、什么时候算数：一行循环和期限，点开才展开来改
//   磨合期：写下第一条条文起 3 天，这里随便改；过了以后条文、期限、循环只读，要改跟 Fairy 说理由（来路随时能改）。
//   每次改动后端留一版，最下面「改动记录」能翻（CharterVersions）。
//   差异：读不到章程时给重试（手机经局域网读电脑，可能连不上）；步骤标题和说明上下排（桌面端同一行）；
//     「四」那一行的磨合期说明放在第二行；改动记录拆到 CharterVersions.tsx。
// ══════════════════════════════════════════════

import { useState } from 'react'
import { Pressable, StyleSheet, Text, View } from 'react-native'
import { formatNoteTime } from '../../notes/note-model'
import { recurText, termText } from '../../../lib/protocol/protocol-charter-api'
import type { ActivityPalette } from '../../../types'
import { theme } from '../../../theme'
import { Banner, IconChevron, LoadState, protocolStyles } from '../protocol-ui'
import type { WatchLibrary } from '../rules/use-watch-library'
import CharterVersions from './CharterVersions'
import ClauseList from './ClauseList'
import { RuleShelf } from './ClauseRules'
import ProtocolNow from './ProtocolNow'
import ScheduleEditor from './ScheduleEditor'
import SourceColumns from './SourceColumns'
import type { CharterData } from './use-charter'

/** ruled = 上面一道细线；紧跟在来路后面的那一步不要（来路自己带着下面那道线） */
function StepHead({ title, hint, ruled = true }: { title: string; hint: string; ruled?: boolean }) {
  return (
    <View style={[styles.step, ruled && styles.stepRuled]}>
      <Text style={protocolStyles.stepTitle}>{title}</Text>
      <Text style={[protocolStyles.hint, styles.stepHint]}>{hint}</Text>
    </View>
  )
}

export default function CharterSection({ protocolId, data, lib, palette }: {
  protocolId: string
  data: CharterData
  /** 全局的监督规则和名单：设备条文在这里调用、新建、改 */
  lib: WatchLibrary
  palette: ActivityPalette
}) {
  const { view, error, clearError, save, reload } = data
  const [scheduleOpen, setScheduleOpen] = useState(false)

  if (!view) {
    return <View style={styles.loading}><LoadState error={error} onRetry={() => void reload()} /></View>
  }
  const { charter } = view
  const trialNote = view.since === null
    ? '写下第一条起有 3 天磨合期，随便改'
    : view.open
      ? `磨合期到 ${formatNoteTime(view.trialUntil)}，这之前随便改`
      : '磨合期已过：条文和时间要改，跟 Fairy 说理由'

  return (
    <View>
      {error && (
        <View style={styles.error}>
          <Banner text={error} onClose={clearError} />
        </View>
      )}

      <ProtocolNow view={view} rules={lib.rules} />

      <StepHead title="一、为什么" hint="这份协议为了什么。从笔记里的锚点句挑，可以先空着" />
      <SourceColumns sources={charter.sources} onChange={(sources) => save({ ...charter, sources })} />

      <StepHead ruled={false} title="二、约定哪几条" hint="每条一句短话，后面选谁来管：电脑管 = 到点按监督规则拦；Fairy 管 = 到时候 Fairy 来提醒；靠自己 = 不检查" />
      <View style={styles.clauses}>
        <ClauseList clauses={charter.clauses} lib={lib} editable={view.open} onChange={(clauses) => save({ ...charter, clauses })} />
      </View>

      <View style={styles.shelf}>
        <RuleShelf lib={lib} palette={palette} clauses={charter.clauses} editable={view.open} onClauses={(clauses) => save({ ...charter, clauses })} />
      </View>

      <StepHead title="四、什么时候算数" hint="没设循环 = 每天；不设期限 = 一直算。点下面这一行改" />
      {/* 什么时候做：平时就是一行字，点它才展开来改 */}
      <Pressable
        disabled={!view.open}
        accessibilityState={{ expanded: scheduleOpen, disabled: !view.open }}
        onPress={() => setScheduleOpen((v) => !v)}
        style={({ pressed }) => [styles.foot, (pressed || scheduleOpen) && styles.footActive]}
      >
        <View style={styles.footMain}>
          <Text style={styles.footText}>{recurText(charter.recur)} · {termText(view)}</Text>
          <Text style={[protocolStyles.hint, styles.footNote]}>{trialNote}</Text>
        </View>
        {view.open && <IconChevron open={scheduleOpen} size={15} color={theme.inkFaint} />}
      </Pressable>
      {scheduleOpen && view.open && (
        <View style={styles.schedule}>
          <ScheduleEditor
            view={view}
            editable
            onTerm={(term) => save({ ...charter, term })}
            onRecur={(recur) => save({ ...charter, recur })}
          />
        </View>
      )}

      {view.since !== null && <CharterVersions protocolId={protocolId} />}
    </View>
  )
}

const styles = StyleSheet.create({
  loading: { marginTop: 14 },
  error: { marginTop: 12 },
  step: { marginTop: 30 },
  stepRuled: { paddingTop: 18, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
  stepHint: { marginTop: 4 },
  clauses: { marginTop: 14 },
  /** 「三」由 RuleShelf 自己画标题（它自带 marginTop 8），这里只补上和别的步骤一样的细线和间距 */
  shelf: { marginTop: 30, paddingTop: 10, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.line },
  foot: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    marginTop: 10, marginHorizontal: -10, paddingHorizontal: 10, paddingVertical: 10, borderRadius: 10,
  },
  footActive: { backgroundColor: theme.bg },
  footMain: { flex: 1 },
  footText: { fontSize: 14, lineHeight: 20, color: theme.inkSoft },
  footNote: { marginTop: 2 },
  schedule: { marginTop: 8, padding: 14, borderRadius: 12, backgroundColor: theme.bg },
})
