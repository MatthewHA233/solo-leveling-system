// ══════════════════════════════════════════════
// 协议志 · 监督规则到点自己执行（规则和名单的数据在 watch_rules.rs，拦截在 protocol_watch.rs / focus_lock.rs）
//   每 20 秒算一次「此刻该管什么」：开着、有协议的条文在调用、今天算数、现在在时段里的那几条规则，
//   把它们黑名单里的条目并成一份锁名单，交给 protocol.rs 的 rule_lock_sync 对齐（没有就开一局、不该锁了就结束、名单变了就换一局）。
//   同一时间只有一局：手动开的局、浮岛带的锁正在进行时，这一轮不开，等它结束。主人今天手动结束过的同一版不再开。
//
//   现在执行到哪：
//     · 强度「普通」「锁屏」都按最小化违规窗口执行（锁屏的关不掉的桌面、白名单还没做）；「轻度」只提醒还没做，暂时不执行。
//     · 条目没定限制 = 禁止，拦；定了「交给 AI 管控」= 先放行，由灰色地带的判断模型盯着（protocol_gray.rs，判断标准用那句初衷）。
//     · 定了次数、时长这类限制的条目还没有计数器，暂时不拦。
//     · 应用分类按活动标签展开成挂了这个标签的应用（app_tag_links），只认标签本身，不带它的下级。
// ══════════════════════════════════════════════

use chrono::{Datelike, Duration as ChronoDuration, Local, NaiveDate, NaiveDateTime, NaiveTime};
use rusqlite::{params, Connection};
use std::collections::hash_map::DefaultHasher;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};
use std::sync::Arc;
use std::time::Duration;

use tauri::AppHandle;

use crate::db::Database;
use crate::protocol::{fmt_time, parse_time, AllowEntry, IslandLockWant};
use crate::protocol_watch::{apply_session, notify_changed};
use crate::watch_rules::{get_preset, rules_in_force, PresetEntry, RuleRecur, WatchRule};

const TICK: Duration = Duration::from_secs(20);
const MINUTES_PER_HOUR: u32 = 60;
const STRENGTH_LIGHT: &str = "light";
const KIND_APP: &str = "app";
const KIND_SITE: &str = "site";
const KIND_TAG: &str = "tag";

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

