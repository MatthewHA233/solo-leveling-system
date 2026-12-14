// ══════════════════════════════════════════════
// 协议志 · 进局域网同步：电脑和手机各存一份协议志，写了就互推（跟着全量同步走：db.rs export_sync / import_sync 调这里）
//   同步的表（定义类）：protocols 协议、protocol_charters 章程、protocol_charter_versions 章程各版、
//                       watch_presets 预设、watch_rules 监督规则、protocol_genesis 开局文档
//   线上格式：SyncExport.protocol_journal 一个对象，里面每张表一个数组（ProtocolJournalSync）；
//            名单、章程、循环这些 JSON 列原样当字符串传（和浮岛的 doc 一样）
//   规则两端各有一份（手机端 android/.../solevupdb/ProtocolStore.kt 文件头），改规则要同时改两端：
//     · 按行合并，updated_at 新的赢。协议、预设、规则删除是软删（deleted_at），对端才知道
//     · 时间戳到秒、本地时间：本机每次改动的 updated_at 都比这一行上次的大（同一秒就往后挪一秒，见 bumped）；
//       导入时时间戳相同、对面是删除而本地还在，也采用（删除赢）
//     · 章程按 protocol_id 合并：章程不单独删，跟着协议走；开局文档按 id 合并，没有删除
//     · 章程各版只增不改：每版有一个 uid（跨设备的 id，本机的自增 id 只在本机用），按 uid 去重
//     · 导入不做把关（磨合期过了改条文要 Fairy + 理由、还被协议调用的规则 / 还被规则用的预设不让删、
//       这一局靠着的协议不让删）：导进来的是对面写入时已经过了检查的结果。
//       写入时的把关两端各有一份：电脑 protocol_charter.rs charter_save、watch_rules.rs watch_preset_delete /
//       watch_rule_delete、protocol.rs protocols_delete；手机 ProtocolStore.kt 里同名的函数
//   执行记录：
//     · protocol_sessions（一局）只从电脑单向给手机：只有电脑开局，手机删协议前要知道电脑上这一局靠不靠着它。
//       整份导出只带还没结束的和最近 SESSION_MIRROR_DAYS 天里变过的，增量按 updated_at；电脑导入时不读这一项
//     · 拦截记录、灰色判断、小道不同步：都是电脑执行时留的复盘记录，量大、只增，手机上没有复盘界面
//     · watch_usage 不同步：每台设备自己的前台计时
//     · app_tag_links（应用分类）不同步：应用名是这台电脑的 exe 名，标签 id 是本机的
//   导入时对面新的一行盖掉了本机还没推过去的改动（协议、章程、预设、规则、开局文档），记一条同步冲突
//   （sync_conflicts.rs；手机端 SyncConflicts.kt），笔记的「同步冲突」页里能看、能恢复成本机那一版
// ══════════════════════════════════════════════

use chrono::{Duration, Local};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::protocol::fmt_time;

const MAX_ID_CHARS: usize = 80;
const MAX_JSON_BYTES: usize = 256 * 1024;
/// 整份导出时带最近几天里变过的局
const SESSION_MIRROR_DAYS: i64 = 3;

