// ══════════════════════════════════════════════
// 存储空间里每一类往下看到一个个文件：文件列表、没人用的文件、按时间清理、勾选删除（设置 → 存储空间）
//
// 规则两端各有一份，改要同时改（手机端 android/.../storage/StorageFiles.kt、StorageModule.kt；
// 界面 components/settings/StorageSettings.tsx，手机端 src/components/fairy/StorageSection.tsx）：
//   · 一条 = category + key（删的时候用）+ name + bytes + files（一条可以是一组文件，比如一个文件夹）+ time（毫秒）
//     + owner（属于谁）+ orphan（没人用）+ locked（不能在这里删的原因）+ here / peer（这台设备上有没有、对端有没有）。
//     time：聊天文件取消息的时间，手机端笔记缓存取上次用到的时间，其余取文件的修改时间
//   · 聊天图片 / 录音：owner = 会话标题 + 那条消息的开头。删 = 只删这台设备上的文件；有消息引用的先按会话记进
//     chat_media_cleared（和按会话清理同一张表、同一套跳过规则，见 chat_media.rs），同步不会再拉回来
//   · 没人用的（orphan）：
//       聊天图片 / 录音没有任何消息引用、放了超过一天（刚选还没发的图、还没落库的录音不算）
//       笔记附件：桌面端 = 没有任何页面（回收站里的也算）的正文、封面、图标用到，放了超过一天；
//                 手机端 = 缓存目录里缓存表没有记录的文件
//       没写完的临时文件（.part / .tmp 等），放了超过一小时
//       手机端：已经装上的更新安装包（版本不比现在装的新）
//     界面上先列出来、给总数和大小，再一起删
//   · 按时间清理：time 早于 N 天前、没有 locked 的。先给个数和大小，删的就是预览里那些
//   · 删的时候按 key 在重新列出来的清单里找，找不到或 locked 的跳过（界面上看到的清单过时了也删不错）
//   · 笔记附件：桌面端是原件，有页面在用的不能在这里删（去页面里删图片）；手机端是缓存，删了下次打开再从电脑取，
//     手机上新加、还没传到电脑的（pinned）不能删
//   · 视频：桌面端列出来，不在这里删（下载记录和转录连在一起，去 B 站面板删）；
//     手机端是从电脑挑着下到手机的（filesDir/videos，经 sync_videos.rs 的接口下，规则在手机端 videos/VideoSync.kt），
//     条目 key = 视频 id，用 here / peer 标在哪台设备上；只在电脑上的不能删，删手机上这份 = 不再下到手机
// ══════════════════════════════════════════════

use crate::chat_media::{image_ids_in, MediaRefs, KIND_AUDIO, KIND_IMAGE};
use crate::db::Database;
use chrono::TimeZone;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DAY_MS: i64 = 24 * 3600 * 1000;
/// 没人用的文件放了这么久才算留下的（和 chat_media::ORPHAN_GRACE 一样）
pub const ORPHAN_GRACE_MS: i64 = DAY_MS;
/// 临时文件放了这么久才算没写完扔下的
pub const TEMP_GRACE_MS: i64 = 3600 * 1000;

pub const CAT_DATABASE: &str = "database";
pub const CAT_CHAT_IMAGES: &str = "chatImages";
pub const CAT_CHAT_AUDIO: &str = "chatAudio";
pub const CAT_NOTE_ASSETS: &str = "noteAssets";
pub const CAT_VIDEOS: &str = "videos";
pub const CAT_OTHER: &str = "other";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct StorageFile {
    pub category: String,
    pub key: String,
    pub name: String,
    pub bytes: u64,
    pub files: u64,
    pub time: i64,
    pub owner: String,
    /// chat / note / video / app / none
    pub owner_kind: &'static str,
    pub owner_id: Option<String>,
    pub orphan: bool,
    pub locked: Option<String>,
    pub here: bool,
    pub peer: Option<bool>,
    #[serde(skip)]
    pub path: PathBuf,
    /// 是一整个文件夹（删的时候整个删）
    #[serde(skip)]
    pub is_dir: bool,
}

impl StorageFile {
    fn new(category: &str, key: impl Into<String>, name: impl Into<String>, path: PathBuf, bytes: u64, time: i64) -> Self {
        StorageFile {
            category: category.into(),
            key: key.into(),
            name: name.into(),
            bytes,
            files: 1,
            time,
            owner: String::new(),
            owner_kind: "none",
            owner_id: None,
            orphan: false,
            locked: None,
            here: true,
            peer: None,
            path,
            is_dir: false,
        }
    }

    fn owned(mut self, kind: &'static str, id: Option<String>, label: impl Into<String>) -> Self {
        self.owner_kind = kind;
        self.owner_id = id;
        self.owner = label.into();
        self
    }