/// 这条规则此刻在不在管；在管的话返回这一段到什么时候结束。
/// 跨半夜的时段，后半夜算前一天的那一段（周五 23:30 到 7:00，周六凌晨还是周五那段）
fn active_until(rule: &WatchRule, anchor: NaiveDate, now: NaiveDateTime) -> Option<NaiveDateTime> {
    let today = now.date();
    let tomorrow = today + ChronoDuration::days(1);
    let all_day = rule.start_min == 0 && rule.end_min == 0;
    if all_day {
        return day_counts(&rule.recur, today, anchor).then(|| tomorrow.and_time(NaiveTime::MIN));
    }
    let start_today = at_minute(today, rule.start_min);
    let end_today = at_minute(today, rule.end_min);
    if rule.end_min > rule.start_min {
        return (now >= start_today && now < end_today && day_counts(&rule.recur, today, anchor)).then_some(end_today);
    }
    // 跨半夜
    if now >= start_today {
        return day_counts(&rule.recur, today, anchor).then(|| at_minute(tomorrow, rule.end_min));
    }
    if now < end_today {
        let yesterday = today - ChronoDuration::days(1);
        return day_counts(&rule.recur, yesterday, anchor).then_some(end_today);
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

/// 一个条目此刻怎么执行：None = 现在还拦不了（定了次数 / 时长的限制，计数器还没做）；Some(gray) = 进锁名单，gray 的交给判断模型
fn entry_mode(entry: &PresetEntry) -> Option<bool> {
    let l = &entry.limits;
    if l.smart.is_some() {
        return Some(true);
    }
    let counted = l.streak_use_min.is_some() || l.session_times.is_some() || l.day_minutes.is_some() || l.day_times.is_some();
    (!counted).then_some(false)
}

struct Merged {
    apps: Vec<AllowEntry>,
    sites: Vec<AllowEntry>,
    intent: String,
}

fn merge_entries(conn: &Connection, entries: &[PresetEntry], into: &mut Merged, seen: &mut HashSet<(bool, String)>) {
    for e in entries {
        let Some(gray) = entry_mode(e) else { continue };
        if gray && into.intent.is_empty() {
            if let Some(smart) = &e.limits.smart {
                into.intent = smart.intent.clone();
            }
        }
        let (is_site, targets) = match e.kind.as_str() {
            KIND_SITE => (true, vec![e.target.clone()]),
            KIND_APP => (false, vec![e.target.clone()]),
            KIND_TAG => (false, apps_with_tag(conn, &e.target)),
            _ => continue,
        };
        for target in targets {
            if seen.insert((is_site, target.to_lowercase())) {
                let item = AllowEntry { rule: target, gray };
                if is_site { into.sites.push(item) } else { into.apps.push(item) }
            }
        }
    }
}

/// 此刻该锁的东西；没有哪条规则在管（或者管的东西现在都拦不了）返回 None
fn want_now(conn: &Connection, now: NaiveDateTime) -> Result<Option<IslandLockWant>, String> {
    let mut merged = Merged { apps: Vec::new(), sites: Vec::new(), intent: String::new() };
    let mut seen = HashSet::new();
    let mut ids: Vec<String> = Vec::new();
    let mut names: Vec<String> = Vec::new();
    let mut end: Option<NaiveDateTime> = None;
    let mut stamp = DefaultHasher::new();

    for rule in rules_in_force(conn, now.date())? {
        if rule.strength == STRENGTH_LIGHT {
            continue;
        }
        let anchor = parse_time(&rule.created_at).map(|t| t.date()).unwrap_or_else(|| now.date());
        let Some(until) = active_until(&rule, anchor, now) else { continue };
        let Some(preset) = rule.preset_id.as_deref().map(|id| get_preset(conn, id)).transpose()?.flatten() else { continue };
        merge_entries(conn, &preset.entries, &mut merged, &mut seen);
        (&rule.id, &rule.updated_at, &preset.updated_at).hash(&mut stamp);
        ids.push(rule.id);
        names.push(rule.name);
        end = Some(end.map_or(until, |e| e.min(until)));
    }

    if merged.apps.is_empty() && merged.sites.is_empty() {
        return Ok(None);
    }
    // 名单展开后的样子也算进版本：给应用换了分类，锁名单要跟着换
    for e in merged.apps.iter().chain(merged.sites.iter()) {
        (&e.rule, e.gray).hash(&mut stamp);
    }
    Ok(Some(IslandLockWant {
        island_id: ids.join("+"),
        name: names.join("、"),
        rev: format!("{:016x}", stamp.finish()),
        intent: merged.intent,
        apps: merged.apps,
        sites: merged.sites,
        end_at: end.map(fmt_time),
    }))
}

impl Database {
    /// 把监督规则的锁对齐到此刻；返回值 = 局的状态有没有变
    async fn watch_rules_tick(&self) -> Result<bool, String> {
        let want = {
            let conn = self.conn.lock().await;
            want_now(&conn, Local::now().naive_local())?
        };
        let outcome = self.rule_lock_sync(want).await?;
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
            tokio::time::sleep(TICK).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watch_rules::{EntryLimits, SmartLimit};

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
    fn entries_with_counters_are_not_enforced_yet() {
        let e = |limits: EntryLimits| PresetEntry { kind: "app".into(), target: "x.exe".into(), limits };
        assert_eq!(entry_mode(&e(EntryLimits::default())), Some(false), "没定限制 = 禁止");
        let smart = EntryLimits { smart: Some(SmartLimit { intent: "只看和手头的事有关的".into(), max_minutes: None }), ..Default::default() };
        assert_eq!(entry_mode(&e(smart)), Some(true), "交给判断模型");
        assert_eq!(entry_mode(&e(EntryLimits { day_minutes: Some(20), ..Default::default() })), None, "计数的还拦不了");
    }
}
