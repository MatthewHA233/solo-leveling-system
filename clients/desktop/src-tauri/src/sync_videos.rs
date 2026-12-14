// ══════════════════════════════════════════════
// 电脑上的视频给手机：手机在存储空间 → 视频里挑着下到手机，笔记里点转录的时间时在手机上放
//   · GET /api/sync/videos        电脑上有文件的视频清单
//   · GET /api/sync/videos/{id}   一个视频的文件。支持 Range（手机断点续传、没下的边下边放）和 If-Range
//   和别的 /api/sync/* 一样要令牌（sync_auth::check_access 管，这里不再查）。
//
// 规则（手机端 android/.../videos/VideoSync.kt 有一份：id 的形状、文件名、续传，改要两端一起改）：
//   · 视频从哪来：B 站下载（表 bili_video_assets，download_status = 'done'，download_path 指的文件）。
//     id = BV 号；一个 BV 号下过几次时取文件还在、最新完成的那次。只按 id 找库里记着的文件，不收路径
//   · id 只许字母、数字、- 和 _，最长 64（手机上直接拿它当文件名）
//   · 给哪个文件：转成 H.264 的那份（<stem>_h264.mp4，ffmpeg.rs）写完了就给它（手机都放得了）：
//     有内容、不比原文件旧、两分钟内没再改过（还在转的不给）；否则给原文件
//   · etag = 大小 + 修改时间 + 哪一份：手机续传时带 If-Range，文件换过（转码完了、重新下过）就整份重来
//   · 语境页：笔记里 kind = context、source_kind = bili、source_id = BV 号、没进回收站的那页
// ══════════════════════════════════════════════

use axum::{
    body::Body,
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
    routing::get,
    Router,
};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path as FsPath, PathBuf};
use std::time::UNIX_EPOCH;

use crate::api::{ApiResponse, ApiState};
use crate::db::Database;

/// 转码文件最后一次改动离现在不到这么久，算还在写
const STILL_WRITING_MS: i64 = 120_000;