    fn lock(mut self, reason: &str) -> Self {
        self.locked = Some(reason.into());
        self
    }

    fn orphan(mut self, label: &str) -> Self {
        self.orphan = true;
        self.owner_kind = "none";
        self.owner = label.into();
        self
    }
}

// ── 纯函数（两端一样，改要一起改）──

/// 没写完的临时文件
pub fn is_temp_name(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    [".part", ".tmp", ".partial", ".crdownload", ".download"].iter().any(|s| n.ends_with(s))
}

/// 文字里出现的笔记附件文件名（36 位 uuid + . + 1~8 位扩展名）。宁多勿少：扩展名后面还连着字母数字时，各种长度都算上
pub fn asset_names_in(text: &str, out: &mut HashSet<String>) {
    let b = text.as_bytes();
    for i in 36..b.len() {
        if b[i] != b'.' {
            continue;
        }
        let stem = &b[i - 36..i];
        if !stem.iter().all(|c| c.is_ascii_hexdigit() || *c == b'-') {
            continue;
        }
        let mut j = i + 1;
        while j < b.len() && j - i - 1 < 8 && b[j].is_ascii_alphanumeric() {
            j += 1;
        }
        for end in (i + 2)..=j {
            out.insert(String::from_utf8_lossy(&b[i - 36..end]).to_ascii_lowercase());
        }
    }
}

/// 消息开头一小段（去掉图片标记），列表里说明这个文件是哪条消息的
pub fn snippet(content: &str) -> String {
    let rest = match content.strip_prefix("[图片:") {
        Some(r) => r.split_once(']').map(|(_, t)| t).unwrap_or(""),
        None => content,
    };
    let text = rest.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut s: String = text.chars().take(24).collect();
    if text.chars().count() > 24 {
        s.push('…');
    }
    s
}

pub fn chat_owner_label(title: &str, content: Option<&str>) -> String {
    let title = if title.trim().is_empty() { "（没有标题）" } else { title.trim() };
    let s = content.map(snippet).unwrap_or_default();
    if s.is_empty() { format!("「{title}」") } else { format!("「{title}」· {s}") }
}

/// 消息时间 → 毫秒。ISO（带时区）、本地「yyyy-MM-dd HH:mm:ss」、毫秒数都认
pub fn parse_time_ms(ts: &str) -> Option<i64> {
    let ts = ts.trim();
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(ts) {
        return Some(t.timestamp_millis());
    }
    if let Ok(n) = chrono::NaiveDateTime::parse_from_str(ts, "%Y-%m-%d %H:%M:%S") {
        return chrono::Local.from_local_datetime(&n).earliest().map(|t| t.timestamp_millis());
    }
    ts.parse::<i64>().ok()
}

/// 按时间清理：早于 cutoff、能删的
pub fn older_than(files: &[StorageFile], cutoff_ms: i64) -> Vec<StorageFile> {
    files.iter().filter(|f| f.here && f.locked.is_none() && f.time < cutoff_ms).cloned().collect()
}

/// 要删的聊天文件里有消息引用的，按会话分好（删之前先记进 chat_media_cleared）。items = (kind, key, 会话 id)
pub fn plan_marks(items: &[(&str, String, Option<String>)]) -> Vec<(String, MediaRefs)> {
    let mut by_session: BTreeMap<String, MediaRefs> = BTreeMap::new();
    for (kind, key, session) in items {
        let Some(session) = session else { continue };
        let refs = by_session.entry(session.clone()).or_default();
        let list = if *kind == KIND_IMAGE { &mut refs.images } else { &mut refs.audio };
        if !list.contains(key) {
            list.push(key.clone());
        }
    }
    by_session.into_iter().collect()
}

// ── 从库里读：谁在用 ──

