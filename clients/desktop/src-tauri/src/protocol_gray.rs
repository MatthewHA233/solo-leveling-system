// ══════════════════════════════════════════════
// 协议志 · 灰色地带的实时判断（决策模型，见 jev.rs；用哪个模型看模型库的 protocol_gray 绑定）
//   灰色条目（监督规则里交给「智能弹性 AI 管控」的、浮岛锁里标灰的）在前台时，问 Jev「这段内容和初衷的关系」：
//   · 初衷按前台命中的那一项：监督规则那一项写的那句（几条规则都管它就几句一起）；那一项没写，按这一局的用意
//   · 先按标题判（protocol_gray）；标题判下来没把握，再截当前窗口看图判一次（protocol_gray_vision），用看图的结果
//     （截图只在灰色条目在前台时截、只在内存里、不落盘；图片放在 state 的 content parts 里，见 jev::DecideState）
//   · 标题一变就判；同一标题每 60 秒复判一次；任意两次至少隔 10 秒（省钱、不刷屏）
//   · 有把握 = 选中项概率 ≥ 0.8 且 Jev 的把握度 ≥ 0.75
//     （实测：原神全剧情 1.00 / 1.00；程序员 vlog 0.81 / 0.72、Claude Code 搞笑 0.71 / 0.56 都算没把握）
//   · 有把握的「娱乐」连续 2 次 → 轻声提醒；连续 4 次起 → 把这个窗口最小化（收紧）
//     判成「直接服务」清零；没把握的、「沾边」的不加不减；离开灰色内容也清零。单次判断绝不惩罚
//   · 每次判断都记进 protocol_judgments（复盘用）
//   · 开着小道的那一项（protocol_pass.rs）另算：判断标准是开小道时的理由，不提醒也不收窗口；
//     有把握是跑偏的第 1 次 → 发事件给前端，让 Fairy 来问主人是不是判断错了；连着 PASS_CLOSE_AT 次 → 收回小道
//   只有灰色条目在前台时，窗口 / 网页标题才会发出去；独立于拦截循环跑，网络慢也不耽误拦截
// ══════════════════════════════════════════════

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::db::Database;
use crate::focus_lock;
use crate::jev::{self, ChoiceOutcome, DecideState, RELATION_ADJACENT, RELATION_OFF_TASK, RELATION_ON_TASK};
use crate::protocol::{NewJudgment, ProtocolSession};
use crate::protocol_watch::notify;

const TICK: Duration = Duration::from_secs(1);
const MIN_GAP: Duration = Duration::from_secs(10);
const REJUDGE_AFTER: Duration = Duration::from_secs(60);
const SURE_PROBABILITY: f64 = 0.8;
const SURE_CONFIDENCE: f64 = 0.75;
/// 看图判断发出去的截图：最长边 / JPEG 质量
const SHOT_SIDE: u32 = 768;
const SHOT_QUALITY: u8 = 80;
const WARN_AT: u32 = 2;
const SQUEEZE_AT: u32 = 4;
/// 小道：连着几次有把握的跑偏就收回（第 1 次先让 Fairy 问）
const PASS_CLOSE_AT: u32 = 4;
/// 小道跑偏了 / 被收回了，前端据此让 Fairy 开口（lib/protocol-pass.ts）
pub const PASS_EVENT: &str = "protocol:pass-event";

#[derive(Clone, Serialize)]
struct PassEvent<'a> {
    /// drift = 看起来跑偏了，去问主人 / closed = 连着跑偏，已经收回
    kind: &'a str,
    pass_id: &'a str,
    target: &'a str,
    reason: &'a str,
    title: &'a str,
}
/// 扩展上报的标签页只在前台是这些浏览器时才有意义
pub(crate) const BROWSERS: &[&str] = &["chrome.exe", "msedge.exe"];

/// 现在前台的灰色内容
struct GrayTarget {
    app: String,
    title: String,
    host: Option<String>,
    /// 命中的那一项自己的初衷（空 = 按这一局的用意）
    intent: String,
    /// 这一项是开着的小道：小道的 id
    pass: Option<String>,
}