/// id 只许字母、数字、- 和 _（手机上拿它当文件名），最长 64
pub fn is_video_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// 库里的一次下载
#[derive(Debug, Clone)]
pub struct VideoAssetRow {
    pub bvid: String,
    pub path: String,
    pub title: String,
    /// 秒；0 = 不知道
    pub duration: i64,
    pub transcribed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FileStat {
    pub len: u64,
    pub mtime_ms: i64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct SyncVideo {
    pub id: String,
    /// 现在只有 bili
    pub source: &'static str,
    pub bvid: Option<String>,
    pub title: String,
    pub duration_sec: Option<i64>,
    pub bytes: u64,
    /// 文件扩展名（小写，手机存成 <id>.<ext>）
    pub ext: String,
    pub etag: String,
    /// 文件的修改时间（毫秒）
    pub time: i64,
    pub transcribed: bool,
    pub context_page_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CatalogEntry {
    pub video: SyncVideo,
    pub path: PathBuf,
}

pub fn etag_of(stat: FileStat, variant: &str) -> String {
    format!("\"{:x}-{:x}-{}\"", stat.len, stat.mtime_ms, variant)
}

fn ext_of(path: &FsPath) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .filter(|e| !e.is_empty() && e.len() <= 5 && e.bytes().all(|b| b.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "mp4".to_string())
}

/// 这一次下载给哪个文件：(路径, 大小和时间, 哪一份)。都没有给 None
pub fn pick_play_file(
    original: &FsPath,
    stat: &dyn Fn(&FsPath) -> Option<FileStat>,
    now_ms: i64,
) -> Option<(PathBuf, FileStat, &'static str)> {
    let orig = stat(original).filter(|s| s.len > 0);
    if let (Some(parent), Some(stem)) = (original.parent(), original.file_stem().and_then(|s| s.to_str())) {
        let h264 = parent.join(format!("{stem}_h264.mp4"));
        if let Some(h) = stat(&h264).filter(|s| s.len > 0) {
            let settled = now_ms - h.mtime_ms >= STILL_WRITING_MS;
            let fresh = orig.map_or(true, |o| h.mtime_ms >= o.mtime_ms);
            if settled && fresh {
                return Some((h264, h, "h264"));
            }
        }
    }
    orig.map(|o| (original.to_path_buf(), o, "orig"))
}

/// 清单：每个 BV 号一条（rows 里同一个 BV 号按完成时间从新到旧排），文件都不在的不列。按文件时间从新到旧
pub fn build_catalog(
    rows: &[VideoAssetRow],
    pages: &HashMap<String, String>,
    stat: &dyn Fn(&FsPath) -> Option<FileStat>,
    now_ms: i64,
) -> Vec<CatalogEntry> {
    let mut order: Vec<&str> = Vec::new();
    let mut by_id: HashMap<&str, Vec<&VideoAssetRow>> = HashMap::new();
    for r in rows {
        if !is_video_id(&r.bvid) {
            continue;
        }
        by_id.entry(r.bvid.as_str()).or_insert_with(|| {
            order.push(r.bvid.as_str());
            Vec::new()
        }).push(r);
    }
    let mut out = Vec::new();
    for id in order {
        let list = &by_id[id];
        let transcribed = list.iter().any(|r| r.transcribed);
        let title = list.iter().map(|r| r.title.trim()).find(|t| !t.is_empty()).unwrap_or(id).to_string();
        let duration = list.iter().map(|r| r.duration).find(|d| *d > 0);
        let Some((path, st, variant)) = list.iter().find_map(|r| pick_play_file(FsPath::new(&r.path), stat, now_ms)) else {
            continue;
        };
        out.push(CatalogEntry {
            video: SyncVideo {
                id: id.to_string(),
                source: "bili",
                bvid: Some(id.to_string()),
                title,
                duration_sec: duration,
                bytes: st.len,
                ext: ext_of(&path),
                etag: etag_of(st, variant),
                time: st.mtime_ms,
                transcribed,
                context_page_id: pages.get(id).cloned(),
            },
            path,
        });
    }
    out.sort_by(|a, b| b.video.time.cmp(&a.video.time));
    out
}

// ── Range ──

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum RangeReq {
    /// 整份（没带 Range、写法不认识、多段）
    Full,
    /// 闭区间 [start, end]
    Part(u64, u64),
    /// 起点超出文件（416）
    Unsatisfiable,
}

/// 「bytes=START-END」「bytes=START-」「bytes=-N（最后 N 个字节）」。不认识的写法照 RFC 当没带
pub fn parse_range(value: Option<&str>, total: u64) -> RangeReq {
    let Some(spec) = value.map(str::trim).and_then(|v| v.strip_prefix("bytes=")) else { return RangeReq::Full };
    if total == 0 || spec.contains(',') {
        return RangeReq::Full;
    }
    let Some((lo, hi)) = spec.split_once('-') else { return RangeReq::Full };
    let (lo, hi) = (lo.trim(), hi.trim());
    if lo.is_empty() {
        return match hi.parse::<u64>() {
            Ok(0) => RangeReq::Unsatisfiable,
            Ok(n) => RangeReq::Part(total.saturating_sub(n), total - 1),
            Err(_) => RangeReq::Full,
        };
    }
    let Ok(start) = lo.parse::<u64>() else { return RangeReq::Full };
    let end = if hi.is_empty() {
        total - 1
    } else {
        match hi.parse::<u64>() {
            Ok(e) if e >= start => e.min(total - 1),
            _ => return RangeReq::Full,
        }
    };
    if start >= total {
        return RangeReq::Unsatisfiable;
    }
    RangeReq::Part(start, end)
}

/// If-Range 对不上（文件换过）：不按 Range 给，整份重来。没带 = 对得上
pub fn if_range_matches(value: Option<&str>, etag: &str) -> bool {
    let norm = |s: &str| s.trim().trim_start_matches("W/").trim_matches('"').to_string();
    value.map_or(true, |v| norm(v) == norm(etag))
}

fn content_type(ext: &str) -> &'static str {
    match ext {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "flv" => "video/x-flv",
        _ => "application/octet-stream",
    }
}

// ── 读库 ──

impl Database {
    /// 下完了的视频。only = 只要这一个 BV 号。同一个 BV 号按完成时间从新到旧
    pub async fn sync_video_rows(&self, only: Option<&str>) -> Result<Vec<VideoAssetRow>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT a.bvid, a.download_path, COALESCE(h.title, ''), COALESCE(h.duration, 0),
                    trim(COALESCE(a.combined_transcript, a.audio_transcript, a.visual_transcript, '')) <> ''
             FROM bili_video_assets a LEFT JOIN bili_history h ON h.bvid = a.bvid
             WHERE a.download_status = 'done' AND a.download_path IS NOT NULL AND a.download_path != ''
               AND (?1 IS NULL OR a.bvid = ?1)
             ORDER BY a.bvid, COALESCE(a.completed_at, a.updated_at, a.created_at) DESC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([only], |r| Ok(VideoAssetRow {
            bvid: r.get(0)?,
            path: r.get(1)?,
            title: r.get(2)?,
            duration: r.get(3)?,
            transcribed: r.get(4)?,
        })).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
    }

    /// BV 号 → 它的语境页 id（最近改过的那页）
    pub async fn bili_context_pages(&self) -> Result<HashMap<String, String>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT source_id, id FROM note_pages
             WHERE kind = 'context' AND source_kind = 'bili' AND deleted_at IS NULL AND source_id IS NOT NULL
             ORDER BY updated_at DESC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).map_err(|e| e.to_string())?;
        let mut out = HashMap::new();
        for row in rows {
            let (bvid, id) = row.map_err(|e| e.to_string())?;
            out.entry(bvid).or_insert(id);
        }
        Ok(out)
    }
}

