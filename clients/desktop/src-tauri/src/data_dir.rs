// ══════════════════════════════════════════════
// 数据文件夹在哪、换位置（设置 → 存储空间）
//
// 规则：
//   · 默认位置 = <系统本地数据目录>/solevup（Windows %LOCALAPPDATA%\solevup，macOS ~/Library/Application Support/solevup）
//   · 换过位置后，默认位置里留一个指针文件 data-location.json：
//       { "dir": 现在用的文件夹, "previous": 换之前那个（留着当备份，主人删掉后为 null）, "moved_at": 换的时刻 }
//   · 启动时在打开库之前先读指针（Database::default_data_dir 第一次被调用时读一次，之后不变）。
//     指针指的文件夹在、读得了、里面有 solo.db 才用它；否则退回默认位置，启动时弹提示、设置里也写着，
//     不在指的地方新建空库。指针不动：那块盘接回来、重启就回去了
//   · 所有放在数据文件夹里的东西都从 Database::default_data_dir() 拼路径：库 solo.db、聊天图片 chat-images、
//     聊天录音 audio、笔记附件 notes/assets、本地笔记写回前的备份 vault-backups、Fairy 工作区 fairy-workspace、panic.log。
//     不在数据文件夹里、不跟着搬的：屏幕截图（截图设置里自己选位置）、感知层的设置文件、B 站下载的视频
//     （下载设置里选位置）、开发版的日志、WebView 自己的缓存和登录信息
//   · 换位置 = 整个数据文件夹复制过去：先复制文件（应用照常用），再在库的锁里 VACUUM INTO 出一份库、
//     补拷这期间新写的文件、核对（文件个数和大小一样、新库 PRAGMA integrity_check = ok、每张表行数一样）、
//     写指针、重启。库的锁一直拿到进程退出，这期间写不进旧库，不会有写进旧库的数据丢在后面
//   · 目标：不能是现在的数据文件夹或在它里面，也不能把它包在里面；不是空文件夹、又不是 Solevup 数据文件夹的不收；
//     已经是一份 Solevup 数据（有 solo.db）的 = 改用那一份，不复制、不覆盖
//   · 旧文件夹留着当备份，主人在同一处点「删掉旧文件夹」才删；旧文件夹是默认位置时，指针文件留着
// ══════════════════════════════════════════════

use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tauri::Emitter;

pub const POINTER_FILE: &str = "data-location.json";
pub const DB_FILE: &str = "solo.db";
/// 库旁边 SQLite 自己的文件：复制库走 VACUUM INTO，这几个不单独拷
const DB_SIDE_FILES: [&str; 4] = ["solo.db", "solo.db-journal", "solo.db-wal", "solo.db-shm"];
/// 系统自己放的、不算「文件夹里有东西」
const OS_JUNK: [&str; 3] = [".DS_Store", "desktop.ini", "Thumbs.db"];

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct Pointer {
    pub dir: String,
    #[serde(default)]
    pub previous: Option<String>,
    #[serde(default)]
    pub moved_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Resolution {
    /// 没换过，或者换回了默认位置
    Default,
    Moved(PathBuf),
    /// 指针指的地方用不了，这次用默认位置
    Fallback { wanted: String, reason: String },
}

/// 默认位置（指针文件放在这里）
pub fn home() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("solevup")
}

fn resolution() -> &'static Resolution {
    static STATE: OnceLock<Resolution> = OnceLock::new();
    STATE.get_or_init(|| {
        let home = home();
        match std::fs::read_to_string(home.join(POINTER_FILE)) {
            Ok(raw) => resolve_pointer(&home, Some(&raw)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Resolution::Default,
            Err(e) => Resolution::Fallback {
                wanted: home.join(POINTER_FILE).to_string_lossy().into_owned(),
                reason: format!("读不了指针文件：{e}"),
            },
        }
    })
}

/// 现在用的数据文件夹（Database::default_data_dir 就是它）
pub fn current() -> PathBuf {
    match resolution() {
        Resolution::Moved(dir) => dir.clone(),
        _ => home(),
    }
}

/// 指针指的地方用不了时：(想用的文件夹, 原因)
pub fn fallback() -> Option<(String, String)> {
    match resolution() {
        Resolution::Fallback { wanted, reason } => Some((wanted.clone(), reason.clone())),
        _ => None,
    }
}

