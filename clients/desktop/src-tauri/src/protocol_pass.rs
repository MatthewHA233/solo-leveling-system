// ══════════════════════════════════════════════
// 协议志 · 开小道：锁着的时候，主人跟 Fairy 说了理由，Fairy 临时放行某一个应用 / 网站
//   （主人的话在 docs/协议志梳理/02 问题三：「开小道是我们需要的时候……我开口说理由」
//    「每60秒做一次jev判断，看看有没有在正当理由轨道，否则立即ai主动发问」「每次放行都记一笔，写明理由，晚上复盘能看到」）
//
//   开 = 把这一局冻结的规则改一处，再交给执行层：
//     · 锁名单的局：那一项改成灰色，判断标准 = 这次的理由（原来的样子记在小道上，收回时还原）
//     · 白名单的局：加一项灰色的；开的是网站时浏览器本身也放行
//   开着的时候：判断模型照理由看（protocol_gray.rs，同一页面每 60 秒一次）。有把握是跑偏的 → 通知前端让 Fairy 来问；
//     连着 PASS_CLOSE_AT 次都是 → 收回
//   收回：Fairy 调、连着跑偏、这一局结束。每条小道一行，带理由和怎么收的，复盘时看
//   不许开的：主人在监督规则的名单里标了「硬」的（SessionRules.hard_apps / hard_sites）；本来就能用的、本来就交给 AI 判断的不用开
//   放行的东西只能是一个 exe 名或一个带点的域名：不收路径、通配、title: 这类写法（它们放开的范围说不清，会盖住不许开的项）；
//     网站还要反过来查一遍：要放的域名不能是某个不许开的域名的上一级
//   没填判断模型的 Key 不开（没人盯着的小道等于直接解锁，在 protocols_api.rs 里拦）；被看成跑偏满 MAX_DRIFTS 次就不能再换理由续
//   同一样东西已经开着小道再开一次 = 换理由（Fairy 问过主人、主人说判断错了时用），跑偏的计数清零
//   只在这台电脑上，不进同步
// ══════════════════════════════════════════════

use std::sync::atomic::{AtomicU64, Ordering};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::db::Database;
use crate::protocol::{current_session, fmt_time, get_session, now, AllowEntry, LockMode, ProtocolSession, SessionRules};
use crate::protocol_gray::{app_matches, site_matches, BROWSERS};

const REASON_MAX_CHARS: usize = 300;
const TARGET_MAX_CHARS: usize = 200;
const LIST_LIMIT: i64 = 200;
pub const KIND_APP: &str = "app";
pub const KIND_SITE: &str = "site";
/// 一条小道被看成跑偏满这么多次，就不能再换理由续了
const MAX_DRIFTS: i64 = 6;

/// 规则每改一次加一：灰色判断的循环据此重读这一局
static REV: AtomicU64 = AtomicU64::new(0);

pub fn rev() -> u64 {
    REV.load(Ordering::Relaxed)
}

#[derive(Debug, Clone, Serialize)]
pub struct ProtocolPass {
    pub id: String,
    pub session_id: String,
    /// 是哪一局的（复盘时显示）
    pub session_name: String,
    pub kind: String,
    pub target: String,
    pub reason: String,
    pub opened_at: String,
    pub closed_at: Option<String>,
    /// fairy = Fairy 收的 / drift = 连着跑偏自动收的 / session = 这一局结束
    pub close_reason: Option<String>,
    /// 开着的期间判断模型有把握地说跑偏了几次
    pub drift_count: i64,
}

#[derive(Debug, Deserialize)]
pub struct OpenPassRequest {
    /// app / site；不给就看 target 像不像域名
    pub kind: Option<String>,
    pub target: String,
    pub reason: String,
}