/// 名单里一项灰色的
struct GrayEntry {
    rule: String,
    intent: String,
    pass: Option<String>,
}

impl GrayTarget {
    fn key(&self) -> String {
        format!("{}|{}", self.host.as_deref().unwrap_or(&self.app), self.title)
    }

    /// 发给 Jev 的「当前窗口」：网页带上站点，判断更稳
    fn describe(&self) -> String {
        match &self.host {
            Some(h) => format!("{}（{h}）", self.title),
            None => self.title.clone(),
        }
    }
}

// ── 规则匹配（和专注锁 / 扩展同一套写法）──

/// 应用规则：exe 名 / 路径（比文件名）/ title:关键词 / window|exe|标题
pub(crate) fn app_matches(rule: &str, app: &str, title: &str) -> bool {
    let rule = rule.trim().replace('/', "\\").to_lowercase();
    let title = title.to_lowercase();
    if let Some(rest) = rule.strip_prefix("window|") {
        let mut parts = rest.splitn(2, '|');
        return parts.next().map(str::trim) == Some(app) && parts.next().map(str::trim) == Some(title.as_str());
    }
    if let Some(kw) = rule.strip_prefix("title:") {
        let kw = kw.trim();
        return !kw.is_empty() && title.contains(kw);
    }
    let base = rule.rsplit('\\').next().unwrap_or(&rule);
    !base.is_empty() && base == app
}

/// `*` 通配的整串匹配
fn glob(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let (first, last) = (parts[0], parts[parts.len() - 1]);
    if !text.starts_with(first) || text.len() < first.len() + last.len() || !text.ends_with(last) {
        return false;
    }
    let mut rest = &text[first.len()..text.len() - last.len()];
    for mid in &parts[1..parts.len() - 1] {
        match rest.find(mid) {
            Some(i) => rest = &rest[i + mid.len()..],
            None => return false,
        }
    }
    true
}

/// 网站规则：裸域名匹配自己和子域；带路径或 * 的按 host+路径 通配
pub(crate) fn site_matches(rule: &str, host: &str, host_path: &str) -> bool {
    let lowered = rule.trim().to_lowercase();
    let without_scheme = lowered.split_once("://").map_or(lowered.as_str(), |(_, r)| r);
    let pattern = without_scheme.trim_end_matches('/');
    if pattern.is_empty() {
        return false;
    }
    if pattern.contains('/') || pattern.contains('*') {
        return glob(pattern, host) || glob(pattern, host_path);
    }
    host == pattern || host.ends_with(&format!(".{pattern}"))
}

// ── 判断状态（每一局一份）──

struct GrayJudge {
    session_id: String,
    protocol_name: String,
    intent: String,
    gray_apps: Vec<GrayEntry>,
    gray_sites: Vec<GrayEntry>,
    /// 这一份状态是照哪一版规则建的（开 / 收小道会改规则，见 protocol_pass::rev）
    pass_rev: u64,
    /// 各条小道连着跑偏了几次
    pass_streaks: HashMap<String, u32>,
    last_call: Option<Instant>,
    last_key: Option<String>,
    key_judged_at: Option<Instant>,
    off_streak: u32,
    warned_no_key: bool,
}

impl GrayJudge {
    fn for_session(s: &ProtocolSession) -> Self {
        let grays = |list: &[crate::protocol::AllowEntry]| {
            list.iter()
                .filter(|e| e.gray)
                .map(|e| GrayEntry { rule: e.rule.clone(), intent: e.intent.clone(), pass: e.pass.clone() })
                .collect()
        };
        Self {
            session_id: s.id.clone(),
            protocol_name: s.protocol_name.clone(),
            intent: if s.rules.intent.trim().is_empty() { s.protocol_name.clone() } else { s.rules.intent.clone() },
            gray_apps: grays(&s.rules.apps),
            gray_sites: grays(&s.rules.sites),
            pass_rev: crate::protocol_pass::rev(),
            pass_streaks: HashMap::new(),
            last_call: None,
            last_key: None,
            key_judged_at: None,
            off_streak: 0,
            warned_no_key: false,
        }
    }

