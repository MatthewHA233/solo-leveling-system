// ══════════════════════════════════════════════
// 协议志 · 监督规则的计时计次（规则和名单在 watch_rules.rs，此刻该管什么在 watch_schedule.rs）
//   名单里定了次数 / 时长限制的条目，要知道它今天用了多久、打开了几次、这次连着用了多久，才知道此刻该不该拦。
//   watch_schedule.rs 每一轮把「此刻在管、带计数的条目」交到这里（set_watched）；这里每 2 秒看一眼前台：
//     · 应用：前台窗口的 exe（写法和拦截同一套，protocol_gray.rs app_matches）；应用分类 = 挂了这个标签的那几个应用，合起来算一份
//     · 网站：前台是浏览器时，看扩展报上来的当前网址（site_matches）
//   在前台就算在用，每看到一次记上距上一次看的那几秒。
//   次数：离开不到 1 分钟又回来算同一次。连续用：只算在前台的时间，离开够了要歇的那么久（没定歇多久就是 1 分钟）才从头算；
//   连续用满了就记下「歇到几点」，歇到之前一直拦着，歇着的时候不算连续用。
//   「当天」按本机日历，零点清零；「这一段里」从规则这一段开始的时刻算起。
//   次数用完的判法：用了的次数超过了算超；正好用到那么多次、而且这一次已经离开了，也算超（下一次一打开就拦）。
//   超没超一变（比如刚用满），马上叫 watch_schedule.rs 重算一轮，不等 20 秒。
//   用量存在表 watch_usage（一个条目一天一行），每一轮对齐时存一次，重启接着算。只在这台电脑上，不进同步。
//   轻度强度的规则不拦，只提醒：名单里的东西到了前台（带限制的超了以后）发一条通知，同一样 10 分钟最多一条。
// ══════════════════════════════════════════════

use chrono::{Duration as ChronoDuration, Local, NaiveDate, NaiveDateTime};
use rusqlite::{params, Connection};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tauri::AppHandle;
use tokio::sync::Notify;

use crate::focus_lock;
use crate::protocol::{fmt_time, parse_time};
use crate::protocol_gray::{app_matches, site_matches, BROWSERS};
use crate::protocol_watch::notify;
use crate::watch_rules::EntryLimits;

const SAMPLE: Duration = Duration::from_secs(2);
const IDLE: Duration = Duration::from_secs(5);
/// 两次采样之间最多记多少秒（电脑睡过去又醒来，睡着的时间不能算成在用）
const MAX_STEP_SECS: i64 = 6;
/// 离开不到这么久又回来，算同一次
const OPEN_GAP_SECS: i64 = 60;
const REMIND_COOLDOWN: Duration = Duration::from_secs(10 * 60);
/// 打开的时刻留多久（「这一段」可能从昨晚开始）
const KEEP_OPENS_HOURS: i64 = 36;
/// 表里的用量留几天
const KEEP_DAYS: i64 = 30;
const SECS_PER_MIN: i64 = 60;

/// 一个条目管的是什么
#[derive(Debug, Clone, PartialEq)]
pub enum Target {
    /// 应用（exe 名等，应用分类展开成好几个）
    Apps(Vec<String>),
    Site(String),
}

/// 一个带计数限制的条目（某条规则里的）
#[derive(Debug, Clone)]
pub struct Watched {
    /// app:<exe> / site:<域名> / tag:<标签 id>：同一个键的用量是一份
    pub key: String,
    /// 通知里怎么叫它
    pub label: String,
    pub target: Target,
    pub limits: EntryLimits,
    /// 这条规则这一段从什么时候开始
    pub segment_start: NaiveDateTime,
}

/// 轻度规则里的一项：到了前台就提醒；counted = 带限制的，超了才提醒
#[derive(Debug, Clone)]
pub struct Remind {
    pub watched: Watched,
    pub rule_name: String,
    pub counted: bool,
}

/// 一个条目的用量
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Usage {
    /// seconds 是哪一天的
    pub day: Option<NaiveDate>,
    pub seconds: i64,
    /// 每一次打开的时刻（最近 36 小时的）
    pub opens: Vec<NaiveDateTime>,
    pub last_seen: Option<NaiveDateTime>,
    /// 这一次连续用了几秒（只算在前台的）
    pub streak_secs: i64,
    pub rest_until: Option<NaiveDateTime>,
}

/// 这一项有没有要计数的限制
pub fn counted(l: &EntryLimits) -> bool {
    l.streak_use_min.is_some()
        || l.session_times.is_some()
        || l.day_minutes.is_some()
        || l.day_times.is_some()
        || l.smart.as_ref().is_some_and(|s| s.max_minutes.is_some())
}

