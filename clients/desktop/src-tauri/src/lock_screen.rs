// ══════════════════════════════════════════════
// 协议志 · 盖满屏幕的锁屏
//   监督规则「锁屏」强度又选了白名单时，watch_schedule.rs 开的那一局带 cover。这一局进行时，
//   Solevup 在每块显示器上放一个窗口盖住整个屏幕：置顶、没有边框、不进任务栏、关不掉（Alt+F4 也不行）。
//   protocol_watch.rs 的执行循环每 0.5 秒调一次 tick，看前台是什么：
//     · 在用白名单里的应用、Solevup 自己别的窗口、任务管理器（最后的出口）→ 锁屏退到它正后面，
//       它浮在锁屏上用，别的窗口还被锁屏挡着（主人：「点击开一个锁屏窗口的时候还是没有继续在锁屏的基础上」）
//     · 点回锁屏 → 锁屏回到最上面
//     · 别的（桌面、任务栏、开始菜单、不在白名单里的）→ 锁屏压回最上面，每 2 秒再压一次
//   窗口摆放：无边框窗口外面还有一圈看不见的边，按里外差挪，让画面正好盖满整块屏（不然左边漏一条缝）。
//   置顶不交给 Tauri 管（它记着状态、只在变化时才改，和这里直接改的会对不上），全用 SetWindowPos（focus_lock.rs）。
//   不在白名单里的窗口照旧由 focus_lock 最小化。这一局结束（到点、手动结束、换成不盖屏的局）就把窗口关掉。
//   锁屏页面是前端的 #lockscreen（LockScreenWindow.tsx）：现在几点、锁到几点、白名单里的应用、回 Solevup、申请结束。
//   页面点「打开某个应用」走 POST /api/lock-screen/open-app（只限本机，只认这一局白名单里写成 exe 名的应用）：
//   开着的窗口拿到前面来；没开着的按感知层记下的路径启动，起不来再交给资源管理器打开。
//   页面上的应用名字走 GET /api/lock-screen/apps：程序文件里写的正式名称（读不到就用 exe 名），记在内存里。
// ══════════════════════════════════════════════

use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::db::Database;
use crate::focus_lock::{self, CoverFront, ProtocolRules};

pub const LOCK_TITLE: &str = "Solevup 锁屏";
const LABEL_PREFIX: &str = "lockscreen-";
const PAGE_FRAGMENT: &str = "lockscreen";
/// 盖着的时候隔多久重新压到最上面一次（别的置顶窗口可能盖过来）
const REASSERT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Place {
    /// 在最上面盖着
    Top,
    /// 退在这个窗口正后面（白名单里的应用浮在锁屏上）
    Behind(isize),
}

struct State {
    /// 正盖着的那一局
    session_id: Option<String>,
    labels: Vec<String>,
    /// 锁屏窗口的句柄：认前台是不是锁屏自己（标题会被网页的 <title> 改掉，不能按标题认）
    hwnds: Vec<isize>,
    place: Place,
    last_raise: Option<Instant>,
}

static STATE: Mutex<State> =
    Mutex::new(State { session_id: None, labels: Vec::new(), hwnds: Vec::new(), place: Place::Top, last_raise: None });

/// 执行循环每一轮调：rules = 进行中的这一局（没有就是 None）
pub fn tick(app: &AppHandle, rules: Option<&ProtocolRules>) {
    let mut st = STATE.lock().unwrap_or_else(|e| e.into_inner());
    match rules.filter(|r| r.cover) {
        Some(r) => cover(app, &mut st, r),
        None => release(app, &mut st),
    }
}

fn release(app: &AppHandle, st: &mut State) {
    if st.labels.is_empty() {
        return;
    }
    for label in st.labels.drain(..) {
        if let Some(w) = app.get_webview_window(&label) {
            let _ = w.destroy();
        }
    }
    st.session_id = None;
    st.hwnds.clear();
    st.place = Place::Top;
    log::info!("[LockScreen] 这一局不盖屏了，锁屏已收起");
}