/// 读指针、看它指的文件夹能不能用。raw = 指针文件的内容，没有指针文件给 None
pub fn resolve_pointer(home: &Path, raw: Option<&str>) -> Resolution {
    let Some(raw) = raw else { return Resolution::Default };
    let pointer: Pointer = match serde_json::from_str(raw) {
        Ok(p) => p,
        Err(e) => {
            return Resolution::Fallback {
                wanted: home.join(POINTER_FILE).to_string_lossy().into_owned(),
                reason: format!("指针文件读不懂：{e}"),
            }
        }
    };
    let dir = PathBuf::from(pointer.dir.trim());
    let wanted = dir.to_string_lossy().into_owned();
    if pointer.dir.trim().is_empty() || !dir.is_absolute() {
        return Resolution::Fallback { wanted, reason: "指针里写的不是一个完整的文件夹路径".into() };
    }
    if same_path(&dir, home) {
        return Resolution::Default;
    }
    match usable_data_dir(&dir) {
        Ok(()) => Resolution::Moved(dir),
        Err(reason) => Resolution::Fallback { wanted, reason },
    }
}

/// 指过去的文件夹能不能直接用：在、是文件夹、读得了、里面有库
fn usable_data_dir(dir: &Path) -> Result<(), String> {
    match std::fs::metadata(dir) {
        Ok(m) if m.is_dir() => {}
        Ok(_) => return Err("那不是一个文件夹".into()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err("找不到这个文件夹（可能是那块盘没接上）".into())
        }
        Err(e) => return Err(format!("打不开：{e}")),
    }
    std::fs::read_dir(dir).map_err(|e| format!("读不了：{e}"))?;
    if !dir.join(DB_FILE).is_file() {
        return Err("里面没有数据库文件 solo.db".into());
    }
    Ok(())
}

// ── 路径 ──

/// 还不存在的路径也规范化：最近一层存在的上级 canonicalize，再接上剩下的几段（按字面消解 . 和 ..）
pub fn normalize(p: &Path) -> PathBuf {
    let mut existing = p.to_path_buf();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    loop {
        if let Ok(c) = std::fs::canonicalize(&existing) {
            let mut out = c;
            for seg in rest.iter().rev() {
                out.push(seg);
            }
            return lexical(&out);
        }
        match (existing.file_name().map(|s| s.to_os_string()), existing.parent()) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                existing = parent.to_path_buf();
            }
            _ => return lexical(p),
        }
    }
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn same_path(a: &Path, b: &Path) -> bool {
    key(&normalize(a)) == key(&normalize(b))
}

/// child 在 parent 里面（含相同）
fn is_within(child: &Path, parent: &Path) -> bool {
    let c = normalize(child);
    let p = normalize(parent);
    if cfg!(windows) {
        let (c, p) = (key(&c), key(&p));
        c == p || c.starts_with(&format!("{}{}", p.trim_end_matches('\\'), '\\'))
    } else {
        c.starts_with(&p)
    }
}

/// 比较用：Windows 上不分大小写、斜杠统一
fn key(p: &Path) -> String {
    let s = p.to_string_lossy();
    if cfg!(windows) {
        s.replace('/', "\\").trim_end_matches('\\').to_lowercase()
    } else {
        s.trim_end_matches('/').to_string()
    }
}

// ── 指针文件 ──

pub fn read_pointer(home: &Path) -> Option<Pointer> {
    let raw = std::fs::read_to_string(home.join(POINTER_FILE)).ok()?;
    serde_json::from_str(&raw).ok()
}

/// 先写临时文件再改名：写到一半断电不会留下半个指针
pub fn write_pointer(home: &Path, pointer: &Pointer) -> Result<(), String> {
    std::fs::create_dir_all(home).map_err(|e| format!("建不了默认文件夹：{e}"))?;
    let tmp = home.join(format!("{POINTER_FILE}.part"));
    let body = serde_json::to_string_pretty(pointer).map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| format!("写不了指针文件：{e}"))?;
    std::fs::rename(&tmp, home.join(POINTER_FILE)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("写不了指针文件：{e}")
    })
}

// ── 选新位置 ──

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", tag = "mode")]
pub enum TargetPlan {
    /// 空文件夹（或还没有）：整个复制过去
    Copy,
    /// 已经是一份 Solevup 数据：改用那一份，不复制
    #[serde(rename_all = "camelCase")]
    Adopt { db_bytes: u64, modified_at: Option<String> },
}

