// ══════════════════════════════════════════════
// 协议志 · 协议的章程 —— 一份协议「为什么立、立了什么」（设计见 docs/协议志梳理/05）
//   来路：关联的锚点句，三种角色。vision 来源愿景（动机锚点句）/ view 支持观点（观点锚点句）/ guide 行动指南（实践锚点句）。
//         只记锚点句的 id 和当时的字；笔记里那句以后改了，界面按 id 取最新的，取不到才用存着的字。
//   条文：一句短话 + 靠什么执行。device 电子设备监督 / ai AI 主动干预 / none 只在聊天里顺口提醒、不检查。
//         电子设备监督的条文可以调用几条全局的监督规则（rule_ids，规则在 watch_rules.rs）。
//   期限：不设 / 多少天 / 到哪天。循环：每天、每周哪几天、每隔几天、每月几号（可以同时选），或者一周几次（哪几天当天商量）。
//   磨合期：第一次写下条文起 3 天，随便改。过了以后条文、期限、循环只能经 Fairy 改，并且要写下理由。
//   每次改动留一版（protocol_charter_versions），能翻回去看哪天改了什么。
//   章程和协议本身（protocols 表：名字、白名单、强度）分开存：这里的字不参与拦截，只有来源愿景会在协议没写用意时顶上去。
//   章程和各版跟着局域网同步走，手机上有一份自己的（规则见 protocol_sync.rs 文件头）；磨合期的把关手机端照搬了一份
//   （solevupdb/ProtocolStore.kt charterSave），改规则要同时改两端。
// ══════════════════════════════════════════════

use chrono::{Datelike, Duration, Local, NaiveDate, NaiveDateTime};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

use crate::db::Database;
use crate::protocol::{fmt_time, parse_time};

const TRIAL_DAYS: i64 = 3;
const MAX_SOURCES: usize = 16;
const MAX_CLAUSES: usize = 12;
const CLAUSE_MAX_CHARS: usize = 120;
const SOURCE_TEXT_MAX_CHARS: usize = 300;
const REASON_MAX_CHARS: usize = 300;
const MAX_TERM_DAYS: i64 = 3650;
const MAX_EVERY_DAYS: i64 = 60;
const VERSION_LIST_LIMIT: i64 = 100;
const INTENT_MAX_CHARS: usize = 500;
const DATE_FMT: &str = "%Y-%m-%d";

const ROLE_VISION: &str = "vision";
const ROLES: [&str; 3] = [ROLE_VISION, "view", "guide"];
const TOOLS: [&str; 3] = ["device", "ai", "none"];
const TOOL_DEVICE: &str = "device";
const MAX_RULES_PER_CLAUSE: usize = 8;
const VIA_FAIRY: &str = "fairy";
const VIA_OWNER: &str = "owner";

