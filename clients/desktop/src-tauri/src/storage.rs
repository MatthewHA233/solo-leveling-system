// ══════════════════════════════════════════════
// 存储空间（设置 → 存储空间）：各类数据占多少地方、那块盘还剩多少。这里只读，不改任何东西
//
// 数据文件夹里的按第一层分（data_dir.rs 文件头写了哪些东西放在数据文件夹里）：
//   solo.db 和它旁边的文件 = 数据库；chat-images = 聊天图片；audio = 聊天录音；notes = 笔记附件；其余 = 其他
// 数据文件夹外面的另算：B 站下载 / 转录用的视频（库里记着的下载文件和它的衍生文件）、屏幕截图（截图设置里的文件夹）、
// 开发版的日志（算进其他）。手机端同样的一页在 android/.../storage/StorageModule.kt
// 点进一类看一个个文件、没人用的文件、按时间清理、勾选删除在 storage_files.rs
// ══════════════════════════════════════════════

use crate::db::Database;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DiskSpace {
    pub free: u64,
    pub total: u64,
}

/// 这个路径所在那块盘的剩余和总量。路径还不存在时看最近一层存在的上级
pub fn disk_space(path: &Path) -> Option<DiskSpace> {
    let mut p = path.to_path_buf();
    while !p.exists() {
        p = p.parent()?.to_path_buf();
    }
    disk_space_of(&p)
}

#[cfg(windows)]
fn disk_space_of(path: &Path) -> Option<DiskSpace> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let (mut free, mut total, mut total_free) = (0u64, 0u64, 0u64);
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut free, &mut total, &mut total_free) };
    (ok != 0).then_some(DiskSpace { free, total })
}

#[cfg(not(windows))]
fn disk_space_of(path: &Path) -> Option<DiskSpace> {
    // 不为这一个数字加依赖：问系统自带的 df（-P 固定列，-k 按 1024 字节一块）
    let out = std::process::Command::new("df").arg("-k").arg("-P").arg(path).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().nth(1)?;
    let cols: Vec<&str> = line.split_whitespace().collect();
    let total: u64 = cols.get(1)?.parse().ok()?;
    let free: u64 = cols.get(3)?.parse().ok()?;
    Some(DiskSpace { free: free * 1024, total: total * 1024 })
}

pub fn human_bytes(n: u64) -> String {
    const KB: f64 = 1024.0;
    let f = n as f64;
    if f < KB {
        format!("{n} B")
    } else if f < KB * KB {
        format!("{:.1} KB", f / KB)
    } else if f < KB * KB * KB {
        format!("{:.1} MB", f / KB / KB)
    } else {
        format!("{:.2} GB", f / KB / KB / KB)
    }
}