/// 这个文件夹能不能当新位置；不能的话给一句原因
pub fn check_target(current: &Path, home: &Path, target: &Path) -> Result<TargetPlan, String> {
    if !target.is_absolute() {
        return Err("要选一个完整的文件夹路径".into());
    }
    if same_path(target, current) {
        return Err("这就是现在的数据文件夹".into());
    }
    if is_within(target, current) {
        return Err("不能放在现在的数据文件夹里面".into());
    }
    if is_within(current, target) {
        return Err("现在的数据文件夹就在它里面，换一个文件夹，或者在里面新建一个空文件夹".into());
    }
    match std::fs::metadata(target) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(TargetPlan::Copy),
        Err(e) => return Err(format!("打不开这个文件夹：{e}")),
        Ok(m) if !m.is_dir() => return Err("那不是一个文件夹".into()),
        Ok(_) => {}
    }
    let is_home = same_path(target, home);
    let mut has_other = false;
    for entry in std::fs::read_dir(target).map_err(|e| format!("读不了这个文件夹：{e}"))?.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if OS_JUNK.contains(&name.as_str()) { continue; }
        // 默认位置里的指针文件不算
        if is_home && (name == POINTER_FILE || name == format!("{POINTER_FILE}.part")) { continue; }
        has_other = true;
        break;
    }
    if !has_other {
        return Ok(TargetPlan::Copy);
    }
    let db = target.join(DB_FILE);
    if let Ok(m) = std::fs::metadata(&db) {
        if m.is_file() {
            let modified_at = m.modified().ok().map(|t| chrono::DateTime::<chrono::Local>::from(t).format("%Y-%m-%d %H:%M").to_string());
            return Ok(TargetPlan::Adopt { db_bytes: m.len(), modified_at });
        }
    }
    Err("这个文件夹里已经有别的东西，又不是 Solevup 的数据文件夹。选一个空文件夹，或者在里面新建一个".into())
}

// ── 复制 ──

#[derive(Debug, Clone)]
pub struct FileEntry {
    pub rel: PathBuf,
    pub size: u64,
    pub modified: Option<SystemTime>,
}

/// 数据文件夹里要复制的文件（不含库和库旁边的文件、根上的指针文件，不跟符号链接）
pub fn list_files(root: &Path) -> Result<Vec<FileEntry>, String> {
    let mut out = Vec::new();
    let mut stack = vec![PathBuf::new()];
    while let Some(rel_dir) = stack.pop() {
        let dir = root.join(&rel_dir);
        let entries = std::fs::read_dir(&dir).map_err(|e| format!("读不了 {}：{e}", dir.display()))?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let rel = rel_dir.join(entry.file_name());
            let ft = entry.file_type().map_err(|e| e.to_string())?;
            if ft.is_symlink() { continue; }
            if ft.is_dir() {
                stack.push(rel);
                continue;
            }
            if rel_dir.as_os_str().is_empty() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if DB_SIDE_FILES.contains(&name.as_str()) || name == POINTER_FILE || name == format!("{POINTER_FILE}.part") {
                    continue;
                }
            }
            let meta = entry.metadata().map_err(|e| e.to_string())?;
            out.push(FileEntry { rel, size: meta.len(), modified: meta.modified().ok() });
        }
    }
    out.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(out)
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MoveProgress {
    /// copy 复制文件 / database 复制数据库 / verify 核对 / restart 马上重启
    pub phase: String,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub done_files: u64,
    pub total_files: u64,
}

fn copy_one(src_root: &Path, dst_root: &Path, rel: &Path) -> Result<(), String> {
    let dst = dst_root.join(rel);
    if let Some(parent) = dst.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("建不了 {}：{e}", parent.display()))?;
    }
    std::fs::copy(src_root.join(rel), &dst).map_err(|e| format!("复制 {} 失败：{e}", rel.display()))?;
    Ok(())
}

/// 第一遍：把 files 全部复制过去。cancel 置上就停下
pub fn copy_files(
    src: &Path,
    dst: &Path,
    files: &[FileEntry],
    cancel: &AtomicBool,
    mut on_progress: impl FnMut(u64, u64),
) -> Result<(), String> {
    std::fs::create_dir_all(dst).map_err(|e| format!("建不了新文件夹：{e}"))?;
    let (mut bytes, mut count) = (0u64, 0u64);
    for f in files {
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消".into());
        }
        copy_one(src, dst, &f.rel)?;
        bytes += f.size;
        count += 1;
        on_progress(bytes, count);
    }
    Ok(())
}