#[derive(Debug, Clone)]
pub struct ChatOwner {
    pub session_id: String,
    pub label: String,
    pub time: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct ChatOwners {
    pub images: HashMap<String, ChatOwner>,
    pub audio: HashMap<String, ChatOwner>,
}

#[derive(Debug, Clone)]
pub struct PageOwner {
    pub page_id: String,
    pub title: String,
    pub in_trash: bool,
    /// 一共几页在用
    pub pages: u32,
}

#[derive(Debug, Clone)]
pub struct VideoRow {
    pub bvid: String,
    pub path: String,
    pub title: String,
}

impl Database {
    /// 每个聊天图片 / 录音最早出现在哪条消息
    pub async fn chat_media_owners(&self) -> Result<ChatOwners, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT m.session_id, COALESCE(s.title, ''), m.timestamp, m.content, m.audio_path
             FROM chat_messages m LEFT JOIN chat_sessions s ON s.id = m.session_id
             WHERE m.content LIKE '[图片:%' OR (m.audio_path IS NOT NULL AND m.audio_path != '')
             ORDER BY m.timestamp, m.rowid",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
        ))).map_err(|e| e.to_string())?;
        let mut out = ChatOwners::default();
        for row in rows {
            let (session_id, title, ts, content, audio) = row.map_err(|e| e.to_string())?;
            let owner = ChatOwner {
                session_id,
                label: chat_owner_label(&title, content.as_deref()),
                time: parse_time_ms(&ts),
            };
            for id in image_ids_in(content.as_deref().unwrap_or("")) {
                out.images.entry(id).or_insert_with(|| owner.clone());
            }
            if let Some(p) = audio.filter(|p| crate::chat_audio::is_chat_audio_path(p)) {
                out.audio.entry(p).or_insert_with(|| owner.clone());
            }
        }
        Ok(out)
    }

    /// 笔记附件文件名 → 用到它的页面（正文、封面、图标；回收站里的也算）
    pub async fn note_asset_owners(&self) -> Result<HashMap<String, PageOwner>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT id, title, deleted_at IS NOT NULL, COALESCE(content, ''), COALESCE(cover, ''), COALESCE(icon, '')
             FROM note_pages ORDER BY deleted_at IS NOT NULL, updated_at DESC",
        ).map_err(|e| e.to_string())?;
        let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
        let mut out: HashMap<String, PageOwner> = HashMap::new();
        let mut names = HashSet::new();
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            names.clear();
            for col in 3usize..6 {
                let text: String = r.get(col).map_err(|e| e.to_string())?;
                asset_names_in(&text, &mut names);
            }
            if names.is_empty() {
                continue;
            }
            let id: String = r.get(0).map_err(|e| e.to_string())?;
            let title: String = r.get(1).map_err(|e| e.to_string())?;
            let in_trash: bool = r.get(2).map_err(|e| e.to_string())?;
            for n in names.drain() {
                out.entry(n)
                    .and_modify(|o| o.pages += 1)
                    .or_insert_with(|| PageOwner { page_id: id.clone(), title: title.clone(), in_trash, pages: 1 });
            }
        }
        Ok(out)
    }

    /// 库里记着的视频下载文件和视频标题
    pub async fn video_rows(&self) -> Result<Vec<VideoRow>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT a.bvid, a.download_path, COALESCE(MAX(h.title), '')
             FROM bili_video_assets a LEFT JOIN bili_history h ON h.bvid = a.bvid
             WHERE a.download_path IS NOT NULL AND a.download_path != ''
             GROUP BY a.bvid, a.download_path",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| Ok(VideoRow { bvid: r.get(0)?, path: r.get(1)?, title: r.get(2)? }))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// 删掉没人用的笔记附件后，去掉它的记录
    pub async fn forget_note_assets(&self, names: &[String]) -> Result<(), String> {
        if names.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().await;
        for n in names {
            conn.execute("DELETE FROM note_assets WHERE name = ?", [n]).map_err(|e| e.to_string())?;
        }
        Ok(())
    }
}

// ── 列文件（在后台线程里跑）──

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn mtime_ms(m: &std::fs::Metadata) -> i64 {
    m.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn read_dir_files(dir: &Path) -> Vec<(String, PathBuf, std::fs::Metadata)> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    entries.flatten().filter_map(|e| {
        let ft = e.file_type().ok()?;
        if ft.is_symlink() {
            return None;
        }
        Some((e.file_name().to_string_lossy().into_owned(), e.path(), e.metadata().ok()?))
    }).collect()
}

/// 一个文件夹里所有文件的大小、个数、最新修改时间
fn dir_totals(dir: &Path) -> (u64, u64, i64) {
    let (mut bytes, mut files, mut newest) = (0u64, 0u64, 0i64);
    let mut stack = vec![dir.to_path_buf()];
    while let Some(d) = stack.pop() {
        for (_, path, m) in read_dir_files(&d) {
            if m.is_dir() {
                stack.push(path);
            } else {
                bytes += m.len();
                files += 1;
                newest = newest.max(mtime_ms(&m));
            }
        }
    }
    (bytes, files, newest)
}

/// 不认识的文件 / 临时文件：放够久算没人用的，没放够的先不动
fn stray(f: StorageFile, now: i64, temp: bool) -> StorageFile {
    let grace = if temp { TEMP_GRACE_MS } else { ORPHAN_GRACE_MS };
    if now - f.time >= grace {
        f.orphan(if temp { "没写完的临时文件" } else { "不认识的文件，没有地方用到" })
    } else {
        f.owned("app", None, "刚写进来的文件").lock("刚写进来，过一阵再看")
    }
}