/// 连续用要离开多久才算断：歇多久（没定就是 1 分钟）
fn streak_break_secs(l: &EntryLimits) -> i64 {
    l.streak_rest_min.map_or(OPEN_GAP_SECS, |m| m * SECS_PER_MIN).max(OPEN_GAP_SECS)
}

/// 记一次「它在前台」。step = 距上一次采样过了几秒；limits = 管着这个键的那几项的限制
pub fn observe(u: &mut Usage, limits: &[&EntryLimits], now: NaiveDateTime, step: i64) {
    let today = now.date();
    if u.day != Some(today) {
        u.day = Some(today);
        u.seconds = 0;
    }
    let gap = u.last_seen.map(|t| (now - t).num_seconds());
    if gap.map_or(true, |g| g >= OPEN_GAP_SECS) {
        u.opens.push(now);
    }
    let step = step.clamp(0, MAX_STEP_SECS);
    u.seconds += step;
    u.last_seen = Some(now);

    let resting = u.rest_until.is_some_and(|r| r > now);
    let break_secs = limits.iter().map(|l| streak_break_secs(l)).max().unwrap_or(OPEN_GAP_SECS);
    if resting || gap.map_or(true, |g| g >= break_secs) {
        u.streak_secs = 0;
    }
    if !resting {
        u.streak_secs += step;
        // 连续用满了：记下歇到几点，连续从头算
        for l in limits {
            let Some(use_min) = l.streak_use_min else { continue };
            if u.streak_secs >= use_min * SECS_PER_MIN {
                let rest = l.streak_rest_min.unwrap_or(use_min);
                let until = now + ChronoDuration::minutes(rest);
                u.rest_until = Some(u.rest_until.map_or(until, |r| r.max(until)));
                u.streak_secs = 0;
            }
        }
    }
    u.opens.retain(|t| now - *t < ChronoDuration::hours(KEEP_OPENS_HOURS));
}

/// 此刻超没超：超了返回一句为什么（通知、日志用）
pub fn over_limit(l: &EntryLimits, u: &Usage, now: NaiveDateTime, segment_start: NaiveDateTime) -> Option<String> {
    let today = now.date();
    if l.streak_use_min.is_some() {
        if let Some(until) = u.rest_until.filter(|r| *r > now) {
            return Some(format!("连续用够了，歇到 {}", until.format("%H:%M")));
        }
    }
    let seconds = if u.day == Some(today) { u.seconds } else { 0 };
    if let Some(m) = l.day_minutes.filter(|m| seconds >= m * SECS_PER_MIN) {
        return Some(format!("今天的 {m} 分钟用完了"));
    }
    if let Some(m) = l.smart.as_ref().and_then(|s| s.max_minutes).filter(|m| seconds >= m * SECS_PER_MIN) {
        return Some(format!("今天最长 {m} 分钟，用完了"));
    }
    let in_use = u.last_seen.is_some_and(|t| (now - t).num_seconds() < OPEN_GAP_SECS);
    let used_up = |limit: i64, count: usize| {
        let count = count as i64;
        count > limit || (count == limit && !in_use)
    };
    if let Some(n) = l.day_times {
        if used_up(n, u.opens.iter().filter(|t| t.date() == today).count()) {
            return Some(format!("今天的 {n} 次用完了"));
        }
    }
    if let Some(n) = l.session_times {
        if used_up(n, u.opens.iter().filter(|t| **t >= segment_start).count()) {
            return Some(format!("这一段的 {n} 次用完了"));
        }
    }
    None
}

// ── 共享状态（调度那一轮写名单、读用量；采样每 2 秒写用量）──

#[derive(Default)]
struct State {
    watched: Vec<Watched>,
    reminds: Vec<Remind>,
    usage: HashMap<String, Usage>,
    dirty: HashSet<String>,
    loaded: bool,
    last_sample: Option<Instant>,
    last_remind: HashMap<String, Instant>,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State::default()))
}

/// 超没超刚变过：叫调度马上重算一轮
pub fn wake() -> &'static Notify {
    static WAKE: OnceLock<Notify> = OnceLock::new();
    WAKE.get_or_init(Notify::new)
}

/// 调度这一轮算出来的：要计数的条目、轻度规则要提醒的
pub fn set_watched(watched: Vec<Watched>, reminds: Vec<Remind>) {
    let mut st = state().lock().unwrap();
    st.watched = watched;
    st.reminds = reminds;
}