/// 第二遍（拿着库的锁做）：第一遍之后新写的、改过的补拷，删掉的跟着删。返回最终的文件清单
pub fn catch_up(src: &Path, dst: &Path, first: &[FileEntry]) -> Result<Vec<FileEntry>, String> {
    let now = list_files(src)?;
    let before: BTreeMap<&Path, &FileEntry> = first.iter().map(|f| (f.rel.as_path(), f)).collect();
    for f in &now {
        let changed = match before.get(f.rel.as_path()) {
            Some(old) => old.size != f.size || old.modified != f.modified,
            None => true,
        };
        if changed {
            copy_one(src, dst, &f.rel)?;
        }
    }
    let still: std::collections::HashSet<&Path> = now.iter().map(|f| f.rel.as_path()).collect();
    for f in first {
        if !still.contains(f.rel.as_path()) {
            let _ = std::fs::remove_file(dst.join(&f.rel));
        }
    }
    Ok(now)
}

/// 核对：新文件夹里的文件和清单一个不差、大小一样
pub fn verify_files(dst: &Path, expected: &[FileEntry]) -> Result<(), String> {
    let got = list_files(dst)?;
    if got.len() != expected.len() {
        return Err(format!("核对没过：应有 {} 个文件，新文件夹里是 {} 个", expected.len(), got.len()));
    }
    let got: BTreeMap<&Path, u64> = got.iter().map(|f| (f.rel.as_path(), f.size)).collect();
    for f in expected {
        match got.get(f.rel.as_path()) {
            Some(size) if *size == f.size => {}
            Some(size) => {
                return Err(format!("核对没过：{} 大小不一样（{} / {}）", f.rel.display(), f.size, size))
            }
            None => return Err(format!("核对没过：新文件夹里少了 {}", f.rel.display())),
        }
    }
    Ok(())
}

/// 每张表的行数（核对库用）
pub fn table_counts(conn: &Connection) -> Result<BTreeMap<String, i64>, String> {
    let names: Vec<String> = {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?
    };
    let mut out = BTreeMap::new();
    for name in names {
        let n: i64 = conn
            .query_row(&format!("SELECT COUNT(*) FROM \"{}\"", name.replace('"', "\"\"")), [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        out.insert(name, n);
    }
    Ok(out)
}

/// 新库：integrity_check = ok，行数和旧库一样（expected 给 None 就只查 integrity）
pub fn verify_db(path: &Path, expected: Option<&BTreeMap<String, i64>>) -> Result<(), String> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)
        .map_err(|e| format!("打不开新库：{e}"))?;
    let check: String = conn
        .query_row("PRAGMA integrity_check", [], |r| r.get(0))
        .map_err(|e| format!("新库检查不了：{e}"))?;
    if check != "ok" {
        return Err(format!("新库检查没过：{check}"));
    }
    if let Some(expected) = expected {
        let got = table_counts(&conn)?;
        if &got != expected {
            let diff = expected
                .iter()
                .find(|(k, v)| got.get(*k) != Some(v))
                .map(|(k, v)| format!("{k}：{v} / {}", got.get(k).copied().unwrap_or(-1)))
                .unwrap_or_else(|| "表的数量不一样".into());
            return Err(format!("新库的行数和旧库不一样（{diff}）"));
        }
    }
    Ok(())
}

/// 拿着库的锁做的那一段：复制库、补拷、核对、写指针。返回前不放锁（调用方之后重启）
pub fn finish_copy(
    conn: &Connection,
    src: &Path,
    dst: &Path,
    home: &Path,
    first: &[FileEntry],
    mut on_phase: impl FnMut(&str),
) -> Result<(), String> {
    on_phase("database");
    let dst_db = dst.join(DB_FILE);
    if dst_db.exists() {
        std::fs::remove_file(&dst_db).map_err(|e| format!("新文件夹里有个旧的 solo.db 删不掉：{e}"))?;
    }
    let expected = table_counts(conn)?;
    conn.execute("VACUUM INTO ?1", [dst_db.to_string_lossy().as_ref()])
        .map_err(|e| format!("复制数据库失败：{e}"))?;
    let files = catch_up(src, dst, first)?;
    on_phase("verify");
    verify_files(dst, &files)?;
    verify_db(&dst_db, Some(&expected))?;
    write_pointer(home, &Pointer {
        dir: dst.to_string_lossy().into_owned(),
        previous: Some(src.to_string_lossy().into_owned()),
        moved_at: Some(chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()),
    })
}

// ── 删旧文件夹 ──

