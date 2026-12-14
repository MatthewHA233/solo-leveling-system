// ══════════════════════════════════════════════
// 同步冲突的记录（主人 2026-12-14：「要有详细的同步冲突管理」）：表 sync_conflicts，笔记里「同步冲突」那一页读它
//   记录的格式和三种记录（merge 笔记合并撞上了 / dropped 手机上没推上去的 / overwrite 按行同步盖掉了本机没推过去的改动）
//   见前端 components/notes/notes-conflicts.ts 文件头（两端逐字一致）。这里只存 JSON 原样，几列拿出来排序、对齐用。
//
//   GET  /api/notes/conflicts                 全部记录，新的在前（处理过超过 KEEP_DAYS 天的顺手删掉）
//   PUT  /api/notes/conflicts                 合进一批记录 [记录…]：按 id，updatedAt 新的赢（一样时处理过的赢）；
//                                             电脑上的笔记界面新记、处理都走它，手机推上来也走它
//   POST /api/notes/conflicts/{id}/reapply    overwrite 的「恢复成我这版」：被盖掉的那一版当成本机的一次新改动写回去
//                                             （updated_at 取现在、且比盖上来的那一版晚），再同步出去；记录标成处理过
//
//   overwrite 怎么认（规则两端各有一份：这里 + 手机端 SyncConflicts.kt，PlanStore.kt / ProtocolStore.kt 文件头有说明，改要两端一起改）：
//     导入对面的一份之前，先把本机「推游标之后改过」的那几行（= 还没推给这台对端的本机改动）照同步线上的格式拍一张；
//     导完再拍一次同样的那几行，变了的就是被对面新的那一行盖掉了，记一条（before = 本机那一版，after = 现在的）。
//     看的表：昼夜表计划层 plan_nodes、planned_blocks、plan_islands、plan_island_checks，
//             协议志 protocols、protocol_charters、watch_presets、watch_rules、protocol_genesis（章程各版只增不改，不看）。
//     「还没推过去」靠推游标（sync_cursors.push_cursor，本机的钟）判断，已知不准的地方：
//       · 没有推游标（第一次同步、重新配对后）：说不准，不记
//       · 本地那一行最后是从对面导进来的、对面的钟比这边快：它的 updated_at 可能比推游标晚，会被当成本机的改动（多记）
//       · 本机的改动已经推过去了、但在对面输给了对面更新的那一版：不算「没推过去」，不记（对面也不记，那边是跳过不是盖掉）
//       · 标签合并（同名标签去重）会顺带改任务挂在哪个项目下，这时也会多记
// ══════════════════════════════════════════════

use std::collections::BTreeMap;

use axum::{
    extract::{Path, State},
    response::Json,
    routing::{get, post},
    Router,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use tauri::Emitter;

use crate::api::{ApiResponse, ApiState};
use crate::db::{Database, SyncPlanNode, SyncPlanNodeDetail, SyncPlannedBlock};

/// 处理过的记录留几天（同前端 CONFLICT_KEEP_DAYS）
const KEEP_DAYS: i64 = 30;
const MAX_ID_CHARS: usize = 80;
/// 一条记录最大多大（没推上去的整页正文也在里面）
const MAX_RECORD_BYTES: usize = 8 * 1024 * 1024;
const KINDS: [&str; 3] = ["merge", "dropped", "overwrite"];
const TIME_FMT: &str = "%Y-%m-%d %H:%M:%S";

pub(crate) fn init_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS sync_conflicts (
            id TEXT PRIMARY KEY,
            kind TEXT NOT NULL,
            page_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            resolved_at TEXT,
            record TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_sync_conflicts_created ON sync_conflicts(created_at);",
    )
    .map_err(|e| format!("创建同步冲突表失败: {}", e))
}

fn now_string() -> String {
    chrono::Local::now().format(TIME_FMT).to_string()
}

fn str_of<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