/// 这个条目此刻超没超
pub fn over(w: &Watched, now: NaiveDateTime) -> Option<String> {
    let st = state().lock().unwrap();
    let usage = st.usage.get(&w.key).cloned().unwrap_or_default();
    over_limit(&w.limits, &usage, now, w.segment_start)
}

// ── 存取 ──

pub(crate) fn init_usage_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS watch_usage (
            day TEXT NOT NULL,
            key TEXT NOT NULL,
            seconds INTEGER NOT NULL DEFAULT 0,
            opens TEXT NOT NULL DEFAULT '[]',
            last_seen TEXT,
            streak_secs INTEGER NOT NULL DEFAULT 0,
            rest_until TEXT,
            PRIMARY KEY (day, key)
        );",
    )
    .map_err(|e| format!("创建监督用量表失败: {e}"))
}

fn parse_opt(s: Option<String>) -> Option<NaiveDateTime> {
    s.as_deref().and_then(parse_time)
}

/// 启动后第一轮：把最近两天的用量读回来（每个键取最近的那一天）
pub fn load_once(conn: &Connection, today: NaiveDate) -> Result<(), String> {
    if state().lock().unwrap().loaded {
        return Ok(());
    }
    let since = (today - ChronoDuration::days(1)).format("%Y-%m-%d").to_string();
    let mut stmt = conn
        .prepare("SELECT day, key, seconds, opens, last_seen, streak_secs, rest_until FROM watch_usage WHERE day >= ?1 ORDER BY day")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![since], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, String>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, i64>(5)?,
                r.get::<_, Option<String>>(6)?,
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut usage = HashMap::new();
    for (day, key, seconds, opens, last_seen, streak_secs, rest_until) in rows.filter_map(|r| r.ok()) {
        let opens: Vec<String> = serde_json::from_str(&opens).unwrap_or_default();
        usage.insert(key, Usage {
            day: NaiveDate::parse_from_str(&day, "%Y-%m-%d").ok(),
            seconds,
            opens: opens.iter().filter_map(|s| parse_time(s)).collect(),
            last_seen: parse_opt(last_seen),
            streak_secs,
            rest_until: parse_opt(rest_until),
        });
    }
    let mut st = state().lock().unwrap();
    st.usage = usage;
    st.loaded = true;
    Ok(())
}

/// 把这一轮变过的用量存进表，顺手清掉太旧的
pub fn flush(conn: &Connection, today: NaiveDate) -> Result<(), String> {
    let rows: Vec<(String, Usage)> = {
        let mut st = state().lock().unwrap();
        let keys: Vec<String> = st.dirty.drain().collect();
        keys.into_iter().filter_map(|k| st.usage.get(&k).cloned().map(|u| (k, u))).collect()
    };
    for (key, u) in rows {
        let Some(day) = u.day else { continue };
        let opens: Vec<String> = u.opens.iter().map(|t| fmt_time(*t)).collect();
        conn.execute(
            "INSERT OR REPLACE INTO watch_usage (day, key, seconds, opens, last_seen, streak_secs, rest_until)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                day.format("%Y-%m-%d").to_string(),
                key,
                u.seconds,
                serde_json::to_string(&opens).unwrap_or_else(|_| "[]".into()),
                u.last_seen.map(fmt_time),
                u.streak_secs,
                u.rest_until.map(fmt_time),
            ],
        )
        .map_err(|e| e.to_string())?;
    }
    let cutoff = (today - ChronoDuration::days(KEEP_DAYS)).format("%Y-%m-%d").to_string();
    conn.execute("DELETE FROM watch_usage WHERE day < ?1", params![cutoff]).map_err(|e| e.to_string())?;
    Ok(())
}

// ── 采样 ──

/// 此刻前台是什么：应用（小写 exe）、标题、浏览器在前台时的网址（host, host+路径）
struct Front {
    app: String,
    title: String,
    site: Option<(String, String)>,
}

fn front_now() -> Option<Front> {
    let fg = focus_lock::foreground_window()?;
    let site = BROWSERS
        .contains(&fg.app.as_str())
        .then(focus_lock::active_tab)
        .flatten()
        .and_then(|tab| url::Url::parse(&tab.url).ok())
        .map(|url| {
            let host = url.host_str().unwrap_or("").to_lowercase();
            let path = format!("{host}{}{}", url.path(), url.query().map(|q| format!("?{q}")).unwrap_or_default()).to_lowercase();
            (host, path)
        });
    Some(Front { app: fg.app, title: fg.title, site })
}