/// 能不能删这个旧文件夹（不是现在用的、不和它互相包含、看着是 Solevup 的数据文件夹）
pub fn check_previous(current: &Path, previous: &Path) -> Result<(), String> {
    if same_path(previous, current) || is_within(current, previous) || is_within(previous, current) {
        return Err("那就是现在用的数据文件夹，不能删".into());
    }
    if !previous.join(DB_FILE).is_file() {
        return Err("那个文件夹看着不像 Solevup 的数据文件夹，没删。要删请自己去删".into());
    }
    Ok(())
}

/// 删旧文件夹。是默认位置的话留下指针文件
pub fn delete_previous(home: &Path, previous: &Path) -> Result<(), String> {
    if same_path(previous, home) {
        for entry in std::fs::read_dir(previous).map_err(|e| e.to_string())?.flatten() {
            if entry.file_name().to_string_lossy() == POINTER_FILE { continue; }
            let p = entry.path();
            let r = if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                std::fs::remove_dir_all(&p)
            } else {
                std::fs::remove_file(&p)
            };
            r.map_err(|e| format!("删 {} 失败：{e}", p.display()))?;
        }
        Ok(())
    } else {
        std::fs::remove_dir_all(previous).map_err(|e| format!("删不掉：{e}"))
    }
}

/// 文件夹总大小（不跟符号链接）
pub fn dir_size(root: &Path) -> u64 {
    let mut total = 0;
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() { continue; }
            if ft.is_dir() {
                stack.push(entry.path());
            } else if let Ok(m) = entry.metadata() {
                total += m.len();
            }
        }
    }
    total
}

// ── Tauri 命令 ──

fn cancel_flag() -> &'static Arc<AtomicBool> {
    static FLAG: OnceLock<Arc<AtomicBool>> = OnceLock::new();
    FLAG.get_or_init(|| Arc::new(AtomicBool::new(false)))
}

fn moving() -> &'static AtomicBool {
    static MOVING: AtomicBool = AtomicBool::new(false);
    &MOVING
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetCheck {
    #[serde(flatten)]
    plan: TargetPlan,
    /// 要复制多少（复制时才有意义）
    need_bytes: u64,
    /// 目标那块盘还剩多少；读不到为 None
    free_bytes: Option<u64>,
}

async fn need_bytes() -> u64 {
    let cur = current();
    tokio::task::spawn_blocking(move || dir_size(&cur)).await.unwrap_or(0)
}

/// 选了一个文件夹以后先问一下：能不能用、要复制还是改用、要多少地方
#[tauri::command]
pub async fn check_data_dir_target(target: String) -> Result<TargetCheck, String> {
    let target = PathBuf::from(target.trim());
    let plan = {
        let target = target.clone();
        tokio::task::spawn_blocking(move || check_target(&current(), &home(), &target))
            .await
            .map_err(|e| e.to_string())??
    };
    let need = need_bytes().await;
    let free = crate::storage::disk_space(&target).map(|d| d.free);
    Ok(TargetCheck { plan, need_bytes: need, free_bytes: free })
}

/// 换位置：复制（或改用那一份）、核对、写指针、重启。成功就不会返回（应用重启了）
#[tauri::command]
pub async fn start_data_dir_move(app: tauri::AppHandle, target: String) -> Result<(), String> {
    use tauri::Manager;
    let db = {
        let state = app.state::<Arc<crate::AppState>>();
        let guard = state.db.read().await;
        guard.clone().ok_or("数据库没打开，换不了")?
    };
    if moving().swap(true, Ordering::SeqCst) {
        return Err("已经在换了".into());
    }
    cancel_flag().store(false, Ordering::SeqCst);
    // 整个过程只包一次 Arc，后台线程拿 Arc 的克隆发进度（AppHandle 本身不在非主线程上反复 clone，见 sync_engine.rs）
    let app = Arc::new(app);
    let result = run_move(&app, PathBuf::from(target.trim()), db).await;
    // 走到这里说明没重启：失败了或取消了
    moving().store(false, Ordering::SeqCst);
    result
}

fn emit_progress(app: &tauri::AppHandle, p: &MoveProgress) {
    let _ = app.emit("data-dir:move-progress", p);
}

