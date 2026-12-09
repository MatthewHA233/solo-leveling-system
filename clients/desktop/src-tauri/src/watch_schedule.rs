// ══════════════════════════════════════════════
// 协议志 · 监督规则到点自己执行（规则和名单的数据在 watch_rules.rs，计时计次在 watch_usage.rs，拦截在 protocol_watch.rs / focus_lock.rs）
//   每 20 秒算一次「此刻该管什么」（带计数的条目刚用满时 watch_usage.rs 会叫它马上算）：开着、有协议的条文在调用、
//   今天算数、现在在时段里的那几条规则，把它们的名单并成一局，交给 protocol.rs 的 rule_lock_sync 对齐
//   （没有就开一局、不该锁了就结束、名单变了就换一局）。
//   同一时间只有一局：手动开的局、浮岛带的锁正在进行时，这一轮不开，等它结束。主人今天手动结束过的同一版不再开。
//
//   怎么执行：
//     · 强度「普通」：「管哪些」（黑名单）里的拦，最小化违规窗口。
//     · 强度「锁屏」：选了「锁屏时还能用的」白名单，就只许用白名单里的（和 Solevup），别的都拦；没选白名单就和「普通」一样。
//       这一局盖满屏幕（cover，lock_screen.rs）：用白名单里的应用时锁屏让开，别的时候盖回来，不在白名单里的窗口照旧最小化。
//       几条锁屏规则同时在管，白名单取并集；黑名单里直接拦的再从白名单里去掉。
//       白名单里有网站时，浏览器本身放行（网站由扩展按白名单拦）。
//     · 强度「轻度」：不拦，名单里的东西到了前台发提醒（watch_usage.rs）；带限制的用完了才提醒，只交给 AI 的不提醒。
//     · 条目没定限制 = 黑名单里禁止、白名单里随便用；定了「交给 AI 管控」= 先放行，由灰色地带的判断模型盯着
//       （protocol_gray.rs，判断标准用那句初衷）。
//     · 定了次数、时长的条目由 watch_usage.rs 计时计次：没用完放行，用完了才进拦截名单（白名单里的用完了就从白名单拿掉）。
//       AI 管控定了「最长几分钟」的，当天用满了就不再交给 AI，直接拦。
//     · 同一样东西几条规则说法不一样时，黑名单取严（有一条说直接拦，就不交给 AI）。
//     · 应用分类按活动标签展开成挂了这个标签的应用（app_tag_links），只认标签本身，不带它的下级；计时按整个分类合起来算。
//     · 应用条目只认这台电脑平台的（watch_rules.rs PresetEntry.platform）；安卓的由手机自己执行，这里跳过。
// ══════════════════════════════════════════════

use chrono::{Datelike, Duration as ChronoDuration, Local, NaiveDate, NaiveDateTime, NaiveTime};
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use tauri::AppHandle;

use crate::db::Database;
use crate::protocol::{fmt_time, parse_time, AllowEntry, IslandLockWant, LockMode};
use crate::protocol_gray::BROWSERS;
use crate::protocol_watch::{apply_session, notify_changed};
use crate::watch_rules::{get_preset, rules_in_force, PresetEntry, RuleRecur, WatchPreset, WatchRule};
use crate::watch_usage::{self, Remind, Target, Watched};

const TICK: Duration = Duration::from_secs(20);
const MINUTES_PER_HOUR: u32 = 60;
const STRENGTH_LIGHT: &str = "light";
const STRENGTH_LOCK: &str = "lock";
const MODE_ALLOW: &str = "allow";
const KIND_APP: &str = "app";
const KIND_SITE: &str = "site";
const KIND_TAG: &str = "tag";
/// 这台电脑执行哪个平台的应用条目
const LOCAL_PLATFORM: &str = if cfg!(target_os = "macos") { "mac" } else { "windows" };