pub(crate) fn init_pass_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS protocol_passes (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            session_name TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL,
            target TEXT NOT NULL,
            reason TEXT NOT NULL,
            opened_at TEXT NOT NULL,
            closed_at TEXT,
            close_reason TEXT,
            drift_count INTEGER NOT NULL DEFAULT 0,
            saved TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_protocol_passes_session ON protocol_passes(session_id, closed_at);
        CREATE INDEX IF NOT EXISTS idx_protocol_passes_opened ON protocol_passes(opened_at);",
    )
    .map_err(|e| format!("创建小道表失败: {e}"))
}

const COLUMNS: &str = "id, session_id, session_name, kind, target, reason, opened_at, closed_at, close_reason, drift_count";

fn map_pass(r: &rusqlite::Row) -> rusqlite::Result<ProtocolPass> {
    Ok(ProtocolPass {
        id: r.get(0)?,
        session_id: r.get(1)?,
        session_name: r.get(2)?,
        kind: r.get(3)?,
        target: r.get(4)?,
        reason: r.get(5)?,
        opened_at: r.get(6)?,
        closed_at: r.get(7)?,
        close_reason: r.get(8)?,
        drift_count: r.get(9)?,
    })
}

fn get_pass(conn: &Connection, id: &str) -> Result<Option<ProtocolPass>, String> {
    conn.query_row(&format!("SELECT {COLUMNS} FROM protocol_passes WHERE id = ?1"), params![id], map_pass)
        .optional()
        .map_err(|e| e.to_string())
}

/// 网址收成域名：去掉协议、路径、端口、开头的 www.
fn host_of(target: &str) -> String {
    let lowered = target.trim().to_lowercase();
    let rest = lowered.split_once("://").map_or(lowered.as_str(), |(_, r)| r);
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = host.split(':').next().unwrap_or("");
    host.strip_prefix("www.").unwrap_or(host).to_string()
}

fn looks_like_site(target: &str) -> bool {
    let t = target.trim().to_lowercase();
    t.contains("://") || (t.contains('.') && !t.ends_with(".exe") && !t.contains(' '))
}

/// 应用只收一个干净的 exe 名：去掉路径；带通配、title: / window| 这类写法的不收
fn clean_app(raw: &str) -> Result<String, String> {
    let lowered = raw.trim().to_lowercase();
    let name = lowered.rsplit(['/', '\\']).next().unwrap_or("").trim().to_string();
    let ok = !name.is_empty() && name.chars().all(|c| c.is_alphanumeric() || matches!(c, '.' | '_' | '-' | ' ' | '+'));
    if ok { Ok(name) } else { Err("应用要写成一个 exe 名，比如 chat-app.exe".to_string()) }
}

/// 网站只收一个带点的域名：不收通配，不收光秃秃的后缀
fn clean_site(raw: &str) -> Result<String, String> {
    let host = host_of(raw);
    let labels: Vec<&str> = host.split('.').collect();
    let ok = labels.len() >= 2 && labels.iter().all(|l| !l.is_empty() && l.chars().all(|c| c.is_alphanumeric() || c == '-'));
    if ok { Ok(host) } else { Err("网站要写成一个域名，比如 video.example.com".to_string()) }
}

/// 这一项管不管得到 target（应用比 exe 名，网站比域名）
fn entry_covers(kind: &str, rule: &str, target: &str) -> bool {
    if kind == KIND_SITE {
        site_matches(rule, target, target)
    } else {
        app_matches(rule, &target.to_lowercase(), "")
    }
}

fn save_rules(conn: &Connection, session_id: &str, rules: &SessionRules) -> Result<(), String> {
    let json = serde_json::to_string(rules).map_err(|e| e.to_string())?;
    conn.execute(
        &format!(
            "UPDATE protocol_sessions SET rules = ?2, updated_at = {} WHERE id = ?1",
            crate::protocol_sync::bumped("updated_at", "?3"),
        ),
        params![session_id, json, crate::protocol::fmt_time(crate::protocol::now())],
    )
    .map_err(|e| e.to_string())?;
    crate::protocol::session_changed();
    REV.fetch_add(1, Ordering::Relaxed);
    Ok(())
}