// ── 接口 ──

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn disk_stat(path: &FsPath) -> Option<FileStat> {
    let m = std::fs::metadata(path).ok()?;
    if !m.is_file() {
        return None;
    }
    let mtime_ms = m.modified().ok()?.duration_since(UNIX_EPOCH).ok()?.as_millis() as i64;
    Some(FileStat { len: m.len(), mtime_ms })
}

async fn catalog(db: &Database, only: Option<&str>) -> Result<Vec<CatalogEntry>, String> {
    let rows = db.sync_video_rows(only).await?;
    let pages = db.bili_context_pages().await.unwrap_or_default();
    tokio::task::spawn_blocking(move || build_catalog(&rows, &pages, &disk_stat, now_ms()))
        .await
        .map_err(|e| e.to_string())
}

/// GET /api/sync/videos
async fn list_videos(State(state): State<ApiState>) -> Json<ApiResponse<Vec<SyncVideo>>> {
    match catalog(&state.db, None).await {
        Ok(list) => Json(ApiResponse::ok(list.into_iter().map(|e| e.video).collect())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sync/videos/{id}
async fn video_file(State(state): State<ApiState>, Path(id): Path<String>, headers: HeaderMap) -> Response {
    use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};

    if !is_video_id(&id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let entry = match catalog(&state.db, Some(&id)).await {
        Ok(list) => list.into_iter().find(|e| e.video.id == id),
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e).into_response(),
    };
    let Some(entry) = entry else { return StatusCode::NOT_FOUND.into_response() };
    let mut file = match tokio::fs::File::open(&entry.path).await {
        Ok(f) => f,
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };
    // 列清单到打开之间文件可能又变了：大小以打开的为准；变了 etag 也就对不上，手机会整份重来
    let total = match file.metadata().await {
        Ok(m) => m.len(),
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };
    let etag = if total == entry.video.bytes { entry.video.etag.clone() } else { format!("\"{total:x}-changed\"") };
    let header_str = |name| headers.get(name).and_then(|v: &header::HeaderValue| v.to_str().ok());
    let range = if if_range_matches(header_str(header::IF_RANGE), &etag) {
        parse_range(header_str(header::RANGE), total)
    } else {
        RangeReq::Full
    };
    let ctype = content_type(&entry.video.ext);
    let (start, end, status) = match range {
        RangeReq::Full => (0, total.saturating_sub(1), StatusCode::OK),
        RangeReq::Part(s, e) => (s, e, StatusCode::PARTIAL_CONTENT),
        RangeReq::Unsatisfiable => {
            return Response::builder()
                .status(StatusCode::RANGE_NOT_SATISFIABLE)
                .header(header::CONTENT_RANGE, format!("bytes */{total}"))
                .header(header::ETAG, etag)
                .body(Body::empty())
                .unwrap_or_else(|_| StatusCode::RANGE_NOT_SATISFIABLE.into_response());
        }
    };
    let length = if total == 0 { 0 } else { end - start + 1 };
    if start > 0 && file.seek(SeekFrom::Start(start)).await.is_err() {
        return (StatusCode::INTERNAL_SERVER_ERROR, "seek failed").into_response();
    }
    let body = Body::from_stream(tokio_util::io::ReaderStream::new(file.take(length)));
    let mut resp = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, ctype)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::ETAG, etag)
        .header(header::CACHE_CONTROL, "no-cache");
    if status == StatusCode::PARTIAL_CONTENT {
        resp = resp.header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{total}"));
    }
    resp.body(body).unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/api/sync/videos", get(list_videos))
        .route("/api/sync/videos/{id}", get(video_file))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn video_ids() {
        assert!(is_video_id("BV1xx411c7mD"));
        assert!(is_video_id("a-b_c"));
        assert!(!is_video_id(""));
        assert!(!is_video_id("../x"));
        assert!(!is_video_id("a.mp4"));
        assert!(!is_video_id("a/b"));
        assert!(!is_video_id(&"x".repeat(65)));
    }

    #[test]
    fn ranges() {
        assert_eq!(parse_range(None, 100), RangeReq::Full);
        assert_eq!(parse_range(Some("bytes=0-"), 100), RangeReq::Part(0, 99));
        assert_eq!(parse_range(Some("bytes=10-19"), 100), RangeReq::Part(10, 19));
        assert_eq!(parse_range(Some("bytes=90-500"), 100), RangeReq::Part(90, 99));
        assert_eq!(parse_range(Some("bytes=-10"), 100), RangeReq::Part(90, 99));
        assert_eq!(parse_range(Some("bytes=-500"), 100), RangeReq::Part(0, 99));
        assert_eq!(parse_range(Some("bytes=100-"), 100), RangeReq::Unsatisfiable);
        assert_eq!(parse_range(Some("bytes=-0"), 100), RangeReq::Unsatisfiable);
        // 不认识的写法当没带
        assert_eq!(parse_range(Some("bytes=20-10"), 100), RangeReq::Full);
        assert_eq!(parse_range(Some("bytes=0-1,5-6"), 100), RangeReq::Full);
        assert_eq!(parse_range(Some("items=0-1"), 100), RangeReq::Full);
        assert_eq!(parse_range(Some("bytes=x-"), 100), RangeReq::Full);
        assert_eq!(parse_range(Some("bytes=0-"), 0), RangeReq::Full);
    }

    #[test]
    fn if_range() {
        let etag = etag_of(FileStat { len: 255, mtime_ms: 16 }, "orig");
        assert_eq!(etag, "\"ff-10-orig\"");
        assert!(if_range_matches(None, &etag));
        assert!(if_range_matches(Some("\"ff-10-orig\""), &etag));
        assert!(if_range_matches(Some("ff-10-orig"), &etag));
        assert!(!if_range_matches(Some("\"ff-11-orig\""), &etag));
    }

    fn row(bvid: &str, path: &str, transcribed: bool) -> VideoAssetRow {
        VideoAssetRow { bvid: bvid.into(), path: path.into(), title: String::new(), duration: 0, transcribed }
    }

    #[test]
    fn picks_finished_h264_copy() {
        let now = 10_000_000;
        let files: HashMap<PathBuf, FileStat> = [
            (PathBuf::from("/v/a_BV1.mp4"), FileStat { len: 100, mtime_ms: 1_000 }),
            (PathBuf::from("/v/a_BV1_h264.mp4"), FileStat { len: 80, mtime_ms: 2_000 }),
        ].into_iter().collect();
        let stat = |p: &FsPath| files.get(p).copied();
        let (path, st, variant) = pick_play_file(FsPath::new("/v/a_BV1.mp4"), &stat, now).unwrap();
        assert_eq!((path, st.len, variant), (PathBuf::from("/v/a_BV1_h264.mp4"), 80, "h264"));
        // 刚改过（还在转）的不给
        let (path, _, variant) = pick_play_file(FsPath::new("/v/a_BV1.mp4"), &stat, 2_000 + 1_000).unwrap();
        assert_eq!((path, variant), (PathBuf::from("/v/a_BV1.mp4"), "orig"));
        // 原文件比转码新（重新下过）：给原文件
        let files2: HashMap<PathBuf, FileStat> = [
            (PathBuf::from("/v/a_BV1.mp4"), FileStat { len: 100, mtime_ms: 3_000 }),
            (PathBuf::from("/v/a_BV1_h264.mp4"), FileStat { len: 80, mtime_ms: 2_000 }),
        ].into_iter().collect();
        let stat2 = |p: &FsPath| files2.get(p).copied();
        assert_eq!(pick_play_file(FsPath::new("/v/a_BV1.mp4"), &stat2, now).unwrap().2, "orig");
        // 都没有
        let none = |_: &FsPath| -> Option<FileStat> { None };
        assert!(pick_play_file(FsPath::new("/v/a_BV1.mp4"), &none, now).is_none());
    }

    #[test]
    fn catalog_one_per_video_and_only_existing_files() {
        let files: HashMap<PathBuf, FileStat> = [
            (PathBuf::from("/v/new_BV1.mp4"), FileStat { len: 50, mtime_ms: 5_000 }),
            (PathBuf::from("/v/two_BV2.mkv"), FileStat { len: 70, mtime_ms: 9_000 }),
        ].into_iter().collect();
        let stat = |p: &FsPath| files.get(p).copied();
        let mut first = row("BV1", "/v/gone_BV1.mp4", false);
        first.title = "第一个".into();
        first.duration = 61;
        let rows = vec![
            // 最新那次的文件删掉了：用下一次的
            first,
            row("BV1", "/v/new_BV1.mp4", true),
            row("BV2", "/v/two_BV2.mkv", false),
            row("BV3", "/v/missing.mp4", true),
            row("../evil", "/v/new_BV1.mp4", false),
        ];
        let pages: HashMap<String, String> = [("BV2".to_string(), "page-2".to_string())].into_iter().collect();
        let list = build_catalog(&rows, &pages, &stat, 100_000_000);
        let ids: Vec<&str> = list.iter().map(|e| e.video.id.as_str()).collect();
        assert_eq!(ids, vec!["BV2", "BV1"]);
        let bv1 = &list[1].video;
        assert_eq!((bv1.title.as_str(), bv1.duration_sec, bv1.bytes, bv1.transcribed), ("第一个", Some(61), 50, true));
        assert_eq!(list[1].path, PathBuf::from("/v/new_BV1.mp4"));
        let bv2 = &list[0].video;
        assert_eq!((bv2.title.as_str(), bv2.ext.as_str(), bv2.context_page_id.as_deref(), bv2.duration_sec), ("BV2", "mkv", Some("page-2"), None));
    }
}