/// 这一天算不算数。几样循环是「或」的关系；一样都没选 = 每天
fn day_counts(recur: &RuleRecur, day: NaiveDate, anchor: NaiveDate) -> bool {
    let nothing_set = recur.weekdays.is_empty() && recur.every_days.is_none() && recur.month_days.is_empty();
    if nothing_set {
        return true;
    }
    let weekday = day.weekday().number_from_monday() as u8;
    let by_week = recur.weekdays.contains(&weekday);
    // 「每隔几天」从规则建出来的那天数起
    let by_interval = recur.every_days.is_some_and(|n| n > 0 && (day - anchor).num_days().rem_euclid(n) == 0);
    let by_month = recur.month_days.contains(&(day.day() as u8));
    by_week || by_interval || by_month
}

fn at_minute(day: NaiveDate, minute: i64) -> NaiveDateTime {
    let m = minute.clamp(0, 24 * 60 - 1) as u32;
    day.and_time(NaiveTime::from_hms_opt(m / MINUTES_PER_HOUR, m % MINUTES_PER_HOUR, 0).unwrap_or(NaiveTime::MIN))
}

/// 这条规则此刻在不在管；在管的话返回这一段从什么时候到什么时候。
/// 跨半夜的时段，后半夜算前一天的那一段（周五 23:30 到 7:00，周六凌晨还是周五那段）
fn active_window(rule: &WatchRule, anchor: NaiveDate, now: NaiveDateTime) -> Option<(NaiveDateTime, NaiveDateTime)> {
    let today = now.date();
    let tomorrow = today + ChronoDuration::days(1);
    let all_day = rule.start_min == 0 && rule.end_min == 0;
    if all_day {
        return day_counts(&rule.recur, today, anchor).then(|| (today.and_time(NaiveTime::MIN), tomorrow.and_time(NaiveTime::MIN)));
    }
    let start_today = at_minute(today, rule.start_min);
    let end_today = at_minute(today, rule.end_min);
    if rule.end_min > rule.start_min {
        return (now >= start_today && now < end_today && day_counts(&rule.recur, today, anchor)).then_some((start_today, end_today));
    }
    // 跨半夜
    if now >= start_today {
        return day_counts(&rule.recur, today, anchor).then(|| (start_today, at_minute(tomorrow, rule.end_min)));
    }
    if now < end_today {
        let yesterday = today - ChronoDuration::days(1);
        return day_counts(&rule.recur, yesterday, anchor).then(|| (at_minute(yesterday, rule.start_min), end_today));
    }
    None
}

/// 挂了这个活动标签的应用
fn apps_with_tag(conn: &Connection, tag_id: &str) -> Vec<String> {
    let Ok(id) = tag_id.parse::<i64>() else { return Vec::new() };
    let Ok(mut stmt) = conn.prepare("SELECT app FROM app_tag_links WHERE tag_id = ?1 ORDER BY app") else { return Vec::new() };
    stmt.query_map(params![id], |r| r.get::<_, String>(0))
        .map(|rows| rows.filter_map(|r| r.ok()).collect())
        .unwrap_or_default()
}

fn tag_name(conn: &Connection, tag_id: &str) -> Option<String> {
    let id = tag_id.parse::<i64>().ok()?;
    conn.query_row("SELECT leaf_name FROM activity_tags WHERE id = ?1", params![id], |r| r.get(0)).optional().ok().flatten()
}

/// 一个条目展开成的样子：计数用的键和叫法、匹配前台的目标、进名单的那几项（是不是网站, 写法）
struct Expanded {
    key: String,
    label: String,
    target: Target,
    items: Vec<(bool, String)>,
}

fn expand(conn: &Connection, e: &PresetEntry) -> Option<Expanded> {
    match e.kind.as_str() {
        KIND_APP if e.platform() != LOCAL_PLATFORM => None,
        KIND_APP => Some(Expanded {
            key: format!("app:{}", e.target.to_lowercase()),
            label: e.target.clone(),
            target: Target::Apps(vec![e.target.clone()]),
            items: vec![(false, e.target.clone())],
        }),
        KIND_SITE => Some(Expanded {
            key: format!("site:{}", e.target.to_lowercase()),
            label: e.target.clone(),
            target: Target::Site(e.target.clone()),
            items: vec![(true, e.target.clone())],
        }),
        KIND_TAG => {
            let apps = apps_with_tag(conn, &e.target);
            Some(Expanded {
                key: format!("tag:{}", e.target),
                label: tag_name(conn, &e.target).unwrap_or_else(|| "这一类应用".into()),
                target: Target::Apps(apps.clone()),
                items: apps.into_iter().map(|a| (false, a)).collect(),
            })
        }
        _ => None,
    }
}