    /// 这一项按哪句话判：它自己的初衷，没写就按这一局的用意
    fn intent_for<'a>(&'a self, target: &'a GrayTarget) -> &'a str {
        if target.intent.trim().is_empty() { &self.intent } else { &target.intent }
    }

    /// 开着小道的那一项判完以后：记跑偏、该问就让 Fairy 问、连着跑偏就收回。返回记进判断记录的 action
    async fn apply_pass(&mut self, db: &Database, app: &AppHandle, target: &GrayTarget, pass_id: &str, verdict: &str) -> &'static str {
        let streak = self.pass_streaks.entry(pass_id.to_string()).or_insert(0);
        match verdict {
            "off" => *streak += 1,
            "on" => *streak = 0,
            _ => {}
        }
        let streak = *streak;
        if verdict != "off" {
            return "none";
        }
        if let Err(e) = db.protocol_pass_drifted(pass_id).await {
            log::warn!("[ProtocolGray] 记小道跑偏失败: {e}");
        }
        let name = target.host.as_deref().unwrap_or(&target.app);
        let event = |kind: &'static str| {
            let payload = PassEvent { kind, pass_id, target: name, reason: &target.intent, title: &target.title };
            if let Err(e) = app.emit(PASS_EVENT, payload) {
                log::warn!("[ProtocolGray] 通知前端小道的情况失败: {e}");
            }
        };
        if streak >= PASS_CLOSE_AT {
            match db.protocol_pass_close(pass_id, "drift").await {
                Ok((_, session)) => {
                    if let Some(s) = &session {
                        crate::protocol_watch::apply_session(Some(s));
                    }
                    crate::protocol_watch::notify_changed(app);
                    notify(app, "协议 · 小道收回了", &format!("「{}」连续几次看起来都不在「{}」上", target.title, target.intent));
                    event("closed");
                }
                Err(e) => log::warn!("[ProtocolGray] 收回小道失败: {e}"),
            }
            return "close";
        }
        if streak == 1 {
            event("drift");
            return "ask";
        }
        "none"
    }

    /// 同一局因为开 / 收小道重建时，把连续计数带过来：不然随便开一条小道就能把「连着几次」清零。
    /// 小道自己的计数只在它的理由换了以后清零（主人解释过了，重新数）
    fn inherit(&mut self, old: &GrayJudge) {
        if old.session_id != self.session_id {
            return;
        }
        self.off_streak = old.off_streak;
        self.warned_no_key = old.warned_no_key;
        let intent_of = |j: &GrayJudge, id: &str| {
            j.gray_apps.iter().chain(j.gray_sites.iter()).find(|e| e.pass.as_deref() == Some(id)).map(|e| e.intent.clone())
        };
        for (id, streak) in &old.pass_streaks {
            let now = intent_of(self, id);
            if now.is_some() && now == intent_of(old, id) {
                self.pass_streaks.insert(id.clone(), *streak);
            }
        }
    }

    fn has_grays(&self) -> bool {
        !self.gray_apps.is_empty() || !self.gray_sites.is_empty()
    }

    fn target(&self) -> Option<GrayTarget> {
        let fg = focus_lock::foreground_window()?;
        if BROWSERS.contains(&fg.app.as_str()) && !self.gray_sites.is_empty() {
            if let Some(tab) = focus_lock::active_tab() {
                if let Ok(url) = url::Url::parse(&tab.url) {
                    let host = url.host_str().unwrap_or("").to_lowercase();
                    let host_path = format!("{host}{}{}", url.path(), url.query().map(|q| format!("?{q}")).unwrap_or_default()).to_lowercase();
                    if let Some(e) = self.gray_sites.iter().find(|e| site_matches(&e.rule, &host, &host_path)) {
                        let title = if tab.title.is_empty() { fg.title } else { tab.title };
                        return Some(GrayTarget { app: fg.app, title, host: Some(host), intent: e.intent.clone(), pass: e.pass.clone() });
                    }
                }
            }
        }
        let e = self.gray_apps.iter().find(|e| app_matches(&e.rule, &fg.app, &fg.title))?;
        Some(GrayTarget { intent: e.intent.clone(), pass: e.pass.clone(), app: fg.app, title: fg.title, host: None })
    }

    async fn tick(&mut self, db: &Database, app: &AppHandle) {
        let Some(target) = self.target() else {
            // 离开灰色内容：「连续」断了
            self.off_streak = 0;
            self.last_key = None;
            return;
        };
        let now = Instant::now();
        if self.last_call.is_some_and(|t| now.duration_since(t) < MIN_GAP) {
            return;
        }
        let key = target.key();
        let same = self.last_key.as_deref() == Some(key.as_str());
        if same && self.key_judged_at.is_some_and(|t| now.duration_since(t) < REJUDGE_AFTER) {
            return;
        }

        self.last_call = Some(now);
        let cfg = match db.jev_config_for(jev::FEATURE_GRAY).await {
            Ok(c) if !c.api_key.is_empty() => c,
            Ok(_) => {
                if !self.warned_no_key {
                    log::info!("[ProtocolGray] 没填判断模型的 Key，灰色地带只放行不判断");
                    self.warned_no_key = true;
                }
                return;
            }
            Err(e) => {
                log::warn!("[ProtocolGray] 读判断模型配置失败: {e}");
                return;
            }
        };
        self.last_key = Some(key);
        self.key_judged_at = Some(now);

        let state = jev::relation_state(self.intent_for(&target), &target.app, &target.describe());
        let by_title = match jev::decide_choice(db, jev::FEATURE_GRAY, &cfg, &DecideState::Text(&state), &jev::relation_question()).await {
            Ok(o) => o,
            Err(e) => {
                log::warn!("[ProtocolGray] 判断失败: {e}");
                return;
            }
        };
        // 标题看不出来 → 看图再判一次；看图失败就用标题的结果（没把握的不加不减）
        let outcome = if is_sure(&by_title) { by_title } else { judge_by_screenshot(db, &state).await.unwrap_or(by_title) };
        self.apply(db, app, &target, &outcome).await;
    }

    async fn apply(&mut self, db: &Database, app: &AppHandle, target: &GrayTarget, o: &ChoiceOutcome) {
        let sure = is_sure(o);
        let verdict = match (sure, o.answer.choice.as_str()) {
            (true, RELATION_ON_TASK) => "on",
            (true, RELATION_ADJACENT) => "adjacent",
            (true, RELATION_OFF_TASK) => "off",
            _ => "unsure",
        };
        // 小道另算：不动这一局的连续计数，不提醒也不收窗口
        let pass_action = match target.pass.as_deref() {
            Some(pass_id) => Some(self.apply_pass(db, app, target, pass_id, verdict).await),
            None => None,
        };
        if pass_action.is_none() {
            match verdict {
                "off" => self.off_streak += 1,
                "on" => self.off_streak = 0,
                _ => {}
            }
        }

        let mut action = "none";
        if let Some(a) = pass_action {
            action = a;
        } else if verdict == "off" && self.off_streak >= SQUEEZE_AT {
            if focus_lock::minimize_foreground_app(&target.app) {
                action = "squeeze";
                notify(app, "协议 · 先收起来了", &format!("「{}」连续几次看起来都和「{}」无关", target.title, self.intent_for(target)));
            }
        } else if verdict == "off" && self.off_streak == WARN_AT {
            action = "warn";
            notify(app, "协议 · 这段像是娱乐", &format!("「{}」\n还在「{}」这一局里", target.title, self.protocol_name));
        }

        let probabilities = serde_json::to_value(&o.answer.probabilities).unwrap_or(serde_json::Value::Null);
        let record = NewJudgment {
            session_id: &self.session_id,
            app: &target.app,
            host: target.host.as_deref(),
            title: &target.title,
            choice: &o.answer.choice,
            confidence: o.answer.confidence,
            probabilities: &probabilities,
            latency_ms: o.latency_ms,
            verdict,
            action,
        };
        if let Err(e) = db.protocol_judgment_record(record).await {
            log::warn!("[ProtocolGray] 记判断失败: {e}");
        }
    }
}