/// 把小道写进规则：返回收回时要还原的那一项（白名单的局没有）
fn open_in_rules(rules: &mut SessionRules, kind: &str, target: &str, reason: &str, pass_id: &str) -> Result<Option<AllowEntry>, String> {
    let hard = if kind == KIND_SITE { &rules.hard_sites } else { &rules.hard_apps };
    // 两头都查：不许开的规则管得到它，或者它（当成一条规则）会盖住不许开的那一项
    let covers_hard = |rule: &String| kind == KIND_SITE && { let h = host_of(rule); site_matches(target, &h, &h) };
    if hard.iter().any(|rule| entry_covers(kind, rule, target) || covers_hard(rule)) {
        return Err(format!("「{target}」主人标了不许开小道（或者它包着不许开的东西），这一局里不能放"));
    }
    if kind == KIND_SITE && rules.mode == LockMode::Allow {
        let usable = BROWSERS.iter().any(|b| {
            rules.apps.iter().any(|e| e.rule.eq_ignore_ascii_case(b)) || !rules.hard_apps.iter().any(|h| h.eq_ignore_ascii_case(b))
        });
        if !usable {
            return Err("浏览器被主人标了不许开小道，这一局里放不了网站".to_string());
        }
    }
    let block = rules.mode == LockMode::Block;
    let list = if kind == KIND_SITE { &mut rules.sites } else { &mut rules.apps };
    let found = list.iter().position(|e| entry_covers(kind, &e.rule, target));
    if block {
        let Some(i) = found else {
            return Err(format!("「{target}」现在没被锁着，直接用就行"));
        };
        if list[i].gray {
            return Err(format!("「{target}」本来就交给 AI 判断，不直接拦，不用开小道"));
        }
        let saved = list[i].clone();
        list[i].gray = true;
        list[i].intent = reason.to_string();
        list[i].pass = Some(pass_id.to_string());
        return Ok(Some(saved));
    }
    if found.is_some() {
        return Err(format!("「{target}」本来就在能用的名单里"));
    }
    list.push(AllowEntry { rule: target.to_string(), gray: true, intent: reason.to_string(), pass: Some(pass_id.to_string()) });
    if kind == KIND_SITE {
        // 白名单里放一个网站：浏览器本身得能打开（网站由扩展按白名单拦）
        for browser in BROWSERS {
            let hard = rules.hard_apps.iter().any(|h| h.eq_ignore_ascii_case(browser));
            if !hard && !rules.apps.iter().any(|e| e.rule.eq_ignore_ascii_case(browser)) {
                rules.apps.push(AllowEntry { rule: (*browser).to_string(), gray: false, intent: String::new(), pass: Some(pass_id.to_string()) });
            }
        }
    }
    Ok(None)
}

/// 把小道从规则里拿掉
fn close_in_rules(rules: &mut SessionRules, pass_id: &str, saved: Option<AllowEntry>) {
    let mine = |e: &AllowEntry| e.pass.as_deref() == Some(pass_id);
    match saved {
        Some(original) => {
            for list in [&mut rules.apps, &mut rules.sites] {
                if let Some(e) = list.iter_mut().find(|e| mine(e)) {
                    *e = original.clone();
                }
            }
        }
        None => {
            rules.apps.retain(|e| !mine(e));
            rules.sites.retain(|e| !mine(e));
        }
    }
}