fn watched_of(x: &Expanded, e: &PresetEntry, segment_start: NaiveDateTime) -> Watched {
    Watched { key: x.key.clone(), label: x.label.clone(), target: x.target.clone(), limits: e.limits.clone(), segment_start }
}

/// 并起来的一份名单：同一样东西只留一项；gray 两处都是灰色才算灰色
/// （黑名单里 = 有一条说直接拦就直接拦；白名单里 = 有一条说随便用就随便用）
#[derive(Default, Debug)]
struct List {
    apps: Vec<AllowEntry>,
    sites: Vec<AllowEntry>,
}

impl List {
    /// smart = 交给 AI 管控时那一项的初衷（None = 没交给 AI：黑名单里直接拦，白名单里直接放）
    fn add(&mut self, is_site: bool, rule: String, smart: Option<&str>) {
        let list = if is_site { &mut self.sites } else { &mut self.apps };
        match list.iter_mut().find(|e| e.rule.eq_ignore_ascii_case(&rule)) {
            Some(e) => match smart {
                Some(intent) if e.gray => e.intent = join_intent(&e.intent, intent),
                // 有一条没交给 AI，就按那一条
                _ => {
                    e.gray = false;
                    e.intent.clear();
                }
            },
            None => list.push(AllowEntry { rule, gray: smart.is_some(), intent: smart.unwrap_or("").trim().to_string(), pass: None }),
        }
    }

    /// 白名单减去黑名单：黑名单里直接拦的拿掉，交给 AI 的变成灰色（带上黑名单那一项的初衷）
    fn subtract(&mut self, block: &List) {
        for (mine, theirs) in [(&mut self.apps, &block.apps), (&mut self.sites, &block.sites)] {
            mine.retain(|e| !theirs.iter().any(|b| !b.gray && b.rule.eq_ignore_ascii_case(&e.rule)));
            for e in mine.iter_mut() {
                if let Some(b) = theirs.iter().find(|b| b.gray && b.rule.eq_ignore_ascii_case(&e.rule)) {
                    e.intent = if e.gray { join_intent(&e.intent, &b.intent) } else { b.intent.clone() };
                    e.gray = true;
                }
            }
        }
    }
}

/// 同一样东西几条规则都交给 AI、初衷不一样：几句都带上，用「；」隔开
fn join_intent(a: &str, b: &str) -> String {
    let b = b.trim();
    if a.is_empty() {
        return b.to_string();
    }
    if b.is_empty() || a.split('；').any(|x| x == b) {
        return a.to_string();
    }
    format!("{a}；{b}")
}

/// 这一轮算出来的：该开的局、要计数的条目、轻度规则要提醒的
struct Plan {
    want: Option<IslandLockWant>,
    watched: Vec<Watched>,
    reminds: Vec<Remind>,
}