pub fn list_chat_images(root: &Path, owners: &ChatOwners, now: i64) -> Vec<StorageFile> {
    read_dir_files(root).into_iter().filter(|(_, _, m)| m.is_file()).map(|(name, path, m)| {
        let f = StorageFile::new(CAT_CHAT_IMAGES, name.clone(), name.clone(), path, m.len(), mtime_ms(&m));
        let id = name.strip_suffix(".jpg").filter(|id| crate::is_chat_image_id(id));
        match id {
            Some(id) => match owners.images.get(id) {
                Some(o) => {
                    let mut f = f.owned("chat", Some(o.session_id.clone()), o.label.clone());
                    f.time = o.time.unwrap_or(f.time);
                    f
                }
                None if now - f.time >= ORPHAN_GRACE_MS => f.orphan("没有消息用到（会话删掉了）"),
                None => f.owned("chat", None, "刚选的图，还没发出去"),
            },
            None => stray(f, now, is_temp_name(&name)),
        }
    }).collect()
}

pub fn list_chat_audio(root: &Path, owners: &ChatOwners, now: i64) -> Vec<StorageFile> {
    let mut out = Vec::new();
    for (dir_name, dir_path, dm) in read_dir_files(root) {
        if !dm.is_dir() {
            let f = StorageFile::new(CAT_CHAT_AUDIO, dir_name.clone(), dir_name.clone(), dir_path, dm.len(), mtime_ms(&dm));
            out.push(stray(f, now, is_temp_name(&dir_name)));
            continue;
        }
        for (name, path, m) in read_dir_files(&dir_path) {
            if !m.is_file() {
                continue;
            }
            let rel = format!("{dir_name}/{name}");
            let f = StorageFile::new(CAT_CHAT_AUDIO, rel.clone(), name.clone(), path, m.len(), mtime_ms(&m));
            if !crate::chat_audio::is_chat_audio_path(&rel) {
                out.push(stray(f, now, is_temp_name(&name)));
                continue;
            }
            out.push(match owners.audio.get(&rel) {
                Some(o) => {
                    let mut f = f.owned("chat", Some(o.session_id.clone()), o.label.clone());
                    f.time = o.time.unwrap_or(f.time);
                    f
                }
                None if now - f.time >= ORPHAN_GRACE_MS => f.orphan("没有消息用到（会话删掉了）"),
                None => f.owned("chat", None, "刚录的音，还没存进消息"),
            });
        }
    }
    out
}

/// owners = None：读不到页面，全部先不让删
pub fn list_note_assets(notes_dir: &Path, owners: Option<&HashMap<String, PageOwner>>, now: i64) -> Vec<StorageFile> {
    let assets = notes_dir.join("assets");
    let mut out = Vec::new();
    for (name, path, m) in read_dir_files(&assets) {
        if !m.is_file() {
            continue;
        }
        let f = StorageFile::new(CAT_NOTE_ASSETS, name.clone(), name.clone(), path, m.len(), mtime_ms(&m));
        let Some(owners) = owners else {
            out.push(f.lock("读不到页面，先不删"));
            continue;
        };
        if !crate::notes::is_valid_asset_name(&name) {
            out.push(stray(f, now, is_temp_name(&name)));
            continue;
        }
        out.push(match owners.get(&name.to_ascii_lowercase()) {
            Some(o) => {
                let title = if o.title.trim().is_empty() { "（没有标题）" } else { o.title.trim() };
                let more = if o.pages > 1 { format!(" 等 {} 页", o.pages) } else { String::new() };
                let label = if o.in_trash { format!("回收站里的「{title}」{more}") } else { format!("「{title}」{more}") };
                f.owned("note", Some(o.page_id.clone()), label).lock("页面在用，要删去页面里删掉这张图")
            }
            None if now - f.time >= ORPHAN_GRACE_MS => f.orphan("没有页面用到"),
            None => f.owned("note", None, "刚放进来，还没存到页面里").lock("刚放进来，过一天再看"),
        });
    }
    // notes 底下附件以外的
    for (name, path, m) in read_dir_files(notes_dir) {
        if name == "assets" {
            continue;
        }
        let f = if m.is_dir() {
            let (bytes, files, newest) = dir_totals(&path);
            let mut f = StorageFile::new(CAT_NOTE_ASSETS, format!("dir:{name}"), format!("{name}/"), path, bytes, newest);
            f.files = files;
            f.is_dir = true;
            f
        } else {
            StorageFile::new(CAT_NOTE_ASSETS, name.clone(), name.clone(), path, m.len(), mtime_ms(&m))
        };
        out.push(f.owned("app", None, "笔记要用的文件").lock("应用要用"));
    }
    out
}