fn cover(app: &AppHandle, st: &mut State, rules: &ProtocolRules) {
    let all_there = !st.labels.is_empty() && st.labels.iter().all(|l| app.get_webview_window(l).is_some());
    if st.session_id.as_deref() != Some(rules.session_id.as_str()) || !all_there {
        release(app, st);
        (st.labels, st.hwnds) = open_windows(app);
        st.session_id = Some(rules.session_id.clone());
        st.place = Place::Top;
        st.last_raise = Some(Instant::now());
        log::info!("[LockScreen] 盖屏：{}（{} 块屏）", rules.protocol_name, st.labels.len());
        return;
    }
    match focus_lock::cover_front(rules, &st.hwnds) {
        CoverFront::Allowed(front) => {
            if st.place != Place::Behind(front) {
                focus_lock::place_behind(&st.hwnds, front);
                st.place = Place::Behind(front);
            }
        }
        CoverFront::Lock => {
            if st.place != Place::Top {
                raise(app, st, false);
            }
        }
        front @ (CoverFront::Other | CoverFront::Unknown) => {
            let due = st.place != Place::Top || st.last_raise.map_or(true, |t| t.elapsed() >= REASSERT);
            if due {
                raise(app, st, front == CoverFront::Other);
            }
        }
    }
}

fn windows(app: &AppHandle, labels: &[String]) -> Vec<tauri::WebviewWindow> {
    labels.iter().filter_map(|l| app.get_webview_window(l)).collect()
}

fn raise(app: &AppHandle, st: &mut State, take_focus: bool) {
    // Win+D「显示桌面」会把锁屏也最小化：先还原
    for w in windows(app, &st.labels) {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
    }
    focus_lock::raise_topmost(&st.hwnds);
    if take_focus {
        if let Some(w) = windows(app, &st.labels).into_iter().next() {
            let _ = w.set_focus();
        }
    }
    st.place = Place::Top;
    st.last_raise = Some(Instant::now());
}

/// 锁屏页面的地址：主窗口的地址换成 #lockscreen（和 Fairy 小窗同一个办法，开发和打包都对）
fn page_url(app: &AppHandle) -> Option<url::Url> {
    let mut url = app.get_webview_window("main")?.url().ok()?;
    url.set_fragment(Some(PAGE_FRAGMENT));
    Some(url)
}

/// 建好的锁屏窗口：（窗口名，句柄）
fn open_windows(app: &AppHandle) -> (Vec<String>, Vec<isize>) {
    let Some(url) = page_url(app) else {
        log::warn!("[LockScreen] 找不到主窗口，没法盖屏");
        return (Vec::new(), Vec::new());
    };
    let monitors = match app.available_monitors() {
        Ok(list) if !list.is_empty() => list,
        _ => app.primary_monitor().ok().flatten().into_iter().collect(),
    };
    let mut labels = Vec::new();
    let mut hwnds = Vec::new();
    for (i, m) in monitors.iter().enumerate() {
        let label = format!("{LABEL_PREFIX}{i}");
        if let Some(old) = app.get_webview_window(&label) {
            let _ = old.destroy();
        }
        let built = crate::with_dev_browser_args(WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url.clone())))
            .title(LOCK_TITLE)
            .decorations(false)
            .shadow(false)
            .skip_taskbar(true)
            .resizable(false)
            .visible(false)
            .build();
        let w = match built {
            Ok(w) => w,
            Err(e) => {
                log::warn!("[LockScreen] 第 {i} 块屏的锁屏建不起来: {e}");
                continue;
            }
        };
        let (mx, my) = (m.position().x, m.position().y);
        let _ = w.set_size(PhysicalSize::new(m.size().width, m.size().height));
        let _ = w.set_position(PhysicalPosition::new(mx, my));
        // 无边框窗口外面还有一圈看不见的边：画面（inner）要对齐屏幕左上角，不然左边漏一条缝
        if let (Ok(outer), Ok(inner)) = (w.outer_position(), w.inner_position()) {
            let (dx, dy) = (inner.x - outer.x, inner.y - outer.y);
            if dx != 0 || dy != 0 {
                let _ = w.set_position(PhysicalPosition::new(mx - dx, my - dy));
            }
        }
        // 关不掉：Alt+F4、任务栏右键关闭都拦下；收起锁屏用 destroy，不经过这里
        w.on_window_event(|e| {
            if let WindowEvent::CloseRequested { api, .. } = e {
                api.prevent_close();
            }
        });
        #[cfg(windows)]
        if let Ok(h) = w.hwnd() {
            hwnds.push(h.0 as isize);
        }
        let _ = w.show();
        if i == 0 {
            let _ = w.set_focus();
        }
        labels.push(label);
    }
    focus_lock::raise_topmost(&hwnds);
    (labels, hwnds)
}

// ── 锁屏页面上的两个键 ──

