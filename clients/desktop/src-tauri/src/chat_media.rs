// ══════════════════════════════════════════════
// 聊天里的图片和录音：每个会话占多少地方、按会话清理（设置 → 存储空间）
//
// 规则两端各有一份，改要同时改（手机端 android/.../storage/ChatMedia.kt、ChatMediaStore.kt、StorageModule.kt）：
//   · 一个会话的图片 = 它的消息正文开头 [图片:id1,id2] 标记里的 id（文件 <数据文件夹>/chat-images/<id>.jpg）；
//     录音 = 消息行的 audio_path（文件 <数据文件夹>/audio/<会话 id>/<文件名>.wav），规则见 chat-images.ts、chat_audio.rs
//   · 清理只删这台设备上的文件，消息和文字都留着；对端的文件不动（文件本来就不在同步协议里）
//   · 清掉的记在本机表 chat_media_cleared（kind = image / audio，key = 图片 id / 录音相对路径，session_id = 从哪个会话清的），
//     不进同步。每轮同步后、收到聊天直推后去对端拉缺的文件时跳过这些（sync_engine.rs pull_chat_images / pull_chat_audio
//     用 skip_cleared），不然下一轮同步又拉回来了
//   · 界面上点占位取回某一个文件（fetch_back_chat_media）：去已链接的设备拉，拉到了才从表里拿掉；对端也没有就留着记录
//     桌面端只有图片能点着取回，清掉的录音和还没拉到的一样只显示文字；手机端点播放会去取回
//   · 整个会话「取回」（restore_chat_session_media）：把这个会话引用的记录全拿掉，马上去各台已链接的设备拉一次
//   · 删掉的会话留下的文件（没有消息引用）单独算一行「已删除的会话」，清理时直接删，放了不到一天的不动
//     （刚选还没发的图、还没落库的录音）
//   · 存储空间里点进「聊天图片 / 聊天录音」一个个删、按时间清理（storage_files.rs）也记进同一张表，跳过规则一样
// ══════════════════════════════════════════════

use crate::db::Database;
use rusqlite::{params, Connection};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

pub const KIND_IMAGE: &str = "image";
pub const KIND_AUDIO: &str = "audio";
/// 没有消息引用的文件放了这么久才算留下的
pub const ORPHAN_GRACE: Duration = Duration::from_secs(24 * 3600);

/// 消息正文开头 [图片:…] 里的图片 id，形状不对的不要
pub fn image_ids_in(content: &str) -> Vec<String> {
    let Some(rest) = content.strip_prefix("[图片:") else { return Vec::new() };
    let Some((marker, _)) = rest.split_once(']') else { return Vec::new() };
    marker.split(',').filter(|id| crate::is_chat_image_id(id)).map(str::to_string).collect()
}

/// 一个会话引用的图片和录音（去重、按出现顺序）
#[derive(Debug, Default, Clone, PartialEq)]
pub struct MediaRefs {
    pub images: Vec<String>,
    pub audio: Vec<String>,
}

impl MediaRefs {
    /// rows = 消息的 (正文, audio_path)
    pub fn collect<'a>(rows: impl IntoIterator<Item = (Option<&'a str>, Option<&'a str>)>) -> Self {
        let mut out = MediaRefs::default();
        let (mut seen_img, mut seen_audio) = (HashSet::new(), HashSet::new());
        for (content, audio) in rows {
            for id in image_ids_in(content.unwrap_or("")) {
                if seen_img.insert(id.clone()) { out.images.push(id); }
            }
            if let Some(p) = audio.filter(|p| crate::chat_audio::is_chat_audio_path(p)) {
                if seen_audio.insert(p.to_string()) { out.audio.push(p.to_string()); }
            }
        }
        out
    }

    pub fn is_empty(&self) -> bool {
        self.images.is_empty() && self.audio.is_empty()
    }
}

/// 去对端拉缺的文件时跳过本机清理过的（两端一样，改要一起改）
pub fn skip_cleared(refs: impl IntoIterator<Item = String>, cleared: &HashSet<String>) -> Vec<String> {
    refs.into_iter().filter(|r| !cleared.contains(r)).collect()
}

