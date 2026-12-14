// ══════════════════════════════════════════════
// 协议志 · 监督规则和预设 —— 两张全局的单子，不属于任何一份协议（设计见 docs/协议志梳理/02、03、10）
//   预设（watch_presets）：一套白名单或黑名单。条目是应用（exe 名）、网站（域名）、应用分类（活动标签 id），
//         每项可以带限制：禁止 / 连续用 n 分钟休息 n 分钟 / 一局里几次 / 当天累计几分钟 / 当天几次 /
//         智能弹性 AI 管控（一句初衷 + 可选的最长时间，交给判断模型）。
//   监督规则（watch_rules）：名字 + 开关 + 时段 + 循环 + 监控强度（light 只提醒 / normal 最小化 / lock 锁屏）
//         + 用哪个预设（preset_id）+ 锁屏时用哪个白名单预设（allow_preset_id）。
//   协议的条文去调用监督规则（protocol_charter.rs 的 rule_ids），规则再调用预设。
//   这里只管存；规则到点自己执行在 watch_schedule.rs（每隔一会儿算出此刻该管什么，开一局锁名单）。
//   两张单子跟着局域网同步走，手机上有一份自己的（规则见 protocol_sync.rs 文件头；手机端 solevupdb/ProtocolStore.kt）。
//   应用条目分平台（platform：windows / mac / android，不写 = windows，和浮岛的锁同一套）：
//   电脑只执行自己平台的应用（watch_schedule.rs），手机读本机那一份、只执行 android 的应用
//   （clients/mobile/android/.../watch/）。label = 显示用的名字（安卓包名不好认），不参与匹配。网站、分类不分平台。
//   端点（挂在 protocols_api.rs）：
//     GET/POST /api/watch-presets，PATCH/DELETE /api/watch-presets/{id}，POST /api/watch-presets/{id}/clone
//     GET/POST /api/watch-rules，  PATCH/DELETE /api/watch-rules/{id}，  POST /api/watch-rules/{id}/clone
// ══════════════════════════════════════════════

use chrono::Local;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use uuid::Uuid;

use crate::db::Database;
use crate::protocol::fmt_time;
use crate::protocol_sync::bumped;

const NAME_MAX_CHARS: usize = 40;
const LABEL_MAX_CHARS: usize = 60;
const TARGET_MAX_CHARS: usize = 300;
const INTENT_MAX_CHARS: usize = 200;
const MAX_ENTRIES: usize = 300;
const MINUTES_PER_DAY: i64 = 24 * 60;
const MAX_TIMES: i64 = 200;
const MAX_EVERY_DAYS: i64 = 60;
const COPY_SUFFIX: &str = " 副本";

const MODES: [&str; 2] = ["block", "allow"];
const ENTRY_KINDS: [&str; 3] = ["app", "site", "tag"];
const PLATFORMS: [&str; 3] = ["windows", "mac", "android"];
const PLATFORM_DEFAULT: &str = "windows";
const STRENGTHS: [&str; 3] = ["light", "normal", "lock"];
const STRENGTH_LOCK: &str = "lock";

// ── 数据结构 ──

/// 智能弹性 AI 管控：这一项放不放交给判断模型，标准是这句初衷
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SmartLimit {
    pub intent: String,
    /// 最长放行多少分钟；不填 = 不限
    #[serde(default)]
    pub max_minutes: Option<i64>,
}

/// 一项的限制，可以同时带几样；全空 = 黑名单里就是禁止、白名单里就是随便用
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct EntryLimits {
    /// 连续用这么多分钟……
    #[serde(default)]
    pub streak_use_min: Option<i64>,
    /// ……就得歇这么多分钟
    #[serde(default)]
    pub streak_rest_min: Option<i64>,
    /// 规则生效的这一段里最多打开几次
    #[serde(default)]
    pub session_times: Option<i64>,
    /// 当天累计最多几分钟
    #[serde(default)]
    pub day_minutes: Option<i64>,
    /// 当天最多打开几次
    #[serde(default)]
    pub day_times: Option<i64>,
    #[serde(default)]
    pub smart: Option<SmartLimit>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PresetEntry {
    /// app 应用（exe 名，安卓是包名）/ site 网站（域名）/ tag 应用分类（活动标签 id）
    pub kind: String,
    pub target: String,
    /// 应用条目是哪个平台的：windows / mac / android；None = windows（老数据）。网站、分类没有
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    /// 显示用的名字；None = 显示 target
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default)]
    pub limits: EntryLimits,
    /// 硬：这一项不许开小道（Fairy 也不能放）。默认是可以商量的
    #[serde(default)]
    pub hard: bool,
}