fn open(conn: &Connection, req: OpenPassRequest) -> Result<(ProtocolPass, ProtocolSession), String> {
    let session = current_session(conn)?.ok_or_else(|| "现在没有锁在执行，不用开小道".to_string())?;
    let reason: String = req.reason.trim().chars().take(REASON_MAX_CHARS).collect();
    if reason.is_empty() {
        return Err("开小道要有理由：主人为什么现在要用它".to_string());
    }
    let raw: String = req.target.trim().chars().take(TARGET_MAX_CHARS).collect();
    let kind = match req.kind.as_deref() {
        Some(KIND_SITE) => KIND_SITE,
        Some(KIND_APP) => KIND_APP,
        _ if looks_like_site(&raw) => KIND_SITE,
        _ => KIND_APP,
    };
    let target = if kind == KIND_SITE { clean_site(&raw)? } else { clean_app(&raw)? };

    // 同一样东西已经开着：换理由，跑偏的计数清零
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM protocol_passes WHERE session_id = ?1 AND kind = ?2 AND target = ?3 AND closed_at IS NULL",
            params![session.id, kind, target],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let mut rules = session.rules.clone();
    let id = match existing {
        Some(id) => {
            let drifts: i64 = conn
                .query_row("SELECT drift_count FROM protocol_passes WHERE id = ?1", params![id], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if drifts >= MAX_DRIFTS {
                return Err(format!("这条小道已经被看成跑偏 {drifts} 次，不能再换理由续了；先收回"));
            }
            for e in rules.apps.iter_mut().chain(rules.sites.iter_mut()) {
                if e.pass.as_deref() == Some(id.as_str()) && e.gray {
                    e.intent = reason.clone();
                }
            }
            conn.execute("UPDATE protocol_passes SET reason = ?2 WHERE id = ?1", params![id, reason]).map_err(|e| e.to_string())?;
            id
        }
        None => {
            let id = Uuid::new_v4().to_string();
            let saved = open_in_rules(&mut rules, kind, &target, &reason, &id)?;
            let saved_json = saved.map(|e| serde_json::to_string(&e)).transpose().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO protocol_passes (id, session_id, session_name, kind, target, reason, opened_at, saved)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![id, session.id, session.protocol_name, kind, target, reason, fmt_time(now()), saved_json],
            )
            .map_err(|e| e.to_string())?;
            id
        }
    };
    save_rules(conn, &session.id, &rules)?;
    let pass = get_pass(conn, &id)?.ok_or_else(|| "刚开的小道没读到".to_string())?;
    let session = get_session(conn, &session.id)?.ok_or_else(|| "这一局没读到".to_string())?;
    Ok((pass, session))
}

