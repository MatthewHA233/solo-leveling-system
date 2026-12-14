// ══════════════════════════════════════════════
// 协议志 · 协议（锁机白名单）—— 每份协议自带一份白名单，开局后只放行名单里的应用 / 网站
//   协议 = protocols 一行；白名单每项可标「灰色」= 先放行、留给 AI 实时判断（现在只放行 + 照常记感知）
//   一局 = protocol_sessions 一行：开局时把白名单和强度冻结进 rules（开局后改协议，下一局才生效）；
//          ended_at 为空 = 正在进行，软件重启后接着锁（protocol_watch.rs）
//   拦截记录 = protocol_intercepts，复盘用，界面上不实时显示
//   强度：soft 申请结束后冷却 1 分钟 / firm 冷却 10 分钟 / hard 定好的时间到之前不能结束（必须定时）
//   浮岛 / 日程带的锁（昼夜表）也是一局：protocol_id = "island:<浮岛 id>"，规则是锁名单模式（mode = block，
//          只拦名单里的），由前端在浮岛进入时段时申请（island_lock_sync），做完 / 到点 / 不该锁了就结束
//   监督规则到点也是开一局（watch_rules.rs 算出此刻该管什么）：protocol_id = "rule:<规则 id>"，同样是锁名单模式
//   执行复用专注锁（focus_lock.rs）：网站走 Chrome 扩展（全拦 + 白名单放行），应用走前台窗口监控
//   协议跟着局域网同步走（protocol_sync.rs），局只从电脑单向给手机；protocols_delete 的把关手机端照搬了一份
//   （solevupdb/ProtocolStore.kt protocolsDelete），改规则要同时改两端
// ══════════════════════════════════════════════

use chrono::{Duration, Local, NaiveDateTime, TimeZone};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

use crate::db::{Database, PERCEPTION_BUCKETS_TABLE, PERCEPTION_EVENTS_TABLE};

const TIME_FMT: &str = "%Y-%m-%d %H:%M:%S";
const NAME_MAX_CHARS: usize = 60;
const INTENT_MAX_CHARS: usize = 500;
const RULE_MAX_CHARS: usize = 300;
const MAX_ENTRIES: usize = 200;
const SOFT_STOP_COOLDOWN_SECS: i64 = 60;
const FIRM_STOP_COOLDOWN_SECS: i64 = 10 * 60;
const MAX_SESSION_MINUTES: i64 = 16 * 60;
const MAX_DAILY_TARGET_MIN: i64 = 24 * 60;
const DEFAULT_DAILY_TARGET_MIN: i64 = 600;
const INTERCEPT_LIST_LIMIT: i64 = 500;
const APP_USAGE_MAX_DAYS: i64 = 30;
const APP_USAGE_LIMIT: usize = 60;

// ── 数据结构 ──

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Strength {
    Soft,
    Firm,
    Hard,
}

impl Strength {
    fn as_str(self) -> &'static str {
        match self {
            Strength::Soft => "soft",
            Strength::Firm => "firm",
            Strength::Hard => "hard",
        }
    }

    fn parse(s: &str) -> Self {
        match s {
            "firm" => Strength::Firm,
            "hard" => Strength::Hard,
            _ => Strength::Soft,
        }
    }

    fn stop_cooldown(self) -> Duration {
        match self {
            Strength::Soft => Duration::seconds(SOFT_STOP_COOLDOWN_SECS),
            Strength::Firm => Duration::seconds(FIRM_STOP_COOLDOWN_SECS),
            Strength::Hard => Duration::zero(),
        }
    }
}