/// 这台设备上有的那几个文件占多少
#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaUsage {
    pub image_count: u64,
    pub image_bytes: u64,
    pub audio_count: u64,
    pub audio_bytes: u64,
}

impl MediaUsage {
    pub fn bytes(&self) -> u64 { self.image_bytes + self.audio_bytes }
}

fn file_len(p: &Path) -> Option<u64> {
    std::fs::metadata(p).ok().filter(|m| m.is_file()).map(|m| m.len())
}

fn image_file(images_root: &Path, id: &str) -> PathBuf {
    images_root.join(format!("{id}.jpg"))
}

fn audio_file(audio_root: &Path, path: &str) -> Option<PathBuf> {
    let (session, file) = path.split_once('/')?;
    crate::chat_audio::is_chat_audio_path(path).then(|| audio_root.join(session).join(file))
}

pub fn usage(images_root: &Path, audio_root: &Path, refs: &MediaRefs) -> MediaUsage {
    let mut u = MediaUsage::default();
    for id in &refs.images {
        if let Some(n) = file_len(&image_file(images_root, id)) {
            u.image_count += 1;
            u.image_bytes += n;
        }
    }
    for p in &refs.audio {
        if let Some(n) = audio_file(audio_root, p).and_then(|f| file_len(&f)) {
            u.audio_count += 1;
            u.audio_bytes += n;
        }
    }
    u
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanResult {
    pub files: u64,
    pub bytes: u64,
}

/// 删掉 refs 里在本机的文件（只删文件）。会话的录音文件夹删空了顺手删掉
pub fn delete_files(images_root: &Path, audio_root: &Path, refs: &MediaRefs) -> CleanResult {
    let mut r = CleanResult::default();
    let mut dirs = HashSet::new();
    let targets = refs.images.iter().map(|id| Some(image_file(images_root, id)))
        .chain(refs.audio.iter().map(|p| audio_file(audio_root, p)));
    for f in targets.flatten() {
        if let Some(n) = file_len(&f) {
            if std::fs::remove_file(&f).is_ok() {
                r.files += 1;
                r.bytes += n;
                if f.starts_with(audio_root) {
                    if let Some(d) = f.parent() { dirs.insert(d.to_path_buf()); }
                }
            }
        }
    }
    for d in dirs {
        let _ = std::fs::remove_dir(d); // 不空就删不掉，正好
    }
    r
}

/// 没有消息引用、放了超过 grace 的文件（删掉的会话留下的）
pub fn orphan_files(
    images_root: &Path,
    audio_root: &Path,
    images: &HashSet<String>,
    audio: &HashSet<String>,
    now: SystemTime,
    grace: Duration,
) -> Vec<(PathBuf, u64, bool)> {
    let old_enough = |m: &std::fs::Metadata| {
        m.modified().ok().and_then(|t| now.duration_since(t).ok()).is_some_and(|age| age >= grace)
    };
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(images_root) {
        for e in entries.flatten() {
            let path = e.path();
            let Some(stem) = path.file_stem().and_then(|s| s.to_str()).map(str::to_string) else { continue };
            if path.extension().and_then(|s| s.to_str()) != Some("jpg") || images.contains(&stem) { continue; }
            if let Ok(m) = e.metadata() {
                if m.is_file() && old_enough(&m) { out.push((path, m.len(), true)); }
            }
        }
    }
    if let Ok(sessions) = std::fs::read_dir(audio_root) {
        for s in sessions.flatten() {
            if !s.file_type().map(|t| t.is_dir()).unwrap_or(false) { continue; }
            let session = s.file_name().to_string_lossy().into_owned();
            let Ok(files) = std::fs::read_dir(s.path()) else { continue };
            for f in files.flatten() {
                let rel = format!("{}/{}", session, f.file_name().to_string_lossy());
                if !crate::chat_audio::is_chat_audio_path(&rel) || audio.contains(&rel) { continue; }
                if let Ok(m) = f.metadata() {
                    if m.is_file() && old_enough(&m) { out.push((f.path(), m.len(), false)); }
                }
            }
        }
    }
    out
}

// ── 本机的清理记录 ──

fn ensure_table(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS chat_media_cleared (
            kind TEXT NOT NULL,
            key TEXT NOT NULL,
            session_id TEXT,
            cleared_at TEXT NOT NULL,
            PRIMARY KEY (kind, key)
        );",
    ).map_err(|e| e.to_string())
}