/// 回 Solevup：把主窗口拿出来（锁屏下一轮看到前台是 Solevup 自己就让开）
pub fn show_main(app: &AppHandle) -> Result<bool, String> {
    let w = app.get_webview_window("main").ok_or_else(|| "找不到主窗口".to_string())?;
    let _ = w.unminimize();
    w.show().map_err(|e| e.to_string())?;
    w.set_focus().map_err(|e| e.to_string())?;
    Ok(true)
}

/// 打开白名单里的一个应用。只认这一局白名单里写成 exe 名的那几项，路径只用感知层记下的
pub async fn open_app(db: &Database, app_name: &str) -> Result<&'static str, String> {
    let Some(rules) = focus_lock::protocol_rules().filter(|r| r.cover && !r.block) else {
        return Err("现在没有盖屏的锁".into());
    };
    let wanted = app_name.trim().to_lowercase();
    let listed = rules.apps.iter().any(|r| {
        let r = r.trim().to_lowercase();
        r.ends_with(".exe") && !r.contains(['\\', '/']) && r == wanted
    });
    if !listed {
        return Err(format!("「{app_name}」不在这一局的白名单里"));
    }
    if focus_lock::activate_app_window(&wanted) {
        return Ok("switched");
    }
    let path = db.app_exe_path(&wanted).await?.ok_or_else(|| format!("没记下「{app_name}」在哪，先在锁屏外打开它一次"))?;
    launch(&path)?;
    Ok("launched")
}

#[derive(serde::Serialize)]
pub struct LockApp {
    /// 白名单里写的（exe 名）
    pub app: String,
    /// 显示的名字：程序文件里写的正式名称，读不到是空的（页面自己用 exe 名）
    pub name: String,
}

static NAMES: Mutex<Option<std::collections::HashMap<String, String>>> = Mutex::new(None);

/// 这一局白名单里能点开的应用（写成 exe 名的那几项）和它们的名字
pub async fn apps(db: &Database) -> Result<Vec<LockApp>, String> {
    let Some(rules) = focus_lock::protocol_rules().filter(|r| r.cover && !r.block) else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    for rule in &rules.apps {
        let app = rule.trim().to_string();
        let key = app.to_lowercase();
        if !key.ends_with(".exe") || key.contains(['/', '\\']) {
            continue;
        }
        let cached = NAMES.lock().ok().and_then(|m| m.as_ref().and_then(|m| m.get(&key).cloned()));
        let name = match cached {
            Some(n) => n,
            None => {
                let path = db.app_exe_path(&key).await?;
                let n = match path {
                    Some(p) => tokio::task::spawn_blocking(move || describe(&p)).await.ok().flatten().unwrap_or_default(),
                    None => String::new(),
                };
                if let Ok(mut m) = NAMES.lock() {
                    m.get_or_insert_with(Default::default).insert(key, n.clone());
                }
                n
            }
        };
        out.push(LockApp { app, name });
    }
    Ok(out)
}

#[cfg(windows)]
fn describe(path: &str) -> Option<String> {
    crate::perception::exe_description(path)
}

#[cfg(not(windows))]
fn describe(_path: &str) -> Option<String> {
    None
}

fn launch(path: &str) -> Result<(), String> {
    let dir = std::path::Path::new(path).parent().map(|p| p.to_path_buf());
    let mut cmd = std::process::Command::new(path);
    if let Some(d) = &dir {
        cmd.current_dir(d);
    }
    match cmd.spawn() {
        Ok(_) => Ok(()),
        // 应用商店装的（WindowsApps 里的）直接起不来：交给资源管理器按双击的方式打开
        Err(first) => std::process::Command::new("explorer.exe")
            .arg(path)
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("打不开「{path}」：{first}；{e}")),
    }
}

impl Database {
    /// 感知层记下的某个应用（exe 名，不分大小写）的完整路径
    pub async fn app_exe_path(&self, app: &str) -> Result<Option<String>, String> {
        use rusqlite::OptionalExtension;
        let conn = self.conn.lock().await;
        let sql = format!(
            "SELECT exe_path FROM {} WHERE lower(app_key) = ?1 AND exe_path IS NOT NULL AND exe_path != '' LIMIT 1",
            crate::db::APP_CATALOG_TABLE
        );
        conn.query_row(&sql, rusqlite::params![app.to_lowercase()], |r| r.get::<_, String>(0))
            .optional()
            .map_err(|e| e.to_string())
    }
}