// ── 数据结构 ──

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CharterSource {
    pub role: String,
    pub anchor_id: String,
    pub sentence_id: String,
    /// 关联那一刻这句话的字
    #[serde(default)]
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CharterClause {
    #[serde(default)]
    pub id: String,
    pub text: String,
    #[serde(default = "default_tool")]
    pub tool: String,
    /// 调用哪几条监督规则（只有 device 的条文有）
    #[serde(default)]
    pub rule_ids: Vec<String>,
}

fn default_tool() -> String {
    "none".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CharterTerm {
    /// 立起来以后做多少天
    #[serde(default)]
    pub days: Option<i64>,
    /// 做到哪一天（YYYY-MM-DD）。两样都没有 = 不设期限
    #[serde(default)]
    pub until: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CharterRecur {
    #[serde(default)]
    pub daily: bool,
    /// 每周哪几天，1 = 周一 … 7 = 周日
    #[serde(default)]
    pub weekdays: Vec<u8>,
    /// 每隔几天一次（2 = 隔一天）
    #[serde(default)]
    pub every_days: Option<i64>,
    /// 每月几号
    #[serde(default)]
    pub month_days: Vec<u8>,
    /// 一周几次；哪几天不事先定，当天由 Fairy 来问
    #[serde(default)]
    pub per_week: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct Charter {
    #[serde(default)]
    pub sources: Vec<CharterSource>,
    #[serde(default)]
    pub clauses: Vec<CharterClause>,
    #[serde(default)]
    pub term: CharterTerm,
    #[serde(default)]
    pub recur: CharterRecur,
}

#[derive(Debug, Serialize)]
pub struct CharterView {
    pub protocol_id: String,
    pub charter: Charter,
    /// 第一次写下条文的时刻；还没写过条文是空
    pub since: Option<String>,
    pub trial_until: Option<String>,
    /// 条文、期限、循环现在能不能直接改（还没立，或者还在磨合期）
    pub open: bool,
    /// 照期限算出来的结束日（YYYY-MM-DD）；不设期限是空
    pub ends_on: Option<String>,
    pub updated_at: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SaveCharterRequest {
    pub charter: Charter,
    /// owner 主人在界面上改 / fairy 经 Fairy 改
    pub via: Option<String>,
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CharterVersion {
    pub id: i64,
    pub at: String,
    pub via: String,
    pub reason: String,
    pub charter: Charter,
}

// ── 建表 ──

pub(crate) fn init_charter_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(r#"
        CREATE TABLE IF NOT EXISTS protocol_charters (
            protocol_id TEXT PRIMARY KEY,
            charter TEXT NOT NULL DEFAULT '{}',
            since TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS protocol_charter_versions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            protocol_id TEXT NOT NULL,
            at TEXT NOT NULL,
            via TEXT NOT NULL DEFAULT 'owner',
            reason TEXT NOT NULL DEFAULT '',
            charter TEXT NOT NULL,
            uid TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_protocol_charter_versions ON protocol_charter_versions(protocol_id, id);
    "#).map_err(|e| format!("创建协议章程表失败: {}", e))
}

// ── 校验 ──

fn clip(s: &str, max: usize) -> String {
    s.trim().chars().take(max).collect()
}

fn clean_sources(list: Vec<CharterSource>) -> Result<Vec<CharterSource>, String> {
    if list.len() > MAX_SOURCES {
        return Err(format!("一份协议最多关联 {MAX_SOURCES} 句锚点句"));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for s in list {
        if !ROLES.contains(&s.role.as_str()) {
            return Err(format!("不认识的来路角色「{}」", s.role));
        }
        let anchor_id = s.anchor_id.trim().to_string();
        let sentence_id = s.sentence_id.trim().to_string();
        if anchor_id.is_empty() || sentence_id.is_empty() {
            return Err("来路要点到具体的一句锚点句".into());
        }
        // 同一句在一份协议里只担一个角色
        if seen.insert((anchor_id.clone(), sentence_id.clone())) {
            out.push(CharterSource { role: s.role, anchor_id, sentence_id, text: clip(&s.text, SOURCE_TEXT_MAX_CHARS) });
        }
    }
    Ok(out)
}

fn clean_clauses(list: Vec<CharterClause>) -> Result<Vec<CharterClause>, String> {
    let mut out = Vec::with_capacity(list.len());
    let mut seen = HashSet::new();
    for c in list {
        let text = c.text.trim();
        if text.is_empty() {
            continue;
        }
        if text.chars().count() > CLAUSE_MAX_CHARS {
            return Err(format!("一条条文最长 {CLAUSE_MAX_CHARS} 字，写短一点"));
        }
        if !TOOLS.contains(&c.tool.as_str()) {
            return Err(format!("不认识的执行方式「{}」", c.tool));
        }
        let id = match c.id.trim() {
            "" => Uuid::new_v4().to_string(),
            given if seen.contains(given) => Uuid::new_v4().to_string(),
            given => given.to_string(),
        };
        seen.insert(id.clone());
        // 只有电子设备监督的条文能调用监督规则；换成别的执行方式，调用关系不留
        let mut rule_ids: Vec<String> = Vec::new();
        if c.tool == TOOL_DEVICE {
            for r in c.rule_ids.iter().map(|r| r.trim()).filter(|r| !r.is_empty()) {
                if !rule_ids.iter().any(|x| x == r) {
                    rule_ids.push(r.to_string());
                }
            }
            if rule_ids.len() > MAX_RULES_PER_CLAUSE {
                return Err(format!("一条条文最多调用 {MAX_RULES_PER_CLAUSE} 条监督规则"));
            }
        }
        out.push(CharterClause { id, text: text.to_string(), tool: c.tool, rule_ids });
    }
    if out.len() > MAX_CLAUSES {
        return Err(format!("一份协议最多 {MAX_CLAUSES} 条条文"));
    }
    Ok(out)
}

fn clean_term(term: CharterTerm) -> Result<CharterTerm, String> {
    let days = match term.days {
        Some(d) if !(1..=MAX_TERM_DAYS).contains(&d) => return Err(format!("期限的天数要在 1 到 {MAX_TERM_DAYS} 之间")),
        other => other,
    };
    let until = match term.until.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(s) => {
            NaiveDate::parse_from_str(s, DATE_FMT).map_err(|_| "结束日要写成 YYYY-MM-DD".to_string())?;
            Some(s.to_string())
        }
    };
    if days.is_some() && until.is_some() {
        return Err("期限只能选一种：多少天，或者到哪天".into());
    }
    Ok(CharterTerm { days, until })
}

fn clean_day_list(list: Vec<u8>, max: u8, what: &str) -> Result<Vec<u8>, String> {
    let mut out: Vec<u8> = Vec::new();
    for d in list {
        if !(1..=max).contains(&d) {
            return Err(format!("{what}要在 1 到 {max} 之间"));
        }
        if !out.contains(&d) {
            out.push(d);
        }
    }
    out.sort_unstable();
    Ok(out)
}

fn clean_recur(recur: CharterRecur) -> Result<CharterRecur, String> {
    let every_days = match recur.every_days {
        Some(n) if !(2..=MAX_EVERY_DAYS).contains(&n) => return Err(format!("每隔几天要在 2 到 {MAX_EVERY_DAYS} 之间")),
        other => other,
    };
    let per_week = match recur.per_week {
        Some(n) if !(1..=7).contains(&n) => return Err("一周几次要在 1 到 7 之间".into()),
        other => other,
    };
    Ok(CharterRecur {
        daily: recur.daily,
        weekdays: clean_day_list(recur.weekdays, 7, "星期几")?,
        every_days,
        month_days: clean_day_list(recur.month_days, 31, "每月几号")?,
        per_week,
    })
}

fn clean_charter(c: Charter) -> Result<Charter, String> {
    Ok(Charter {
        sources: clean_sources(c.sources)?,
        clauses: clean_clauses(c.clauses)?,
        term: clean_term(c.term)?,
        recur: clean_recur(c.recur)?,
    })
}

// ── 读 ──

struct Stored {
    charter: Charter,
    since: Option<String>,
    updated_at: String,
}

fn load(conn: &Connection, protocol_id: &str) -> Result<Option<Stored>, String> {
    conn.query_row(
        "SELECT charter, since, updated_at FROM protocol_charters WHERE protocol_id = ?1",
        params![protocol_id],
        |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?)),
    )
    .optional()
    .map_err(|e| e.to_string())
    .map(|row| row.map(|(json, since, updated_at)| Stored {
        charter: serde_json::from_str(&json).unwrap_or_default(),
        since,
        updated_at,
    }))
}

fn trial_end(since: &str) -> Option<NaiveDateTime> {
    parse_time(since).map(|t| t + Duration::days(TRIAL_DAYS))
}

fn ends_on(term: &CharterTerm, since: Option<&str>) -> Option<String> {
    if let Some(until) = &term.until {
        return Some(until.clone());
    }
    let days = term.days?;
    let start = parse_time(since?)?.date();
    Some((start + Duration::days(days - 1)).format(DATE_FMT).to_string())
}

fn view(protocol_id: &str, stored: Option<Stored>, now: NaiveDateTime) -> CharterView {
    let Some(s) = stored else {
        return CharterView {
            protocol_id: protocol_id.to_string(),
            charter: Charter::default(),
            since: None,
            trial_until: None,
            open: true,
            ends_on: None,
            updated_at: None,
        };
    };
    let trial = s.since.as_deref().and_then(trial_end);
    CharterView {
        protocol_id: protocol_id.to_string(),
        open: trial.map_or(true, |t| now <= t),
        trial_until: trial.map(fmt_time),
        ends_on: ends_on(&s.charter.term, s.since.as_deref()),
        since: s.since,
        updated_at: Some(s.updated_at),
        charter: s.charter,
    }
}

fn protocol_exists(conn: &Connection, id: &str) -> Result<bool, String> {
    conn.query_row("SELECT 1 FROM protocols WHERE id = ?1 AND deleted_at IS NULL", params![id], |_| Ok(()))
        .optional()
        .map(|r| r.is_some())
        .map_err(|e| e.to_string())
}

/// 协议没写用意时，拿来源愿景顶上（灰色地带的判断标准）。没有愿景返回 None
pub(crate) fn vision_intent(conn: &Connection, protocol_id: &str) -> Option<String> {
    let stored = load(conn, protocol_id).ok().flatten()?;
    let visions: Vec<&str> = stored.charter.sources.iter()
        .filter(|s| s.role == ROLE_VISION && !s.text.trim().is_empty())
        .map(|s| s.text.trim())
        .collect();
    if visions.is_empty() {
        return None;
    }
    Some(visions.join("；").chars().take(INTENT_MAX_CHARS).collect())
}

/// 这一天在不在循环里。几样循环是「或」；一样都没设 = 每天；一周几次的当天商量，算在
fn recur_counts(recur: &CharterRecur, day: NaiveDate, since: Option<NaiveDate>) -> bool {
    let nothing_set = !recur.daily
        && recur.weekdays.is_empty()
        && recur.every_days.is_none()
        && recur.month_days.is_empty()
        && recur.per_week.is_none();
    if nothing_set || recur.daily || recur.per_week.is_some() {
        return true;
    }
    let by_week = recur.weekdays.contains(&(day.weekday().number_from_monday() as u8));
    let by_month = recur.month_days.contains(&(day.day() as u8));
    // 「每隔几天」从写下条文那天数起
    let by_interval = recur.every_days.is_some_and(|n| {
        let gap = (day - since.unwrap_or(day)).num_days();
        n > 0 && gap >= 0 && gap % n == 0
    });
    by_week || by_month || by_interval
}

/// 这份章程这一天生不生效：写了条文、期限没过、这一天在循环里
fn in_force(charter: &Charter, since: Option<&str>, day: NaiveDate) -> bool {
    if charter.clauses.is_empty() {
        return false;
    }
    let ended = ends_on(&charter.term, since)
        .and_then(|d| NaiveDate::parse_from_str(&d, DATE_FMT).ok())
        .is_some_and(|last| day > last);
    if ended {
        return false;
    }
    recur_counts(&charter.recur, day, since.and_then(parse_time).map(|t| t.date()))
}

/// 这一天生效的协议各自调用了哪些监督规则：规则 id → 调用它的协议名。
/// 到点执行只看这张表：协议过期了、或今天不在它的循环里，它调用的规则今天就不管
pub(crate) fn rules_called_on(conn: &Connection, day: NaiveDate) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.name, c.charter, c.since FROM protocol_charters c JOIN protocols p ON p.id = c.protocol_id
             WHERE p.deleted_at IS NULL ORDER BY p.sort_order, p.created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<String>>(2)?)))
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for (name, json, since) in rows.filter_map(|r| r.ok()) {
        let charter: Charter = serde_json::from_str(&json).unwrap_or_default();
        if !in_force(&charter, since.as_deref(), day) {
            continue;
        }
        for id in charter.clauses.iter().flat_map(|c| c.rule_ids.iter()) {
            out.push((id.clone(), name.clone()));
        }
    }
    Ok(out)
}

/// 这段章程（库里存的 JSON）有没有条文调用了这条监督规则
pub(crate) fn charter_calls_rule(charter_json: &str, rule_id: &str) -> bool {
    serde_json::from_str::<Charter>(charter_json)
        .map(|c| c.clauses.iter().any(|clause| clause.rule_ids.iter().any(|r| r == rule_id)))
        .unwrap_or(false)
}

/// 条文调用的监督规则都得存在
fn check_rules_exist(conn: &Connection, charter: &Charter) -> Result<(), String> {
    for id in charter.clauses.iter().flat_map(|c| c.rule_ids.iter()) {
        let alive = conn
            .query_row("SELECT 1 FROM watch_rules WHERE id = ?1 AND deleted_at IS NULL", params![id], |_| Ok(()))
            .optional()
            .map_err(|e| e.to_string())?
            .is_some();
        if !alive {
            return Err("条文调用的监督规则不存在（可能已经删了）".into());
        }
    }
    Ok(())
}

/// 过了磨合期，这三样要经 Fairy 并且写下理由才能改
fn guarded_part_changed(old: &Charter, new: &Charter) -> bool {
    old.clauses != new.clauses || old.term != new.term || old.recur != new.recur
}

impl Database {
    pub async fn charter_get(&self, protocol_id: &str) -> Result<CharterView, String> {
        let conn = self.conn.lock().await;
        if !protocol_exists(&conn, protocol_id)? {
            return Err("协议不存在".into());
        }
        Ok(view(protocol_id, load(&conn, protocol_id)?, Local::now().naive_local()))
    }

    pub async fn charter_save(&self, protocol_id: &str, req: SaveCharterRequest) -> Result<CharterView, String> {
        let next = clean_charter(req.charter)?;
        let via = if req.via.as_deref() == Some(VIA_FAIRY) { VIA_FAIRY } else { VIA_OWNER };
        let reason = clip(req.reason.as_deref().unwrap_or(""), REASON_MAX_CHARS);
        let now = Local::now().naive_local();
        let ts = fmt_time(now);

        let mut conn = self.conn.lock().await;
        if !protocol_exists(&conn, protocol_id)? {
            return Err("协议不存在".into());
        }
        let stored = load(&conn, protocol_id)?;
        let (old, old_since) = match &stored {
            Some(s) => (s.charter.clone(), s.since.clone()),
            None => (Charter::default(), None),
        };
        if old == next {
            return Ok(view(protocol_id, stored, now));
        }
        check_rules_exist(&conn, &next)?;
        let past_trial = old_since.as_deref().and_then(trial_end).is_some_and(|t| now > t);
        if past_trial && guarded_part_changed(&old, &next) && (via != VIA_FAIRY || reason.is_empty()) {
            return Err("磨合期已经过了：条文、期限、循环要跟 Fairy 说理由，由它来改".into());
        }
        // 第一次写下条文的那一刻算立起来，磨合期从这里起算
        let since = old_since.or_else(|| (!next.clauses.is_empty()).then(|| ts.clone()));
        let json = serde_json::to_string(&next).map_err(|e| e.to_string())?;

        let tx = conn.transaction().map_err(|e| e.to_string())?;
        // updated_at 同一秒改两次也往后挪（跟着局域网同步，规则见 protocol_sync.rs）
        tx.execute(
            &format!(
                "INSERT INTO protocol_charters (protocol_id, charter, since, updated_at) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(protocol_id) DO UPDATE SET charter = excluded.charter, since = excluded.since,
                     updated_at = {}",
                crate::protocol_sync::bumped("protocol_charters.updated_at", "excluded.updated_at"),
            ),
            params![protocol_id, json, since, ts],
        )
        .map_err(|e| e.to_string())?;
        // 每版一个 uid：两台设备上的各版按它去重
        tx.execute(
            "INSERT INTO protocol_charter_versions (protocol_id, at, via, reason, charter, uid) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![protocol_id, ts, via, reason, json, Uuid::new_v4().to_string()],
        )
        .map_err(|e| e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;

        Ok(view(protocol_id, load(&conn, protocol_id)?, now))
    }

    /// 各版章程，最近的在前
    pub async fn charter_versions(&self, protocol_id: &str) -> Result<Vec<CharterVersion>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(
                "SELECT id, at, via, reason, charter FROM protocol_charter_versions
                 WHERE protocol_id = ?1 ORDER BY at DESC, id DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![protocol_id, VERSION_LIST_LIMIT], |r| {
                let json: String = r.get(4)?;
                Ok(CharterVersion {
                    id: r.get(0)?,
                    at: r.get(1)?,
                    via: r.get(2)?,
                    reason: r.get(3)?,
                    charter: serde_json::from_str(&json).unwrap_or_default(),
                })
            })
            .map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clause(text: &str, tool: &str) -> CharterClause {
        CharterClause { id: String::new(), text: text.to_string(), tool: tool.to_string(), rule_ids: Vec::new() }
    }

    #[test]
    fn clauses_drop_blank_and_get_ids() {
        let out = clean_clauses(vec![clause("  ", "none"), clause(" 晚上十一点前上床 ", "device")]).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].text, "晚上十一点前上床");
        assert!(!out[0].id.is_empty());
    }

    #[test]
    fn only_device_clauses_keep_rule_calls() {
        let with_rules = |tool: &str| CharterClause {
            id: String::new(), text: "按时睡".into(), tool: tool.into(), rule_ids: vec!["r1".into(), " r1 ".into(), "r2".into()],
        };
        assert_eq!(clean_clauses(vec![with_rules("device")]).unwrap()[0].rule_ids, vec!["r1".to_string(), "r2".to_string()]);
        assert!(clean_clauses(vec![with_rules("ai")]).unwrap()[0].rule_ids.is_empty());
        let json = serde_json::to_string(&Charter { clauses: clean_clauses(vec![with_rules("device")]).unwrap(), ..Default::default() }).unwrap();
        assert!(charter_calls_rule(&json, "r2") && !charter_calls_rule(&json, "r3"));
    }

    #[test]
    fn clauses_reject_unknown_tool() {
        assert!(clean_clauses(vec![clause("跑步", "magic")]).is_err());
    }

    #[test]
    fn sources_dedupe_and_check_role() {
        let s = |role: &str| CharterSource { role: role.into(), anchor_id: "a".into(), sentence_id: "s".into(), text: "想早睡".into() };
        assert_eq!(clean_sources(vec![s("vision"), s("view")]).unwrap().len(), 1);
        assert!(clean_sources(vec![s("dream")]).is_err());
    }

    #[test]
    fn term_takes_one_kind_only() {
        assert!(clean_term(CharterTerm { days: Some(30), until: Some("2027-01-01".into()) }).is_err());
        assert!(clean_term(CharterTerm { days: None, until: Some("明年".into()) }).is_err());
        assert_eq!(clean_term(CharterTerm { days: Some(30), until: None }).unwrap().days, Some(30));
    }

    #[test]
    fn recur_sorts_and_bounds_days() {
        let r = clean_recur(CharterRecur { weekdays: vec![5, 1, 3, 1], ..Default::default() }).unwrap();
        assert_eq!(r.weekdays, vec![1, 3, 5]);
        assert!(clean_recur(CharterRecur { weekdays: vec![8], ..Default::default() }).is_err());
        assert!(clean_recur(CharterRecur { every_days: Some(1), ..Default::default() }).is_err());
    }

    #[test]
    fn ends_on_counts_the_first_day() {
        let term = CharterTerm { days: Some(3), until: None };
        assert_eq!(ends_on(&term, Some("2026-12-04 10:00:00")).as_deref(), Some("2026-12-06"));
        assert_eq!(ends_on(&CharterTerm::default(), Some("2026-12-04 10:00:00")), None);
    }

    #[test]
    fn in_force_needs_clauses_term_and_recur() {
        let day = |s: &str| NaiveDate::parse_from_str(s, DATE_FMT).unwrap();
        let since = Some("2026-12-04 10:00:00");
        let mut c = Charter { clauses: vec![clause("早睡", "none")], ..Charter::default() };
        assert!(in_force(&c, since, day("2026-12-20")), "没设期限和循环 = 每天都生效");
        assert!(!in_force(&Charter::default(), since, day("2026-12-05")), "没有条文不算");

        c.term = CharterTerm { days: None, until: Some("2026-12-08".into()) };
        assert!(in_force(&c, since, day("2026-12-08")), "最后一天还算");
        assert!(!in_force(&c, since, day("2026-12-09")), "过了期限就停");

        c.term = CharterTerm::default();
        c.recur = CharterRecur { weekdays: vec![1, 3], ..CharterRecur::default() };
        assert!(in_force(&c, since, day("2026-12-07")), "周一");
        assert!(!in_force(&c, since, day("2026-12-08")), "周二不在");

        c.recur = CharterRecur { every_days: Some(2), ..CharterRecur::default() };
        assert!(in_force(&c, since, day("2026-12-06")));
        assert!(!in_force(&c, since, day("2026-12-07")));

        c.recur = CharterRecur { per_week: Some(3), ..CharterRecur::default() };
        assert!(in_force(&c, since, day("2026-12-07")), "一周几次的当天商量，先算在");
    }

    #[test]
    fn trial_lasts_three_days() {
        let end = trial_end("2026-12-04 10:00:00").unwrap();
        assert_eq!(fmt_time(end), "2026-12-07 10:00:00");
    }

    // ── 拿一个临时库走一遍读写（不碰真实的数据目录）──

    struct TempDb {
        dir: std::path::PathBuf,
        db: Database,
    }

    impl TempDb {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("solevup-charter-test-{}", Uuid::new_v4()));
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

    fn save_req(charter: Charter, via: &str, reason: &str) -> SaveCharterRequest {
        SaveCharterRequest { charter, via: Some(via.to_string()), reason: Some(reason.to_string()) }
    }

    fn vision(text: &str) -> CharterSource {
        CharterSource { role: "vision".into(), anchor_id: "a1".into(), sentence_id: "s1".into(), text: text.into() }
    }

    #[test]
    fn save_then_read_back_within_trial() {
        let t = TempDb::new();
        block_on(async {
            let p = t.db.protocols_create(crate::protocol::CreateProtocolRequest { name: "晨练".into() }).await.unwrap();
            let empty = t.db.charter_get(&p.id).await.unwrap();
            assert!(empty.open && empty.since.is_none());

            let first = Charter { clauses: vec![clause("七点前出门跑步", "ai")], ..Default::default() };
            let saved = t.db.charter_save(&p.id, save_req(first, "owner", "")).await.unwrap();
            assert!(saved.open, "刚立下还在磨合期");
            assert!(saved.since.is_some() && saved.trial_until.is_some());

            // 磨合期里主人直接改，不用理由
            let second = Charter { clauses: vec![clause("七点半前出门跑步", "ai")], ..Default::default() };
            let again = t.db.charter_save(&p.id, save_req(second, "owner", "")).await.unwrap();
            assert_eq!(again.charter.clauses[0].text, "七点半前出门跑步");
            assert_eq!(again.since, saved.since, "磨合期从第一次写下条文起算，不重置");

            let versions = t.db.charter_versions(&p.id).await.unwrap();
            assert_eq!(versions.len(), 2);
            assert_eq!(versions[0].charter.clauses[0].text, "七点半前出门跑步", "最近的一版在前");

            // 内容没变不多留一版
            let same = Charter { clauses: again.charter.clauses.clone(), ..Default::default() };
            t.db.charter_save(&p.id, save_req(same, "owner", "")).await.unwrap();
            assert_eq!(t.db.charter_versions(&p.id).await.unwrap().len(), 2);
        });
    }

    #[test]
    fn after_trial_only_fairy_with_reason_changes_clauses() {
        let t = TempDb::new();
        block_on(async {
            let p = t.db.protocols_create(crate::protocol::CreateProtocolRequest { name: "晨练".into() }).await.unwrap();
            let base = Charter { clauses: vec![clause("七点前出门跑步", "ai")], ..Default::default() };
            let saved = t.db.charter_save(&p.id, save_req(base, "owner", "")).await.unwrap();

            // 把立下的时刻往前挪 4 天：磨合期过了
            let old = fmt_time(Local::now().naive_local() - Duration::days(TRIAL_DAYS + 1));
            t.db.conn.lock().await
                .execute("UPDATE protocol_charters SET since = ?1 WHERE protocol_id = ?2", params![old, p.id])
                .unwrap();
            assert!(!t.db.charter_get(&p.id).await.unwrap().open);

            let changed = Charter { clauses: vec![clause("八点前出门跑步", "ai")], ..Default::default() };
            assert!(t.db.charter_save(&p.id, save_req(changed.clone(), "owner", "")).await.is_err(), "主人直接改被拒");
            assert!(t.db.charter_save(&p.id, save_req(changed.clone(), "fairy", "  ")).await.is_err(), "Fairy 不带理由被拒");
            let ok = t.db.charter_save(&p.id, save_req(changed, "fairy", "换了早班，七点来不及")).await.unwrap();
            assert_eq!(ok.charter.clauses[0].text, "八点前出门跑步");
            let latest = &t.db.charter_versions(&p.id).await.unwrap()[0];
            assert_eq!((latest.via.as_str(), latest.reason.as_str()), ("fairy", "换了早班，七点来不及"));

            // 来路不受磨合期限制
            let with_source = Charter { sources: vec![vision("想在上午保持清醒")], clauses: ok.charter.clauses.clone(), ..Default::default() };
            let sourced = t.db.charter_save(&p.id, save_req(with_source, "owner", "")).await.unwrap();
            assert_eq!(sourced.charter.sources.len(), 1);
            assert_eq!(saved.since.is_some(), sourced.since.is_some());
        });
    }

    #[test]
    fn vision_stands_in_for_intent() {
        let t = TempDb::new();
        block_on(async {
            let p = t.db.protocols_create(crate::protocol::CreateProtocolRequest { name: "晨练".into() }).await.unwrap();
            assert!(vision_intent(&*t.db.conn.lock().await, &p.id).is_none());
            let c = Charter { sources: vec![vision("想在上午保持清醒")], ..Default::default() };
            t.db.charter_save(&p.id, save_req(c, "owner", "")).await.unwrap();
            assert_eq!(vision_intent(&*t.db.conn.lock().await, &p.id).as_deref(), Some("想在上午保持清醒"));
            assert!(t.db.charter_get("没有这份").await.is_err());
        });
    }

    #[test]
    fn guarded_part_ignores_sources() {
        let base = Charter { clauses: vec![clause("跑步", "none")], ..Default::default() };
        let more_sources = Charter {
            sources: vec![CharterSource { role: "vision".into(), anchor_id: "a".into(), sentence_id: "s".into(), text: String::new() }],
            ..base.clone()
        };
        assert!(!guarded_part_changed(&base, &more_sources));
        let other_clause = Charter { clauses: vec![clause("游泳", "none")], ..Default::default() };
        assert!(guarded_part_changed(&base, &other_clause));
    }
}