/// 一个会话和它引用的文件
#[derive(Debug, Clone)]
pub struct SessionRefs {
    pub session_id: String,
    pub title: String,
    pub updated_at: String,
    pub refs: MediaRefs,
}

impl Database {
    /// 本机清理过的（kind = image / audio）
    pub async fn chat_media_cleared(&self, kind: &str) -> Result<HashSet<String>, String> {
        let conn = self.conn.lock().await;
        ensure_table(&conn)?;
        let mut stmt = conn.prepare("SELECT key FROM chat_media_cleared WHERE kind = ?").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([kind], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<HashSet<_>, _>>().map_err(|e| e.to_string())
    }

    /// 还在的会话各自引用了哪些图片和录音（没有的会话不出现）
    pub async fn chat_media_sessions(&self) -> Result<Vec<SessionRefs>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT s.id, s.title, s.updated_at, m.content, m.audio_path
             FROM chat_sessions s JOIN chat_messages m ON m.session_id = s.id
             WHERE s.deleted_at IS NULL
               AND (m.content LIKE '[图片:%' OR (m.audio_path IS NOT NULL AND m.audio_path != ''))
             ORDER BY s.id, m.timestamp, m.rowid",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| Ok((
            r.get::<_, String>(0)?,
            r.get::<_, Option<String>>(1)?.unwrap_or_default(),
            r.get::<_, String>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<String>>(4)?,
        ))).map_err(|e| e.to_string())?;
        let mut order: Vec<String> = Vec::new();
        let mut grouped: HashMap<String, (String, String, Vec<(Option<String>, Option<String>)>)> = HashMap::new();
        for row in rows {
            let (id, title, updated, content, audio) = row.map_err(|e| e.to_string())?;
            let entry = grouped.entry(id.clone()).or_insert_with(|| {
                order.push(id.clone());
                (title, updated, Vec::new())
            });
            entry.2.push((content, audio));
        }
        Ok(order.into_iter().filter_map(|id| {
            let (title, updated_at, rows) = grouped.remove(&id)?;
            let refs = MediaRefs::collect(rows.iter().map(|(c, a)| (c.as_deref(), a.as_deref())));
            (!refs.is_empty()).then_some(SessionRefs { session_id: id, title, updated_at, refs })
        }).collect())
    }

    pub async fn chat_session_media_refs(&self, session_id: &str) -> Result<MediaRefs, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT content, audio_path FROM chat_messages WHERE session_id = ? ORDER BY timestamp, rowid",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([session_id], |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, Option<String>>(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(MediaRefs::collect(rows.iter().map(|(c, a)| (c.as_deref(), a.as_deref()))))
    }

    /// 记下清理过的：之后自动拉取跳过它们
    pub async fn mark_chat_media_cleared(&self, session_id: &str, refs: &MediaRefs) -> Result<(), String> {
        let mut conn = self.conn.lock().await;
        ensure_table(&conn)?;
        let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        for (kind, keys) in [(KIND_IMAGE, &refs.images), (KIND_AUDIO, &refs.audio)] {
            for key in keys {
                tx.execute(
                    "INSERT OR REPLACE INTO chat_media_cleared (kind, key, session_id, cleared_at) VALUES (?, ?, ?, ?)",
                    params![kind, key, session_id, now],
                ).map_err(|e| e.to_string())?;
            }
        }
        tx.commit().map_err(|e| e.to_string())
    }

    /// 拿掉清理记录（取回）；返回拿掉了几条
    pub async fn unmark_chat_media(&self, refs: &MediaRefs) -> Result<usize, String> {
        let conn = self.conn.lock().await;
        ensure_table(&conn)?;
        let mut n = 0;
        for (kind, keys) in [(KIND_IMAGE, &refs.images), (KIND_AUDIO, &refs.audio)] {
            for key in keys {
                n += conn.execute("DELETE FROM chat_media_cleared WHERE kind = ? AND key = ?", params![kind, key])
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(n)
    }
}

// ── Tauri 命令 ──

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMediaRow {
    pub session_id: String,
    pub title: String,
    pub updated_at: String,
    #[serde(flatten)]
    pub usage: MediaUsage,
    /// 这个会话里本机清理过的文件个数
    pub cleared: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatMediaOverview {
    /// 占地方最多的在前
    pub sessions: Vec<SessionMediaRow>,
    /// 删掉的会话留下的
    pub orphans: MediaUsage,
}

async fn db(app: &tauri::AppHandle) -> Result<Arc<Database>, String> {
    crate::storage::db_of(app).await.ok_or_else(|| "数据库没打开".to_string())
}

async fn referenced(db: &Database) -> Result<(HashSet<String>, HashSet<String>), String> {
    let images = db.chat_image_ids().await?;
    let audio = db.chat_audio_paths().await?.into_iter().collect();
    Ok((images, audio))
}

#[tauri::command]
pub async fn list_chat_media_sessions(app: tauri::AppHandle) -> Result<ChatMediaOverview, String> {
    let db = db(&app).await?;
    let sessions = db.chat_media_sessions().await?;
    let cleared_images = db.chat_media_cleared(KIND_IMAGE).await?;
    let cleared_audio = db.chat_media_cleared(KIND_AUDIO).await?;
    let (images, audio) = referenced(&db).await?;
    tokio::task::spawn_blocking(move || {
        let (img_root, audio_root) = (crate::chat_image_root(), crate::audio_root());
        let mut rows: Vec<SessionMediaRow> = sessions.into_iter().filter_map(|s| {
            let usage = usage(&img_root, &audio_root, &s.refs);
            let cleared = s.refs.images.iter().filter(|k| cleared_images.contains(*k)).count()
                + s.refs.audio.iter().filter(|k| cleared_audio.contains(*k)).count();
            (usage.bytes() > 0 || cleared > 0).then(|| SessionMediaRow {
                session_id: s.session_id,
                title: if s.title.trim().is_empty() { "（没有标题）".into() } else { s.title },
                updated_at: s.updated_at,
                usage,
                cleared: cleared as u64,
            })
        }).collect();
        rows.sort_by(|a, b| b.usage.bytes().cmp(&a.usage.bytes())
            .then(b.cleared.cmp(&a.cleared))
            .then(b.updated_at.cmp(&a.updated_at)));
        let mut orphans = MediaUsage::default();
        for (_, size, is_image) in orphan_files(&img_root, &audio_root, &images, &audio, SystemTime::now(), ORPHAN_GRACE) {
            if is_image {
                orphans.image_count += 1;
                orphans.image_bytes += size;
            } else {
                orphans.audio_count += 1;
                orphans.audio_bytes += size;
            }
        }
        ChatMediaOverview { sessions: rows, orphans }
    }).await.map_err(|e| e.to_string())
}

/// 清掉一个会话在这台设备上的图片和录音；session_id 为空 = 删掉的会话留下的
#[tauri::command]
pub async fn clean_chat_session_media(app: tauri::AppHandle, session_id: String) -> Result<CleanResult, String> {
    let db = db(&app).await?;
    if session_id.is_empty() {
        let (images, audio) = referenced(&db).await?;
        return tokio::task::spawn_blocking(move || {
            let mut r = CleanResult::default();
            let audio_root = crate::audio_root();
            for (path, size, _) in orphan_files(&crate::chat_image_root(), &audio_root, &images, &audio, SystemTime::now(), ORPHAN_GRACE) {
                if std::fs::remove_file(&path).is_ok() {
                    r.files += 1;
                    r.bytes += size;
                    if let Some(dir) = path.parent().filter(|d| d.starts_with(&audio_root) && d.as_os_str() != audio_root.as_os_str()) {
                        let _ = std::fs::remove_dir(dir);
                    }
                }
            }
            r
        }).await.map_err(|e| e.to_string());
    }
    let refs = db.chat_session_media_refs(&session_id).await?;
    // 先记再删：删到一半断了，下一轮同步也不会把删掉的拉回来
    db.mark_chat_media_cleared(&session_id, &refs).await?;
    tokio::task::spawn_blocking(move || delete_files(&crate::chat_image_root(), &crate::audio_root(), &refs))
        .await
        .map_err(|e| e.to_string())
}

/// 把一个会话清掉的文件取回来：拿掉清理记录，马上去各台已链接的设备拉
#[tauri::command]
pub async fn restore_chat_session_media(app: tauri::AppHandle, session_id: String) -> Result<usize, String> {
    let db = db(&app).await?;
    let refs = db.chat_session_media_refs(&session_id).await?;
    let n = db.unmark_chat_media(&refs).await?;
    let links = db.list_linked_devices().await.unwrap_or_default();
    if n > 0 && !links.is_empty() {
        let app = Arc::new(app);
        for link in links {
            crate::sync_engine::pull_chat_files_from(db.clone(), app.clone(), link.device_id);
        }
    }
    Ok(n)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FetchBack {
    pub ok: bool,
    /// 没取回来的原因（给主人看的一句话）
    pub reason: Option<String>,
}

/// 点占位取回一个文件：kind = image / audio，key = 图片 id / 录音相对路径
#[tauri::command]
pub async fn fetch_back_chat_media(app: tauri::AppHandle, kind: String, key: String) -> Result<FetchBack, String> {
    let db = db(&app).await?;
    let valid = match kind.as_str() {
        KIND_IMAGE => crate::is_chat_image_id(&key),
        KIND_AUDIO => crate::chat_audio::is_chat_audio_path(&key),
        _ => false,
    };
    if !valid {
        return Err("文件名不对".into());
    }
    match crate::sync_engine::fetch_chat_media_from_peers(&db, &kind, &key).await {
        Ok(true) => {
            let refs = if kind == KIND_IMAGE {
                MediaRefs { images: vec![key], audio: vec![] }
            } else {
                MediaRefs { images: vec![], audio: vec![key] }
            };
            db.unmark_chat_media(&refs).await?;
            Ok(FetchBack { ok: true, reason: None })
        }
        Ok(false) => Ok(FetchBack { ok: false, reason: Some("别的设备上也没有了".into()) }),
        Err(e) => Ok(FetchBack { ok: false, reason: Some(e) }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const IMG_A: &str = "0123456789abcdef";
    const IMG_B: &str = "fedcba9876543210";
    const AUDIO_A: &str = "s1/2030-01-02T03-04-05-678Z.wav";

    #[test]
    fn refs_from_messages() {
        let rows = vec![
            (Some(format!("[图片:{IMG_A},{IMG_B}]\n看这个")), None),
            (Some(format!("[图片:{IMG_A}]")), None),
            (Some("[图片:../../etc]".to_string()), None),
            (Some("普通的话".to_string()), Some(AUDIO_A.to_string())),
            (None, Some(AUDIO_A.to_string())),
            (None, Some("../escape.wav".to_string())),
        ];
        let refs = MediaRefs::collect(rows.iter().map(|(c, a)| (c.as_deref(), a.as_deref())));
        assert_eq!(refs.images, vec![IMG_A.to_string(), IMG_B.to_string()]);
        assert_eq!(refs.audio, vec![AUDIO_A.to_string()]);
    }

    #[test]
    fn pull_skips_cleared() {
        let cleared: HashSet<String> = [IMG_A.to_string(), AUDIO_A.to_string()].into_iter().collect();
        assert_eq!(skip_cleared(vec![IMG_A.to_string(), IMG_B.to_string()], &cleared), vec![IMG_B.to_string()]);
        assert!(skip_cleared(vec![AUDIO_A.to_string()], &cleared).is_empty());
        assert_eq!(skip_cleared(vec![IMG_B.to_string()], &HashSet::new()), vec![IMG_B.to_string()]);
    }

    fn temp_root() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("solevup-chat-media-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn usage_delete_and_orphans() {
        let root = temp_root();
        let (img, audio) = (root.join("chat-images"), root.join("audio"));
        std::fs::create_dir_all(&img).unwrap();
        std::fs::create_dir_all(audio.join("s1")).unwrap();
        std::fs::write(img.join(format!("{IMG_A}.jpg")), vec![0u8; 100]).unwrap();
        std::fs::write(audio.join(AUDIO_A), vec![0u8; 50]).unwrap();
        // 别的会话（删掉了）留下的
        std::fs::write(img.join(format!("{IMG_B}.jpg")), vec![0u8; 7]).unwrap();

        let refs = MediaRefs { images: vec![IMG_A.into(), "aaaaaaaaaaaaaaaa".into()], audio: vec![AUDIO_A.into()] };
        let u = usage(&img, &audio, &refs);
        assert_eq!((u.image_count, u.image_bytes, u.audio_count, u.audio_bytes), (1, 100, 1, 50));

        let referenced_img: HashSet<String> = [IMG_A.to_string()].into_iter().collect();
        let referenced_audio: HashSet<String> = [AUDIO_A.to_string()].into_iter().collect();
        // 刚放下的不算留下的
        assert!(orphan_files(&img, &audio, &referenced_img, &referenced_audio, SystemTime::now(), ORPHAN_GRACE).is_empty());
        let later = SystemTime::now() + Duration::from_secs(2 * 24 * 3600);
        let orphans = orphan_files(&img, &audio, &referenced_img, &referenced_audio, later, ORPHAN_GRACE);
        assert_eq!(orphans.len(), 1);
        assert_eq!(orphans[0].1, 7);

        let r = delete_files(&img, &audio, &refs);
        assert_eq!(r, CleanResult { files: 2, bytes: 150 });
        assert!(!img.join(format!("{IMG_A}.jpg")).exists());
        assert!(!audio.join("s1").exists(), "会话的录音文件夹删空了顺手删掉");
        assert!(img.join(format!("{IMG_B}.jpg")).exists(), "别的不动");
        let _ = std::fs::remove_dir_all(&root);
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(f)
    }

    /// 清理记录只在本机：记下的拉取时跳过，取回后不再跳过；不进聊天同步
    #[test]
    fn cleared_records_are_local_and_reversible() {
        let dir = temp_root();
        let a = Database::new(dir.join("a")).unwrap();
        let b = Database::new(dir.join("b")).unwrap();
        block_on(async {
            let session = a.create_chat_session().await.unwrap();
            a.append_chat_messages(&session.id, crate::db::AppendChatMessagesRequest {
                messages: vec![crate::db::CreateChatMessageRequest {
                    id: Some("m1".into()),
                    role: "user".into(),
                    content: Some(format!("[图片:{IMG_A}]\n看这个")),
                    tool_calls: None,
                    tool_call_id: None,
                    name: None,
                    timestamp: "2030-01-02T03:04:05.678Z".into(),
                    audio_path: Some(AUDIO_A.into()),
                    duration_ms: Some(1000),
                    usage_json: None,
                    reasoning: None,
                }],
            }).await.unwrap();

            let refs = a.chat_session_media_refs(&session.id).await.unwrap();
            assert_eq!(refs.images, vec![IMG_A.to_string()]);
            assert_eq!(refs.audio, vec![AUDIO_A.to_string()]);
            let listed = a.chat_media_sessions().await.unwrap();
            assert_eq!(listed.len(), 1);
            assert_eq!(listed[0].refs, refs);

            a.mark_chat_media_cleared(&session.id, &refs).await.unwrap();
            let cleared = a.chat_media_cleared(KIND_IMAGE).await.unwrap();
            let ids: Vec<String> = a.chat_image_ids().await.unwrap().into_iter().collect();
            assert!(skip_cleared(ids, &cleared).is_empty(), "清掉的图不再自动拉");
            let audio_cleared = a.chat_media_cleared(KIND_AUDIO).await.unwrap();
            assert!(skip_cleared(a.chat_audio_paths().await.unwrap(), &audio_cleared).is_empty());

            // 消息照样同步到对端，对端没有清理记录
            let b_id = b.sync_device_id().await.unwrap();
            let page = a.chat_sync_page(0, Some(&b_id), 1_000_000).await.unwrap();
            b.chat_sync_import(page).await.unwrap();
            assert!(b.chat_media_cleared(KIND_IMAGE).await.unwrap().is_empty());
            assert_eq!(b.chat_image_ids().await.unwrap().len(), 1);

            // 取回：记录拿掉，又会去拉
            assert_eq!(a.unmark_chat_media(&refs).await.unwrap(), 2);
            assert!(a.chat_media_cleared(KIND_IMAGE).await.unwrap().is_empty());
            assert!(a.chat_media_cleared(KIND_AUDIO).await.unwrap().is_empty());
        });
        drop(a);
        drop(b);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