async fn run_move(app: &Arc<tauri::AppHandle>, target: PathBuf, db: Arc<crate::db::Database>) -> Result<(), String> {
    let src = current();
    let home = home();
    let plan = {
        let (src, home, target) = (src.clone(), home.clone(), target.clone());
        tokio::task::spawn_blocking(move || check_target(&src, &home, &target)).await.map_err(|e| e.to_string())??
    };
    if let TargetPlan::Adopt { .. } = plan {
        // 改用那一份：先看那份库是好的，再写指针
        let (target, src, home) = (target.clone(), src.clone(), home.clone());
        tokio::task::spawn_blocking(move || {
            verify_db(&target.join(DB_FILE), None)?;
            write_pointer(&home, &Pointer {
                dir: target.to_string_lossy().into_owned(),
                previous: Some(src.to_string_lossy().into_owned()),
                moved_at: Some(chrono::Local::now().format("%Y-%m-%dT%H:%M:%S").to_string()),
            })
        }).await.map_err(|e| e.to_string())??;
        emit_progress(app, &MoveProgress { phase: "restart".into(), ..Default::default() });
        restart_soon(app);
        return Ok(());
    }

    // 目标原来是空的（或没有）：失败时整个清掉，不留半份
    let created = !target.exists();
    let cleanup = move |target: &Path| {
        if created {
            let _ = std::fs::remove_dir_all(target);
        } else if let Ok(entries) = std::fs::read_dir(target) {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if name == POINTER_FILE || OS_JUNK.contains(&name.as_str()) { continue; }
                let p = e.path();
                let _ = if p.is_dir() { std::fs::remove_dir_all(&p) } else { std::fs::remove_file(&p) };
            }
        }
    };

    // 第一遍：复制文件，应用照常用
    let first = {
        let (src, target, app2) = (src.clone(), target.clone(), Arc::clone(app));
        let cancel = cancel_flag().clone();
        tokio::task::spawn_blocking(move || -> Result<Vec<FileEntry>, String> {
            let files = list_files(&src)?;
            let total_bytes: u64 = files.iter().map(|f| f.size).sum();
            let total_files = files.len() as u64;
            let need = total_bytes + std::fs::metadata(src.join(DB_FILE)).map(|m| m.len()).unwrap_or(0);
            if let Some(space) = crate::storage::disk_space(&target) {
                if space.free < need + 64 * 1024 * 1024 {
                    return Err(format!(
                        "那块盘只剩 {}，要 {}",
                        crate::storage::human_bytes(space.free),
                        crate::storage::human_bytes(need),
                    ));
                }
            }
            let mut last = Instant::now() - Duration::from_secs(1);
            copy_files(&src, &target, &files, &cancel, |done_bytes, done_files| {
                if last.elapsed() >= Duration::from_millis(150) || done_files == total_files {
                    last = Instant::now();
                    emit_progress(&app2, &MoveProgress { phase: "copy".into(), done_bytes, total_bytes, done_files, total_files });
                }
            })?;
            Ok(files)
        }).await.map_err(|e| e.to_string())?
    };
    let first = match first {
        Ok(f) => f,
        Err(e) => {
            let t = target.clone();
            let _ = tokio::task::spawn_blocking(move || cleanup(&t)).await;
            return Err(e);
        }
    };

    // 第二段：拿着库的锁复制库、补拷、核对、写指针。锁不再放（进程退出时才放），这之后写不进旧库
    let guard = db.conn.clone().lock_owned().await;
    let outcome = {
        let (src, target, home, app2) = (src.clone(), target.clone(), home.clone(), Arc::clone(app));
        tokio::task::spawn_blocking(move || {
            let r = finish_copy(&guard, &src, &target, &home, &first, |phase| {
                emit_progress(&app2, &MoveProgress { phase: phase.into(), ..Default::default() });
            });
            (guard, r)
        }).await.map_err(|e| e.to_string())?
    };
    let (guard, result) = outcome;
    if let Err(e) = result {
        drop(guard);
        let t = target.clone();
        let _ = tokio::task::spawn_blocking(move || cleanup(&t)).await;
        return Err(e);
    }
    log::info!("[DataDir] 数据文件夹已复制到 {}，重启", target.display());
    std::mem::forget(guard);
    emit_progress(app, &MoveProgress { phase: "restart".into(), ..Default::default() });
    restart_soon(app);
    Ok(())
}

/// 正常走 Tauri 的重启（单实例的锁先放掉）；万一卡住，十秒后自己起一个新进程再退出
fn restart_soon(app: &tauri::AppHandle) {
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(10));
        if let Ok(exe) = std::env::current_exe() {
            let _ = std::process::Command::new(exe).spawn();
        }
        std::process::exit(0);
    });
    app.request_restart();
}

#[tauri::command]
pub fn cancel_data_dir_move() {
    cancel_flag().store(true, Ordering::SeqCst);
}