pub fn list_videos(rows: &[VideoRow]) -> Vec<StorageFile> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for row in rows {
        for p in crate::bili_derivative_paths(&row.path) {
            if !seen.insert(p.clone()) {
                continue;
            }
            let Ok(m) = std::fs::metadata(&p) else { continue };
            if !m.is_file() {
                continue;
            }
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let title = if row.title.trim().is_empty() { row.bvid.clone() } else { row.title.trim().to_string() };
            let key = p.to_string_lossy().into_owned();
            out.push(
                StorageFile::new(CAT_VIDEOS, key, name, p, m.len(), mtime_ms(&m))
                    .owned("video", Some(row.bvid.clone()), title)
                    .lock("视频在 B 站面板里删（下载记录和转录连在一起）"),
            );
        }
    }
    out
}

pub fn list_database(data_dir: &Path) -> Vec<StorageFile> {
    read_dir_files(data_dir).into_iter()
        .filter(|(name, _, m)| m.is_file() && crate::storage::classify(Path::new(name)) == CAT_DATABASE)
        .map(|(name, path, m)| {
            StorageFile::new(CAT_DATABASE, name.clone(), name, path, m.len(), mtime_ms(&m))
                .owned("app", None, "数据库：昼夜表、聊天、笔记、设置都在里面")
                .lock("数据库不能在这里删")
        })
        .collect()
}

/// 其他：数据文件夹第一层里不归前几类的（文件夹整个算一条）+ 日志文件夹里的日志
pub fn list_other(data_dir: &Path, log_dir: Option<&Path>, now: i64) -> Vec<StorageFile> {
    let mut out = Vec::new();
    for (name, path, m) in read_dir_files(data_dir) {
        let rel = Path::new(&name);
        if m.is_dir() {
            if matches!(name.as_str(), "chat-images" | "audio" | "notes") {
                continue;
            }
            let (bytes, files, newest) = dir_totals(&path);
            let mut f = StorageFile::new(CAT_OTHER, format!("dir:{name}"), format!("{name}/"), path, bytes, newest);
            f.files = files;
            f.is_dir = true;
            out.push(match name.as_str() {
                "vault-backups" => f.owned("app", None, "本地笔记第一次写回文件前留的备份；确认笔记文件都好好的再删"),
                "fairy-workspace" => f.owned("app", None, "Fairy 的工作区").lock("Fairy 自己管"),
                _ => f.owned("app", None, "应用要用的文件夹").lock("应用要用"),
            });
            continue;
        }
        if classify_is_db(rel) {
            continue;
        }
        let f = StorageFile::new(CAT_OTHER, name.clone(), name.clone(), path, m.len(), mtime_ms(&m));
        out.push(if name == crate::data_dir::POINTER_FILE {
            f.owned("app", None, "记着数据文件夹换到了哪").lock("应用要用")
        } else if name == "panic.log" {
            f.owned("app", None, "应用出错退出时留的记录")
        } else if is_temp_name(&name) {
            stray(f, now, true)
        } else {
            f.owned("app", None, "应用要用的文件").lock("应用要用")
        });
    }
    if let Some(dir) = log_dir.filter(|d| !d.starts_with(data_dir)) {
        let mut logs: Vec<StorageFile> = read_dir_files(dir).into_iter().filter(|(_, _, m)| m.is_file()).map(|(name, path, m)| {
            StorageFile::new(CAT_OTHER, format!("log:{name}"), name, path, m.len(), mtime_ms(&m)).owned("app", None, "运行日志")
        }).collect();
        // 最新的那个正在写
        if let Some(newest) = logs.iter_mut().max_by_key(|f| f.time) {
            newest.locked = Some("正在写的日志".into());
        }
        out.extend(logs);
    }
    out
}

fn classify_is_db(rel: &Path) -> bool {
    crate::storage::classify(rel) == CAT_DATABASE
}