/// 此刻该怎么管
fn plan_now(conn: &Connection, now: NaiveDateTime) -> Result<Plan, String> {
    let mut block = List::default();
    let mut allow: Option<List> = None;
    let mut intent = String::new();
    let mut watched: Vec<Watched> = Vec::new();
    let mut reminds: Vec<Remind> = Vec::new();
    let mut ids: Vec<String> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let mut end: Option<NaiveDateTime> = None;
    let mut stamp = DefaultHasher::new();
    let mut hard_apps: Vec<String> = Vec::new();
    let mut hard_sites: Vec<String> = Vec::new();

    for rule in rules_in_force(conn, now.date())? {
        let anchor = parse_time(&rule.created_at).map(|t| t.date()).unwrap_or_else(|| now.date());
        let Some((start, until)) = active_window(&rule, anchor, now) else { continue };
        let preset = rule.preset_id.as_deref().map(|id| get_preset(conn, id)).transpose()?.flatten();
        // 「管哪些」那一格放的若是白名单预设（界面上不会，接口能），当白名单用
        let main_is_allow = preset.as_ref().is_some_and(|p| p.mode == MODE_ALLOW);
        let entries = preset.as_ref().filter(|_| !main_is_allow).map(|p| p.entries.clone()).unwrap_or_default();

        if rule.strength == STRENGTH_LIGHT {
            for e in &entries {
                let Some(x) = expand(conn, e) else { continue };
                let counted = watch_usage::counted(&e.limits);
                if !counted && e.limits.smart.is_some() {
                    continue;
                }
                let w = watched_of(&x, e, start);
                if counted {
                    watched.push(w.clone());
                }
                reminds.push(Remind { watched: w, rule_name: rule.name.clone(), counted });
            }
            continue;
        }

        let lock_allow = if rule.strength == STRENGTH_LOCK {
            rule.allow_preset_id.as_deref().map(|id| get_preset(conn, id)).transpose()?.flatten()
        } else {
            None
        };
        let allow_presets: Vec<WatchPreset> =
            preset.iter().filter(|_| main_is_allow).cloned().chain(lock_allow).collect();
        if preset.is_none() && allow_presets.is_empty() {
            continue;
        }

        for e in &entries {
            let Some(x) = expand(conn, e) else { continue };
            if e.hard {
                for (is_site, item) in &x.items {
                    let list = if *is_site { &mut hard_sites } else { &mut hard_apps };
                    if !list.iter().any(|h| h.eq_ignore_ascii_case(item)) {
                        list.push(item.clone());
                    }
                }
            }
            let counted = watch_usage::counted(&e.limits);
            let over = if counted {
                let w = watched_of(&x, e, start);
                let over = watch_usage::over(&w, now);
                watched.push(w);
                over
            } else {
                None
            };
            // 计数的没用完：先放行（交给 AI 的照样交给 AI）
            if counted && over.is_none() && e.limits.smart.is_none() {
                continue;
            }
            let smart = e.limits.smart.as_ref().filter(|_| over.is_none()).map(|s| s.intent.as_str());
            if intent.is_empty() {
                intent = smart.unwrap_or("").to_string();
            }
            for (is_site, item) in x.items {
                block.add(is_site, item, smart);
            }
        }

        for ap in &allow_presets {
            let list = allow.get_or_insert_with(List::default);
            for e in &ap.entries {
                let Some(x) = expand(conn, e) else { continue };
                if watch_usage::counted(&e.limits) {
                    let w = watched_of(&x, e, start);
                    let over = watch_usage::over(&w, now);
                    watched.push(w);
                    if over.is_some() {
                        continue;
                    }
                }
                let smart = e.limits.smart.as_ref().map(|s| s.intent.as_str());
                if intent.is_empty() {
                    intent = smart.unwrap_or("").to_string();
                }
                for (is_site, item) in x.items {
                    list.add(is_site, item, smart);
                }
            }
            (&ap.id, &ap.updated_at).hash(&mut stamp);
        }

        (&rule.id, &rule.updated_at, preset.as_ref().map(|p| &p.updated_at)).hash(&mut stamp);
        ids.push(rule.id);
        names.push(rule.name);
        end = Some(end.map_or(until, |e| e.min(until)));
    }

    let (mode, list) = match allow {
        Some(mut list) => {
            // 白名单里有网站：浏览器本身得能打开，网站由扩展按白名单拦
            if !list.sites.is_empty() {
                for b in BROWSERS {
                    list.add(false, (*b).to_string(), None);
                }
            }
            list.subtract(&block);
            (LockMode::Allow, list)
        }
        None => (LockMode::Block, block),
    };
    let nothing = ids.is_empty() || (mode == LockMode::Block && list.apps.is_empty() && list.sites.is_empty());
    let want = (!nothing).then(|| {
        // 名单展开后的样子也算进版本：给应用换了分类、计数的刚用满，锁名单都要跟着换
        (mode == LockMode::Allow).hash(&mut stamp);
        // 盖不盖屏也算版本：没有锁屏那时开的局，升级后换成盖屏的
        ("cover", mode == LockMode::Allow).hash(&mut stamp);
        for e in list.apps.iter().chain(list.sites.iter()) {
            (&e.rule, e.gray, &e.intent).hash(&mut stamp);
        }
        ("hard", &hard_apps, &hard_sites).hash(&mut stamp);
        IslandLockWant {
            mode,
            // 白名单只来自锁屏强度：这一局盖满屏幕（lock_screen.rs）
            cover: mode == LockMode::Allow,
            island_id: ids.join("+"),
            name: names.join("、"),
            rev: format!("{:016x}", stamp.finish()),
            intent,
            apps: list.apps,
            sites: list.sites,
            end_at: end.map(fmt_time),
            hard_apps,
            hard_sites,
        }
    });
    Ok(Plan { want, watched, reminds })
}

