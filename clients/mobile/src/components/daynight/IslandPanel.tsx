// ══════════════════════════════════════════════
// 计划弹窗 · 浮岛与日程：这一天各条的落点、里面的事勾没勾，新建 / 修改 / 删除规则
//   最上面一条是这一天的方案（A → B → C，见 lib/islands/day-plan.ts）：走到哪一版、每一版为什么换；可以退回 A
//   对应 desktop components/daynight/IslandPanel.tsx（结构和文案一致，样子按手机端浅色主题画）
//   和桌面端的差异：
//   · 桌面端「退回 A」「恢复自动」两颗键停上去有说明；手机端没有悬停，「退回 A」点了先弹确认框，说明写在框里；
//     「恢复自动」不确认（不丢东西）
//   · 方案只存在电脑上，两颗键经局域网写回（day-plan-api.ts saveDayPlan），连不上时在面板顶上报错
// ══════════════════════════════════════════════

import { useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import type { ActivityPalette } from '../../types'
import { createIsland, deleteIsland, setIslandCheck, updateIsland } from '../../lib/islands/island-api'
import { WHOLE_ITEM_ID, describeFallback, describeLock, describePlacementTime, describeRule, islandColor, minuteToHHmm, toDateKey } from '../../lib/islands/island-model'
import type { Island, IslandKind, IslandRule, PlacementStatus } from '../../lib/islands/island-model'
import { EMPTY_DAY_PLAN, currentVersion, describeSlip, planLabel, revertToA } from '../../lib/islands/day-plan'
import type { DayPlan, PlannedPlacement, SlipStat } from '../../lib/islands/day-plan'
import { saveDayPlan } from '../../lib/islands/day-plan-api'
import { alpha, fonts, theme } from '../../theme'
import ConfirmDialog from '../ConfirmDialog'
import IslandEditor from './IslandEditor'
import { Key, planStyles, planTone } from './plan-ui'

interface Props {
  readonly selectedDate: Date
  readonly palette: ActivityPalette
  readonly islands: readonly Island[]
  readonly placements: readonly PlannedPlacement[]
  /** 这一天的方案 */
  readonly plan: DayPlan
  /** 各条近几天被挪 / 放下了几天 */
  readonly slips: ReadonlyMap<string, SlipStat>
  readonly loadError: string | null
  /** 规则或勾选变了：让上层重新取 */
  readonly onChanged: () => void
}

type Editing = { readonly mode: 'new'; readonly kind: IslandKind } | { readonly mode: 'edit'; readonly island: Island }

const STATUS_TEXT: Record<PlacementStatus, string> = {
  done: '做完了',
  active: '现在',
  upcoming: '还没到',
  missed: '没做',
}

function statusColor(status: PlacementStatus): string {
  if (status === 'done') return planTone.ok
  if (status === 'active') return theme.accent
  if (status === 'missed') return theme.inkFaint
  return theme.inkSoft
}

/** 落点下面那行小字：位置是怎么来的 */
function basisNote(p: PlannedPlacement, label: string): string | null {
  if (p.dropped) return `${label} 方案里今天放下了`
  if (p.movedFrom != null || p.shrunkFrom != null) {
    const parts = [
      p.movedFrom != null ? `原定 ${minuteToHHmm(p.movedFrom)}` : '',
      p.shrunkFrom != null ? `原来 ${p.shrunkFrom} 分钟` : '',
    ].filter(Boolean)
    return `${parts.join('，')}；${label} 方案改到这里`
  }
  if (p.basis === 'estimated') return `按近 ${p.sampleDays} 天估的，记下那件事后会挪到准确位置`
  if (p.basis === 'none' && p.island.rule.kind === 'after') return '今天还没记那件事，近几天也没有，暂时估不出'
  if (p.late) return '那件事拖晚了，已经卡在最晚开始时刻'
  return null
}

const AUTHOR_TEXT = { auto: '自动', fairy: 'Fairy', user: '自己' } as const

/** 这一天的方案：A › B › C，每一版一行原因；可以退回 A（今天不再自动换）、或恢复自动 */
function PlanStrip({ plan, busy, onSet, onRevert }: { readonly plan: DayPlan; readonly busy: boolean; readonly onSet: (next: DayPlan) => void; readonly onRevert: () => void }) {
  const current = currentVersion(plan)
  if (!current && !plan.autoOff) return null
  const trail = ['A', ...plan.versions.map((v) => planLabel(v.seq))]
  return (
    <View style={styles.plan}>
      <View style={styles.planHead}>
        <Text style={styles.planTitle}>这一天的方案</Text>
        <Text style={styles.planTrail} numberOfLines={1}>
          {trail.map((label, i) => {
            const last = i === trail.length - 1
            return (
              <Text key={label} style={last ? styles.planStepNow : styles.planStepPast}>
                {i > 0 ? ' › ' : ''}{label}
              </Text>
            )
          })}
        </Text>
        {current ? (
          <Key label="退回 A" onPress={onRevert} disabled={busy} style={styles.planKey} />
        ) : (
          <Key label="恢复自动" onPress={() => onSet(EMPTY_DAY_PLAN)} disabled={busy} style={styles.planKey} />
        )}
      </View>
      {plan.versions.map((v) => (
        <Text key={v.seq} style={[styles.planLine, v === current ? styles.planLineNow : styles.planLinePast]}>
          <Text style={styles.planLineHead}>{planLabel(v.seq)} · {minuteToHHmm(v.atMinute)} {AUTHOR_TEXT[v.by]}  </Text>
          {v.reason || '没写原因'}
        </Text>
      ))}
      {!current && <Text style={[styles.planLine, styles.planLinePast]}>今天不自动换方案，没做上的就停在原处</Text>}
    </View>
  )
}

export default function IslandPanel({ selectedDate, palette, islands, placements, plan, slips, loadError, onChanged }: Props) {
  const [editing, setEditing] = useState<Editing | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingDelete, setPendingDelete] = useState<Island | null>(null)
  const [confirmRevert, setConfirmRevert] = useState(false)

  const disabled = islands.filter((island) => !island.rule.enabled)

  const run = async (work: () => Promise<void>, failText: string) => {
    setBusy(true)
    setError(null)
    try {
      await work()
      onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : failText)
    } finally {
      setBusy(false)
    }
  }

  const save = (rule: IslandRule) => run(async () => {
    if (editing?.mode === 'edit') await updateIsland(editing.island.id, rule)
    else await createIsland(rule)
    setEditing(null)
  }, '保存失败')

  const confirmDelete = () => {
    const island = pendingDelete
    setPendingDelete(null)
    if (island) void run(() => deleteIsland(island.id), '删除失败')
  }

  const setPlan = (next: DayPlan) => run(async () => { await saveDayPlan(selectedDate, next) }, '改方案失败')
  const planName = planLabel(plan.versions.length)

  const revert = () => {
    setConfirmRevert(false)
    const d = new Date()
    void setPlan(revertToA(plan, placements, d.getHours() * 60 + d.getMinutes()))
  }

  const toggle = (p: PlannedPlacement, itemId: string) => run(
    () => setIslandCheck(selectedDate, p.island.id, itemId, !p.doneItemIds.includes(itemId)),
    '勾选失败',
  )

  return (
    <View style={styles.root}>
      <View style={styles.header}>
        <Text style={styles.title}>主线浮岛日程</Text>
        <Text style={styles.date}>{toDateKey(selectedDate)}</Text>
      </View>

      {editing ? (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} keyboardShouldPersistTaps="handled">
          <IslandEditor
            key={editing.mode === 'edit' ? editing.island.id : `new-${editing.kind}`}
            palette={palette}
            initial={editing.mode === 'edit' ? editing.island.rule : undefined}
            initialKind={editing.mode === 'edit' ? editing.island.rule.kind : editing.kind}
            busy={busy}
            onSave={(rule) => { void save(rule) }}
            onCancel={() => setEditing(null)}
          />
          {error && <Text style={planStyles.error}>{error}</Text>}
        </ScrollView>
      ) : (
        <>
          <View style={styles.newRow}>
            <Key label="＋ 浮岛" onPress={() => setEditing({ mode: 'new', kind: 'after' })} style={styles.flex} />
            <Key label="＋ 日程" onPress={() => setEditing({ mode: 'new', kind: 'fixed' })} style={styles.flex} />
          </View>
          {(error ?? loadError) && <Text style={[planStyles.error, styles.errorGap]}>{error ?? loadError}</Text>}

          <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
            <PlanStrip plan={plan} busy={busy} onSet={(next) => { void setPlan(next) }} onRevert={() => setConfirmRevert(true)} />
            {placements.length === 0 && disabled.length === 0 && (
              <Text style={planStyles.empty}>
                还没有规则。浮岛跟在某件事后面，比如「睡醒后」「吃完饭两小时后」；日程钉在钟点上，比如「23:30 早睡」。
              </Text>
            )}
            {placements.map((p) => (
              <PlacementCard
                key={p.island.id}
                placement={p}
                planName={planName}
                slipText={describeSlip(slips.get(p.island.id))}
                palette={palette}
                busy={busy}
                onToggle={(itemId) => { void toggle(p, itemId) }}
                onEdit={() => setEditing({ mode: 'edit', island: p.island })}
                onDelete={() => setPendingDelete(p.island)}
              />
            ))}
            {disabled.length > 0 && (
              <View style={styles.disabledGroup}>
                <View style={planStyles.groupHeader}>
                  <Text style={planStyles.groupTitle}>已停用</Text>
                  <Text style={planStyles.groupCount}>{disabled.length}</Text>
                </View>
                {disabled.map((island) => (
                  <Pressable
                    key={island.id}
                    onPress={() => setEditing({ mode: 'edit', island })}
                    style={({ pressed }) => [styles.disabledRow, pressed && styles.pressed]}
                  >
                    <Text style={styles.disabledName} numberOfLines={1}>{island.rule.name}</Text>
                    <Text style={styles.linkText}>修改</Text>
                  </Pressable>
                ))}
              </View>
            )}
          </ScrollView>
        </>
      )}

      <ConfirmDialog
        open={pendingDelete != null}
        title="删除这条规则"
        body={pendingDelete ? `删掉「${pendingDelete.rule.name}」？以后的昼夜表上不再出现。` : undefined}
        confirmText="删除"
        danger
        onCancel={() => setPendingDelete(null)}
        onConfirm={confirmDelete}
      />
      {/* 桌面端这段说明是「退回 A」键的悬停提示 */}
      <ConfirmDialog
        open={confirmRevert}
        title="退回 A 方案"
        body="清掉今天换过的各版，照规则原样排；今天不再自动换。带锁的那几条留在挪过的位置"
        confirmText="退回 A"
        onCancel={() => setConfirmRevert(false)}
        onConfirm={revert}
      />
    </View>
  )
}