/// 收回一条小道。这一局还在进行就把规则还原，返回还原后的局（调用方交给执行层）
fn close(conn: &Connection, id: &str, why: &str) -> Result<(ProtocolPass, Option<ProtocolSession>), String> {
    let pass = get_pass(conn, id)?.ok_or_else(|| "没有这条小道".to_string())?;
    if pass.closed_at.is_some() {
        return Ok((pass, None));
    }
    let saved: Option<String> = conn
        .query_row("SELECT saved FROM protocol_passes WHERE id = ?1", params![id], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let saved: Option<AllowEntry> = saved.and_then(|json| serde_json::from_str(&json).ok());
    let live = current_session(conn)?.filter(|s| s.id == pass.session_id);
    if let Some(session) = &live {
        let mut rules = session.rules.clone();
        close_in_rules(&mut rules, id, saved);
        save_rules(conn, &session.id, &rules)?;
    }
    conn.execute(
        "UPDATE protocol_passes SET closed_at = ?2, close_reason = ?3 WHERE id = ?1",
        params![id, fmt_time(now()), why],
    )
    .map_err(|e| e.to_string())?;
    let pass = get_pass(conn, id)?.ok_or_else(|| "没有这条小道".to_string())?;
    let session = match live {
        Some(s) => get_session(conn, &s.id)?,
        None => None,
    };
    Ok((pass, session))
}

/// 一局结束：它开着的小道都记成跟着结束（规则不用还原，局已经没了）
pub(crate) fn close_for_session(conn: &Connection, session_id: &str, ended_at: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE protocol_passes SET closed_at = ?2, close_reason = 'session' WHERE session_id = ?1 AND closed_at IS NULL",
        params![session_id, ended_at],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

impl Database {
    pub async fn protocol_pass_open(&self, req: OpenPassRequest) -> Result<(ProtocolPass, ProtocolSession), String> {
        let conn = self.conn.lock().await;
        open(&conn, req)
    }

    pub async fn protocol_pass_close(&self, id: &str, why: &str) -> Result<(ProtocolPass, Option<ProtocolSession>), String> {
        let conn = self.conn.lock().await;
        close(&conn, id, why)
    }

    /// 判断模型有把握地说跑偏了一次
    pub async fn protocol_pass_drifted(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().await;
        conn.execute("UPDATE protocol_passes SET drift_count = drift_count + 1 WHERE id = ?1", params![id]).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub async fn protocol_pass_get(&self, id: &str) -> Result<Option<ProtocolPass>, String> {
        let conn = self.conn.lock().await;
        get_pass(&conn, id)
    }

    /// 某天开过的小道（date = None：只要现在还开着的）
    pub async fn protocol_passes(&self, date: Option<&str>) -> Result<Vec<ProtocolPass>, String> {
        let conn = self.conn.lock().await;
        let (filter, arg) = match date {
            Some(d) => ("substr(opened_at, 1, 10) = ?1", d.to_string()),
            None => ("closed_at IS NULL AND ?1 = ''", String::new()),
        };
        let mut stmt = conn
            .prepare(&format!("SELECT {COLUMNS} FROM protocol_passes WHERE {filter} ORDER BY opened_at DESC LIMIT {LIST_LIMIT}"))
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![arg], map_pass).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Strength;

    fn entry(rule: &str, gray: bool) -> AllowEntry {
        AllowEntry { rule: rule.into(), gray, intent: String::new(), pass: None }
    }

    fn rules(mode: LockMode, apps: Vec<AllowEntry>, sites: Vec<AllowEntry>) -> SessionRules {
        SessionRules {
            apps,
            sites,
            strength: Strength::Soft,
            intent: "写东西".into(),
            mode,
            source_rev: String::new(),
            cover: false,
            hard_apps: vec!["game.exe".into()],
            hard_sites: vec!["shop.example.com".into()],
        }
    }

    #[test]
    fn pass_in_block_list_turns_entry_gray_and_back() {
        let mut r = rules(LockMode::Block, vec![entry("chat.exe", false)], vec![entry("video.example.com", false)]);
        let before = r.clone();
        let saved = open_in_rules(&mut r, KIND_SITE, "video.example.com", "查一个健身动作", "p1").unwrap();
        assert!(r.sites[0].gray && r.sites[0].intent == "查一个健身动作" && r.sites[0].pass.as_deref() == Some("p1"));
        assert!(!r.apps[0].gray, "别的项不动");
        close_in_rules(&mut r, "p1", saved);
        assert_eq!(serde_json::to_string(&r).unwrap(), serde_json::to_string(&before).unwrap(), "收回后和原来一样");
    }

    #[test]
    fn pass_in_allow_list_adds_entry_and_browser() {
        let mut r = rules(LockMode::Allow, vec![entry("notes.exe", false)], vec![]);
        let before = r.clone();
        let saved = open_in_rules(&mut r, KIND_SITE, "docs.example.com", "查文档", "p2").unwrap();
        assert!(saved.is_none());
        assert_eq!(r.sites.len(), 1);
        assert!(r.apps.iter().any(|e| e.rule == "chrome.exe" && e.pass.as_deref() == Some("p2")));
        close_in_rules(&mut r, "p2", None);
        assert_eq!(serde_json::to_string(&r).unwrap(), serde_json::to_string(&before).unwrap());
    }

    #[test]
    fn pass_refusals() {
        let mut block = rules(LockMode::Block, vec![entry("game.exe", false), entry("chat.exe", true)], vec![entry("example.com", false)]);
        assert!(open_in_rules(&mut block, KIND_APP, "game.exe", "就玩一会", "p").unwrap_err().contains("不许开小道"));
        assert!(open_in_rules(&mut block, KIND_SITE, "shop.example.com", "买东西", "p").unwrap_err().contains("不许开小道"));
        assert!(open_in_rules(&mut block, KIND_APP, "chat.exe", "回消息", "p").unwrap_err().contains("本来就交给 AI"));
        assert!(open_in_rules(&mut block, KIND_APP, "notes.exe", "记笔记", "p").unwrap_err().contains("没被锁着"));
        // 子域名被上一级的规则管着，也能开
        assert!(open_in_rules(&mut block, KIND_SITE, "video.example.com", "看教程", "p").is_ok());
        // 白名单的局：不能靠放上一级域名把不许开的子域名带出来；浏览器标了硬就放不了网站
        let mut allow = rules(LockMode::Allow, vec![entry("notes.exe", false)], vec![]);
        assert!(open_in_rules(&mut allow, KIND_SITE, "example.com", "查资料", "p").unwrap_err().contains("不许开小道"));
        allow.hard_apps = vec!["chrome.exe".into(), "msedge.exe".into()];
        assert!(open_in_rules(&mut allow, KIND_SITE, "docs.example.org", "查资料", "p").unwrap_err().contains("浏览器"));
        let mut allow = rules(LockMode::Allow, vec![entry("notes.exe", false)], vec![]);
        assert!(open_in_rules(&mut allow, KIND_APP, "notes.exe", "记笔记", "p").unwrap_err().contains("本来就在"));
    }

    #[test]
    fn pass_open_change_reason_close_in_db() {
        let conn = Connection::open_in_memory().unwrap();
        crate::protocol::init_protocol_tables(&conn).unwrap();
        let r = rules(LockMode::Block, vec![entry("chat.exe", false)], vec![entry("video.example.com", false)]);
        conn.execute(
            "INSERT INTO protocol_sessions (id, protocol_id, protocol_name, rules, started_at) VALUES ('s1', 'rule:x', '夜里不碰的', ?1, '2026-12-09 22:00:00')",
            params![serde_json::to_string(&r).unwrap()],
        )
        .unwrap();
        let req = |reason: &str| OpenPassRequest { kind: None, target: "https://www.video.example.com/watch?v=1".into(), reason: reason.into() };
        assert!(open(&conn, req("  ")).is_err(), "没有理由不开");

        let (pass, session) = open(&conn, req("查一个拉伸动作")).unwrap();
        assert_eq!((pass.kind.as_str(), pass.target.as_str()), ("site", "video.example.com"));
        assert!(session.rules.sites[0].gray);

        // 再开一次 = 换理由，还是同一条
        let (again, session) = open(&conn, req("拉伸动作的第二个视频")).unwrap();
        assert_eq!(again.id, pass.id);
        assert_eq!(session.rules.sites[0].intent, "拉伸动作的第二个视频");

        let (closed, session) = close(&conn, &pass.id, "fairy").unwrap();
        assert_eq!(closed.close_reason.as_deref(), Some("fairy"));
        let session = session.unwrap();
        assert!(!session.rules.sites[0].gray && session.rules.sites[0].pass.is_none(), "收回后照原样拦");
        assert!(close(&conn, &pass.id, "fairy").unwrap().1.is_none(), "收过的再收不动规则");

        // 这一局结束，开着的小道跟着收
        let (open_pass, _) = open(&conn, OpenPassRequest { kind: Some("app".into()), target: "Chat.exe".into(), reason: "回一条工作消息".into() }).unwrap();
        close_for_session(&conn, "s1", "2026-12-09 23:00:00").unwrap();
        assert_eq!(get_pass(&conn, &open_pass.id).unwrap().unwrap().close_reason.as_deref(), Some("session"));
    }

    #[test]
    fn targets() {
        assert_eq!(host_of("https://www.Example.com:8080/a/b?x=1"), "example.com");
        assert_eq!(clean_app("C:/Games/Game.exe").unwrap(), "game.exe");
        for bad in ["title:a", "window|x|y", "*", ""] {
            assert!(clean_app(bad).is_err(), "{bad}");
        }
        assert_eq!(clean_site("https://www.video.example.com/a").unwrap(), "video.example.com");
        for bad in ["com", "*", "*.example.com"] {
            assert!(clean_site(bad).is_err(), "{bad}");
        }
        assert!(looks_like_site("video.example.com") && !looks_like_site("chat.exe") && !looks_like_site("chat"));
    }
}