/// 数据文件夹里一个文件算哪一类（rel = 相对数据文件夹的路径）
pub fn classify(rel: &Path) -> &'static str {
    let mut parts = rel.components();
    let first = parts.next().map(|c| c.as_os_str().to_string_lossy().into_owned()).unwrap_or_default();
    let top_level_file = parts.next().is_none();
    match first.as_str() {
        "chat-images" if !top_level_file => "chatImages",
        "audio" if !top_level_file => "chatAudio",
        "notes" if !top_level_file => "noteAssets",
        name if top_level_file
            && (name == "solo.db"
                || name.ends_with(".db")
                || name.ends_with(".db-journal")
                || name.ends_with(".db-wal")
                || name.ends_with(".db-shm")) => "database",
        _ => "other",
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageCategory {
    pub key: &'static str,
    pub label: &'static str,
    pub bytes: u64,
    pub files: u64,
    /// 放在哪（数据文件夹外面的才给）
    pub path: Option<String>,
    pub note: Option<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackInfo {
    pub wanted: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreviousDir {
    pub path: String,
    pub bytes: u64,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageReport {
    pub data_dir: String,
    pub home_dir: String,
    pub moved: bool,
    pub fallback: Option<FallbackInfo>,
    /// 换位置前的旧文件夹（留着当备份）
    pub previous: Option<PreviousDir>,
    /// 数据文件夹所在那块盘
    pub disk: Option<DiskSpace>,
    pub data_dir_bytes: u64,
    pub total: u64,
    pub categories: Vec<StorageCategory>,
}

fn walk(root: &Path, mut on_file: impl FnMut(&Path, u64)) {
    let mut stack = vec![PathBuf::new()];
    while let Some(rel_dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(root.join(&rel_dir)) else { continue };
        for entry in entries.flatten() {
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() { continue; }
            let rel = rel_dir.join(entry.file_name());
            if ft.is_dir() {
                stack.push(rel);
            } else if let Ok(m) = entry.metadata() {
                on_file(&rel, m.len());
            }
        }
    }
}

impl Database {
    /// 库里记着的视频下载文件（B 站下载、转录用的）
    pub async fn video_download_paths(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn
            .prepare("SELECT DISTINCT download_path FROM bili_video_assets WHERE download_path IS NOT NULL AND download_path != ''")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }
}

fn build_report(video_paths: Vec<String>, log_dir: Option<PathBuf>) -> StorageReport {
    let data_dir = crate::data_dir::current();
    let home = crate::data_dir::home();

    let mut sums: std::collections::HashMap<&'static str, (u64, u64)> = std::collections::HashMap::new();
    walk(&data_dir, |rel, size| {
        // 默认位置里的指针文件算其他
        let e = sums.entry(classify(rel)).or_default();
        e.0 += size;
        e.1 += 1;
    });
    let data_dir_bytes: u64 = sums.values().map(|v| v.0).sum();

    // 下载的视频：同一个文件只算一次
    let mut seen = std::collections::HashSet::new();
    let (mut video_bytes, mut video_files) = (0u64, 0u64);
    let mut video_dirs: Vec<String> = Vec::new();
    for p in &video_paths {
        for f in crate::bili_derivative_paths(p) {
            if !seen.insert(f.clone()) { continue; }
            if let Ok(m) = std::fs::metadata(&f) {
                if m.is_file() {
                    video_bytes += m.len();
                    video_files += 1;
                    if let Some(dir) = f.parent().map(|d| d.to_string_lossy().into_owned()) {
                        if !video_dirs.contains(&dir) { video_dirs.push(dir); }
                    }
                }
            }
        }
    }

    // 屏幕截图在自己的文件夹（截图设置里选）；放在数据文件夹里面的已经算进去了
    let shots = crate::perception::screenshot_storage_info()
        .ok()
        .filter(|s| !Path::new(&s.path).starts_with(&data_dir));

    // 开发版的日志
    let (mut log_bytes, mut log_files) = (0u64, 0u64);
    if let Some(dir) = log_dir.filter(|d| !d.starts_with(&data_dir)) {
        walk(&dir, |_, size| {
            log_bytes += size;
            log_files += 1;
        });
    }

    let get = |k: &str| sums.get(k).copied().unwrap_or((0, 0));
    let mut categories = vec![
        StorageCategory { key: "database", label: "数据库", bytes: get("database").0, files: get("database").1, path: None, note: None },
        StorageCategory { key: "chatImages", label: "聊天图片", bytes: get("chatImages").0, files: get("chatImages").1, path: None, note: None },
        StorageCategory { key: "chatAudio", label: "聊天录音", bytes: get("chatAudio").0, files: get("chatAudio").1, path: None, note: None },
        StorageCategory { key: "noteAssets", label: "笔记附件", bytes: get("noteAssets").0, files: get("noteAssets").1, path: None, note: None },
        StorageCategory {
            key: "videos",
            label: "下载的视频",
            bytes: video_bytes,
            files: video_files,
            path: (!video_dirs.is_empty()).then(|| video_dirs.join("；")),
            note: Some("B 站下载和转录用的视频，在下载设置选的文件夹里，不跟着数据文件夹搬"),
        },
    ];
    if let Some(s) = &shots {
        categories.push(StorageCategory {
            key: "screenshots",
            label: "屏幕截图",
            bytes: s.size_bytes,
            files: s.file_count,
            path: Some(s.path.clone()),
            note: Some("在截图设置选的文件夹里，不跟着数据文件夹搬"),
        });
    }
    let other = get("other");
    categories.push(StorageCategory {
        key: "other",
        label: "其他",
        bytes: other.0 + log_bytes,
        files: other.1 + log_files,
        path: None,
        note: Some("Fairy 工作区、本地笔记写回前的备份、日志"),
    });
    let total = categories.iter().map(|c| c.bytes).sum();

    let previous = crate::data_dir::read_pointer(&home)
        .and_then(|p| p.previous)
        .map(PathBuf::from)
        .filter(|p| p != &data_dir)
        .map(|p| PreviousDir {
            exists: p.is_dir(),
            bytes: if p.is_dir() { crate::data_dir::dir_size(&p) } else { 0 },
            path: p.to_string_lossy().into_owned(),
        });

    StorageReport {
        moved: data_dir != home,
        fallback: crate::data_dir::fallback().map(|(wanted, reason)| FallbackInfo { wanted, reason }),
        previous,
        disk: disk_space(&data_dir),
        data_dir: data_dir.to_string_lossy().into_owned(),
        home_dir: home.to_string_lossy().into_owned(),
        data_dir_bytes,
        total,
        categories,
    }
}

pub(crate) async fn db_of(app: &tauri::AppHandle) -> Option<Arc<Database>> {
    use tauri::Manager;
    let state = app.state::<Arc<crate::AppState>>();
    let guard = state.db.read().await;
    guard.clone()
}

/// 存储空间那一页的数字。遍历文件夹放在后台线程，不卡界面
#[tauri::command]
pub async fn get_storage_report(app: tauri::AppHandle) -> Result<StorageReport, String> {
    use tauri::Manager;
    let video_paths = match db_of(&app).await {
        Some(db) => db.video_download_paths().await.unwrap_or_default(),
        None => Vec::new(),
    };
    let log_dir = app.path().app_log_dir().ok();
    tokio::task::spawn_blocking(move || build_report(video_paths, log_dir))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_by_first_folder() {
        assert_eq!(classify(Path::new("solo.db")), "database");
        assert_eq!(classify(Path::new("solo.db-journal")), "database");
        assert_eq!(classify(Path::new("chat-images/0123456789abcdef.jpg")), "chatImages");
        assert_eq!(classify(Path::new("audio/s1/2030-01-01T00-00-00-000Z.wav")), "chatAudio");
        assert_eq!(classify(Path::new("notes/assets/x.png")), "noteAssets");
        assert_eq!(classify(Path::new("vault-backups/a/b.md")), "other");
        assert_eq!(classify(Path::new("panic.log")), "other");
        assert_eq!(classify(Path::new("data-location.json")), "other");
        // 子文件夹里的 .db 不算数据库
        assert_eq!(classify(Path::new("fairy-workspace/x.db")), "other");
    }

    #[test]
    fn disk_space_of_temp_dir() {
        let d = disk_space(&std::env::temp_dir().join("solevup-not-there/sub")).expect("读得到");
        assert!(d.total > 0 && d.free <= d.total);
    }

    #[test]
    fn human_bytes_units() {
        assert_eq!(human_bytes(12), "12 B");
        assert_eq!(human_bytes(1536), "1.5 KB");
        assert_eq!(human_bytes(5 * 1024 * 1024), "5.0 MB");
    }
}