const STRENGTHS: [&str; 3] = ["soft", "firm", "hard"];
const PRESET_MODES: [&str; 2] = ["block", "allow"];
const RULE_STRENGTHS: [&str; 3] = ["light", "normal", "lock"];
const VIAS: [&str; 2] = ["owner", "fairy"];

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncProtocolRow {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub intent: String,
    /// JSON 数组文本
    pub apps: String,
    pub sites: String,
    pub strength: String,
    pub daily_target_min: i64,
    #[serde(default)]
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncCharterRow {
    pub protocol_id: String,
    /// JSON 对象文本（protocol_charter.rs Charter）
    pub charter: String,
    #[serde(default)]
    pub since: Option<String>,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncCharterVersionRow {
    pub uid: String,
    pub protocol_id: String,
    pub at: String,
    pub via: String,
    #[serde(default)]
    pub reason: String,
    pub charter: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncPresetRow {
    pub id: String,
    pub name: String,
    pub mode: String,
    /// JSON 数组文本（watch_rules.rs PresetEntry）
    pub entries: String,
    #[serde(default)]
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncRuleRow {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub start_min: i64,
    pub end_min: i64,
    /// JSON 对象文本（watch_rules.rs RuleRecur）
    pub recur: String,
    pub strength: String,
    #[serde(default)]
    pub preset_id: Option<String>,
    #[serde(default)]
    pub allow_preset_id: Option<String>,
    #[serde(default)]
    pub sort_order: i64,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub deleted_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncGenesisRow {
    pub id: String,
    pub doc: String,
    pub created_at: String,
    pub updated_at: String,
}

/// 电脑上的一局（只从电脑给手机）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SyncSessionRow {
    pub id: String,
    pub protocol_id: String,
    pub protocol_name: String,
    /// JSON 对象文本（protocol.rs SessionRules）
    pub rules: String,
    pub started_at: String,
    #[serde(default)]
    pub planned_end_at: Option<String>,
    #[serde(default)]
    pub ended_at: Option<String>,
    #[serde(default)]
    pub end_reason: Option<String>,
    #[serde(default)]
    pub stop_requested_at: Option<String>,
    pub updated_at: String,
}

/// SyncExport.protocol_journal：老版本不带这一项，按空处理
#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq)]
pub struct ProtocolJournalSync {
    #[serde(default)]
    pub protocols: Vec<SyncProtocolRow>,
    #[serde(default)]
    pub charters: Vec<SyncCharterRow>,
    #[serde(default)]
    pub charter_versions: Vec<SyncCharterVersionRow>,
    #[serde(default)]
    pub presets: Vec<SyncPresetRow>,
    #[serde(default)]
    pub rules: Vec<SyncRuleRow>,
    #[serde(default)]
    pub genesis: Vec<SyncGenesisRow>,
    #[serde(default)]
    pub sessions: Vec<SyncSessionRow>,
}

/// 本机改一行时的 updated_at：这一行上次改动就在同一秒或更晚时，往后挪一秒（同 islands.rs / db.rs BUMPED_UPDATED_AT）。
/// column 是要比的列（UPSERT 里要带表名），now 是「现在」的占位符
pub(crate) fn bumped(column: &str, now: &str) -> String {
    format!("CASE WHEN {column} >= {now} THEN datetime({column}, '+1 second') ELSE {now} END")
}

/// 导入时这一行要不要盖掉本地的：新的赢；时间相同、对面是删除而本地还在，也采用
fn lww_where(table: &str) -> String {
    format!(
        "WHERE excluded.updated_at > {table}.updated_at
            OR (excluded.updated_at = {table}.updated_at AND excluded.deleted_at IS NOT NULL AND {table}.deleted_at IS NULL)"
    )
}

/// 老库补列（新库也跑一遍，已经有的列 ALTER 会报错，忽略）
pub(crate) fn init_sync_columns(conn: &Connection) -> Result<(), String> {
    // 章程各版的跨设备 id：老的各版补一个随机的
    let _ = conn.execute_batch("ALTER TABLE protocol_charter_versions ADD COLUMN uid TEXT");
    conn.execute_batch(
        "UPDATE protocol_charter_versions SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL OR uid = '';
         CREATE UNIQUE INDEX IF NOT EXISTS idx_protocol_charter_versions_uid ON protocol_charter_versions(uid);",
    )
    .map_err(|e| format!("补章程各版 uid 失败: {e}"))?;
    // 一局的 updated_at：老的按结束 / 开始的时刻补
    let _ = conn.execute_batch("ALTER TABLE protocol_sessions ADD COLUMN updated_at TEXT NOT NULL DEFAULT ''");
    conn.execute_batch(
        "UPDATE protocol_sessions SET updated_at = COALESCE(ended_at, started_at) WHERE updated_at = '';
         CREATE INDEX IF NOT EXISTS idx_protocol_sessions_updated ON protocol_sessions(updated_at);",
    )
    .map_err(|e| format!("补一局的 updated_at 失败: {e}"))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.chars().count() <= MAX_ID_CHARS
}

fn json_kind_ok(text: &str, want_array: bool) -> bool {
    if text.len() > MAX_JSON_BYTES {
        return false;
    }
    match serde_json::from_str::<serde_json::Value>(text) {
        Ok(v) => if want_array { v.is_array() } else { v.is_object() },
        Err(_) => false,
    }
}

fn changed_since(since: Option<&str>, updated_at: &str, deleted_at: Option<&str>) -> bool {
    match since {
        Some(cursor) => updated_at > cursor || deleted_at.is_some_and(|d| d > cursor),
        None => true,
    }
}

/// 全量同步导出：since 之后变过的（含删除标记）；since = None 整份。规则见文件头
pub(crate) fn export_journal(conn: &Connection, since: Option<&str>) -> Result<ProtocolJournalSync, String> {
    let mut out = ProtocolJournalSync::default();

    let mut stmt = conn
        .prepare(
            "SELECT id, name, intent, apps, sites, strength, daily_target_min, sort_order, created_at, updated_at, deleted_at
             FROM protocols",
        )
        .map_err(|e| e.to_string())?;
    out.protocols = stmt
        .query_map([], |r| {
            Ok(SyncProtocolRow {
                id: r.get(0)?,
                name: r.get(1)?,
                intent: r.get(2)?,
                apps: r.get(3)?,
                sites: r.get(4)?,
                strength: r.get(5)?,
                daily_target_min: r.get(6)?,
                sort_order: r.get(7)?,
                created_at: r.get(8)?,
                updated_at: r.get(9)?,
                deleted_at: r.get(10)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|r| changed_since(since, &r.updated_at, r.deleted_at.as_deref()))
        .collect();

    let mut stmt = conn
        .prepare("SELECT protocol_id, charter, since, updated_at FROM protocol_charters")
        .map_err(|e| e.to_string())?;
    out.charters = stmt
        .query_map([], |r| Ok(SyncCharterRow { protocol_id: r.get(0)?, charter: r.get(1)?, since: r.get(2)?, updated_at: r.get(3)? }))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|r| changed_since(since, &r.updated_at, None))
        .collect();

    let mut stmt = conn
        .prepare("SELECT uid, protocol_id, at, via, reason, charter FROM protocol_charter_versions WHERE uid IS NOT NULL ORDER BY id")
        .map_err(|e| e.to_string())?;
    out.charter_versions = stmt
        .query_map([], |r| {
            Ok(SyncCharterVersionRow {
                uid: r.get(0)?,
                protocol_id: r.get(1)?,
                at: r.get(2)?,
                via: r.get(3)?,
                reason: r.get(4)?,
                charter: r.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|r| changed_since(since, &r.at, None))
        .collect();

    let mut stmt = conn
        .prepare("SELECT id, name, mode, entries, sort_order, created_at, updated_at, deleted_at FROM watch_presets")
        .map_err(|e| e.to_string())?;
    out.presets = stmt
        .query_map([], |r| {
            Ok(SyncPresetRow {
                id: r.get(0)?,
                name: r.get(1)?,
                mode: r.get(2)?,
                entries: r.get(3)?,
                sort_order: r.get(4)?,
                created_at: r.get(5)?,
                updated_at: r.get(6)?,
                deleted_at: r.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|r| changed_since(since, &r.updated_at, r.deleted_at.as_deref()))
        .collect();

    let mut stmt = conn
        .prepare(
            "SELECT id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id, sort_order,
                    created_at, updated_at, deleted_at
             FROM watch_rules",
        )
        .map_err(|e| e.to_string())?;
    out.rules = stmt
        .query_map([], |r| {
            Ok(SyncRuleRow {
                id: r.get(0)?,
                name: r.get(1)?,
                enabled: r.get::<_, i64>(2)? != 0,
                start_min: r.get(3)?,
                end_min: r.get(4)?,
                recur: r.get(5)?,
                strength: r.get(6)?,
                preset_id: r.get(7)?,
                allow_preset_id: r.get(8)?,
                sort_order: r.get(9)?,
                created_at: r.get(10)?,
                updated_at: r.get(11)?,
                deleted_at: r.get(12)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|r| changed_since(since, &r.updated_at, r.deleted_at.as_deref()))
        .collect();

    let mut stmt = conn
        .prepare("SELECT id, doc, created_at, updated_at FROM protocol_genesis")
        .map_err(|e| e.to_string())?;
    out.genesis = stmt
        .query_map([], |r| Ok(SyncGenesisRow { id: r.get(0)?, doc: r.get(1)?, created_at: r.get(2)?, updated_at: r.get(3)? }))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter(|r| changed_since(since, &r.updated_at, None))
        .collect();

    out.sessions = export_sessions(conn, since)?;
    Ok(out)
}

/// 电脑上的局（只从电脑给手机）：增量按 updated_at；整份只带还没结束的和最近几天里变过的
fn export_sessions(conn: &Connection, since: Option<&str>) -> Result<Vec<SyncSessionRow>, String> {
    let recent = fmt_time(Local::now().naive_local() - Duration::days(SESSION_MIRROR_DAYS));
    let mut stmt = conn
        .prepare(
            "SELECT id, protocol_id, protocol_name, rules, started_at, planned_end_at, ended_at, end_reason,
                    stop_requested_at, updated_at
             FROM protocol_sessions
             WHERE (?1 IS NOT NULL AND updated_at > ?1) OR (?1 IS NULL AND (ended_at IS NULL OR updated_at >= ?2))
             ORDER BY started_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since, recent], |r| {
            Ok(SyncSessionRow {
                id: r.get(0)?,
                protocol_id: r.get(1)?,
                protocol_name: r.get(2)?,
                rules: r.get(3)?,
                started_at: r.get(4)?,
                planned_end_at: r.get(5)?,
                ended_at: r.get(6)?,
                end_reason: r.get(7)?,
                stop_requested_at: r.get(8)?,
                updated_at: r.get(9)?,
            })
        })
        .map_err(|e| e.to_string())?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// 全量同步导入，返回 (写进去的行数, 跳过数)。规则见文件头；局（sessions）电脑不收
pub(crate) fn import_journal(conn: &Connection, j: ProtocolJournalSync) -> Result<(usize, usize), String> {
    let (mut applied, mut skipped) = (0usize, 0usize);
    let mut count = |n: usize| if n > 0 { applied += 1 } else { skipped += 1 };

    let protocols_sql = format!(
        "INSERT INTO protocols (id, name, intent, apps, sites, strength, daily_target_min, sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
         ON CONFLICT(id) DO UPDATE SET
             name = excluded.name, intent = excluded.intent, apps = excluded.apps, sites = excluded.sites,
             strength = excluded.strength, daily_target_min = excluded.daily_target_min, sort_order = excluded.sort_order,
             created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
         {}",
        lww_where("protocols"),
    );
    for row in j.protocols {
        let ok = valid_id(&row.id)
            && !row.name.trim().is_empty()
            && json_kind_ok(&row.apps, true)
            && json_kind_ok(&row.sites, true)
            && STRENGTHS.contains(&row.strength.as_str());
        if !ok {
            count(0);
            continue;
        }
        let n = conn
            .execute(
                &protocols_sql,
                params![
                    row.id, row.name, row.intent, row.apps, row.sites, row.strength, row.daily_target_min, row.sort_order,
                    row.created_at, row.updated_at, row.deleted_at
                ],
            )
            .map_err(|e| e.to_string())?;
        count(n);
    }

    for row in j.charters {
        if !valid_id(&row.protocol_id) || !json_kind_ok(&row.charter, false) {
            count(0);
            continue;
        }
        let n = conn
            .execute(
                "INSERT INTO protocol_charters (protocol_id, charter, since, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(protocol_id) DO UPDATE SET
                     charter = excluded.charter, since = excluded.since, updated_at = excluded.updated_at
                 WHERE excluded.updated_at > protocol_charters.updated_at",
                params![row.protocol_id, row.charter, row.since, row.updated_at],
            )
            .map_err(|e| e.to_string())?;
        count(n);
    }

    for row in j.charter_versions {
        if !valid_id(&row.uid) || !valid_id(&row.protocol_id) || !VIAS.contains(&row.via.as_str()) || !json_kind_ok(&row.charter, false) {
            count(0);
            continue;
        }
        let n = conn
            .execute(
                "INSERT OR IGNORE INTO protocol_charter_versions (uid, protocol_id, at, via, reason, charter)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![row.uid, row.protocol_id, row.at, row.via, row.reason, row.charter],
            )
            .map_err(|e| e.to_string())?;
        count(n);
    }

    let presets_sql = format!(
        "INSERT INTO watch_presets (id, name, mode, entries, sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
             name = excluded.name, mode = excluded.mode, entries = excluded.entries, sort_order = excluded.sort_order,
             created_at = excluded.created_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
         {}",
        lww_where("watch_presets"),
    );
    for row in j.presets {
        let ok = valid_id(&row.id)
            && !row.name.trim().is_empty()
            && PRESET_MODES.contains(&row.mode.as_str())
            && json_kind_ok(&row.entries, true);
        if !ok {
            count(0);
            continue;
        }
        let n = conn
            .execute(
                &presets_sql,
                params![row.id, row.name, row.mode, row.entries, row.sort_order, row.created_at, row.updated_at, row.deleted_at],
            )
            .map_err(|e| e.to_string())?;
        count(n);
    }

    let rules_sql = format!(
        "INSERT INTO watch_rules (id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id,
                                  sort_order, created_at, updated_at, deleted_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
         ON CONFLICT(id) DO UPDATE SET
             name = excluded.name, enabled = excluded.enabled, start_min = excluded.start_min, end_min = excluded.end_min,
             recur = excluded.recur, strength = excluded.strength, preset_id = excluded.preset_id,
             allow_preset_id = excluded.allow_preset_id, sort_order = excluded.sort_order, created_at = excluded.created_at,
             updated_at = excluded.updated_at, deleted_at = excluded.deleted_at
         {}",
        lww_where("watch_rules"),
    );
    for row in j.rules {
        let minutes_ok = (0..24 * 60).contains(&row.start_min) && (0..24 * 60).contains(&row.end_min);
        let ok = valid_id(&row.id)
            && !row.name.trim().is_empty()
            && minutes_ok
            && RULE_STRENGTHS.contains(&row.strength.as_str())
            && json_kind_ok(&row.recur, false);
        if !ok {
            count(0);
            continue;
        }
        let n = conn
            .execute(
                &rules_sql,
                params![
                    row.id, row.name, row.enabled as i64, row.start_min, row.end_min, row.recur, row.strength, row.preset_id,
                    row.allow_preset_id, row.sort_order, row.created_at, row.updated_at, row.deleted_at
                ],
            )
            .map_err(|e| e.to_string())?;
        count(n);
    }

    for row in j.genesis {
        if !valid_id(&row.id) || !json_kind_ok(&row.doc, false) {
            count(0);
            continue;
        }
        let n = conn
            .execute(
                "INSERT INTO protocol_genesis (id, doc, created_at, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(id) DO UPDATE SET doc = excluded.doc, created_at = excluded.created_at, updated_at = excluded.updated_at
                 WHERE excluded.updated_at > protocol_genesis.updated_at",
                params![row.id, row.doc, row.created_at, row.updated_at],
            )
            .map_err(|e| e.to_string())?;
        count(n);
    }

    // 局只从电脑给手机：对面带来了也不收（老版本、或者以后有别的电脑）
    Ok((applied, skipped))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::Database;

    struct TempDb {
        dir: std::path::PathBuf,
        db: Database,
    }

    impl TempDb {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("solevup-protocol-sync-test-{}", uuid::Uuid::new_v4()));
            let db = Database::new(dir.clone()).expect("临时库打不开");
            TempDb { dir, db }
        }
    }

    impl Drop for TempDb {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().expect("起不了运行时").block_on(f)
    }

    fn protocol(id: &str, name: &str, updated_at: &str, deleted_at: Option<&str>) -> SyncProtocolRow {
        SyncProtocolRow {
            id: id.into(),
            name: name.into(),
            intent: String::new(),
            apps: "[]".into(),
            sites: "[]".into(),
            strength: "soft".into(),
            daily_target_min: 600,
            sort_order: 0,
            created_at: "2026-12-01 09:00:00".into(),
            updated_at: updated_at.into(),
            deleted_at: deleted_at.map(str::to_string),
        }
    }

    fn import(t: &TempDb, j: ProtocolJournalSync) -> (usize, usize) {
        block_on(async {
            let conn = t.db.conn.lock().await;
            import_journal(&conn, j).unwrap()
        })
    }

    fn export(t: &TempDb, since: Option<&str>) -> ProtocolJournalSync {
        block_on(async {
            let conn = t.db.conn.lock().await;
            export_journal(&conn, since).unwrap()
        })
    }

    #[test]
    fn newer_row_wins_older_is_skipped() {
        let t = TempDb::new();
        let j = |rows| ProtocolJournalSync { protocols: rows, ..Default::default() };
        assert_eq!(import(&t, j(vec![protocol("p1", "早睡", "2026-12-02 10:00:00", None)])), (1, 0));
        assert_eq!(import(&t, j(vec![protocol("p1", "旧名字", "2026-12-02 09:00:00", None)])), (0, 1), "旧的不盖新的");
        assert_eq!(import(&t, j(vec![protocol("p1", "早起", "2026-12-02 11:00:00", None)])), (1, 0));
        let list = block_on(t.db.protocols_list()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "早起");
    }

    #[test]
    fn same_second_delete_wins() {
        let t = TempDb::new();
        let j = |rows| ProtocolJournalSync { protocols: rows, ..Default::default() };
        import(&t, j(vec![protocol("p1", "早睡", "2026-12-02 10:00:00", None)]));
        assert_eq!(import(&t, j(vec![protocol("p1", "别的", "2026-12-02 10:00:00", None)])), (0, 1), "时间相同、都没删：不动");
        assert_eq!(
            import(&t, j(vec![protocol("p1", "早睡", "2026-12-02 10:00:00", Some("2026-12-02 10:00:00"))])),
            (1, 0),
            "时间相同、对面是删除：删除赢",
        );
        assert!(block_on(t.db.protocols_list()).unwrap().is_empty());
    }

    #[test]
    fn local_edit_in_the_same_second_moves_forward() {
        let t = TempDb::new();
        block_on(async {
            let p = t.db.protocols_create(crate::protocol::CreateProtocolRequest { name: "早睡".into() }).await.unwrap();
            // 对面同步来一个比现在还晚的版本，本机再改：updated_at 要压过它
            {
                let conn = t.db.conn.lock().await;
                conn.execute("UPDATE protocols SET updated_at = '2099-01-01 00:00:00' WHERE id = ?1", params![p.id]).unwrap();
            }
            let req = crate::protocol::UpdateProtocolRequest {
                name: Some("早起".into()), intent: None, apps: None, sites: None, strength: None, daily_target_min: None,
            };
            let updated = t.db.protocols_update(&p.id, req).await.unwrap();
            assert_eq!(updated.updated_at, "2099-01-01 00:00:01");
            t.db.protocols_delete(&p.id).await.unwrap();
            let conn = t.db.conn.lock().await;
            let (u, d): (String, Option<String>) = conn
                .query_row("SELECT updated_at, deleted_at FROM protocols WHERE id = ?1", params![p.id], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap();
            assert_eq!(u, "2099-01-01 00:00:02", "删除也算一次改动");
            assert!(d.is_some());
        });
    }

    #[test]
    fn charter_versions_dedupe_by_uid_and_charters_merge_by_protocol() {
        let t = TempDb::new();
        let version = SyncCharterVersionRow {
            uid: "v-1".into(),
            protocol_id: "p1".into(),
            at: "2026-12-02 10:00:00".into(),
            via: "owner".into(),
            reason: String::new(),
            charter: "{}".into(),
        };
        let charter = |updated_at: &str, text: &str| SyncCharterRow {
            protocol_id: "p1".into(),
            charter: format!(r#"{{"clauses":[{{"id":"c1","text":"{text}","tool":"none","rule_ids":[]}}]}}"#),
            since: Some("2026-12-02 10:00:00".into()),
            updated_at: updated_at.into(),
        };
        let j = ProtocolJournalSync {
            protocols: vec![protocol("p1", "早睡", "2026-12-02 10:00:00", None)],
            charters: vec![charter("2026-12-02 10:00:00", "十一点前睡")],
            charter_versions: vec![version.clone()],
            ..Default::default()
        };
        assert_eq!(import(&t, j.clone()), (3, 0));
        assert_eq!(import(&t, j), (0, 3), "同一版再来一次不重复");
        let older = ProtocolJournalSync { charters: vec![charter("2026-12-02 09:00:00", "旧的")], ..Default::default() };
        assert_eq!(import(&t, older), (0, 1));
        let view = block_on(t.db.charter_get("p1")).unwrap();
        assert_eq!(view.charter.clauses[0].text, "十一点前睡");
        assert_eq!(block_on(t.db.charter_versions("p1")).unwrap().len(), 1);
    }

    #[test]
    fn bad_rows_are_skipped() {
        let t = TempDb::new();
        let mut bad_json = protocol("p1", "早睡", "2026-12-02 10:00:00", None);
        bad_json.apps = "不是 JSON".into();
        let mut bad_strength = protocol("p2", "早起", "2026-12-02 10:00:00", None);
        bad_strength.strength = "super".into();
        let rule = SyncRuleRow {
            id: "r1".into(),
            name: "夜里".into(),
            enabled: true,
            start_min: 24 * 60,
            end_min: 0,
            recur: "{}".into(),
            strength: "normal".into(),
            preset_id: None,
            allow_preset_id: None,
            sort_order: 0,
            created_at: "2026-12-02 10:00:00".into(),
            updated_at: "2026-12-02 10:00:00".into(),
            deleted_at: None,
        };
        let j = ProtocolJournalSync { protocols: vec![bad_json, bad_strength], rules: vec![rule], ..Default::default() };
        assert_eq!(import(&t, j), (0, 3));
    }

    #[test]
    fn export_follows_cursor_and_sessions_only_go_out() {
        let t = TempDb::new();
        block_on(async {
            let preset = t.db
                .watch_preset_create(crate::watch_rules::CreatePresetRequest { name: "名单".into(), mode: None })
                .await
                .unwrap();
            let p = t.db.protocols_create(crate::protocol::CreateProtocolRequest { name: "早睡".into() }).await.unwrap();
            let conn = t.db.conn.lock().await;
            conn.execute("UPDATE watch_presets SET updated_at = '2026-12-01 09:00:00' WHERE id = ?1", params![preset.id]).unwrap();
            conn.execute(
                "INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at, updated_at)
                 VALUES ('s1', ?1, '早睡', '{}', '2026-12-01 22:00:00', '2026-12-01 22:00:00')",
                params![p.id],
            )
            .unwrap();
        });
        let full = export(&t, None);
        assert_eq!(full.presets.len(), 1);
        assert_eq!(full.protocols.len(), 1);
        assert_eq!(full.sessions.len(), 1, "还没结束的局整份导出时带上");
        let later = export(&t, Some("2026-12-01 12:00:00"));
        assert!(later.presets.is_empty(), "游标之前改的不带");
        assert_eq!(later.protocols.len(), 1);
        assert_eq!(later.sessions.len(), 1);

        // 对面带来的局不收
        let other = TempDb::new();
        let (applied, _) = import(&other, ProtocolJournalSync { sessions: full.sessions.clone(), ..Default::default() });
        assert_eq!(applied, 0);
        assert!(block_on(other.db.protocol_session_current()).unwrap().is_none());

        // 整份导出再导进另一台：两边一样
        import(&other, full);
        assert_eq!(block_on(other.db.watch_presets_list()).unwrap().len(), 1);
        assert_eq!(block_on(other.db.protocols_list()).unwrap().len(), 1);
    }

    #[test]
    fn old_schema_gets_sync_columns() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE protocol_charter_versions (
                 id INTEGER PRIMARY KEY AUTOINCREMENT, protocol_id TEXT NOT NULL, at TEXT NOT NULL,
                 via TEXT NOT NULL DEFAULT 'owner', reason TEXT NOT NULL DEFAULT '', charter TEXT NOT NULL);
             INSERT INTO protocol_charter_versions (protocol_id, at, charter) VALUES ('p1', '2026-12-01 09:00:00', '{}');
             INSERT INTO protocol_charter_versions (protocol_id, at, charter) VALUES ('p1', '2026-12-01 10:00:00', '{}');
             CREATE TABLE protocol_sessions (
                 id TEXT PRIMARY KEY, protocol_id TEXT NOT NULL, protocol_name TEXT NOT NULL, rules TEXT NOT NULL,
                 started_at TEXT NOT NULL, planned_end_at TEXT, ended_at TEXT, end_reason TEXT, stop_requested_at TEXT);
             INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at, ended_at)
                 VALUES ('s1', 'p1', '早睡', '{}', '2026-12-01 22:00:00', '2026-12-01 23:00:00');
             INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at)
                 VALUES ('s2', 'p1', '早睡', '{}', '2026-12-02 22:00:00');",
        )
        .unwrap();
        init_sync_columns(&conn).unwrap();
        init_sync_columns(&conn).expect("跑第二遍也不出错");
        let uids: Vec<String> = conn
            .prepare("SELECT uid FROM protocol_charter_versions ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(uids.len(), 2);
        assert!(uids.iter().all(|u| u.len() == 32));
        assert_ne!(uids[0], uids[1]);
        let updated: Vec<String> = conn
            .prepare("SELECT updated_at FROM protocol_sessions ORDER BY id")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(updated, vec!["2026-12-01 23:00:00".to_string(), "2026-12-02 22:00:00".to_string()]);
    }
}