// ── Tauri 命令 ──

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileList {
    pub category: String,
    pub files: Vec<StorageFile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSelection {
    pub files: Vec<StorageFile>,
    pub count: u64,
    pub bytes: u64,
}

impl FileSelection {
    fn of(files: Vec<StorageFile>) -> Self {
        FileSelection { count: files.len() as u64, bytes: files.iter().map(|f| f.bytes).sum(), files }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRef {
    pub category: String,
    pub key: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeleteResult {
    pub files: u64,
    pub bytes: u64,
    /// 没删的（清单变了、不能删、删不掉）
    pub skipped: u64,
    /// 删掉的聊天文件属于哪些会话、哪些录音（界面上开着的会话据此收起播放键）
    pub sessions: Vec<String>,
    pub audio: Vec<String>,
}

async fn db(app: &tauri::AppHandle) -> Result<Arc<Database>, String> {
    crate::storage::db_of(app).await.ok_or_else(|| "数据库没打开".to_string())
}

/// 列出这几类的文件（读库在这里，走文件夹在后台线程）
async fn collect(app: &tauri::AppHandle, categories: &[&str]) -> Result<Vec<StorageFile>, String> {
    use tauri::Manager;
    let db = db(app).await?;
    let want = |c: &str| categories.contains(&c);
    let chat = if want(CAT_CHAT_IMAGES) || want(CAT_CHAT_AUDIO) { Some(db.chat_media_owners().await?) } else { None };
    // 读不到页面就全锁上，宁可不删
    let pages = if want(CAT_NOTE_ASSETS) { db.note_asset_owners().await.ok() } else { None };
    let videos = if want(CAT_VIDEOS) { db.video_rows().await.unwrap_or_default() } else { Vec::new() };
    let log_dir = app.path().app_log_dir().ok();
    let cats: Vec<String> = categories.iter().map(|s| s.to_string()).collect();
    tokio::task::spawn_blocking(move || {
        let data_dir = crate::data_dir::current();
        let now = now_ms();
        let mut out = Vec::new();
        for c in &cats {
            match c.as_str() {
                CAT_CHAT_IMAGES => out.extend(list_chat_images(&crate::chat_image_root(), chat.as_ref().unwrap(), now)),
                CAT_CHAT_AUDIO => out.extend(list_chat_audio(&crate::audio_root(), chat.as_ref().unwrap(), now)),
                CAT_NOTE_ASSETS => out.extend(list_note_assets(&data_dir.join("notes"), pages.as_ref(), now)),
                CAT_VIDEOS => out.extend(list_videos(&videos)),
                CAT_DATABASE => out.extend(list_database(&data_dir)),
                CAT_OTHER => out.extend(list_other(&data_dir, log_dir.as_deref(), now)),
                _ => {}
            }
        }
        out
    }).await.map_err(|e| e.to_string())
}

const ALL: [&str; 6] = [CAT_DATABASE, CAT_CHAT_IMAGES, CAT_CHAT_AUDIO, CAT_NOTE_ASSETS, CAT_VIDEOS, CAT_OTHER];

fn known(category: &str) -> Result<&'static str, String> {
    ALL.iter().copied().find(|c| *c == category).ok_or_else(|| format!("没有「{category}」这一类"))
}

/// 一类里的全部文件
#[tauri::command]
pub async fn list_storage_files(app: tauri::AppHandle, category: String) -> Result<FileList, String> {
    let c = known(&category)?;
    Ok(FileList { category, files: collect(&app, &[c]).await? })
}

/// 没人用的文件（各类加起来）
#[tauri::command]
pub async fn list_orphan_files(app: tauri::AppHandle) -> Result<FileSelection, String> {
    let files = collect(&app, &[CAT_CHAT_IMAGES, CAT_CHAT_AUDIO, CAT_NOTE_ASSETS, CAT_OTHER]).await?;
    Ok(FileSelection::of(files.into_iter().filter(|f| f.orphan && f.locked.is_none()).collect()))
}

/// 按时间清理的预览：这一类里 days 天前、能删的
#[tauri::command]
pub async fn preview_old_files(app: tauri::AppHandle, category: String, days: u32) -> Result<FileSelection, String> {
    let c = known(&category)?;
    let files = collect(&app, &[c]).await?;
    Ok(FileSelection::of(older_than(&files, now_ms() - days as i64 * DAY_MS)))
}

/// 删勾选的文件：按 key 在重新列出来的清单里找，找不到或不能删的跳过
#[tauri::command]
pub async fn delete_storage_files(app: tauri::AppHandle, items: Vec<FileRef>) -> Result<DeleteResult, String> {
    let mut cats: Vec<&str> = Vec::new();
    for it in &items {
        let c = known(&it.category)?;
        if !cats.contains(&c) {
            cats.push(c);
        }
    }
    let current = collect(&app, &cats).await?;
    let by_key: HashMap<(String, String), StorageFile> =
        current.into_iter().map(|f| ((f.category.clone(), f.key.clone()), f)).collect();
    let mut result = DeleteResult::default();
    let mut doomed: Vec<StorageFile> = Vec::new();
    let mut seen = HashSet::new();
    for it in items {
        if !seen.insert((it.category.clone(), it.key.clone())) {
            continue;
        }
        match by_key.get(&(it.category, it.key)) {
            Some(f) if f.locked.is_none() => doomed.push(f.clone()),
            _ => result.skipped += 1,
        }
    }

    // 聊天文件有消息引用的先记下来：删到一半断了，下一轮同步也不会拉回来
    let marks: Vec<(&str, String, Option<String>)> = doomed.iter().filter_map(|f| match f.category.as_str() {
        CAT_CHAT_IMAGES => f.key.strip_suffix(".jpg").map(|id| (KIND_IMAGE, id.to_string(), f.owner_id.clone())),
        CAT_CHAT_AUDIO => Some((KIND_AUDIO, f.key.clone(), f.owner_id.clone())),
        _ => None,
    }).collect();
    let db = db(&app).await?;
    for (session, refs) in plan_marks(&marks) {
        db.mark_chat_media_cleared(&session, &refs).await?;
        result.sessions.push(session);
        result.audio.extend(refs.audio);
    }

    let (deleted, freed, failed, gone_assets) = tokio::task::spawn_blocking(move || {
        let audio_root = crate::audio_root();
        let (mut n, mut bytes, mut failed) = (0u64, 0u64, 0u64);
        let mut gone_assets = Vec::new();
        for f in doomed {
            let ok = if f.is_dir { std::fs::remove_dir_all(&f.path).is_ok() } else { std::fs::remove_file(&f.path).is_ok() };
            if !ok {
                failed += 1;
                continue;
            }
            n += f.files;
            bytes += f.bytes;
            if f.category == CAT_NOTE_ASSETS && !f.is_dir {
                gone_assets.push(f.key.clone());
            }
            if f.category == CAT_CHAT_AUDIO {
                if let Some(dir) = f.path.parent().filter(|d| d.as_os_str() != audio_root.as_os_str()) {
                    let _ = std::fs::remove_dir(dir); // 不空就删不掉，正好
                }
            }
        }
        (n, bytes, failed, gone_assets)
    }).await.map_err(|e| e.to_string())?;
    db.forget_note_assets(&gone_assets).await?;
    result.files = deleted;
    result.bytes = freed;
    result.skipped += failed;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    const IMG_A: &str = "0123456789abcdef";
    const IMG_B: &str = "fedcba9876543210";
    const AUDIO_A: &str = "s1/2030-01-02T03-04-05-678Z.wav";
    const ASSET: &str = "0f8e7d6c-1111-4222-8333-944455556666.png";

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("solevup-storage-files-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn temp_names() {
        assert!(is_temp_name("0123456789abcdef.part"));
        assert!(is_temp_name("x.wav.PART"));
        assert!(is_temp_name("data-location.json.tmp"));
        assert!(!is_temp_name("0123456789abcdef.jpg"));
    }

    #[test]
    fn asset_names_from_text() {
        let mut out = HashSet::new();
        asset_names_in(&format!(r#"{{"url":"note-asset://{ASSET}"}} 还有 /api/notes/assets/{}"#, ASSET.to_uppercase()), &mut out);
        assert!(out.contains(ASSET));
        asset_names_in("没有附件 1234.png", &mut out);
        assert!(!out.iter().any(|n| n.contains("1234")));
        // 扩展名后面连着字时也认得出
        let mut out2 = HashSet::new();
        asset_names_in(&format!("{ASSET}abc"), &mut out2);
        assert!(out2.contains(ASSET));
    }

    #[test]
    fn snippets_and_times() {
        assert_eq!(snippet(&format!("[图片:{IMG_A}]\n看这个")), "看这个");
        assert_eq!(snippet(&"字".repeat(30)), format!("{}…", "字".repeat(24)));
        assert_eq!(chat_owner_label("", Some("你好")), "「（没有标题）」· 你好");
        assert_eq!(parse_time_ms("2030-01-02T03:04:05.678Z"), Some(1893553445678));
        assert_eq!(parse_time_ms("1893553445678"), Some(1893553445678));
        assert!(parse_time_ms("2030-01-02 03:04:05").is_some());
        assert_eq!(parse_time_ms("不是时间"), None);
    }

    fn file(key: &str, time: i64, locked: bool) -> StorageFile {
        let f = StorageFile::new(CAT_CHAT_AUDIO, key, key, PathBuf::from(key), 10, time);
        if locked { f.lock("不行") } else { f }
    }

    #[test]
    fn age_cleanup_skips_locked_and_new() {
        let files = vec![file("old", 100, false), file("old-locked", 100, true), file("new", 10_000, false)];
        let picked = older_than(&files, 5_000);
        assert_eq!(picked.iter().map(|f| f.key.as_str()).collect::<Vec<_>>(), vec!["old"]);
    }

    #[test]
    fn marks_grouped_by_session() {
        let marks = plan_marks(&[
            (KIND_IMAGE, IMG_A.to_string(), Some("s1".to_string())),
            (KIND_AUDIO, AUDIO_A.to_string(), Some("s1".to_string())),
            (KIND_IMAGE, IMG_A.to_string(), Some("s1".to_string())),
            (KIND_IMAGE, IMG_B.to_string(), Some("s2".to_string())),
            // 没有消息引用的不用记
            (KIND_IMAGE, "aaaaaaaaaaaaaaaa".to_string(), None),
        ]);
        assert_eq!(marks.len(), 2);
        assert_eq!(marks[0].0, "s1");
        assert_eq!(marks[0].1, MediaRefs { images: vec![IMG_A.into()], audio: vec![AUDIO_A.into()] });
        assert_eq!(marks[1].1.images, vec![IMG_B.to_string()]);
    }

    #[test]
    fn listing_marks_owners_and_orphans() {
        let root = temp_root();
        let (img, audio, notes) = (root.join("chat-images"), root.join("audio"), root.join("notes"));
        std::fs::create_dir_all(&img).unwrap();
        std::fs::create_dir_all(audio.join("s1")).unwrap();
        std::fs::create_dir_all(notes.join("assets")).unwrap();
        std::fs::write(img.join(format!("{IMG_A}.jpg")), vec![0u8; 100]).unwrap();
        std::fs::write(img.join(format!("{IMG_B}.jpg")), vec![0u8; 7]).unwrap();
        std::fs::write(img.join(format!("{IMG_B}.part")), vec![0u8; 3]).unwrap();
        std::fs::write(audio.join(AUDIO_A), vec![0u8; 50]).unwrap();
        std::fs::write(notes.join("assets").join(ASSET), vec![0u8; 20]).unwrap();
        let other_asset = "11111111-2222-4333-8444-555555555555.jpg";
        std::fs::write(notes.join("assets").join(other_asset), vec![0u8; 9]).unwrap();

        let mut owners = ChatOwners::default();
        let o = ChatOwner { session_id: "s1".into(), label: "「会话」· 看这个".into(), time: Some(42) };
        owners.images.insert(IMG_A.into(), o.clone());
        owners.audio.insert(AUDIO_A.into(), o);
        let later = now_ms() + 2 * DAY_MS;

        let images = list_chat_images(&img, &owners, later);
        let a = images.iter().find(|f| f.key == format!("{IMG_A}.jpg")).unwrap();
        assert_eq!((a.owner_id.as_deref(), a.time, a.orphan), (Some("s1"), 42, false));
        let b = images.iter().find(|f| f.key == format!("{IMG_B}.jpg")).unwrap();
        assert!(b.orphan && b.locked.is_none());
        assert!(images.iter().find(|f| f.key.ends_with(".part")).unwrap().orphan);
        // 刚放下的不算没人用
        assert!(!list_chat_images(&img, &owners, now_ms()).iter().any(|f| f.orphan && !f.key.ends_with(".part")));

        let rec = list_chat_audio(&audio, &owners, later);
        assert_eq!(rec.len(), 1);
        assert_eq!(rec[0].key, AUDIO_A);

        let mut pages = HashMap::new();
        pages.insert(ASSET.to_string(), PageOwner { page_id: "p1".into(), title: "读书".into(), in_trash: false, pages: 1 });
        let assets = list_note_assets(&notes, Some(&pages), later);
        let used = assets.iter().find(|f| f.key == ASSET).unwrap();
        assert!(used.locked.is_some() && used.owner.contains("读书"));
        assert!(assets.iter().find(|f| f.key == other_asset).unwrap().orphan);
        // 读不到页面：全锁上
        assert!(list_note_assets(&notes, None, later).iter().all(|f| f.locked.is_some()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn other_groups_folders_and_locks_app_files() {
        let root = temp_root();
        std::fs::write(root.join("solo.db"), b"x").unwrap();
        std::fs::write(root.join("panic.log"), b"boom").unwrap();
        std::fs::write(root.join(crate::data_dir::POINTER_FILE), b"{}").unwrap();
        std::fs::create_dir_all(root.join("vault-backups/a")).unwrap();
        std::fs::write(root.join("vault-backups/a/b.md"), b"12345").unwrap();
        std::fs::create_dir_all(root.join("fairy-workspace")).unwrap();
        std::fs::write(root.join("fairy-workspace/x.txt"), b"1").unwrap();
        std::fs::create_dir_all(root.join("chat-images")).unwrap();
        let other = list_other(&root, None, now_ms());
        assert!(other.iter().all(|f| f.key != "solo.db" && f.key != "dir:chat-images"));
        let backups = other.iter().find(|f| f.key == "dir:vault-backups").unwrap();
        assert_eq!((backups.bytes, backups.files, backups.locked.is_none()), (5, 1, true));
        assert!(other.iter().find(|f| f.key == "dir:fairy-workspace").unwrap().locked.is_some());
        assert!(other.iter().find(|f| f.key == crate::data_dir::POINTER_FILE).unwrap().locked.is_some());
        assert!(other.iter().find(|f| f.key == "panic.log").unwrap().locked.is_none());
        assert_eq!(list_database(&root).len(), 1);
        let _ = std::fs::remove_dir_all(&root);
    }
}