impl Database {
    /// 把监督规则的锁对齐到此刻；返回值 = 局的状态有没有变
    async fn watch_rules_tick(&self) -> Result<bool, String> {
        let now = Local::now().naive_local();
        let plan = {
            let conn = self.conn.lock().await;
            watch_usage::load_once(&conn, now.date())?;
            let plan = plan_now(&conn, now)?;
            watch_usage::flush(&conn, now.date())?;
            plan
        };
        watch_usage::set_watched(plan.watched, plan.reminds);
        let outcome = self.rule_lock_sync(plan.want).await?;
        if outcome.changed {
            apply_session(outcome.session.as_ref());
        }
        Ok(outcome.changed)
    }
}

pub fn spawn_rule_scheduler(db: Arc<Database>, app: Arc<AppHandle>) {
    tauri::async_runtime::spawn(async move {
        loop {
            match db.watch_rules_tick().await {
                Ok(true) => notify_changed(&app),
                Ok(false) => {}
                Err(e) => log::warn!("[WatchRules] 对齐监督规则的锁失败: {e}"),
            }
            // 等下一轮；计数的条目刚用满（或歇够了）就提前醒
            let _ = tokio::time::timeout(TICK, watch_usage::wake().notified()).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(start_min: i64, end_min: i64, recur: RuleRecur) -> WatchRule {
        WatchRule {
            id: "r".into(), name: "早睡".into(), enabled: true, start_min, end_min, recur, strength: "normal".into(),
            preset_id: None, allow_preset_id: None, used_by: vec!["协议".into()],
            created_at: "2026-12-01 00:00:00".into(), updated_at: "2026-12-01 00:00:00".into(),
        }
    }

    fn at(s: &str) -> NaiveDateTime {
        parse_time(s).unwrap()
    }

    fn active_until(r: &WatchRule, anchor: NaiveDate, now: NaiveDateTime) -> Option<NaiveDateTime> {
        active_window(r, anchor, now).map(|(_, end)| end)
    }

    fn day(s: &str) -> NaiveDate {
        NaiveDate::parse_from_str(s, "%Y-%m-%d").unwrap()
    }

    // 2026-12-04 是周五，12-05 周六，12-06 周日
    const ANCHOR: &str = "2026-12-01";

    #[test]
    fn plain_range_is_active_inside_only() {
        let r = rule(12 * 60, 13 * 60, RuleRecur::default());
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-04 12:30:00")), Some(at("2026-12-04 13:00:00")));
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-04 13:00:00")), None);
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-04 11:59:59")), None);
    }

    #[test]
    fn overnight_range_spans_midnight() {
        let r = rule(23 * 60 + 30, 7 * 60, RuleRecur::default());
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-04 23:45:00")), Some(at("2026-12-05 07:00:00")));
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-05 06:00:00")), Some(at("2026-12-05 07:00:00")));
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-05 12:00:00")), None);
    }

    #[test]
    fn early_morning_belongs_to_the_day_before() {
        // 只管周五（5）：周五夜里到周六早上算数，周六夜里不算
        let r = rule(23 * 60 + 30, 7 * 60, RuleRecur { weekdays: vec![5], ..Default::default() });
        assert!(active_until(&r, day(ANCHOR), at("2026-12-05 03:00:00")).is_some(), "周六凌晨还是周五那段");
        assert!(active_until(&r, day(ANCHOR), at("2026-12-05 23:45:00")).is_none(), "周六夜里不算");
        assert!(active_until(&r, day(ANCHOR), at("2026-12-06 03:00:00")).is_none(), "周日凌晨是周六那段，不算");
    }

    #[test]
    fn all_day_runs_to_midnight() {
        let r = rule(0, 0, RuleRecur { weekdays: vec![5], ..Default::default() });
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-04 15:00:00")), Some(at("2026-12-05 00:00:00")));
        assert_eq!(active_until(&r, day(ANCHOR), at("2026-12-05 15:00:00")), None);
    }

    #[test]
    fn recur_kinds_are_alternatives() {
        let anchor = day(ANCHOR);
        assert!(day_counts(&RuleRecur::default(), day("2026-12-04"), anchor), "都没选 = 每天");
        let every_other = RuleRecur { every_days: Some(2), ..Default::default() };
        assert!(day_counts(&every_other, day("2026-12-03"), anchor) && !day_counts(&every_other, day("2026-12-04"), anchor));
        let mixed = RuleRecur { weekdays: vec![1], month_days: vec![4], ..Default::default() };
        assert!(day_counts(&mixed, day("2026-12-04"), anchor), "不是周一，但是 4 号");
        assert!(!day_counts(&mixed, day("2026-12-05"), anchor));
    }

    #[test]
    fn window_start_for_overnight_and_all_day() {
        let r = rule(23 * 60 + 30, 7 * 60, RuleRecur::default());
        assert_eq!(active_window(&r, day(ANCHOR), at("2026-12-05 06:00:00")), Some((at("2026-12-04 23:30:00"), at("2026-12-05 07:00:00"))));
        let all = rule(0, 0, RuleRecur::default());
        assert_eq!(active_window(&all, day(ANCHOR), at("2026-12-04 15:00:00")).map(|w| w.0), Some(at("2026-12-04 00:00:00")));
    }

    #[test]
    fn block_list_keeps_the_strict_one() {
        let mut l = List::default();
        l.add(false, "game.exe".into(), Some("只看攻略"));
        l.add(false, "GAME.exe".into(), None);
        assert_eq!(l.apps, vec![entry("game.exe", false, "")], "有一条说直接拦就直接拦");
    }

    #[test]
    fn each_gray_item_keeps_its_own_intent() {
        let mut l = List::default();
        l.add(true, "video.example.com".into(), Some("只看健身动作"));
        l.add(false, "reader.exe".into(), Some("只读专业书"));
        l.add(true, "video.example.com".into(), Some("查资料"));
        l.add(true, "video.example.com".into(), Some("查资料"));
        assert_eq!(l.sites, vec![entry("video.example.com", true, "只看健身动作；查资料")], "两条规则的初衷都带上，不重复");
        assert_eq!(l.apps, vec![entry("reader.exe", true, "只读专业书")]);
    }

    #[test]
    fn allow_list_drops_what_is_blocked() {
        let mut allow = List::default();
        allow.add(false, "notepad.exe".into(), None);
        allow.add(false, "chrome.exe".into(), None);
        allow.add(true, "docs.example.com".into(), None);
        let mut block = List::default();
        block.add(false, "chrome.exe".into(), None);
        block.add(true, "docs.example.com".into(), Some("只查文档"));
        allow.subtract(&block);
        assert_eq!(allow.apps, vec![entry("notepad.exe", false, "")]);
        assert_eq!(allow.sites, vec![entry("docs.example.com", true, "只查文档")], "交给 AI 的变成灰色，带上那一项的初衷");
    }

    fn entry(rule: &str, gray: bool, intent: &str) -> AllowEntry {
        AllowEntry { rule: rule.into(), gray, intent: intent.into(), pass: None }
    }
}