fn matches(target: &Target, front: &Front) -> bool {
    match target {
        Target::Apps(rules) => rules.iter().any(|r| app_matches(r, &front.app, &front.title)),
        Target::Site(rule) => front.site.as_ref().is_some_and(|(host, path)| site_matches(rule, host, path)),
    }
}

/// 看一眼前台，记用量；返回要发的提醒（标题, 正文）和超没超有没有变
fn sample_once(now: NaiveDateTime) -> (Vec<(String, String)>, bool) {
    let front = front_now();
    let mut st = state().lock().unwrap();
    let step = st.last_sample.map_or(0, |t| (t.elapsed().as_millis() as i64 + 500) / 1000);
    st.last_sample = Some(Instant::now());
    let Some(front) = front else { return (Vec::new(), false) };

    let mut flipped = false;
    let watched = st.watched.clone();
    let keys: HashSet<&str> = watched.iter().map(|w| w.key.as_str()).collect();
    for key in keys {
        let group: Vec<&Watched> = watched.iter().filter(|w| w.key == key).collect();
        if !matches(&group[0].target, &front) {
            continue;
        }
        let limits: Vec<&EntryLimits> = group.iter().map(|w| &w.limits).collect();
        let usage = st.usage.entry(key.to_string()).or_default();
        let before = group.iter().any(|w| over_limit(&w.limits, usage, now, w.segment_start).is_some());
        observe(usage, &limits, now, step);
        let after = group.iter().any(|w| over_limit(&w.limits, usage, now, w.segment_start).is_some());
        flipped |= before != after;
        st.dirty.insert(key.to_string());
    }

    let mut notes = Vec::new();
    let reminds = st.reminds.clone();
    for r in reminds {
        if !matches(&r.watched.target, &front) {
            continue;
        }
        let why = if r.counted {
            let usage = st.usage.get(&r.watched.key).cloned().unwrap_or_default();
            match over_limit(&r.watched.limits, &usage, now, r.watched.segment_start) {
                Some(why) => why,
                None => continue,
            }
        } else {
            "在名单里".to_string()
        };
        let quiet = st.last_remind.get(&r.watched.key).is_some_and(|t| t.elapsed() < REMIND_COOLDOWN);
        if quiet {
            continue;
        }
        st.last_remind.insert(r.watched.key.clone(), Instant::now());
        notes.push(("协议 · 提醒".to_string(), format!("「{}」{}（「{}」只提醒，不拦）", r.watched.label, why, r.rule_name)));
    }
    (notes, flipped)
}

