// ══════════════════════════════════════════════
// 昼夜表 · 今天的方案（A → B → C）：某一天对浮岛 / 日程的临时改动（挪到几点、压到多久、今天放下）一版一版存着
//   一天一份 JSON 文档，结构和出下一版的算法由前端定（src/lib/islands/day-plan.ts），后端只管存取
//   新表 day_plans，不改其他表。只在这台电脑上，不进同步（手机端还看不到换过的方案）
//
//   GET /api/day-plan?date=YYYY-MM-DD      这一天的方案（没存过 doc = null）
//   PUT /api/day-plan { date, doc }        覆盖这一天的方案
//   GET /api/day-plan/range?from=&to=      一段日期里存过方案的那些天（含两端，最多 31 天；看一条浮岛近几天被挪了几次用）
//   POST /api/day-plan/notice { title, body }   发一条系统通知（自动换了方案时告诉主人；只限本机）
// ══════════════════════════════════════════════

use axum::{
    extract::{Query, State},
    response::Json,
    routing::{get, post},
    Router,
};
use chrono::NaiveDate;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::api::{ApiResponse, ApiState};
use crate::db::Database;

const MAX_DOC_BYTES: usize = 64 * 1024;
const DATE_FMT: &str = "%Y-%m-%d";
const NOTICE_TITLE_MAX_CHARS: usize = 40;
const NOTICE_BODY_MAX_CHARS: usize = 300;

#[derive(Debug, Clone, Serialize)]
pub struct DayPlanRow {
    pub date: String,
    pub doc: Option<serde_json::Value>,
    pub updated_at: Option<String>,
}

#[derive(Deserialize)]
struct DateQuery {
    date: String,
}

#[derive(Deserialize)]
struct RangeQuery {
    from: String,
    to: String,
}

const MAX_RANGE_DAYS: i64 = 31;

#[derive(Deserialize)]
struct SaveRequest {
    date: String,
    doc: serde_json::Value,
}

#[derive(Deserialize)]
struct NoticeRequest {
    title: String,
    body: String,
}

pub(crate) fn init_day_plan_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS day_plans (
            date TEXT PRIMARY KEY,
            doc TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );",
    )
    .map_err(|e| format!("创建当天方案表失败: {e}"))
}

fn check_date(date: &str) -> Result<(), String> {
    NaiveDate::parse_from_str(date, DATE_FMT).map(|_| ()).map_err(|_| format!("日期写得不对: {date}"))
}