/// 白名单一项：应用写 exe 名（或路径 / title:关键词，同专注锁），网站写域名（可带路径和 *）
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AllowEntry {
    pub rule: String,
    /// 灰色地带：放行，但这段时间是学习还是娱乐留给 AI 判断
    #[serde(default)]
    pub gray: bool,
    /// 灰色项自己的初衷（监督规则里「智能弹性 AI 管控」写的那句）；空 = 按这一局的用意判
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub intent: String,
    /// 这一项是开着的小道带来的（protocol_pass.rs）：小道的 id。小道收回时照它找回这一项
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct Protocol {
    pub id: String,
    pub name: String,
    /// 这份协议为了什么（一句话；以后 AI 判断灰色地带时拿它当标准）
    pub intent: String,
    pub apps: Vec<AllowEntry>,
    pub sites: Vec<AllowEntry>,
    pub strength: Strength,
    pub daily_target_min: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateProtocolRequest {
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateProtocolRequest {
    pub name: Option<String>,
    pub intent: Option<String>,
    pub apps: Option<Vec<AllowEntry>>,
    pub sites: Option<Vec<AllowEntry>>,
    pub strength: Option<Strength>,
    pub daily_target_min: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct StartSessionRequest {
    /// 这一局多长（分钟）；不填 = 不限时（硬锁必须填）
    pub minutes: Option<i64>,
}

/// allow = 白名单（名单之外都拦）/ block = 锁名单（只拦名单里的）
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum LockMode {
    #[default]
    Allow,
    Block,
}

/// 开局时冻结下来的规则
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRules {
    pub apps: Vec<AllowEntry>,
    pub sites: Vec<AllowEntry>,
    pub strength: Strength,
    /// 协议用意（灰色地带的判断标准）；空 = 用协议名
    #[serde(default)]
    pub intent: String,
    #[serde(default)]
    pub mode: LockMode,
    /// 浮岛带的锁：申请时那条规则的版本（浮岛的 updated_at）。规则改过 = 换一局
    #[serde(default)]
    pub source_rev: String,
    /// 盖满屏幕的锁屏（lock_screen.rs）：监督规则「锁屏」强度又选了白名单时开的局
    #[serde(default)]
    pub cover: bool,
    /// 不许开小道的应用 / 网站（监督规则的名单里主人标了「硬」的）
    #[serde(default)]
    pub hard_apps: Vec<String>,
    #[serde(default)]
    pub hard_sites: Vec<String>,
}

fn block_mode() -> LockMode {
    LockMode::Block
}

/// 浮岛 / 日程此刻想要的锁（前端按当天落点算出来的），监督规则也用它（watch_schedule.rs）
#[derive(Debug, Deserialize)]
pub struct IslandLockWant {
    /// block 锁名单（只拦名单里的，浮岛的锁都是这种）/ allow 白名单（监督规则的锁屏强度：名单之外都拦）
    #[serde(default = "block_mode")]
    pub mode: LockMode,
    /// 盖满屏幕的锁屏（只有监督规则的锁屏强度会给）
    #[serde(default)]
    pub cover: bool,
    pub island_id: String,
    pub name: String,
    /// 浮岛的 updated_at
    pub rev: String,
    #[serde(default)]
    pub intent: String,
    #[serde(default)]
    pub apps: Vec<AllowEntry>,
    #[serde(default)]
    pub sites: Vec<AllowEntry>,
    /// 到这个时刻自动解开（本地时间 YYYY-MM-DD HH:MM:SS）；不给 = 做完才解开
    pub end_at: Option<String>,
    /// 不许开小道的应用 / 网站
    #[serde(default)]
    pub hard_apps: Vec<String>,
    #[serde(default)]
    pub hard_sites: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct IslandLockSyncRequest {
    /// 此刻该锁的那条；None = 现在没有哪条该锁
    pub want: Option<IslandLockWant>,
}

#[derive(Debug, Serialize)]
pub struct IslandLockSyncResult {
    /// started 新开了一局 / running 已经在锁 / ended 把不该锁的那局结束了 / idle 没事可做 / skipped 没开成（见 reason）
    pub state: &'static str,
    pub reason: Option<String>,
    pub session: Option<ProtocolSession>,
    /// 这次调用有没有改动局的状态（调用方据此通知执行层和界面）
    pub changed: bool,
}

const ISLAND_PREFIX: &str = "island:";
/// 监督规则到点开的局：protocol_id = "rule:<规则 id，几条同时生效就用 + 连起来>"
const RULE_PREFIX: &str = "rule:";

/// 正在进行的这一局是不是靠这份协议撑着：就是它开的，或者是监督规则开的、它的章程调用着其中一条规则
fn session_leans_on(session_protocol_id: &str, protocol_id: &str, charter_json: Option<&str>) -> bool {
    if session_protocol_id == protocol_id {
        return true;
    }
    match (session_protocol_id.strip_prefix(RULE_PREFIX), charter_json) {
        (Some(rules), Some(json)) => rules.split('+').any(|r| crate::protocol_charter::charter_calls_rule(json, r)),
        _ => false,
    }
}

/// 灰色地带的一次 AI 判断（复盘用）
#[derive(Debug, Serialize)]
pub struct ProtocolJudgment {
    pub at: String,
    pub app: String,
    pub host: Option<String>,
    pub title: String,
    pub choice: String,
    pub confidence: f64,
    pub probabilities: serde_json::Value,
    /// on / adjacent / off = 有把握的判断；unsure = 没把握
    pub verdict: String,
    /// none / warn = 提醒了 / squeeze = 收起了窗口
    pub action: String,
}

/// 某天的一次判断，带着是哪一局的
#[derive(Debug, Serialize)]
pub struct DayJudgment {
    pub at: String,
    pub app: String,
    pub host: Option<String>,
    pub title: String,
    pub choice: String,
    pub confidence: f64,
    pub verdict: String,
    /// none / warn 提醒了 / squeeze 收起了窗口 / ask 小道跑偏、让 Fairy 去问 / close 小道收回
    pub action: String,
    pub session_name: String,
}

const DAY_JUDGMENT_LIMIT: i64 = 500;

pub struct NewJudgment<'a> {
    pub session_id: &'a str,
    pub app: &'a str,
    pub host: Option<&'a str>,
    pub title: &'a str,
    pub choice: &'a str,
    pub confidence: f64,
    pub probabilities: &'a serde_json::Value,
    pub latency_ms: u64,
    pub verdict: &'a str,
    pub action: &'a str,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProtocolSession {
    pub id: String,
    pub protocol_id: String,
    pub protocol_name: String,
    pub rules: SessionRules,
    pub started_at: String,
    pub planned_end_at: Option<String>,
    pub ended_at: Option<String>,
    /// done = 到点 / stopped = 自己结束
    pub end_reason: Option<String>,
    pub stop_requested_at: Option<String>,
    /// 最早什么时候能结束：软 / 中 = 申请结束 + 冷却（没申请 = None）；硬 = 定好的结束时刻
    pub can_stop_at: Option<String>,
    pub intercept_count: i64,
}

#[derive(Debug, Serialize)]
pub struct ProtocolIntercept {
    pub at: String,
    pub kind: String,
    pub target: String,
    pub title: String,
}

/// 最近一段时间各应用在前台的时长（白名单候选）
#[derive(Debug, Serialize)]
pub struct AppUsage {
    pub app: String,
    pub seconds: i64,
}

// ── 建表 ──

pub(crate) fn init_protocol_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(r#"
        CREATE TABLE IF NOT EXISTS protocols (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            intent TEXT NOT NULL DEFAULT '',
            apps TEXT NOT NULL DEFAULT '[]',
            sites TEXT NOT NULL DEFAULT '[]',
            strength TEXT NOT NULL DEFAULT 'soft',
            daily_target_min INTEGER NOT NULL DEFAULT 600,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS protocol_sessions (
            id TEXT PRIMARY KEY,
            protocol_id TEXT NOT NULL,
            protocol_name TEXT NOT NULL,
            rules TEXT NOT NULL,
            started_at TEXT NOT NULL,
            planned_end_at TEXT,
            ended_at TEXT,
            end_reason TEXT,
            stop_requested_at TEXT,
            updated_at TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_protocol_sessions_started ON protocol_sessions(started_at);
        CREATE INDEX IF NOT EXISTS idx_protocol_sessions_open ON protocol_sessions(ended_at);
        CREATE TABLE IF NOT EXISTS protocol_intercepts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            at TEXT NOT NULL,
            kind TEXT NOT NULL,
            target TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_protocol_intercepts_session ON protocol_intercepts(session_id, at);
        CREATE TABLE IF NOT EXISTS protocol_judgments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            at TEXT NOT NULL,
            app TEXT NOT NULL,
            host TEXT,
            title TEXT NOT NULL,
            choice TEXT NOT NULL,
            confidence REAL NOT NULL,
            probabilities TEXT NOT NULL,
            latency_ms INTEGER NOT NULL,
            verdict TEXT NOT NULL,
            action TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_protocol_judgments_session ON protocol_judgments(session_id, at);
        CREATE TABLE IF NOT EXISTS app_tag_links (
            app TEXT NOT NULL,
            tag_id INTEGER NOT NULL,
            source TEXT NOT NULL DEFAULT 'user',
            updated_at TEXT NOT NULL,
            PRIMARY KEY (app, tag_id)
        );
    "#).map_err(|e| format!("创建协议表失败: {}", e))?;
    crate::protocol_charter::init_charter_tables(conn)?;
    crate::watch_rules::init_watch_tables(conn)?;
    crate::watch_usage::init_usage_table(conn)?;
    crate::protocol_pass::init_pass_table(conn)?;
    // 进同步要的列（老库补上）：章程各版的 uid、局的 updated_at
    crate::protocol_sync::init_sync_columns(conn)
}

// ── 应用分类：一个应用（exe 名）挂哪几个活动标签 ──
// 协议志「应用」页用：看每天各应用用了多久、属于哪类活动。Fairy 先分一遍（source = ai），主人改过的记成 user。
// 只在这台电脑上，不进同步（应用名是这台电脑的 exe）。

#[derive(Debug, Clone, Serialize)]
pub struct AppTagLink {
    pub app: String,
    pub tag_ids: Vec<i64>,
    /// user = 主人定的；ai = Fairy 分的，还没经主人确认
    pub source: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
pub struct SetAppTagsRequest {
    pub app: String,
    pub tag_ids: Vec<i64>,
    pub source: Option<String>,
}

const APP_TAGS_MAX: usize = 8;

impl Database {
    pub async fn list_app_tags(&self) -> Result<Vec<AppTagLink>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare("SELECT app, tag_id, source, updated_at FROM app_tag_links ORDER BY app, tag_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
            .map_err(|e| e.to_string())?;
        let mut list: Vec<AppTagLink> = Vec::new();
        for (app, tag_id, source, updated_at) in rows.filter_map(|r| r.ok()) {
            match list.last_mut() {
                Some(last) if last.app == app => {
                    last.tag_ids.push(tag_id);
                    // 有一条是主人定的，这个应用就算主人定过
                    if source == "user" { last.source = source; }
                    if updated_at > last.updated_at { last.updated_at = updated_at; }
                }
                _ => list.push(AppTagLink { app, tag_ids: vec![tag_id], source, updated_at }),
            }
        }
        Ok(list)
    }

    /// 把一个应用的标签整份换掉（空 = 不分类）
    pub async fn set_app_tags(&self, req: SetAppTagsRequest) -> Result<AppTagLink, String> {
        let app = req.app.trim().to_string();
        if app.is_empty() {
            return Err("没有给应用名".to_string());
        }
        let source = match req.source.as_deref() {
            Some("ai") => "ai",
            _ => "user",
        };
        let mut tag_ids: Vec<i64> = Vec::new();
        for id in req.tag_ids {
            if !tag_ids.contains(&id) { tag_ids.push(id); }
        }
        if tag_ids.len() > APP_TAGS_MAX {
            return Err(format!("一个应用最多挂 {} 个标签", APP_TAGS_MAX));
        }
        let updated_at = fmt_time(now());
        let mut conn = self.conn.lock().await;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute("DELETE FROM app_tag_links WHERE app = ?1", params![app]).map_err(|e| e.to_string())?;
        for id in &tag_ids {
            tx.execute(
                "INSERT INTO app_tag_links (app, tag_id, source, updated_at) VALUES (?1, ?2, ?3, ?4)",
                params![app, id, source, updated_at],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(AppTagLink { app, tag_ids, source: source.to_string(), updated_at })
    }
}

// ── 时间 ──

pub(crate) fn now() -> NaiveDateTime {
    Local::now().naive_local()
}

pub(crate) fn fmt_time(t: NaiveDateTime) -> String {
    t.format(TIME_FMT).to_string()
}

pub(crate) fn parse_time(s: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(s, TIME_FMT).ok()
}

pub(crate) fn to_unix_ms(t: NaiveDateTime) -> Option<i64> {
    Local.from_local_datetime(&t).earliest().map(|d| d.timestamp_millis())
}

// ── 校验 ──

fn clean_name(raw: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err("协议名不能为空".into());
    }
    Ok(name.chars().take(NAME_MAX_CHARS).collect())
}

fn clean_entries(list: Vec<AllowEntry>) -> Result<Vec<AllowEntry>, String> {
    if list.len() > MAX_ENTRIES {
        return Err(format!("白名单最多 {MAX_ENTRIES} 项"));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for entry in list {
        let rule = entry.rule.trim();
        if rule.is_empty() {
            continue;
        }
        if rule.chars().count() > RULE_MAX_CHARS {
            return Err(format!("白名单单项最长 {RULE_MAX_CHARS} 字"));
        }
        if seen.insert(rule.to_lowercase()) {
            out.push(AllowEntry { rule: rule.to_string(), gray: entry.gray, intent: entry.intent.trim().to_string(), pass: None });
        }
    }
    Ok(out)
}

fn to_json(entries: &[AllowEntry]) -> Result<String, String> {
    serde_json::to_string(entries).map_err(|e| e.to_string())
}

// ── 行映射 ──

const PROTOCOL_COLUMNS: &str =
    "id, name, intent, apps, sites, strength, daily_target_min, created_at, updated_at";

fn map_protocol(row: &rusqlite::Row) -> rusqlite::Result<Protocol> {
    let apps: String = row.get(3)?;
    let sites: String = row.get(4)?;
    let strength: String = row.get(5)?;
    Ok(Protocol {
        id: row.get(0)?,
        name: row.get(1)?,
        intent: row.get(2)?,
        apps: serde_json::from_str(&apps).unwrap_or_default(),
        sites: serde_json::from_str(&sites).unwrap_or_default(),
        strength: Strength::parse(&strength),
        daily_target_min: row.get(6)?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
    })
}

const SESSION_COLUMNS: &str = "s.id, s.protocol_id, s.protocol_name, s.rules, s.started_at, s.planned_end_at,
     s.ended_at, s.end_reason, s.stop_requested_at,
     (SELECT COUNT(*) FROM protocol_intercepts i WHERE i.session_id = s.id)";

fn can_stop_at(rules: &SessionRules, planned_end_at: Option<&str>, stop_requested_at: Option<&str>) -> Option<String> {
    match rules.strength {
        Strength::Hard => planned_end_at.map(str::to_string),
        s => stop_requested_at
            .and_then(parse_time)
            .map(|t| fmt_time(t + s.stop_cooldown())),
    }
}

fn map_session(row: &rusqlite::Row) -> rusqlite::Result<ProtocolSession> {
    let rules_json: String = row.get(3)?;
    let rules: SessionRules = serde_json::from_str(&rules_json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let planned_end_at: Option<String> = row.get(5)?;
    let stop_requested_at: Option<String> = row.get(8)?;
    let can_stop = can_stop_at(&rules, planned_end_at.as_deref(), stop_requested_at.as_deref());
    Ok(ProtocolSession {
        id: row.get(0)?,
        protocol_id: row.get(1)?,
        protocol_name: row.get(2)?,
        rules,
        started_at: row.get(4)?,
        planned_end_at,
        ended_at: row.get(6)?,
        end_reason: row.get(7)?,
        stop_requested_at,
        can_stop_at: can_stop,
        intercept_count: row.get(9)?,
    })
}

fn get_protocol(conn: &Connection, id: &str) -> Result<Option<Protocol>, String> {
    conn.query_row(
        &format!("SELECT {PROTOCOL_COLUMNS} FROM protocols WHERE id = ?1 AND deleted_at IS NULL"),
        params![id],
        map_protocol,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub(crate) fn get_session(conn: &Connection, id: &str) -> Result<Option<ProtocolSession>, String> {
    conn.query_row(
        &format!("SELECT {SESSION_COLUMNS} FROM protocol_sessions s WHERE s.id = ?1"),
        params![id],
        map_session,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub(crate) fn current_session(conn: &Connection) -> Result<Option<ProtocolSession>, String> {
    conn.query_row(
        &format!(
            "SELECT {SESSION_COLUMNS} FROM protocol_sessions s
             WHERE s.ended_at IS NULL ORDER BY s.started_at DESC LIMIT 1"
        ),
        [],
        map_session,
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn end_session(conn: &Connection, id: &str, reason: &str, ended_at: &str) -> Result<(), String> {
    let n = conn
        .execute(
            &format!(
                "UPDATE protocol_sessions SET ended_at = ?2, end_reason = ?3, updated_at = {} WHERE id = ?1 AND ended_at IS NULL",
                crate::protocol_sync::bumped("updated_at", "?4"),
            ),
            params![id, ended_at, reason, fmt_time(now())],
        )
        .map_err(|e| e.to_string())?;
    if n > 0 {
        session_changed();
    }
    // 这一局开着的小道跟着收掉
    crate::protocol_pass::close_for_session(conn, id, ended_at)
}

/// 局有变化（开局、申请结束、撤回、结束、小道改了规则）：局单向同步给手机（protocol_sync.rs），推一次
pub(crate) fn session_changed() {
    crate::sync_engine::note_local_change();
}

// ── 协议 CRUD / 开局 / 结束 ──

impl Database {
    pub async fn protocols_list(&self) -> Result<Vec<Protocol>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {PROTOCOL_COLUMNS} FROM protocols WHERE deleted_at IS NULL
                 ORDER BY sort_order ASC, created_at ASC"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_protocol).map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub async fn protocols_create(&self, req: CreateProtocolRequest) -> Result<Protocol, String> {
        let name = clean_name(&req.name)?;
        let id = Uuid::new_v4().to_string();
        let ts = fmt_time(now());
        let conn = self.conn.lock().await;
        let next_order: i64 = conn
            .query_row("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM protocols", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO protocols (id, name, daily_target_min, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, name, DEFAULT_DAILY_TARGET_MIN, next_order, ts],
        )
        .map_err(|e| e.to_string())?;
        get_protocol(&conn, &id)?.ok_or_else(|| "新建的协议没读到".to_string())
    }

    pub async fn protocols_update(&self, id: &str, req: UpdateProtocolRequest) -> Result<Protocol, String> {
        let conn = self.conn.lock().await;
        let current = get_protocol(&conn, id)?.ok_or_else(|| "协议不存在".to_string())?;
        let name = match req.name {
            Some(n) => clean_name(&n)?,
            None => current.name,
        };
        let intent: String = req
            .intent
            .map(|s| s.trim().chars().take(INTENT_MAX_CHARS).collect())
            .unwrap_or(current.intent);
        let apps = match req.apps {
            Some(list) => clean_entries(list)?,
            None => current.apps,
        };
        let sites = match req.sites {
            Some(list) => clean_entries(list)?,
            None => current.sites,
        };
        let strength = req.strength.unwrap_or(current.strength);
        let target = req
            .daily_target_min
            .map(|m| m.clamp(0, MAX_DAILY_TARGET_MIN))
            .unwrap_or(current.daily_target_min);
        conn.execute(
            &format!(
                "UPDATE protocols SET name = ?2, intent = ?3, apps = ?4, sites = ?5, strength = ?6,
                     daily_target_min = ?7, updated_at = {}
                 WHERE id = ?1",
                crate::protocol_sync::bumped("updated_at", "?8"),
            ),
            params![id, name, intent, to_json(&apps)?, to_json(&sites)?, strength.as_str(), target, fmt_time(now())],
        )
        .map_err(|e| e.to_string())?;
        get_protocol(&conn, id)?.ok_or_else(|| "协议不存在".to_string())
    }

    /// 删除只是藏起来：历史上的局还指着它。
    /// 正在进行的这一局靠它撑着时不让删（删了锁就跟着散了，等于绕过）：这一局就是它，
    /// 或者这一局是监督规则开的、而它的条文调用着其中的规则（规则没人调用，下一轮就不执行了）
    pub async fn protocols_delete(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().await;
        if let Some(session) = current_session(&conn)? {
            let charter: Option<String> = conn
                .query_row("SELECT charter FROM protocol_charters WHERE protocol_id = ?1", params![id], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if session_leans_on(&session.protocol_id, id, charter.as_deref()) {
                return Err(if session.protocol_id == id {
                    format!("「{}」这一局正在进行，先结束这一局再删", session.protocol_name)
                } else {
                    format!("它调用的监督规则正在执行（「{}」），等这一段结束再删", session.protocol_name)
                });
            }
        }
        // 删除也算一次改动（updated_at 跟着挪），同步到对端才认得出是新的
        conn.execute(
            &format!(
                "UPDATE protocols SET deleted_at = ?2, updated_at = {} WHERE id = ?1 AND deleted_at IS NULL",
                crate::protocol_sync::bumped("updated_at", "?2"),
            ),
            params![id, fmt_time(now())],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn protocol_session_current(&self) -> Result<Option<ProtocolSession>, String> {
        let conn = self.conn.lock().await;
        current_session(&conn)
    }

    /// 开局：同一时间只能有一局；白名单和强度在这一刻冻结。浮岛带的锁给手动开的协议让路
    pub async fn protocol_session_start(&self, protocol_id: &str, req: StartSessionRequest) -> Result<ProtocolSession, String> {
        let conn = self.conn.lock().await;
        if let Some(active) = current_session(&conn)? {
            if !active.protocol_id.starts_with(ISLAND_PREFIX) && !active.protocol_id.starts_with(RULE_PREFIX) {
                return Err(format!("「{}」这一局还没结束", active.protocol_name));
            }
            end_session(&conn, &active.id, "replaced", &fmt_time(now()))?;
        }
        let protocol = get_protocol(&conn, protocol_id)?.ok_or_else(|| "协议不存在".to_string())?;
        let minutes = match req.minutes {
            Some(m) if !(1..=MAX_SESSION_MINUTES).contains(&m) => {
                return Err(format!("一局时长要在 1 到 {MAX_SESSION_MINUTES} 分钟之间"));
            }
            other => other,
        };
        if protocol.strength == Strength::Hard && minutes.is_none() {
            return Err("硬锁必须定好这一局多长".into());
        }

        let started = now();
        let planned_end = minutes.map(|m| fmt_time(started + Duration::minutes(m)));
        // 用意没写：拿章程里的来源愿景顶上，再没有才用协议名
        let intent = if protocol.intent.trim().is_empty() {
            crate::protocol_charter::vision_intent(&conn, &protocol.id).unwrap_or_else(|| protocol.name.clone())
        } else {
            protocol.intent.clone()
        };
        let rules = SessionRules {
            apps: protocol.apps,
            sites: protocol.sites,
            strength: protocol.strength,
            intent,
            mode: LockMode::Allow,
            source_rev: String::new(),
            cover: false,
            hard_apps: Vec::new(),
            hard_sites: Vec::new(),
        };
        let rules_json = serde_json::to_string(&rules).map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at, planned_end_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?5)",
            params![id, protocol.id, protocol.name, rules_json, fmt_time(started), planned_end],
        )
        .map_err(|e| e.to_string())?;
        session_changed();
        get_session(&conn, &id)?.ok_or_else(|| "新开的一局没读到".to_string())
    }

    /// 浮岛 / 日程的锁对齐到「此刻想要的」：
    ///   · 正在锁的是别的浮岛、或同一条但规则改过、或现在不该锁了 → 结束那一局
    ///   · 想锁的这条还没在锁 → 开一局（锁名单模式，软锁）
    ///   · 手动开的协议正在进行 → 不动它，浮岛的锁这次不开
    ///   · 这条今天被主人手动结束过（同一版规则）→ 不再开，改了规则才重新算
    pub async fn island_lock_sync(&self, req: IslandLockSyncRequest) -> Result<IslandLockSyncResult, String> {
        self.scheduled_lock_sync(ISLAND_PREFIX, req.want).await
    }

    /// 监督规则的锁对齐到「此刻想要的」（watch_rules.rs 每隔一会儿算一次）。和浮岛带的锁同一套做法，只是局的来路记成 "rule:"
    pub async fn rule_lock_sync(&self, want: Option<IslandLockWant>) -> Result<IslandLockSyncResult, String> {
        self.scheduled_lock_sync(RULE_PREFIX, want).await
    }

    /// 到点自动开的锁（浮岛 / 监督规则）共用的对齐：prefix 是这一路的来路。
    /// 正在进行的局不是这一路的（手动开的、或另一路自动开的）→ 不动它，这次不开
    async fn scheduled_lock_sync(&self, prefix: &str, want: Option<IslandLockWant>) -> Result<IslandLockSyncResult, String> {
        let conn = self.conn.lock().await;
        let t = now();
        let active = current_session(&conn)?;
        let mut changed = false;

        if let Some(session) = &active {
            if !session.protocol_id.starts_with(prefix) {
                return Ok(IslandLockSyncResult {
                    state: "skipped",
                    reason: Some(format!("「{}」这一局正在进行", session.protocol_name)),
                    session: None,
                    changed: false,
                });
            }
            let same = want.as_ref().is_some_and(|w| {
                session.protocol_id == format!("{prefix}{}", w.island_id) && session.rules.source_rev == w.rev
            });
            if same {
                return Ok(IslandLockSyncResult { state: "running", reason: None, session: active, changed: false });
            }
            end_session(&conn, &session.id, "done", &fmt_time(t))?;
            changed = true;
        }

        let Some(want) = want else {
            return Ok(IslandLockSyncResult { state: if changed { "ended" } else { "idle" }, reason: None, session: None, changed });
        };

        let name = clean_name(&want.name)?;
        let apps = clean_entries(want.apps)?;
        let sites = clean_entries(want.sites)?;
        // 白名单可以是空的（除了 Solevup 什么都不能用）；锁名单空了就没什么可锁
        if want.mode == LockMode::Block && apps.is_empty() && sites.is_empty() {
            return Ok(IslandLockSyncResult { state: "skipped", reason: Some("锁名单是空的".into()), session: None, changed });
        }
        let planned_end = match want.end_at.as_deref() {
            None => None,
            Some(s) => {
                let end = parse_time(s).ok_or_else(|| "结束时刻格式应为 YYYY-MM-DD HH:MM:SS".to_string())?;
                if end <= t {
                    return Ok(IslandLockSyncResult { state: "skipped", reason: Some("已经过了结束时刻".into()), session: None, changed });
                }
                Some(fmt_time(end))
            }
        };

        let protocol_id = format!("{prefix}{}", want.island_id);
        let today = t.format("%Y-%m-%d").to_string();
        let stopped_today: Vec<String> = {
            let mut stmt = conn
                .prepare(
                    "SELECT rules FROM protocol_sessions
                     WHERE protocol_id = ?1 AND end_reason = 'stopped' AND substr(started_at, 1, 10) = ?2",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt.query_map(params![protocol_id, today], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
            rows.filter_map(|r| r.ok()).collect()
        };
        let quit_this_version = stopped_today.iter().any(|json| {
            // 版本只比「|」前面那段：后面是当天方案挪过以后的时间，挪了不算换了一条规则
            serde_json::from_str::<SessionRules>(json).is_ok_and(|r| r.source_rev.split('|').next() == want.rev.split('|').next())
        });
        if quit_this_version {
            return Ok(IslandLockSyncResult {
                state: "skipped",
                reason: Some("今天已经手动结束过这条的锁".into()),
                session: None,
                changed,
            });
        }

        let intent: String = want.intent.trim().chars().take(INTENT_MAX_CHARS).collect();
        let rules = SessionRules {
            apps,
            sites,
            strength: Strength::Soft,
            intent: if intent.is_empty() { name.clone() } else { intent },
            mode: want.mode,
            source_rev: want.rev,
            cover: want.cover,
            hard_apps: want.hard_apps,
            hard_sites: want.hard_sites,
        };
        let rules_json = serde_json::to_string(&rules).map_err(|e| e.to_string())?;
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at, planned_end_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?5)",
            params![id, protocol_id, name, rules_json, fmt_time(t), planned_end],
        )
        .map_err(|e| e.to_string())?;
        session_changed();
        let session = get_session(&conn, &id)?.ok_or_else(|| "新开的一局没读到".to_string())?;
        Ok(IslandLockSyncResult { state: "started", reason: None, session: Some(session), changed: true })
    }

    /// 结束这一局：软 / 中锁第一次调用 = 申请（开始冷却），冷却到了再调用 = 真结束；硬锁到点前拒绝
    pub async fn protocol_session_request_stop(&self) -> Result<ProtocolSession, String> {
        let conn = self.conn.lock().await;
        let session = current_session(&conn)?.ok_or_else(|| "没有进行中的局".to_string())?;
        let t = now();

        if session.rules.strength == Strength::Hard {
            let end = session.planned_end_at.as_deref().and_then(parse_time);
            if end.is_some_and(|e| t < e) {
                return Err(format!("硬锁：{} 之前不能结束", session.planned_end_at.unwrap_or_default()));
            }
        } else if session.stop_requested_at.is_none() {
            conn.execute(
                &format!(
                    "UPDATE protocol_sessions SET stop_requested_at = ?2, updated_at = {} WHERE id = ?1",
                    crate::protocol_sync::bumped("updated_at", "?2"),
                ),
                params![session.id, fmt_time(t)],
            )
            .map_err(|e| e.to_string())?;
            session_changed();
            return get_session(&conn, &session.id)?.ok_or_else(|| "这一局没读到".to_string());
        } else if session.can_stop_at.as_deref().and_then(parse_time).is_some_and(|ready| t < ready) {
            return Ok(session);
        }

        end_session(&conn, &session.id, "stopped", &fmt_time(t))?;
        get_session(&conn, &session.id)?.ok_or_else(|| "这一局没读到".to_string())
    }

    /// 撤回结束申请（冷却期间改主意了）
    pub async fn protocol_session_cancel_stop(&self) -> Result<ProtocolSession, String> {
        let conn = self.conn.lock().await;
        let session = current_session(&conn)?.ok_or_else(|| "没有进行中的局".to_string())?;
        conn.execute(
            &format!(
                "UPDATE protocol_sessions SET stop_requested_at = NULL, updated_at = {} WHERE id = ?1",
                crate::protocol_sync::bumped("updated_at", "?2"),
            ),
            params![session.id, fmt_time(now())],
        )
        .map_err(|e| e.to_string())?;
        session_changed();
        get_session(&conn, &session.id)?.ok_or_else(|| "这一局没读到".to_string())
    }

    /// 定时局到点：结束时刻记成定好的时刻（软件关着错过了也不会多算）
    pub async fn protocol_session_finish(&self, id: &str, ended_at: &str) -> Result<(), String> {
        let conn = self.conn.lock().await;
        end_session(&conn, id, "done", ended_at)
    }

    /// 和某天有交集的各局（还在进行的也算）
    pub async fn protocol_sessions_for_date(&self, date: &str) -> Result<Vec<ProtocolSession>, String> {
        let day = chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").map_err(|_| "日期格式应为 YYYY-MM-DD".to_string())?;
        let day_start = format!("{} 00:00:00", day.format("%Y-%m-%d"));
        let next = day.succ_opt().ok_or_else(|| "日期越界".to_string())?;
        let day_end = format!("{} 00:00:00", next.format("%Y-%m-%d"));
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SESSION_COLUMNS} FROM protocol_sessions s
                 WHERE s.started_at < ?2 AND (s.ended_at IS NULL OR s.ended_at >= ?1)
                 ORDER BY s.started_at ASC"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![day_start, day_end], map_session).map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    pub async fn protocol_intercept_record(&self, session_id: &str, kind: &str, target: &str, title: &str) -> Result<(), String> {
        let conn = self.conn.lock().await;
        conn.execute(
            "INSERT INTO protocol_intercepts (session_id, at, kind, target, title) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![session_id, fmt_time(now()), kind, target, title],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn protocol_judgment_record(&self, j: NewJudgment<'_>) -> Result<(), String> {
        let conn = self.conn.lock().await;
        conn.execute(
            "INSERT INTO protocol_judgments
                 (session_id, at, app, host, title, choice, confidence, probabilities, latency_ms, verdict, action)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![
                j.session_id, fmt_time(now()), j.app, j.host, j.title, j.choice, j.confidence,
                j.probabilities.to_string(), j.latency_ms as i64, j.verdict, j.action
            ],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn protocol_judgments(&self, session_id: &str) -> Result<Vec<ProtocolJudgment>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(
                "SELECT at, app, host, title, choice, confidence, probabilities, verdict, action
                 FROM protocol_judgments WHERE session_id = ?1 ORDER BY at DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![session_id, INTERCEPT_LIST_LIMIT], |r| {
                let probs: String = r.get(6)?;
                Ok(ProtocolJudgment {
                    at: r.get(0)?,
                    app: r.get(1)?,
                    host: r.get(2)?,
                    title: r.get(3)?,
                    choice: r.get(4)?,
                    confidence: r.get(5)?,
                    probabilities: serde_json::from_str(&probs).unwrap_or(serde_json::Value::Null),
                    verdict: r.get(7)?,
                    action: r.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// 某天各局的判断记录，最近的在前（复盘用）
    pub async fn protocol_judgments_for_date(&self, date: &str) -> Result<Vec<DayJudgment>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(
                "SELECT j.at, j.app, j.host, j.title, j.choice, j.confidence, j.verdict, j.action, COALESCE(s.protocol_name, '')
                 FROM protocol_judgments j LEFT JOIN protocol_sessions s ON s.id = j.session_id
                 WHERE substr(j.at, 1, 10) = ?1 ORDER BY j.at DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![date, DAY_JUDGMENT_LIMIT], |r| {
                Ok(DayJudgment {
                    at: r.get(0)?,
                    app: r.get(1)?,
                    host: r.get(2)?,
                    title: r.get(3)?,
                    choice: r.get(4)?,
                    confidence: r.get(5)?,
                    verdict: r.get(6)?,
                    action: r.get(7)?,
                    session_name: r.get(8)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    pub async fn protocol_intercepts(&self, session_id: &str) -> Result<Vec<ProtocolIntercept>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(
                "SELECT at, kind, target, title FROM protocol_intercepts
                 WHERE session_id = ?1 ORDER BY at DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![session_id, INTERCEPT_LIST_LIMIT], |r| {
                Ok(ProtocolIntercept { at: r.get(0)?, kind: r.get(1)?, target: r.get(2)?, title: r.get(3)? })
            })
            .map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }

    /// 最近 N 天各应用在前台的总时长（从感知层的窗口事件算），给白名单当候选
    pub async fn protocol_app_usage(&self, days: i64) -> Result<Vec<AppUsage>, String> {
        let since = fmt_time(now() - Duration::days(days.clamp(1, APP_USAGE_MAX_DAYS)));
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT e.start_at, e.end_at, e.data_json
                 FROM {PERCEPTION_EVENTS_TABLE} e JOIN {PERCEPTION_BUCKETS_TABLE} b ON b.id = e.bucket_id
                 WHERE b.kind = 'window' AND e.start_at >= ?1"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![since], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))
            .map_err(|e| e.to_string())?;

        let mut totals: HashMap<String, i64> = HashMap::new();
        for (start, end, data) in rows.filter_map(|r| r.ok()) {
            let secs = match (parse_time(start.get(..19).unwrap_or(&start)), parse_time(end.get(..19).unwrap_or(&end))) {
                (Some(s), Some(e)) => (e - s).num_seconds().max(0),
                _ => continue,
            };
            let app = serde_json::from_str::<serde_json::Value>(&data)
                .ok()
                .and_then(|v| v.get("app").and_then(|a| a.as_str()).map(str::to_string));
            if let Some(app) = app {
                *totals.entry(app).or_insert(0) += secs;
            }
        }
        let mut list: Vec<AppUsage> = totals.into_iter().map(|(app, seconds)| AppUsage { app, seconds }).collect();
        list.sort_by(|a, b| b.seconds.cmp(&a.seconds));
        list.truncate(APP_USAGE_LIMIT);
        Ok(list)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn delete_blocked_while_session_leans_on_protocol() {
        let charter = r#"{"clauses":[{"id":"c1","text":"按时睡","tool":"device","rule_ids":["r1"]}]}"#;
        assert!(session_leans_on("p1", "p1", None), "这一局就是它");
        assert!(!session_leans_on("p2", "p1", Some(charter)), "别的协议手动开的局不相干");
        assert!(session_leans_on("rule:r0+r1", "p1", Some(charter)), "规则开的局里有它调用的规则");
        assert!(!session_leans_on("rule:r2", "p1", Some(charter)), "规则开的局里没有它调用的");
        assert!(!session_leans_on("rule:r1", "p1", None), "没写章程就没调用规则");
        assert!(!session_leans_on("island:r1", "p1", Some(charter)), "浮岛的局不看章程");
    }
}
