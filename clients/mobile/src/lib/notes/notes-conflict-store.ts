// ══════════════════════════════════════════════
// 手机上的同步冲突记录（记录的格式、三种记录、处理和对齐的规则见 notes-conflicts.ts 文件头，两端逐字一致）
//   存在笔记库的键值里（notes_mirror.db；键 conflicts = 全部记录，conflictsDirty = 手机上新记、处理过、还没推给电脑的 id）。
//   不另建原生表：笔记库的原生层只管存取（NotesMirrorModule.kt），加一张表要改原生、重新打包。
//   · 手机上记的：notes-sync.ts 合并撞上了、推不上去作废了；notes-db.ts editPage 存的时候库里刚变过、撞上了
//   · 网页里「同步冲突」那一页读写这里（notes-server.ts 应答 /api/notes/conflicts），处理也是改记录
//   · notes-sync.ts 每轮把没推的记录 PUT 给电脑、再把电脑那张表整份拉回来合（按 id，updatedAt 新的赢）；
//     电脑记的、手机原生层（SyncConflicts.kt）记的被盖掉的改动，都经电脑那张表到这里
// ══════════════════════════════════════════════

import { mirrorGetKv, mirrorSetKv } from './notes-mirror'
import { emitNotesEvent } from './notes-events'
import { expiredRecord, mergeRecords, type ConflictRecord } from './notes-conflicts'

const KV_LIST = 'conflicts'
const KV_DIRTY = 'conflictsDirty'

let records: ConflictRecord[] = []
let dirty = new Set<string>()
let loading: Promise<void> | null = null
const writeListeners = new Set<() => void>()

const pad = (n: number) => String(n).padStart(2, '0')
function stamp(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function load(): Promise<void> {
  loading ??= (async () => {
    try {
      const [list, ids] = await Promise.all([
        mirrorGetKv<unknown[]>(KV_LIST),
        mirrorGetKv<string[]>(KV_DIRTY),
      ])
      records = mergeRecords([], list ?? [], stamp()).list
      dirty = new Set((ids ?? []).filter((id) => records.some((r) => r.id === id)))
    } catch (e) {
      console.warn('[NotesConflicts] 读不出同步冲突的记录', e)
    }
  })()
  return loading
}

async function persist(): Promise<void> {
  await mirrorSetKv(KV_LIST, records)
  await mirrorSetKv(KV_DIRTY, [...dirty])
}

/** 全部记录，新的在前（处理过超过 CONFLICT_KEEP_DAYS 天的不要了） */
export async function listConflicts(): Promise<ConflictRecord[]> {
  await load()
  const now = stamp()
  if (records.some((r) => expiredRecord(r, now))) {
    records = records.filter((r) => !expiredRecord(r, now))
    dirty = new Set([...dirty].filter((id) => records.some((r) => r.id === id)))
    await persist()
  }
  return records
}

/**
 * 合进一批记录：from = local 是手机上新记、处理的（记下要推给电脑），desktop 是从电脑拉来的。
 * 返回真的变了的条数。
 */
export async function putConflicts(incoming: readonly unknown[], from: 'local' | 'desktop'): Promise<number> {
  await load()
  const { list, changed } = mergeRecords(records, incoming, stamp())
  if (changed.length === 0) return 0
  records = list
  for (const r of changed) {
    if (from === 'local') dirty.add(r.id)
    else dirty.delete(r.id)
  }
  await persist()
  emitNotesEvent('notes:conflicts-changed')
  if (from === 'local') writeListeners.forEach((fn) => fn())
  return changed.length
}

/** 记一条（null 什么都不做）；记不上只留日志，不能因为它耽误同步 */
export async function recordConflict(rec: ConflictRecord | null): Promise<void> {
  if (!rec) return
  try {
    await putConflicts([rec], 'local')
  } catch (e) {
    console.warn('[NotesConflicts] 同步冲突没记上', e)
  }
}

/** 还没推给电脑的记录 */
export async function pendingConflicts(): Promise<ConflictRecord[]> {
  await load()
  return records.filter((r) => dirty.has(r.id))
}

/** 推上去了：推的途中又改过的（updatedAt、处理不一样了）留着下次再推 */
export async function conflictsPushed(sent: readonly ConflictRecord[]): Promise<void> {
  await load()
  let changed = false
  for (const s of sent) {
    const cur = records.find((r) => r.id === s.id)
    if (cur && (cur.updatedAt !== s.updatedAt || cur.resolution !== s.resolution)) continue
    if (dirty.delete(s.id)) changed = true
  }
  if (changed) await mirrorSetKv(KV_DIRTY, [...dirty])
}

/** 手机上新记、处理了一条：notes-sync 听着，马上推 */
export function onConflictsWrote(fn: () => void): () => void {
  writeListeners.add(fn)
  return () => { writeListeners.delete(fn) }
}