fn read(conn: &Connection, date: &str) -> Result<DayPlanRow, String> {
    let row: Option<(String, String)> = conn
        .query_row("SELECT doc, updated_at FROM day_plans WHERE date = ?1", params![date], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(match row {
        // 库里那份读不成 JSON 就当没存过，不让一份坏的卡住这一天
        Some((doc, updated_at)) => DayPlanRow { date: date.to_string(), doc: serde_json::from_str(&doc).ok(), updated_at: Some(updated_at) },
        None => DayPlanRow { date: date.to_string(), doc: None, updated_at: None },
    })
}

fn write(conn: &Connection, date: &str, doc: &serde_json::Value) -> Result<DayPlanRow, String> {
    if !doc.is_object() {
        return Err("方案要是一个对象".to_string());
    }
    let text = serde_json::to_string(doc).map_err(|e| e.to_string())?;
    if text.len() > MAX_DOC_BYTES {
        return Err("这一天的方案太大了".to_string());
    }
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    conn.execute(
        "INSERT INTO day_plans (date, doc, updated_at) VALUES (?1, ?2, ?3)
         ON CONFLICT(date) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at",
        params![date, text, now],
    )
    .map_err(|e| e.to_string())?;
    read(conn, date)
}

fn read_range(conn: &Connection, from: &str, to: &str) -> Result<Vec<DayPlanRow>, String> {
    let parse = |s: &str| NaiveDate::parse_from_str(s, DATE_FMT).map_err(|_| format!("日期写得不对: {s}"));
    let days = (parse(to)? - parse(from)?).num_days();
    if !(0..MAX_RANGE_DAYS).contains(&days) {
        return Err(format!("日期范围要在 1 到 {MAX_RANGE_DAYS} 天之间"));
    }
    let mut stmt = conn
        .prepare("SELECT date, doc, updated_at FROM day_plans WHERE date >= ?1 AND date <= ?2 ORDER BY date ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![from, to], |r| {
            let doc: String = r.get(1)?;
            Ok(DayPlanRow { date: r.get(0)?, doc: serde_json::from_str(&doc).ok(), updated_at: Some(r.get(2)?) })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

impl Database {
    pub async fn day_plan_range(&self, from: &str, to: &str) -> Result<Vec<DayPlanRow>, String> {
        let conn = self.conn.lock().await;
        read_range(&conn, from, to)
    }

    pub async fn day_plan_get(&self, date: &str) -> Result<DayPlanRow, String> {
        check_date(date)?;
        let conn = self.conn.lock().await;
        read(&conn, date)
    }

    pub async fn day_plan_put(&self, date: &str, doc: &serde_json::Value) -> Result<DayPlanRow, String> {
        check_date(date)?;
        let conn = self.conn.lock().await;
        write(&conn, date, doc)
    }
}

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/api/day-plan", get(get_plan).put(put_plan))
        .route("/api/day-plan/range", get(get_range))
        .route("/api/day-plan/notice", post(notice))
}

fn reply<T: Serialize>(r: Result<T, String>) -> Json<ApiResponse<T>> {
    match r {
        Ok(v) => Json(ApiResponse::ok(v)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn get_plan(State(state): State<ApiState>, Query(q): Query<DateQuery>) -> Json<ApiResponse<DayPlanRow>> {
    reply(state.db.day_plan_get(&q.date).await)
}

async fn get_range(State(state): State<ApiState>, Query(q): Query<RangeQuery>) -> Json<ApiResponse<Vec<DayPlanRow>>> {
    reply(state.db.day_plan_range(&q.from, &q.to).await)
}

async fn put_plan(State(state): State<ApiState>, Json(req): Json<SaveRequest>) -> Json<ApiResponse<DayPlanRow>> {
    reply(state.db.day_plan_put(&req.date, &req.doc).await)
}

async fn notice(State(state): State<ApiState>, Json(req): Json<NoticeRequest>) -> Json<ApiResponse<()>> {
    let title: String = req.title.trim().chars().take(NOTICE_TITLE_MAX_CHARS).collect();
    let body: String = req.body.trim().chars().take(NOTICE_BODY_MAX_CHARS).collect();
    if title.is_empty() {
        return reply(Err("通知要有标题".to_string()));
    }
    crate::protocol_watch::notify(state.app_handle.as_ref(), &title, &body);
    reply(Ok(()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn day_plan_roundtrip_and_overwrite() {
        let conn = Connection::open_in_memory().unwrap();
        init_day_plan_table(&conn).unwrap();
        assert!(read(&conn, "2026-12-09").unwrap().doc.is_none());
        let doc = serde_json::json!({ "versions": [{ "reason": "挪了一条" }], "autoOff": false });
        assert_eq!(write(&conn, "2026-12-09", &doc).unwrap().doc, Some(doc));
        let next = serde_json::json!({ "versions": [], "autoOff": true });
        assert_eq!(write(&conn, "2026-12-09", &next).unwrap().doc, Some(next));
        assert!(read(&conn, "2026-12-10").unwrap().doc.is_none(), "别的日子不受影响");
        assert!(write(&conn, "2026-12-09", &serde_json::json!([1])).is_err());
        assert!(check_date("12-09").is_err());
        write(&conn, "2026-12-07", &serde_json::json!({ "versions": [] })).unwrap();
        let days: Vec<String> = read_range(&conn, "2026-12-03", "2026-12-09").unwrap().into_iter().map(|r| r.date).collect();
        assert_eq!(days, vec!["2026-12-07", "2026-12-09"]);
        assert!(read_range(&conn, "2026-12-09", "2026-12-03").is_err());
    }
}