/// 有把握 = 选中项概率 ≥ 0.8 且把握度 ≥ 0.75
fn is_sure(o: &ChoiceOutcome) -> bool {
    let p = o.answer.probabilities.get(&o.answer.choice).copied().unwrap_or(0.0);
    p >= SURE_PROBABILITY && o.answer.confidence >= SURE_CONFIDENCE
}

/// 截当前窗口，用看图的决策模型再判一次；没配 Key、截不了图、判断失败都返回 None
async fn judge_by_screenshot(db: &Database, state: &str) -> Option<ChoiceOutcome> {
    let cfg = db.jev_config_for(jev::FEATURE_GRAY_VISION).await.ok().filter(|c| !c.api_key.is_empty())?;
    let jpeg = capture_foreground()?;
    let shot = DecideState::WithImage { text: state, jpeg: &jpeg };
    match jev::decide_choice(db, jev::FEATURE_GRAY_VISION, &cfg, &shot, &jev::relation_question()).await {
        Ok(o) => Some(o),
        Err(e) => {
            log::warn!("[ProtocolGray] 看图判断失败: {e}");
            None
        }
    }
}

fn capture_foreground() -> Option<Vec<u8>> {
    #[cfg(windows)]
    {
        match crate::perception::capture_active_window_jpeg(SHOT_SIDE, SHOT_QUALITY) {
            Ok(shot) => {
                log::debug!("[ProtocolGray] 截图 {}KB：抓 {} + 转 {} + 缩 {}ms", shot.jpeg.len() / 1024, shot.grab_ms, shot.convert_ms, shot.shrink_ms);
                Some(shot.jpeg)
            }
            Err(e) => {
                log::warn!("[ProtocolGray] 截图失败: {e}");
                None
            }
        }
    }
    #[cfg(not(windows))]
    {
        None
    }
}