pub fn spawn_usage_sampler(app: Arc<AppHandle>) {
    tauri::async_runtime::spawn(async move {
        loop {
            let busy = {
                let mut st = state().lock().unwrap();
                let busy = !st.watched.is_empty() || !st.reminds.is_empty();
                if !busy {
                    st.last_sample = None;
                }
                busy
            };
            if !busy {
                tokio::time::sleep(IDLE).await;
                continue;
            }
            let (notes, flipped) = sample_once(Local::now().naive_local());
            for (title, body) in notes {
                notify(app.as_ref(), &title, &body);
            }
            if flipped {
                wake().notify_one();
            }
            tokio::time::sleep(SAMPLE).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watch_rules::SmartLimit;

    fn at(s: &str) -> NaiveDateTime {
        parse_time(s).unwrap()
    }

    /// 从 from 起每 2 秒在前台一次，连着 secs 秒
    fn use_for(u: &mut Usage, l: &EntryLimits, from: &str, secs: i64) -> NaiveDateTime {
        let start = at(from);
        let mut t = start;
        let mut first = true;
        while (t - start).num_seconds() < secs {
            observe(u, &[l], t, if first { 0 } else { 2 });
            first = false;
            t += ChronoDuration::seconds(2);
        }
        t - ChronoDuration::seconds(2)
    }

    #[test]
    fn day_minutes_add_up_and_reset_at_midnight() {
        let l = EntryLimits { day_minutes: Some(1), ..Default::default() };
        let mut u = Usage::default();
        let seg = at("2026-12-09 00:00:00");
        let end = use_for(&mut u, &l, "2026-12-09 10:00:00", 40);
        assert!(over_limit(&l, &u, end, seg).is_none());
        let end = use_for(&mut u, &l, "2026-12-09 11:00:00", 30);
        assert!(over_limit(&l, &u, end, seg).is_some(), "两段加起来过了 1 分钟");
        assert!(over_limit(&l, &u, at("2026-12-10 08:00:00"), at("2026-12-10 00:00:00")).is_none(), "第二天清零");
    }

    #[test]
    fn opens_split_by_a_minute_away() {
        let l = EntryLimits { day_times: Some(2), ..Default::default() };
        let mut u = Usage::default();
        let seg = at("2026-12-09 00:00:00");
        use_for(&mut u, &l, "2026-12-09 10:00:00", 10);
        use_for(&mut u, &l, "2026-12-09 10:00:30", 10);
        assert_eq!(u.opens.len(), 1, "离开不到 1 分钟算同一次");
        let end = use_for(&mut u, &l, "2026-12-09 10:05:00", 10);
        assert_eq!(u.opens.len(), 2);
        assert!(over_limit(&l, &u, end, seg).is_none(), "第 2 次还在用，不拦");
        assert!(over_limit(&l, &u, at("2026-12-09 10:07:00"), seg).is_some(), "第 2 次用完离开了，下一次就拦");
    }

    #[test]
    fn session_times_count_from_segment_start() {
        let l = EntryLimits { session_times: Some(1), ..Default::default() };
        let mut u = Usage::default();
        use_for(&mut u, &l, "2026-12-09 21:00:00", 10);
        let seg = at("2026-12-09 22:00:00");
        assert!(over_limit(&l, &u, at("2026-12-09 22:30:00"), seg).is_none(), "这一段之前打开的不算");
        use_for(&mut u, &l, "2026-12-09 22:40:00", 10);
        assert!(over_limit(&l, &u, at("2026-12-09 22:50:00"), seg).is_some());
    }

    #[test]
    fn streak_forces_rest_then_starts_over() {
        let l = EntryLimits { streak_use_min: Some(1), streak_rest_min: Some(5), ..Default::default() };
        let mut u = Usage::default();
        let seg = at("2026-12-09 00:00:00");
        let end = use_for(&mut u, &l, "2026-12-09 10:00:00", 62);
        assert_eq!(u.rest_until, Some(end + ChronoDuration::minutes(5)));
        assert!(over_limit(&l, &u, end, seg).is_some(), "连续用满 1 分钟，歇着");
        // 歇着的时候一直想打开：不算连续用
        let tried = use_for(&mut u, &l, "2026-12-09 10:02:00", 20);
        assert_eq!(u.streak_secs, 0);
        assert!(over_limit(&l, &u, tried, seg).is_some());
        assert!(over_limit(&l, &u, at("2026-12-09 10:07:00"), seg).is_none(), "歇够了放开");
        let again = use_for(&mut u, &l, "2026-12-09 10:08:00", 30);
        assert!(over_limit(&l, &u, again, seg).is_none(), "从头算，30 秒还没满");
    }

    #[test]
    fn short_break_does_not_reset_streak() {
        let l = EntryLimits { streak_use_min: Some(2), streak_rest_min: Some(10), ..Default::default() };
        let mut u = Usage::default();
        use_for(&mut u, &l, "2026-12-09 10:00:00", 70);
        // 走开 3 分钟（不到要歇的 10 分钟），回来接着算连续；走开的时间不算在用
        let back = use_for(&mut u, &l, "2026-12-09 10:04:10", 30);
        assert!(u.rest_until.is_none() && u.streak_secs >= 90, "离开不够久，连续没断，也没把走开的 3 分钟算进去");
        let end = use_for(&mut u, &l, "2026-12-09 10:04:42", 30);
        assert!(u.rest_until.is_some_and(|r| r > end), "两段加起来满 2 分钟，歇着");
        let _ = back;
    }

    #[test]
    fn smart_max_minutes_counts_the_day() {
        let l = EntryLimits { smart: Some(SmartLimit { intent: "查资料".into(), max_minutes: Some(1) }), ..Default::default() };
        assert!(counted(&l));
        let mut u = Usage::default();
        let end = use_for(&mut u, &l, "2026-12-09 10:00:00", 64);
        assert!(over_limit(&l, &u, end, at("2026-12-09 00:00:00")).is_some());
        let plain = EntryLimits { smart: Some(SmartLimit { intent: "查资料".into(), max_minutes: None }), ..Default::default() };
        assert!(!counted(&plain), "只交给 AI、没定最长的不用计数");
    }

    #[test]
    fn sleep_gap_is_not_counted_as_use() {
        let l = EntryLimits { day_minutes: Some(10), ..Default::default() };
        let mut u = Usage::default();
        observe(&mut u, &[&l], at("2026-12-09 10:00:00"), 0);
        observe(&mut u, &[&l], at("2026-12-09 11:00:00"), 3600);
        assert_eq!(u.seconds, MAX_STEP_SECS);
    }
}