/// 合进一批记录（规则见文件头）。返回采用的条数
pub(crate) fn upsert(conn: &Connection, records: &[Value]) -> Result<usize, String> {
    let mut applied = 0;
    for rec in records {
        let (Some(id), Some(kind), Some(created_at), Some(updated_at)) =
            (str_of(rec, "id"), str_of(rec, "kind"), str_of(rec, "createdAt"), str_of(rec, "updatedAt"))
        else {
            continue;
        };
        if id.is_empty() || id.chars().count() > MAX_ID_CHARS || !KINDS.contains(&kind) {
            continue;
        }
        let text = rec.to_string();
        if text.len() > MAX_RECORD_BYTES {
            continue;
        }
        let resolved_at = str_of(rec, "resolvedAt");
        let cur: Option<(String, Option<String>)> = conn
            .query_row("SELECT updated_at, resolved_at FROM sync_conflicts WHERE id = ?1", params![id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((cur_at, cur_resolved)) = cur {
            let newer = updated_at > cur_at.as_str() || (updated_at == cur_at && cur_resolved.is_none() && resolved_at.is_some());
            if !newer {
                continue;
            }
        }
        conn.execute(
            "INSERT OR REPLACE INTO sync_conflicts (id, kind, page_id, created_at, updated_at, resolved_at, record)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![id, kind, str_of(rec, "pageId"), created_at, updated_at, resolved_at, text],
        )
        .map_err(|e| e.to_string())?;
        applied += 1;
    }
    Ok(applied)
}

/// 全部记录，新的在前；处理过超过 KEEP_DAYS 天的删掉
pub(crate) fn list(conn: &Connection) -> Result<Vec<Value>, String> {
    let cutoff = (chrono::Local::now() - chrono::Duration::days(KEEP_DAYS)).format(TIME_FMT).to_string();
    conn.execute("DELETE FROM sync_conflicts WHERE resolved_at IS NOT NULL AND resolved_at < ?1", params![cutoff])
        .map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare("SELECT record FROM sync_conflicts ORDER BY created_at DESC, id DESC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .filter_map(|t| serde_json::from_str::<Value>(&t).ok())
        .collect();
    Ok(rows)
}

fn get_record(conn: &Connection, id: &str) -> Result<Option<Value>, String> {
    let text: Option<String> = conn
        .query_row("SELECT record FROM sync_conflicts WHERE id = ?1", params![id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(text.and_then(|t| serde_json::from_str(&t).ok()))
}

// ── overwrite：导入前后各拍一张 ──

/// (表, 键) → 同步线上格式的那一行
type Snapshot = BTreeMap<(String, String), Value>;

fn plan_nodes_since(conn: &Connection, since: &str) -> Result<Vec<SyncPlanNode>, String> {
    // 同 db.rs export_sync 里 plan_nodes 那一段（线上格式要一样），只多一个「推游标之后改过」
    let mut stmt = conn
        .prepare(
            "SELECT n.sync_id, t.sync_id, p.sync_id, n.title, n.status, n.sort_order, n.created_at, n.updated_at, n.deleted_at,
                    n.due_date, n.priority, n.note, n.completed_at
             FROM plan_nodes n
             JOIN activity_tags t ON t.id = n.project_tag_id
             LEFT JOIN plan_nodes p ON p.id = n.parent_id
             WHERE n.updated_at > ?1 OR (n.deleted_at IS NOT NULL AND n.deleted_at > ?1)",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since], |row| {
            Ok(SyncPlanNode {
                sync_id: row.get(0)?,
                project_tag_sync_id: row.get(1)?,
                parent_sync_id: row.get(2)?,
                title: row.get(3)?,
                status: row.get(4)?,
                sort_order: row.get(5)?,
                created_at: row.get(6)?,
                updated_at: row.get(7)?,
                deleted_at: row.get(8)?,
                detail: Some(SyncPlanNodeDetail {
                    due_date: row.get(9)?,
                    priority: row.get::<_, Option<i32>>(10)?.unwrap_or(0),
                    note: row.get(11)?,
                    completed_at: row.get(12)?,
                }),
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

fn planned_blocks_since(conn: &Connection, since: &str) -> Result<Vec<SyncPlannedBlock>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT b.sync_id, b.date, b.minute, n.sync_id, b.note, b.created_at, b.updated_at, b.deleted_at
             FROM planned_blocks b
             JOIN plan_nodes n ON n.id = b.plan_node_id
             WHERE b.updated_at > ?1 OR (b.deleted_at IS NOT NULL AND b.deleted_at > ?1)",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since], |row| {
            Ok(SyncPlannedBlock {
                sync_id: row.get(0)?,
                date: row.get(1)?,
                minute: row.get(2)?,
                plan_node_sync_id: row.get(3)?,
                note: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
                deleted_at: row.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(|r| r.ok())
        .collect();
    Ok(rows)
}

fn put<T: serde::Serialize>(out: &mut Snapshot, table: &str, key: String, row: &T) {
    if let Ok(v) = serde_json::to_value(row) {
        out.insert((table.to_string(), key), v);
    }
}

/// 本机推游标之后改过的那几行（看的表见文件头）。哪一段读不了（旧库少表）就跳过那一段
fn snapshot(conn: &Connection, since: &str) -> Snapshot {
    let mut out = Snapshot::new();
    let warn = |what: &str, e: String| log::warn!("[SyncConflicts] 读{what}失败：{e}");
    match plan_nodes_since(conn, since) {
        Ok(rows) => rows.iter().for_each(|n| put(&mut out, "plan_nodes", n.sync_id.clone(), n)),
        Err(e) => warn("任务", e),
    }
    match planned_blocks_since(conn, since) {
        Ok(rows) => rows.iter().for_each(|b| put(&mut out, "planned_blocks", b.sync_id.clone(), b)),
        Err(e) => warn("计划块", e),
    }
    match Database::export_islands(conn, Some(since)) {
        Ok((islands, checks)) => {
            islands.iter().for_each(|i| put(&mut out, "plan_islands", i.id.clone(), i));
            checks.iter().for_each(|c| put(&mut out, "plan_island_checks", format!("{}|{}|{}", c.date, c.island_id, c.item_id), c));
        }
        Err(e) => warn("浮岛", e),
    }
    match crate::protocol_sync::export_journal(conn, Some(since)) {
        Ok(j) => {
            j.protocols.iter().for_each(|p| put(&mut out, "protocols", p.id.clone(), p));
            j.charters.iter().for_each(|c| put(&mut out, "protocol_charters", c.protocol_id.clone(), c));
            j.presets.iter().for_each(|p| put(&mut out, "watch_presets", p.id.clone(), p));
            j.rules.iter().for_each(|r| put(&mut out, "watch_rules", r.id.clone(), r));
            j.genesis.iter().for_each(|g| put(&mut out, "protocol_genesis", g.id.clone(), g));
        }
        Err(e) => warn("协议志", e),
    }
    out
}

/// 导入对面的一份时盯着本机还没推过去的改动（规则见文件头）
pub(crate) struct OverwriteWatch {
    since: Option<String>,
    before: Snapshot,
    peer: String,
}

impl OverwriteWatch {
    /// 导入之前调：peer_device_id = 这份是哪台对端的
    pub(crate) fn start(conn: &Connection, peer_device_id: &str) -> OverwriteWatch {
        let since: Option<String> = conn
            .query_row("SELECT push_cursor FROM sync_cursors WHERE device_id = ?1", params![peer_device_id], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
            .flatten();
        let alias: Option<String> = conn
            .query_row("SELECT alias FROM linked_devices WHERE device_id = ?1", params![peer_device_id], |r| r.get(0))
            .optional()
            .ok()
            .flatten();
        let before = since.as_deref().map(|s| snapshot(conn, s)).unwrap_or_default();
        let peer = alias.filter(|a| !a.trim().is_empty()).map(|a| format!("{a}上")).unwrap_or_else(|| "手机上".to_string());
        OverwriteWatch { since, before, peer }
    }

    /// 导入之后调：本机没推过去的改动被盖掉了的，记一条
    pub(crate) fn finish(self, conn: &Connection) {
        let Some(since) = self.since else { return };
        if self.before.is_empty() {
            return;
        }
        let after = snapshot(conn, &since);
        let mut rows = Vec::new();
        for ((table, key), before) in &self.before {
            let now_row = after.get(&(table.clone(), key.clone()));
            if now_row == Some(before) {
                continue;
            }
            let after_v = now_row.cloned().unwrap_or(Value::Null);
            rows.push(json!({
                "table": table,
                "key": key,
                "label": row_label(conn, table, before),
                "beforeText": row_text(conn, table, before),
                "afterText": if after_v.is_null() { "（这一行没了）".to_string() } else { row_text(conn, table, &after_v) },
                "before": before,
                "after": after_v,
            }));
        }
        if rows.is_empty() {
            return;
        }
        if let Err(e) = record_overwrite(conn, rows, &self.peer) {
            log::warn!("[SyncConflicts] 记被盖掉的改动失败：{e}");
        }
    }
}

fn record_overwrite(conn: &Connection, rows: Vec<Value>, peer: &str) -> Result<(), String> {
    let now = now_string();
    let plan = rows.iter().filter(|r| str_of(r, "table").is_some_and(|t| t.starts_with("plan"))).count();
    let journal = rows.len() - plan;
    let parts: Vec<String> = [(plan, "昼夜表计划层"), (journal, "协议志")]
        .iter()
        .filter(|(n, _)| *n > 0)
        .map(|(n, what)| format!("{what} {n} 处"))
        .collect();
    let record = json!({
        "id": uuid::Uuid::new_v4().to_string(),
        "kind": "overwrite",
        "pageId": Value::Null,
        "pageTitle": "",
        "device": "desktop",
        "sides": { "local": "这台电脑上", "remote": peer },
        "createdAt": now,
        "updatedAt": now,
        "spots": [],
        "tailIds": [],
        "lost": Value::Null,
        "rows": rows,
        "summary": format!("从{peer}同步进来时，这台电脑上还没推过去的改动被盖掉了：{}", parts.join("、")),
        "resolution": Value::Null,
        "resolvedAt": Value::Null,
    });
    upsert(conn, &[record]).map(|_| ())
}

// ── 读得懂的一句 ──

fn plan_title(conn: &Connection, sync_id: &str) -> String {
    conn.query_row("SELECT title FROM plan_nodes WHERE sync_id = ?1", params![sync_id], |r| r.get::<_, String>(0))
        .unwrap_or_default()
}

fn doc_name(doc: Option<&str>) -> String {
    doc.and_then(|d| serde_json::from_str::<Value>(d).ok())
        .and_then(|v| v.get("name").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default()
}

fn minute_text(v: &Value) -> String {
    let m = v.get("minute").and_then(Value::as_i64).unwrap_or(0);
    format!("{:02}:{:02}", m / 60, m % 60)
}

fn row_label(conn: &Connection, table: &str, v: &Value) -> String {
    let s = |k: &str| str_of(v, k).unwrap_or("").to_string();
    match table {
        "plan_nodes" => format!("任务「{}」", s("title")),
        "planned_blocks" => format!("计划块 {} {}", s("date"), minute_text(v)),
        "plan_islands" => format!("浮岛「{}」", doc_name(str_of(v, "doc"))),
        "plan_island_checks" => format!("浮岛勾选 {}", s("date")),
        "protocols" => format!("协议「{}」", s("name")),
        "protocol_charters" => {
            let name: String = conn
                .query_row("SELECT name FROM protocols WHERE id = ?1", params![s("protocol_id")], |r| r.get(0))
                .unwrap_or_default();
            format!("协议「{name}」的章程")
        }
        "watch_presets" => format!("预设「{}」", s("name")),
        "watch_rules" => format!("监督规则「{}」", s("name")),
        "protocol_genesis" => "开局文档".to_string(),
        _ => table.to_string(),
    }
}

fn row_text(conn: &Connection, table: &str, v: &Value) -> String {
    let s = |k: &str| str_of(v, k).unwrap_or("").to_string();
    let deleted = v.get("deleted_at").is_some_and(|d| !d.is_null());
    let mut text = match table {
        "plan_nodes" => {
            let mut t = format!("{} · {}", s("title"), s("status"));
            if let Some(due) = v.pointer("/detail/due_date").and_then(Value::as_str) {
                t.push_str(&format!(" · 截止 {due}"));
            }
            if let Some(note) = v.pointer("/detail/note").and_then(Value::as_str).filter(|n| !n.is_empty()) {
                t.push_str(&format!(" · 备注 {note}"));
            }
            t
        }
        "planned_blocks" => {
            let mut t = plan_title(conn, &s("plan_node_sync_id"));
            if let Some(note) = str_of(v, "note").filter(|n| !n.is_empty()) {
                t.push_str(&format!(" · {note}"));
            }
            t
        }
        "plan_islands" => doc_name(str_of(v, "doc")),
        "plan_island_checks" => format!("{} 那一项勾上了", s("item_id")),
        "protocols" => format!("{} · 强度 {}", s("name"), s("strength")),
        "protocol_charters" => {
            let clauses = str_of(v, "charter")
                .and_then(|c| serde_json::from_str::<Value>(c).ok())
                .and_then(|c| c.get("clauses").cloned())
                .and_then(|c| c.as_array().cloned())
                .unwrap_or_default();
            let texts: Vec<String> = clauses.iter().filter_map(|c| c.get("text").and_then(Value::as_str).map(str::to_string)).collect();
            if texts.is_empty() { "章程".to_string() } else { texts.join("；") }
        }
        "watch_presets" => {
            let n = str_of(v, "entries").and_then(|e| serde_json::from_str::<Vec<Value>>(e).ok()).map_or(0, |e| e.len());
            format!("{} · {} · {n} 项", s("name"), if s("mode") == "allow" { "白名单" } else { "黑名单" })
        }
        "watch_rules" => {
            let on = v.get("enabled").and_then(Value::as_bool).unwrap_or(false);
            let hm = |k: &str| {
                let m = v.get(k).and_then(Value::as_i64).unwrap_or(0);
                format!("{:02}:{:02}", m / 60, m % 60)
            };
            format!("{} · {} · {}–{} · 强度 {}", s("name"), if on { "开" } else { "关" }, hm("start_min"), hm("end_min"), s("strength"))
        }
        _ => String::new(),
    };
    if table == "plan_island_checks" && deleted {
        return format!("{} 那一项没勾", s("item_id"));
    }
    if deleted {
        text.push_str("（删掉了）");
    }
    text
}

// ── 恢复成我这版 ──

/// 被盖掉的那一版写回去：updated_at 换成现在（且比盖上来的那一版晚一秒以上），走一遍导入（同一套 LWW），再推出去
async fn reapply(db: &Database, id: &str) -> Result<usize, String> {
    let record = {
        let conn = db.conn.lock().await;
        get_record(&conn, id)?.ok_or_else(|| "这条记录不在了".to_string())?
    };
    if str_of(&record, "kind") != Some("overwrite") {
        return Err("只有「被盖掉的改动」能恢复".to_string());
    }
    let rows = record.get("rows").and_then(Value::as_array).cloned().unwrap_or_default();
    let now = now_string();
    let later_than = |after: &Value| -> String {
        let at = str_of(after, "updated_at").unwrap_or("");
        let bumped = chrono::NaiveDateTime::parse_from_str(at, TIME_FMT)
            .map(|t| (t + chrono::Duration::seconds(1)).format(TIME_FMT).to_string())
            .unwrap_or_default();
        if bumped > now { bumped } else { now.clone() }
    };
    let mut tables: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    for row in &rows {
        let (Some(table), Some(before)) = (str_of(row, "table"), row.get("before")) else { continue };
        let mut before = before.clone();
        if let Some(obj) = before.as_object_mut() {
            obj.insert("updated_at".into(), Value::String(later_than(row.get("after").unwrap_or(&Value::Null))));
        }
        let slot = match table {
            "plan_nodes" => "plan_nodes",
            "planned_blocks" => "planned_blocks",
            "plan_islands" => "plan_islands",
            "plan_island_checks" => "plan_island_checks",
            "protocols" => "protocols",
            "protocol_charters" => "charters",
            "watch_presets" => "presets",
            "watch_rules" => "rules",
            "protocol_genesis" => "genesis",
            _ => continue,
        };
        tables.entry(slot).or_default().push(before);
    }
    let take = |k: &str| Value::Array(tables.get(k).cloned().unwrap_or_default());
    let payload = json!({
        "device_id": "sync-conflict-reapply",
        "exported_at": now,
        "cursor": now,
        "activity_categories": [],
        "activity_tags": [],
        "activity_blocks": [],
        "plan_nodes": take("plan_nodes"),
        "planned_blocks": take("planned_blocks"),
        "plan_islands": take("plan_islands"),
        "plan_island_checks": take("plan_island_checks"),
        "protocol_journal": {
            "protocols": take("protocols"),
            "charters": take("charters"),
            "presets": take("presets"),
            "rules": take("rules"),
            "genesis": take("genesis"),
        },
    });
    let payload: crate::db::SyncExport = serde_json::from_value(payload).map_err(|e| format!("记录里的行读不懂：{e}"))?;
    let result = db.import_sync(payload).await?;
    let applied = result.plan_nodes + result.planned_blocks + result.plan_islands + result.plan_island_checks + result.protocol_journal;
    {
        let conn = db.conn.lock().await;
        let mut rec = record;
        if let Some(obj) = rec.as_object_mut() {
            obj.insert("resolution".into(), json!("reapplied"));
            obj.insert("resolvedAt".into(), json!(now));
            obj.insert("updatedAt".into(), json!(now));
        }
        upsert(&conn, &[rec])?;
    }
    crate::sync_engine::note_local_change();
    Ok(applied)
}

// ── HTTP ──

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/api/notes/conflicts", get(list_handler).put(upsert_handler))
        .route("/api/notes/conflicts/{id}/reapply", post(reapply_handler))
}

async fn list_handler(State(state): State<ApiState>) -> Json<ApiResponse<Vec<Value>>> {
    let conn = state.db.conn.lock().await;
    match list(&conn) {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn upsert_handler(State(state): State<ApiState>, Json(records): Json<Vec<Value>>) -> Json<ApiResponse<usize>> {
    let result = {
        let conn = state.db.conn.lock().await;
        upsert(&conn, &records)
    };
    if let Ok(n) = result {
        if n > 0 {
            let _ = state.app_handle.emit("notes:conflicts-changed", json!({ "changed": n }));
        }
    }
    match result {
        Ok(n) => Json(ApiResponse::ok(n)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn reapply_handler(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<usize>> {
    match reapply(&state.db, &id).await {
        Ok(n) => {
            let _ = state.app_handle.emit("sync:imported", json!({ "from_device_id": "sync-conflict-reapply", "changed": n }));
            let _ = state.app_handle.emit("notes:conflicts-changed", json!({ "changed": 1 }));
            Json(ApiResponse::ok(n))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn conn() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        init_tables(&c).unwrap();
        c
    }

    fn rec(id: &str, updated_at: &str, resolved: Option<&str>) -> Value {
        json!({
            "id": id, "kind": "merge", "pageId": "p1", "pageTitle": "周记", "device": "phone",
            "sides": { "local": "手机上", "remote": "电脑上" },
            "createdAt": "2026-12-01 09:00:00", "updatedAt": updated_at,
            "spots": [], "tailIds": [], "lost": null, "rows": null, "summary": "",
            "resolution": resolved.map(|_| "kept"), "resolvedAt": resolved,
        })
    }

    #[test]
    fn newer_record_wins_older_is_skipped() {
        let c = conn();
        assert_eq!(upsert(&c, &[rec("a", "2026-12-01 09:00:00", None)]).unwrap(), 1);
        assert_eq!(upsert(&c, &[rec("a", "2026-12-01 08:00:00", Some("2026-12-01 08:00:00"))]).unwrap(), 0);
        assert_eq!(upsert(&c, &[rec("a", "2026-12-01 10:00:00", Some("2026-12-01 10:00:00"))]).unwrap(), 1);
        let got = get_record(&c, "a").unwrap().unwrap();
        assert_eq!(str_of(&got, "resolution"), Some("kept"));
    }

    #[test]
    fn same_time_resolved_wins() {
        let c = conn();
        upsert(&c, &[rec("a", "2026-12-01 09:00:00", None)]).unwrap();
        assert_eq!(upsert(&c, &[rec("a", "2026-12-01 09:00:00", Some("2026-12-01 09:00:00"))]).unwrap(), 1);
        assert_eq!(upsert(&c, &[rec("a", "2026-12-01 09:00:00", None)]).unwrap(), 0);
    }

    #[test]
    fn bad_records_are_skipped() {
        let c = conn();
        let mut bad_kind = rec("b", "2026-12-01 09:00:00", None);
        bad_kind["kind"] = json!("whatever");
        let no_id = json!({ "kind": "merge", "createdAt": "x", "updatedAt": "y" });
        assert_eq!(upsert(&c, &[bad_kind, no_id]).unwrap(), 0);
    }

    #[test]
    fn old_resolved_records_expire_unresolved_stay() {
        let c = conn();
        upsert(&c, &[rec("old", "2000-01-01 00:00:00", Some("2000-01-01 00:00:00")), rec("open", "2000-01-01 00:00:00", None)]).unwrap();
        let ids: Vec<String> = list(&c).unwrap().iter().filter_map(|r| str_of(r, "id").map(str::to_string)).collect();
        assert_eq!(ids, vec!["open".to_string()]);
    }

    /// 浮岛：本机推游标之后改过、导入时被对面更新的一行盖掉 → 记一条；没改过的被盖不记
    #[test]
    fn overwritten_unpushed_island_is_recorded() {
        let c = conn();
        crate::islands::init_island_tables(&c).unwrap();
        crate::sync_engine::init_cursor_tables(&c).unwrap();
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS linked_devices (device_id TEXT PRIMARY KEY, alias TEXT NOT NULL, last_base TEXT NOT NULL, last_synced_at TEXT, created_at TEXT);
             INSERT INTO linked_devices (device_id, alias, last_base) VALUES ('phone', '测试手机', '');
             INSERT INTO sync_cursors (device_id, push_cursor) VALUES ('phone', '2026-12-01 10:00:00');
             INSERT INTO plan_islands (id, doc, sort_order, created_at, updated_at) VALUES
               ('mine', '{\"name\":\"睡醒后\"}', 0, '2026-12-01 09:00:00', '2026-12-01 10:05:00'),
               ('pushed', '{\"name\":\"饭后\"}', 1, '2026-12-01 09:00:00', '2026-12-01 09:30:00');",
        )
        .unwrap();
        let watch = OverwriteWatch::start(&c, "phone");
        let incoming = |id: &str, name: &str| crate::islands::SyncIsland {
            id: id.into(), doc: format!("{{\"name\":\"{name}\"}}"), sort_order: 0,
            created_at: "2026-12-01 09:00:00".into(), updated_at: "2026-12-01 10:10:00".into(), deleted_at: None,
        };
        Database::import_islands(&c, vec![incoming("mine", "手机上改的"), incoming("pushed", "手机上也改了")], vec![]).unwrap();
        watch.finish(&c);
        let all = list(&c).unwrap();
        assert_eq!(all.len(), 1);
        let rows = all[0]["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["key"], json!("mine"));
        assert_eq!(rows[0]["label"], json!("浮岛「睡醒后」"));
        assert_eq!(rows[0]["afterText"], json!("手机上改的"));
        assert_eq!(all[0]["sides"]["remote"], json!("测试手机上"));
    }

    /// 没有推游标：说不准哪些是本机没推过去的，不记
    #[test]
    fn no_cursor_no_record() {
        let c = conn();
        crate::islands::init_island_tables(&c).unwrap();
        crate::sync_engine::init_cursor_tables(&c).unwrap();
        c.execute_batch(
            "CREATE TABLE IF NOT EXISTS linked_devices (device_id TEXT PRIMARY KEY, alias TEXT NOT NULL, last_base TEXT NOT NULL, last_synced_at TEXT, created_at TEXT);
             INSERT INTO plan_islands (id, doc, sort_order, created_at, updated_at) VALUES ('mine', '{\"name\":\"睡醒后\"}', 0, '2026-12-01 09:00:00', '2026-12-01 10:05:00');",
        )
        .unwrap();
        let watch = OverwriteWatch::start(&c, "phone");
        watch.finish(&c);
        assert!(list(&c).unwrap().is_empty());
    }
}