/// 删掉换位置前的旧文件夹（指针里记的 previous）
#[tauri::command]
pub async fn delete_previous_data_dir() -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        let home = home();
        let mut pointer = read_pointer(&home).ok_or("没有旧文件夹要删")?;
        let previous = PathBuf::from(pointer.previous.clone().ok_or("没有旧文件夹要删")?);
        let current = current();
        if previous.exists() {
            check_previous(&current, &previous)?;
            delete_previous(&home, &previous)?;
        }
        pointer.previous = None;
        if same_path(Path::new(&pointer.dir), &home) {
            std::fs::remove_file(home.join(POINTER_FILE)).map_err(|e| e.to_string())
        } else {
            write_pointer(&home, &pointer)
        }
    }).await.map_err(|e| e.to_string())?
}

/// 启动时：指针指的地方用不了，告诉主人（不阻塞启动）
pub fn notify_fallback(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    let Some((wanted, reason)) = fallback() else { return };
    log::warn!("[DataDir] 数据文件夹 {wanted} 用不了（{reason}），这次用默认位置");
    app.dialog()
        .message(format!(
            "设置里换过去的数据文件夹现在用不了：\n{wanted}\n（{reason}）\n\n这次先用默认位置里的数据：\n{}\n那里没有的话就是空的。\n\n把那块盘接上、重启应用就会回到原来的数据。这期间记下的东西留在默认位置，不会自动并过去。",
            home().display()
        ))
        .title("数据文件夹打不开")
        .kind(MessageDialogKind::Warning)
        .show(|_| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("solevup-datadir-test-{tag}-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn make_data_dir(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        let conn = Connection::open(dir.join(DB_FILE)).unwrap();
        conn.execute_batch("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1), (2);").unwrap();
    }

    fn pointer_to(dir: &Path) -> String {
        serde_json::to_string(&Pointer { dir: dir.to_string_lossy().into_owned(), previous: None, moved_at: None }).unwrap()
    }

    #[test]
    fn no_pointer_means_default() {
        let home = temp_dir("home");
        assert_eq!(resolve_pointer(&home, None), Resolution::Default);
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn pointer_to_a_data_dir_is_used() {
        let home = temp_dir("home");
        let target = temp_dir("target");
        make_data_dir(&target);
        assert_eq!(resolve_pointer(&home, Some(&pointer_to(&target))), Resolution::Moved(target.clone()));
        // 指回默认位置 = 默认
        assert_eq!(resolve_pointer(&home, Some(&pointer_to(&home))), Resolution::Default);
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&target);
    }

    #[test]
    fn missing_or_empty_target_falls_back_without_creating_anything() {
        let home = temp_dir("home");
        let gone = std::env::temp_dir().join(format!("solevup-datadir-gone-{}", uuid::Uuid::new_v4()));
        match resolve_pointer(&home, Some(&pointer_to(&gone))) {
            Resolution::Fallback { wanted, reason } => {
                assert_eq!(wanted, gone.to_string_lossy());
                assert!(reason.contains("找不到"), "{reason}");
            }
            other => panic!("应该退回默认位置: {other:?}"),
        }
        assert!(!gone.exists(), "不能在指的地方新建东西");

        // 文件夹在但没有库：也不用它
        let empty = temp_dir("empty");
        assert!(matches!(resolve_pointer(&home, Some(&pointer_to(&empty))), Resolution::Fallback { .. }));
        assert!(!empty.join(DB_FILE).exists());

        // 读不懂、相对路径
        assert!(matches!(resolve_pointer(&home, Some("{不是 json")), Resolution::Fallback { .. }));
        assert!(matches!(resolve_pointer(&home, Some(r#"{"dir":"relative/dir"}"#)), Resolution::Fallback { .. }));
        let _ = std::fs::remove_dir_all(&home);
        let _ = std::fs::remove_dir_all(&empty);
    }

    #[test]
    fn target_rules() {
        let home = temp_dir("home");
        let current = temp_dir("current");
        make_data_dir(&current);
        // 自己、里面、包着自己的都不行
        assert!(check_target(&current, &home, &current).is_err());
        assert!(check_target(&current, &home, &current.join("sub")).is_err());
        assert!(check_target(&current, &home, current.parent().unwrap()).is_err());
        // 还没有的、空的：复制
        let fresh = std::env::temp_dir().join(format!("solevup-datadir-fresh-{}", uuid::Uuid::new_v4()));
        assert_eq!(check_target(&current, &home, &fresh), Ok(TargetPlan::Copy));
        let empty = temp_dir("empty");
        std::fs::write(empty.join(".DS_Store"), b"x").unwrap();
        assert_eq!(check_target(&current, &home, &empty), Ok(TargetPlan::Copy));
        // 有别的东西：不收
        let busy = temp_dir("busy");
        std::fs::write(busy.join("notes.txt"), b"x").unwrap();
        assert!(check_target(&current, &home, &busy).is_err());
        // 另一份 Solevup 数据：改用
        let other = temp_dir("other");
        make_data_dir(&other);
        assert!(matches!(check_target(&current, &home, &other), Ok(TargetPlan::Adopt { .. })));
        // 默认位置里只剩指针：算空的
        std::fs::write(home.join(POINTER_FILE), pointer_to(&current)).unwrap();
        assert_eq!(check_target(&current, &home, &home), Ok(TargetPlan::Copy));
        for d in [&home, &current, &empty, &busy, &other] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn copy_catch_up_and_verify() {
        let src = temp_dir("src");
        make_data_dir(&src);
        std::fs::create_dir_all(src.join("chat-images")).unwrap();
        std::fs::write(src.join("chat-images/0123456789abcdef.jpg"), b"jpeg").unwrap();
        std::fs::create_dir_all(src.join("audio/s1")).unwrap();
        std::fs::write(src.join("audio/s1/2030-01-01T00-00-00-000Z.wav"), b"RIFF....WAVE").unwrap();
        std::fs::write(src.join(POINTER_FILE), "{}").unwrap();
        let first = list_files(&src).unwrap();
        // 库和指针不在清单里
        assert_eq!(first.len(), 2);
        let dst = std::env::temp_dir().join(format!("solevup-datadir-dst-{}", uuid::Uuid::new_v4()));
        copy_files(&src, &dst, &first, &AtomicBool::new(false), |_, _| {}).unwrap();

        // 第一遍之后又写了一个、删了一个
        std::fs::write(src.join("chat-images/fedcba9876543210.jpg"), b"jpeg2").unwrap();
        std::fs::remove_file(src.join("chat-images/0123456789abcdef.jpg")).unwrap();
        let home = temp_dir("home");
        let conn = Connection::open(src.join(DB_FILE)).unwrap();
        finish_copy(&conn, &src, &dst, &home, &first, |_| {}).unwrap();
        assert!(dst.join("chat-images/fedcba9876543210.jpg").is_file());
        assert!(!dst.join("chat-images/0123456789abcdef.jpg").exists());
        assert!(dst.join(DB_FILE).is_file());
        let pointer = read_pointer(&home).unwrap();
        assert_eq!(PathBuf::from(&pointer.dir), dst);
        assert_eq!(pointer.previous.as_deref().map(PathBuf::from), Some(src.clone()));
        assert_eq!(resolve_pointer(&home, std::fs::read_to_string(home.join(POINTER_FILE)).ok().as_deref()), Resolution::Moved(dst.clone()));

        // 少一个文件核对不过
        let files = list_files(&src).unwrap();
        std::fs::remove_file(dst.join("audio/s1/2030-01-01T00-00-00-000Z.wav")).unwrap();
        assert!(verify_files(&dst, &files).is_err());

        // 取消
        let dst2 = std::env::temp_dir().join(format!("solevup-datadir-dst2-{}", uuid::Uuid::new_v4()));
        assert!(copy_files(&src, &dst2, &files, &AtomicBool::new(true), |_, _| {}).is_err());
        drop(conn);
        for d in [&src, &dst, &dst2, &home] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    #[test]
    fn delete_previous_keeps_pointer_in_home() {
        let home = temp_dir("home");
        make_data_dir(&home);
        std::fs::create_dir_all(home.join("chat-images")).unwrap();
        std::fs::write(home.join(POINTER_FILE), "{}").unwrap();
        let current = temp_dir("current");
        make_data_dir(&current);
        assert!(check_previous(&current, &current).is_err());
        check_previous(&current, &home).unwrap();
        delete_previous(&home, &home).unwrap();
        let left: Vec<_> = std::fs::read_dir(&home).unwrap().flatten().map(|e| e.file_name()).collect();
        assert_eq!(left, vec![std::ffi::OsString::from(POINTER_FILE)]);
        // 不像数据文件夹的不删
        let random = temp_dir("random");
        std::fs::write(random.join("a.txt"), b"x").unwrap();
        assert!(check_previous(&current, &random).is_err());
        for d in [&home, &current, &random] {
            let _ = std::fs::remove_dir_all(d);
        }
    }
}