impl PresetEntry {
    /// 应用条目的平台（老数据没写 = windows）
    pub fn platform(&self) -> &str {
        self.platform.as_deref().unwrap_or(PLATFORM_DEFAULT)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchPreset {
    pub id: String,
    pub name: String,
    /// block 黑名单（只管名单里的）/ allow 白名单（名单之外都拦）
    pub mode: String,
    pub entries: Vec<PresetEntry>,
    /// 哪些监督规则在用它（规则名）
    pub used_by: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreatePresetRequest {
    pub name: String,
    pub mode: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct UpdatePresetRequest {
    pub name: Option<String>,
    pub mode: Option<String>,
    pub entries: Option<Vec<PresetEntry>>,
}

/// 哪些天生效：几样可以同时选，全空 = 每天
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct RuleRecur {
    /// 每周哪几天，1 = 周一 … 7 = 周日
    #[serde(default)]
    pub weekdays: Vec<u8>,
    #[serde(default)]
    pub every_days: Option<i64>,
    #[serde(default)]
    pub month_days: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WatchRule {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    /// 时段，一天里的第几分钟；end 小于等于 start = 跨过半夜；两个都是 0 = 全天
    pub start_min: i64,
    pub end_min: i64,
    pub recur: RuleRecur,
    pub strength: String,
    pub preset_id: Option<String>,
    /// 锁屏强度时用的白名单预设
    pub allow_preset_id: Option<String>,
    /// 哪些协议的条文在调用它（协议名）
    pub used_by: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Deserialize)]
pub struct CreateRuleRequest {
    pub name: String,
}

/// preset_id / allow_preset_id 传空串 = 取消
#[derive(Debug, Deserialize)]
pub struct UpdateRuleRequest {
    pub name: Option<String>,
    pub enabled: Option<bool>,
    pub start_min: Option<i64>,
    pub end_min: Option<i64>,
    pub recur: Option<RuleRecur>,
    pub strength: Option<String>,
    pub preset_id: Option<String>,
    pub allow_preset_id: Option<String>,
}

// ── 建表 ──

pub(crate) fn init_watch_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(r#"
        CREATE TABLE IF NOT EXISTS watch_presets (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'block',
            entries TEXT NOT NULL DEFAULT '[]',
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
        CREATE TABLE IF NOT EXISTS watch_rules (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            enabled INTEGER NOT NULL DEFAULT 0,
            start_min INTEGER NOT NULL DEFAULT 0,
            end_min INTEGER NOT NULL DEFAULT 0,
            recur TEXT NOT NULL DEFAULT '{}',
            strength TEXT NOT NULL DEFAULT 'normal',
            preset_id TEXT,
            allow_preset_id TEXT,
            sort_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            deleted_at TEXT
        );
    "#).map_err(|e| format!("创建监督规则表失败: {}", e))
}

// ── 校验 ──

fn now_text() -> String {
    fmt_time(Local::now().naive_local())
}

fn clean_name(raw: &str, what: &str) -> Result<String, String> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(format!("{what}的名字不能为空"));
    }
    Ok(name.chars().take(NAME_MAX_CHARS).collect())
}

fn one_of(value: &str, allowed: &[&str], what: &str) -> Result<String, String> {
    if allowed.contains(&value) {
        Ok(value.to_string())
    } else {
        Err(format!("不认识的{what}「{value}」"))
    }
}

fn bounded(value: Option<i64>, min: i64, max: i64, what: &str) -> Result<Option<i64>, String> {
    match value {
        Some(v) if !(min..=max).contains(&v) => Err(format!("{what}要在 {min} 到 {max} 之间")),
        other => Ok(other),
    }
}

fn clean_limits(l: EntryLimits) -> Result<EntryLimits, String> {
    let streak_use_min = bounded(l.streak_use_min, 1, MINUTES_PER_DAY, "连续使用的分钟数")?;
    let streak_rest_min = bounded(l.streak_rest_min, 1, MINUTES_PER_DAY, "休息的分钟数")?;
    if streak_use_min.is_some() != streak_rest_min.is_some() {
        return Err("「连续用多久」和「休息多久」要一起填".into());
    }
    let smart = match l.smart {
        Some(s) => {
            let intent: String = s.intent.trim().chars().take(INTENT_MAX_CHARS).collect();
            if intent.is_empty() {
                return Err("智能弹性 AI 管控要写一句初衷".into());
            }
            Some(SmartLimit { intent, max_minutes: bounded(s.max_minutes, 1, MINUTES_PER_DAY, "最长时间")? })
        }
        None => None,
    };
    Ok(EntryLimits {
        streak_use_min,
        streak_rest_min,
        session_times: bounded(l.session_times, 1, MAX_TIMES, "一局里的次数")?,
        day_minutes: bounded(l.day_minutes, 1, MINUTES_PER_DAY, "当天累计的分钟数")?,
        day_times: bounded(l.day_times, 1, MAX_TIMES, "当天的次数")?,
        smart,
    })
}

fn clean_entries(list: Vec<PresetEntry>) -> Result<Vec<PresetEntry>, String> {
    if list.len() > MAX_ENTRIES {
        return Err(format!("一个预设最多 {MAX_ENTRIES} 项"));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for e in list {
        let kind = one_of(&e.kind, &ENTRY_KINDS, "条目种类")?;
        let target = e.target.trim();
        if target.is_empty() {
            continue;
        }
        if target.chars().count() > TARGET_MAX_CHARS {
            return Err(format!("单项最长 {TARGET_MAX_CHARS} 字"));
        }
        if kind == "tag" && target.parse::<i64>().is_err() {
            return Err("应用分类要用活动标签的 id".into());
        }
        // windows 存成不写，和老数据一样
        let platform = match (kind.as_str(), e.platform.as_deref().map(str::trim).filter(|p| !p.is_empty())) {
            ("app", Some(p)) if p != PLATFORM_DEFAULT => Some(one_of(p, &PLATFORMS, "平台")?),
            _ => None,
        };
        let label = e.label.as_deref().map(str::trim).filter(|l| !l.is_empty() && *l != target).map(|l| l.chars().take(LABEL_MAX_CHARS).collect::<String>());
        let platform_key = platform.clone().unwrap_or_default();
        if seen.insert((kind.clone(), platform_key, target.to_lowercase())) {
            out.push(PresetEntry { kind, target: target.to_string(), platform, label, limits: clean_limits(e.limits)?, hard: e.hard });
        }
    }
    Ok(out)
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

fn clean_recur(r: RuleRecur) -> Result<RuleRecur, String> {
    Ok(RuleRecur {
        weekdays: clean_day_list(r.weekdays, 7, "星期几")?,
        every_days: bounded(r.every_days, 2, MAX_EVERY_DAYS, "每隔几天")?,
        month_days: clean_day_list(r.month_days, 31, "每月几号")?,
    })
}

fn clean_minute(value: i64, what: &str) -> Result<i64, String> {
    if (0..MINUTES_PER_DAY).contains(&value) {
        Ok(value)
    } else {
        Err(format!("{what}要是一天里的时刻"))
    }
}

// ── 读 ──

fn preset_alive(conn: &Connection, id: &str) -> Result<bool, String> {
    conn.query_row("SELECT 1 FROM watch_presets WHERE id = ?1 AND deleted_at IS NULL", params![id], |_| Ok(()))
        .optional()
        .map(|r| r.is_some())
        .map_err(|e| e.to_string())
}

/// 预设 id → 在用它的规则名
fn preset_users(conn: &Connection, preset_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT name FROM watch_rules
             WHERE deleted_at IS NULL AND (preset_id = ?1 OR allow_preset_id = ?1) ORDER BY sort_order, created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map(params![preset_id], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    Ok(rows.filter_map(|r| r.ok()).collect())
}

/// 规则 id → 条文里调用了它的协议名（章程存成一段 JSON，里面带着 rule_ids）
fn rule_users(conn: &Connection, rule_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.name, c.charter FROM protocol_charters c JOIN protocols p ON p.id = c.protocol_id
             WHERE p.deleted_at IS NULL ORDER BY p.sort_order, p.created_at",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    Ok(rows
        .filter_map(|r| r.ok())
        .filter(|(_, json)| crate::protocol_charter::charter_calls_rule(json, rule_id))
        .map(|(name, _)| name)
        .collect())
}

const PRESET_COLUMNS: &str = "id, name, mode, entries, created_at, updated_at";

fn map_preset(row: &rusqlite::Row) -> rusqlite::Result<WatchPreset> {
    let entries: String = row.get(3)?;
    Ok(WatchPreset {
        id: row.get(0)?,
        name: row.get(1)?,
        mode: row.get(2)?,
        entries: serde_json::from_str(&entries).unwrap_or_default(),
        used_by: Vec::new(),
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
    })
}

pub(crate) fn get_preset(conn: &Connection, id: &str) -> Result<Option<WatchPreset>, String> {
    let preset = conn
        .query_row(
            &format!("SELECT {PRESET_COLUMNS} FROM watch_presets WHERE id = ?1 AND deleted_at IS NULL"),
            params![id],
            map_preset,
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match preset {
        Some(p) => Ok(Some(WatchPreset { used_by: preset_users(conn, &p.id)?, ..p })),
        None => Ok(None),
    }
}

const RULE_COLUMNS: &str =
    "id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id, created_at, updated_at";

fn map_rule(row: &rusqlite::Row) -> rusqlite::Result<WatchRule> {
    let recur: String = row.get(5)?;
    Ok(WatchRule {
        id: row.get(0)?,
        name: row.get(1)?,
        enabled: row.get::<_, i64>(2)? != 0,
        start_min: row.get(3)?,
        end_min: row.get(4)?,
        recur: serde_json::from_str(&recur).unwrap_or_default(),
        strength: row.get(6)?,
        preset_id: row.get(7)?,
        allow_preset_id: row.get(8)?,
        used_by: Vec::new(),
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
    })
}

fn get_rule(conn: &Connection, id: &str) -> Result<Option<WatchRule>, String> {
    let rule = conn
        .query_row(
            &format!("SELECT {RULE_COLUMNS} FROM watch_rules WHERE id = ?1 AND deleted_at IS NULL"),
            params![id],
            map_rule,
        )
        .optional()
        .map_err(|e| e.to_string())?;
    match rule {
        Some(r) => Ok(Some(WatchRule { used_by: rule_users(conn, &r.id)?, ..r })),
        None => Ok(None),
    }
}

/// 开着、并且这一天有生效的协议在调用的规则（到点执行只看这些：协议之外不管，
/// 协议过期了或今天不在它的循环里也不管）
pub(crate) fn rules_in_force(conn: &Connection, day: chrono::NaiveDate) -> Result<Vec<WatchRule>, String> {
    let calls = crate::protocol_charter::rules_called_on(conn, day)?;
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {RULE_COLUMNS} FROM watch_rules WHERE deleted_at IS NULL AND enabled = 1 ORDER BY sort_order, created_at"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], map_rule).map_err(|e| e.to_string())?;
    let list: Vec<WatchRule> = rows.filter_map(|r| r.ok()).collect();
    let mut out = Vec::new();
    for r in list {
        let used_by: Vec<String> = calls.iter().filter(|(id, _)| id == &r.id).map(|(_, name)| name.clone()).collect();
        if !used_by.is_empty() {
            out.push(WatchRule { used_by, ..r });
        }
    }
    Ok(out)
}

fn next_order(conn: &Connection, table: &str) -> Result<i64, String> {
    conn.query_row(&format!("SELECT COALESCE(MAX(sort_order), -1) + 1 FROM {table}"), [], |r| r.get(0))
        .map_err(|e| e.to_string())
}

/// 规则要用的预设：空串 = 取消；给了就得存在
fn resolve_preset_ref(conn: &Connection, given: Option<String>, current: Option<String>) -> Result<Option<String>, String> {
    match given {
        None => Ok(current),
        Some(id) if id.trim().is_empty() => Ok(None),
        Some(id) => {
            if preset_alive(conn, id.trim())? {
                Ok(Some(id.trim().to_string()))
            } else {
                Err("要用的预设不存在".into())
            }
        }
    }
}

// ── 预设 ──

impl Database {
    pub async fn watch_presets_list(&self) -> Result<Vec<WatchPreset>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {PRESET_COLUMNS} FROM watch_presets WHERE deleted_at IS NULL ORDER BY sort_order, created_at"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_preset).map_err(|e| e.to_string())?;
        let list: Vec<WatchPreset> = rows.filter_map(|r| r.ok()).collect();
        list.into_iter()
            .map(|p| Ok(WatchPreset { used_by: preset_users(&conn, &p.id)?, ..p }))
            .collect()
    }

    pub async fn watch_preset_create(&self, req: CreatePresetRequest) -> Result<WatchPreset, String> {
        let name = clean_name(&req.name, "预设")?;
        let mode = one_of(req.mode.as_deref().unwrap_or("block"), &MODES, "名单种类")?;
        let id = Uuid::new_v4().to_string();
        let ts = now_text();
        let conn = self.conn.lock().await;
        conn.execute(
            "INSERT INTO watch_presets (id, name, mode, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)",
            params![id, name, mode, next_order(&conn, "watch_presets")?, ts],
        )
        .map_err(|e| e.to_string())?;
        get_preset(&conn, &id)?.ok_or_else(|| "新建的预设没读到".to_string())
    }

    pub async fn watch_preset_update(&self, id: &str, req: UpdatePresetRequest) -> Result<WatchPreset, String> {
        let conn = self.conn.lock().await;
        let current = get_preset(&conn, id)?.ok_or_else(|| "预设不存在".to_string())?;
        let name = match req.name {
            Some(n) => clean_name(&n, "预设")?,
            None => current.name,
        };
        let mode = match req.mode {
            Some(m) => one_of(&m, &MODES, "名单种类")?,
            None => current.mode,
        };
        let entries = match req.entries {
            Some(list) => clean_entries(list)?,
            None => current.entries,
        };
        let json = serde_json::to_string(&entries).map_err(|e| e.to_string())?;
        conn.execute(
            &format!(
                "UPDATE watch_presets SET name = ?2, mode = ?3, entries = ?4, updated_at = {} WHERE id = ?1",
                bumped("updated_at", "?5"),
            ),
            params![id, name, mode, json, now_text()],
        )
        .map_err(|e| e.to_string())?;
        get_preset(&conn, id)?.ok_or_else(|| "预设不存在".to_string())
    }

    pub async fn watch_preset_clone(&self, id: &str) -> Result<WatchPreset, String> {
        let conn = self.conn.lock().await;
        let source = get_preset(&conn, id)?.ok_or_else(|| "预设不存在".to_string())?;
        let new_id = Uuid::new_v4().to_string();
        let name = clean_name(&format!("{}{COPY_SUFFIX}", source.name), "预设")?;
        let json = serde_json::to_string(&source.entries).map_err(|e| e.to_string())?;
        let ts = now_text();
        conn.execute(
            "INSERT INTO watch_presets (id, name, mode, entries, sort_order, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)",
            params![new_id, name, source.mode, json, next_order(&conn, "watch_presets")?, ts],
        )
        .map_err(|e| e.to_string())?;
        get_preset(&conn, &new_id)?.ok_or_else(|| "复制出来的预设没读到".to_string())
    }

    /// 还有规则在用的预设不让删：先把那些规则换成别的预设
    pub async fn watch_preset_delete(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().await;
        let users = preset_users(&conn, id)?;
        if !users.is_empty() {
            return Err(format!("还有规则在用它：{}", users.join("、")));
        }
        conn.execute(
            &format!(
                "UPDATE watch_presets SET deleted_at = ?2, updated_at = {} WHERE id = ?1 AND deleted_at IS NULL",
                bumped("updated_at", "?2"),
            ),
            params![id, now_text()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

// ── 监督规则 ──

impl Database {
    pub async fn watch_rules_list(&self) -> Result<Vec<WatchRule>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {RULE_COLUMNS} FROM watch_rules WHERE deleted_at IS NULL ORDER BY sort_order, created_at"
            ))
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], map_rule).map_err(|e| e.to_string())?;
        let list: Vec<WatchRule> = rows.filter_map(|r| r.ok()).collect();
        list.into_iter()
            .map(|r| Ok(WatchRule { used_by: rule_users(&conn, &r.id)?, ..r }))
            .collect()
    }

    pub async fn watch_rule_create(&self, req: CreateRuleRequest) -> Result<WatchRule, String> {
        let name = clean_name(&req.name, "规则")?;
        let id = Uuid::new_v4().to_string();
        let ts = now_text();
        let conn = self.conn.lock().await;
        conn.execute(
            "INSERT INTO watch_rules (id, name, sort_order, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?4)",
            params![id, name, next_order(&conn, "watch_rules")?, ts],
        )
        .map_err(|e| e.to_string())?;
        get_rule(&conn, &id)?.ok_or_else(|| "新建的规则没读到".to_string())
    }

    pub async fn watch_rule_update(&self, id: &str, req: UpdateRuleRequest) -> Result<WatchRule, String> {
        let conn = self.conn.lock().await;
        let current = get_rule(&conn, id)?.ok_or_else(|| "规则不存在".to_string())?;
        let name = match req.name {
            Some(n) => clean_name(&n, "规则")?,
            None => current.name,
        };
        let start_min = match req.start_min {
            Some(m) => clean_minute(m, "开始时刻")?,
            None => current.start_min,
        };
        let end_min = match req.end_min {
            Some(m) => clean_minute(m, "结束时刻")?,
            None => current.end_min,
        };
        let recur = match req.recur {
            Some(r) => clean_recur(r)?,
            None => current.recur,
        };
        let strength = match req.strength {
            Some(s) => one_of(&s, &STRENGTHS, "监控强度")?,
            None => current.strength,
        };
        let preset_id = resolve_preset_ref(&conn, req.preset_id, current.preset_id)?;
        let allow_preset_id = resolve_preset_ref(&conn, req.allow_preset_id, current.allow_preset_id)?;
        let enabled = req.enabled.unwrap_or(current.enabled);
        if enabled && preset_id.is_none() && !(strength == STRENGTH_LOCK && allow_preset_id.is_some()) {
            return Err("这条规则还没选预设，不知道要管哪些应用，先选一个再开".into());
        }
        let recur_json = serde_json::to_string(&recur).map_err(|e| e.to_string())?;
        conn.execute(
            &format!(
                "UPDATE watch_rules SET name = ?2, enabled = ?3, start_min = ?4, end_min = ?5, recur = ?6, strength = ?7,
                     preset_id = ?8, allow_preset_id = ?9, updated_at = {}
                 WHERE id = ?1",
                bumped("updated_at", "?10"),
            ),
            params![id, name, enabled as i64, start_min, end_min, recur_json, strength, preset_id, allow_preset_id, now_text()],
        )
        .map_err(|e| e.to_string())?;
        get_rule(&conn, id)?.ok_or_else(|| "规则不存在".to_string())
    }

    /// 复制出来的规则默认关着
    pub async fn watch_rule_clone(&self, id: &str) -> Result<WatchRule, String> {
        let conn = self.conn.lock().await;
        let source = get_rule(&conn, id)?.ok_or_else(|| "规则不存在".to_string())?;
        let new_id = Uuid::new_v4().to_string();
        let name = clean_name(&format!("{}{COPY_SUFFIX}", source.name), "规则")?;
        let recur_json = serde_json::to_string(&source.recur).map_err(|e| e.to_string())?;
        let ts = now_text();
        conn.execute(
            "INSERT INTO watch_rules (id, name, enabled, start_min, end_min, recur, strength, preset_id, allow_preset_id,
                 sort_order, created_at, updated_at)
             VALUES (?1, ?2, 0, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)",
            params![
                new_id, name, source.start_min, source.end_min, recur_json, source.strength, source.preset_id,
                source.allow_preset_id, next_order(&conn, "watch_rules")?, ts
            ],
        )
        .map_err(|e| e.to_string())?;
        get_rule(&conn, &new_id)?.ok_or_else(|| "复制出来的规则没读到".to_string())
    }

    /// 还有协议的条文在调用的规则不让删
    pub async fn watch_rule_delete(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().await;
        let users = rule_users(&conn, id)?;
        if !users.is_empty() {
            return Err(format!("还有协议在调用它：{}", users.join("、")));
        }
        conn.execute(
            &format!(
                "UPDATE watch_rules SET deleted_at = ?2, updated_at = {} WHERE id = ?1 AND deleted_at IS NULL",
                bumped("updated_at", "?2"),
            ),
            params![id, now_text()],
        )
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(kind: &str, target: &str) -> PresetEntry {
        PresetEntry { kind: kind.into(), target: target.into(), platform: None, label: None, limits: EntryLimits::default(), hard: false }
    }

    #[test]
    fn entries_dedupe_and_check_kind() {
        let out = clean_entries(vec![entry("app", "Game.exe"), entry("app", "game.exe"), entry("site", " "), entry("tag", "12")]).unwrap();
        assert_eq!(out.len(), 2);
        assert!(clean_entries(vec![entry("device", "x")]).is_err());
        assert!(clean_entries(vec![entry("tag", "娱乐")]).is_err(), "分类要用标签 id");
    }

    #[test]
    fn entries_keep_platform_and_label() {
        let mut phone = entry("app", "com.example.video");
        phone.platform = Some("android".into());
        phone.label = Some(" 视频 ".into());
        let mut win = entry("app", "Game.exe");
        win.platform = Some("windows".into());
        let out = clean_entries(vec![phone.clone(), phone, win, entry("app", "game.exe"), entry("app", "com.example.video")]).unwrap();
        assert_eq!(out.len(), 3, "同名不同平台算两项，windows 和不写是一回事");
        assert_eq!(out[0].platform.as_deref(), Some("android"));
        assert_eq!(out[0].label.as_deref(), Some("视频"));
        assert_eq!(out[1].platform, None);
        assert_eq!(out[2].platform(), "windows");
        let mut site = entry("site", "example.com");
        site.platform = Some("android".into());
        assert_eq!(clean_entries(vec![site]).unwrap()[0].platform, None, "网站不分平台");
        let mut bad = entry("app", "x");
        bad.platform = Some("linux".into());
        assert!(clean_entries(vec![bad]).is_err());
    }

    #[test]
    fn streak_needs_both_halves() {
        let half = EntryLimits { streak_use_min: Some(10), ..Default::default() };
        assert!(clean_limits(half).is_err());
        let both = EntryLimits { streak_use_min: Some(10), streak_rest_min: Some(30), ..Default::default() };
        assert!(clean_limits(both).is_ok());
    }

    #[test]
    fn smart_limit_needs_intent() {
        let blank = EntryLimits { smart: Some(SmartLimit { intent: "  ".into(), max_minutes: None }), ..Default::default() };
        assert!(clean_limits(blank).is_err());
    }

    struct TempDb {
        dir: std::path::PathBuf,
        db: Database,
    }

    impl TempDb {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("solevup-watch-test-{}", Uuid::new_v4()));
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

    fn rule_patch() -> UpdateRuleRequest {
        UpdateRuleRequest {
            name: None, enabled: None, start_min: None, end_min: None, recur: None, strength: None,
            preset_id: None, allow_preset_id: None,
        }
    }

    #[test]
    fn rule_uses_preset_and_guards_deletes() {
        let t = TempDb::new();
        block_on(async {
            let preset = t.db.watch_preset_create(CreatePresetRequest { name: "夜里不许碰的".into(), mode: None }).await.unwrap();
            assert_eq!(preset.mode, "block");
            let preset = t.db
                .watch_preset_update(&preset.id, UpdatePresetRequest { name: None, mode: None, entries: Some(vec![entry("app", "game.exe")]) })
                .await
                .unwrap();
            assert_eq!(preset.entries.len(), 1);

            let rule = t.db.watch_rule_create(CreateRuleRequest { name: "早睡".into() }).await.unwrap();
            assert!(!rule.enabled);
            // 没选预设不让开
            assert!(t.db.watch_rule_update(&rule.id, UpdateRuleRequest { enabled: Some(true), ..rule_patch() }).await.is_err());
            // 不存在的预设选不上
            assert!(t.db.watch_rule_update(&rule.id, UpdateRuleRequest { preset_id: Some("没有".into()), ..rule_patch() }).await.is_err());

            let rule = t.db
                .watch_rule_update(&rule.id, UpdateRuleRequest {
                    enabled: Some(true), start_min: Some(23 * 60), end_min: Some(6 * 60),
                    preset_id: Some(preset.id.clone()), ..rule_patch()
                })
                .await
                .unwrap();
            assert!(rule.enabled);
            assert_eq!((rule.start_min, rule.end_min), (1380, 360));

            // 预设知道谁在用它，在用就删不掉
            let listed = t.db.watch_presets_list().await.unwrap();
            assert_eq!(listed[0].used_by, vec!["早睡".to_string()]);
            assert!(t.db.watch_preset_delete(&preset.id).await.is_err());

            // 复制出来的规则默认关着，名字带「副本」
            let copy = t.db.watch_rule_clone(&rule.id).await.unwrap();
            assert!(!copy.enabled);
            assert_eq!(copy.name, "早睡 副本");
            assert_eq!(copy.preset_id, rule.preset_id);

            // 两条规则都不用它了才能删
            t.db.watch_rule_delete(&rule.id).await.unwrap();
            t.db.watch_rule_delete(&copy.id).await.unwrap();
            t.db.watch_preset_delete(&preset.id).await.unwrap();
            assert!(t.db.watch_presets_list().await.unwrap().is_empty());
        });
    }

    #[test]
    fn rule_called_by_a_protocol_cannot_be_deleted() {
        let t = TempDb::new();
        block_on(async {
            let preset = t.db.watch_preset_create(CreatePresetRequest { name: "名单".into(), mode: None }).await.unwrap();
            let rule = t.db.watch_rule_create(CreateRuleRequest { name: "早睡".into() }).await.unwrap();
            t.db.watch_rule_update(&rule.id, UpdateRuleRequest { preset_id: Some(preset.id), ..rule_patch() }).await.unwrap();
            let p = t.db.protocols_create(crate::protocol::CreateProtocolRequest { name: "规律作息".into() }).await.unwrap();
            let charter = crate::protocol_charter::Charter {
                clauses: vec![crate::protocol_charter::CharterClause {
                    id: String::new(), text: "按时睡".into(), tool: "device".into(), rule_ids: vec![rule.id.clone()],
                }],
                ..Default::default()
            };
            t.db.charter_save(&p.id, crate::protocol_charter::SaveCharterRequest { charter, via: None, reason: None }).await.unwrap();

            let listed = t.db.watch_rules_list().await.unwrap();
            assert_eq!(listed[0].used_by, vec!["规律作息".to_string()]);
            assert!(t.db.watch_rule_delete(&rule.id).await.is_err());
        });
    }
}