interface CardProps {
  readonly placement: PlannedPlacement
  /** 现在这一版叫什么（A / B / C） */
  readonly planName: string
  /** 近几天被挪 / 放下的情况（没出过状况是空串） */
  readonly slipText: string
  readonly palette: ActivityPalette
  readonly busy: boolean
  readonly onToggle: (itemId: string) => void
  readonly onEdit: () => void
  readonly onDelete: () => void
}

function PlacementCard({ placement: p, planName, slipText, palette, busy, onToggle, onEdit, onDelete }: CardProps) {
  const { rule } = p.island
  const color = islandColor(rule, palette, planTone.plan)
  const note = basisNote(p, planName)
  const fallbackText = describeFallback(rule.fallback)
  const faded = p.status === 'done' || p.status === 'missed'
  const rows = rule.items.length > 0 ? rule.items : [{ id: WHOLE_ITEM_ID, title: '做完了' }]

  return (
    <View style={[planStyles.card, styles.card, faded && styles.faded]}>
      <View style={styles.cardHead}>
        <View
          style={[
            styles.swatch,
            rule.kind === 'fixed' ? styles.swatchFixed : styles.swatchFloat,
            {
              borderColor: color,
              borderStyle: p.basis === 'estimated' ? 'dashed' : 'solid',
              backgroundColor: p.status === 'active' ? color : alpha(color, 0.12),
            },
          ]}
        />
        <Text style={styles.cardName} numberOfLines={1}>{rule.name}</Text>
        <Text style={[styles.statusText, { color: statusColor(p.status) }]}>{p.dropped ? '今天放下' : STATUS_TEXT[p.status]}</Text>
      </View>

      <View style={styles.timeRow}>
        <Text style={styles.time}>{describePlacementTime(p)}</Text>
        <Text style={styles.kindText}>{rule.kind === 'fixed' ? '日程' : '浮岛'}</Text>
        <View style={styles.cardTools}>
          <Pressable disabled={busy} onPress={onEdit} hitSlop={6} accessibilityLabel="修改规则">
            <Text style={styles.linkText}>修改</Text>
          </Pressable>
          <Pressable disabled={busy} onPress={onDelete} hitSlop={6} accessibilityLabel="删除规则">
            <Text style={[styles.linkText, { color: theme.danger }]}>删除</Text>
          </Pressable>
        </View>
      </View>

      <Text style={styles.ruleText}>{describeRule(rule, palette)}</Text>
      {/* 锁名单在桌面端编辑，这里只显示（desktop IslandPanel 同一行） */}
      {rule.lock && <Text style={styles.ruleText}>{describeLock(rule.lock)}</Text>}
      {fallbackText !== '' && <Text style={styles.ruleText}>{fallbackText}</Text>}
      {note && <Text style={styles.noteText}>{note}</Text>}
      {slipText !== '' && <Text style={styles.noteText}>{slipText}</Text>}

      <View style={styles.itemList}>
        {rows.map((item) => {
          const checked = p.doneItemIds.includes(item.id)
          return (
            <Pressable
              key={item.id}
              disabled={busy}
              onPress={() => onToggle(item.id)}
              style={({ pressed }) => [styles.itemRow, pressed && styles.pressed]}
            >
              <View style={[styles.checkBox, checked && { backgroundColor: planTone.ok, borderColor: planTone.ok }]}>
                {checked && <Text style={styles.checkMark}>✓</Text>}
              </View>
              <Text style={[styles.itemTitle, checked && styles.itemDone]}>{item.title}</Text>
            </Pressable>
          )
        })}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 12 },
  title: { fontSize: 15, fontWeight: '700', color: theme.ink },
  date: { fontSize: 12, color: theme.inkSoft, fontFamily: fonts.mono },
  newRow: { flexDirection: 'row', gap: 8, marginBottom: 10 },
  errorGap: { marginBottom: 8 },
  scroll: { flex: 1 },
  scrollContent: { paddingBottom: 16 },
  pressed: { backgroundColor: theme.bg },

  card: { marginBottom: 10 },
  faded: { opacity: 0.7 },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  swatch: { width: 12, height: 12, borderWidth: 1.5 },
  swatchFloat: { borderRadius: 4 },
  swatchFixed: { borderRadius: 1 },
  cardName: { flex: 1, fontSize: 14, fontWeight: '700', color: theme.ink },
  statusText: { fontSize: 12, fontWeight: '600' },
  timeRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 6 },
  time: { fontSize: 13, color: theme.ink, fontFamily: fonts.mono },
  kindText: { fontSize: 12, color: theme.inkSoft },
  cardTools: { flex: 1, flexDirection: 'row', justifyContent: 'flex-end', gap: 16 },
  linkText: { fontSize: 12, color: theme.accent, fontWeight: '600' },
  ruleText: { fontSize: 12, lineHeight: 18, color: theme.inkSoft, marginTop: 6 },

  plan: { backgroundColor: theme.bg, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 10, gap: 6 },
  planHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  planTitle: { fontSize: 12, fontWeight: '600', color: theme.inkSoft },
  planTrail: { flex: 1, fontSize: 14, fontWeight: '700', fontFamily: fonts.mono },
  planStepNow: { color: theme.ink },
  planStepPast: { color: alpha(theme.ink, 0.35) },
  planKey: { minHeight: 30, paddingHorizontal: 10, backgroundColor: theme.surface },
  planLine: { fontSize: 12, lineHeight: 18 },
  planLineNow: { color: theme.ink },
  planLinePast: { color: theme.inkFaint },
  planLineHead: { fontSize: 11, fontFamily: fonts.mono, color: theme.inkSoft },
  noteText: { fontSize: 11, lineHeight: 16, color: theme.inkFaint, marginTop: 2 },
  itemList: { marginTop: 8, gap: 2 },
  itemRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 7, paddingHorizontal: 4, borderRadius: 8 },
  checkBox: {
    width: 18, height: 18, borderRadius: 9, borderWidth: 1.5, borderColor: theme.inkFaint,
    alignItems: 'center', justifyContent: 'center',
  },
  checkMark: { fontSize: 11, lineHeight: 13, color: '#FFFFFF', fontWeight: '700' },
  itemTitle: { flex: 1, fontSize: 13, color: theme.ink },
  itemDone: { color: theme.inkSoft, textDecorationLine: 'line-through' },

  disabledGroup: { marginTop: 6 },
  disabledRow: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, backgroundColor: theme.bg, marginBottom: 6,
  },
  disabledName: { flex: 1, fontSize: 13, color: theme.inkSoft },
})