/// 灰色地带判断的后台循环：跟着进行中的局走（换局就换一份判断状态）
pub fn spawn_gray_judge(db: Arc<Database>, app: Arc<AppHandle>) {
    tauri::async_runtime::spawn(async move {
        let mut judge: Option<GrayJudge> = None;
        loop {
            tokio::time::sleep(TICK).await;
            let Some(rules) = focus_lock::protocol_rules() else {
                judge = None;
                continue;
            };
            // 换了局、或者开 / 收了小道（规则变了）：重读这一局
            let stale = judge.as_ref().map_or(true, |j| j.session_id != rules.session_id || j.pass_rev != crate::protocol_pass::rev());
            if stale {
                judge = match db.protocol_session_current().await {
                    Ok(Some(s)) if s.id == rules.session_id => {
                        let mut next = GrayJudge::for_session(&s);
                        if let Some(old) = &judge {
                            next.inherit(old);
                        }
                        Some(next)
                    }
                    _ => None,
                };
            }
            if let Some(j) = judge.as_mut().filter(|j| j.has_grays()) {
                j.tick(&db, &app).await;
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sites() {
        assert!(site_matches("bilibili.com", "www.bilibili.com", "www.bilibili.com/video/bv1"));
        assert!(!site_matches("bilibili.com", "notbilibili.com", "notbilibili.com/"));
        assert!(site_matches("https://www.bilibili.com/", "www.bilibili.com", "www.bilibili.com/"));
        assert!(site_matches("bilibili.com/video/*", "bilibili.com", "bilibili.com/video/bv1"));
        assert!(!site_matches("bilibili.com/video/*", "bilibili.com", "bilibili.com/read/1"));
    }

    #[test]
    fn apps() {
        assert!(app_matches("WindowsTerminal.exe", "windowsterminal.exe", ""));
        assert!(app_matches("C:/Games/Steam.exe", "steam.exe", ""));
        assert!(app_matches("title:原神", "chrome.exe", "【4K】原神 全剧情"));
        assert!(!app_matches("", "chrome.exe", ""));
    }
}
