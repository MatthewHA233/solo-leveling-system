// ══════════════════════════════════════════════
// 笔记的 HTTP 端点（挂在本地 API 39733 上，数据层见 notes.rs / notes_index.rs）
//   GET    /api/notes/pages                 页面树（不带正文）
//   POST   /api/notes/pages                 新建页面（kind: page / anchor / thought）；可选 id = 调用方起的 uuid（手机用，
//                                           写法不对就不用它，已经被占用就报错不建）
//   GET    /api/notes/pages/{id}            单页（含正文）；另带 block_times { 块 id: 最后改内容的时刻 }（索引和正文对不上时不带）
//   PATCH  /api/notes/pages/{id}            改标题 / 图标 / 封面 / 正文 / 收藏 / 全宽 / 关联的语境；返回 { vault, updated_at }：
//                                           这一页是本地笔记的文件页、且这次带了正文时，是写回 md 文件的结果，否则是 null；
//                                           updated_at = 写完以后这一页的版本（下一次的 base_updated_at 用它）。
//                                           可选 base_updated_at（版本守卫，手机推改动用）：和这一页现在的 updated_at 不一样就不写，
//                                           回 HTTP 409 + { success: false, data: { conflict: true, updated_at, page }, error }
//                                           （page 同 GET 单页，带 block_times）。电脑端自己的整页写入也带它（components/notes/page-sync.ts）
//   DELETE /api/notes/pages/{id}            移进回收站
//   POST   /api/notes/pages/{id}/move       换父页面 / 换位置
//   POST   /api/notes/pages/{id}/restore    从回收站恢复
//   DELETE /api/notes/pages/{id}/purge      彻底删除
//   GET    /api/notes/trash                 回收站
//   DELETE /api/notes/trash                 清空回收站
//   GET    /api/notes/search?q=             全文搜索
//   POST   /api/notes/assets?page_id=&name=&client_name=  上传附件（请求体 = 文件原始字节）；client_name = 调用方起好的
//                                           文件名（uuid.扩展名，手机用），合格且没被占用就用它，否则照旧起一个，以返回的 name 为准
//   POST   /api/notes/assets/from-url       从网上取一张图存成附件（{ url, page_id }，网页取主图）
//   GET    /api/notes/assets/{name}         读附件
//   ── 锚点 ──
//   GET    /api/notes/anchor-stats          每个锚点被引用了几处、里面有几条锚点句
//   GET    /api/notes/anchors/{id}/sentences  这个锚点里的锚点句
//   GET    /api/notes/anchors/{id}/backlinks  谁引用了这个锚点
//   GET    /api/notes/anchor-timeline?before=&limit=  时间锚点域：提问题、写锚点句、改锚点句的经过，最近的在前
//   GET    /api/notes/anchors/{id}/origins    这个锚点是由哪几句锚点句产生的（句子上标了「产生了这个词」）
//   POST   /api/notes/anchors/{id}/mentions/mute  屏蔽一处提到 { page_id, block_id? }（不给 block_id = 这一整页）
//   DELETE /api/notes/anchors/{id}/mentions/mute  这个锚点屏蔽过的全部恢复
//   GET    /api/notes/mention-mutes         全部锚点屏蔽过的提到 [{ anchor_id, page_id, block_id, created_at }]（手机对齐用）
//   GET    /api/notes/anchors/{id}/mentions   全部页面里按字找到的、提到这个锚点的地方（名字 + 别的说法）
//   GET    /api/notes/sentences?category=&q=&limit=  跨锚点找锚点句（按类别、按字），最近改过的在前
//   GET    /api/notes/sentences/{page_id}/{block_id}/versions  一条锚点句的各版
//   POST   /api/notes/import-legacy         旧数据迁进来用的一次性口子：带着原来的 id 和时间建页、换正文（迁完就删）
//   POST   /api/notes/practice              记一次练习（再遇到时先回忆的那一遍 / 答 AI 出的题），只记过程
//   ── 想法卡片 ──
//   GET    /api/notes/thoughts?before=&limit=  全部想法卡片（批注 + 单独写的），按时间倒序
//   POST   /api/notes/thoughts              单独写一张（未关联语境）
//   GET    /api/notes/thoughts/heatmap?since=  每天写了几张
//   PATCH  /api/notes/loose-sentences/{id}  改一句还游离着的锚点句 { text?, category?, delete? }（已经归到锚点底下的去锚点页里改）
//   ── 语境 ──
//   GET    /api/notes/contexts              已经生成的语境页
//   POST   /api/notes/contexts/ensure       打开某个语境：有就用，没有就建
//   ── 本地笔记（一个文件夹里的 md 文件，每个文件一页；扫描只读硬盘，保存页面正文时写回文件）──
//   GET    /api/notes/vault                 现在设的文件夹 { root }
//   PUT    /api/notes/vault                 设文件夹 { root }（绝对路径；空串 = 取消）
//   POST   /api/notes/vault/scan            扫一遍，返回报告
//   GET    /api/notes/vault/files           已经扫到的文件（带修改时间）
//
//   这些端点只用到数据库，所以路由按「能拿出 Arc<Database> 的状态」写：正式跑挂在 ApiState 上，
//   开发时可以单独起一个只有笔记端点的小服务（serve_notes_only，拿临时数据目录跑，不碰真实的库）。
// ══════════════════════════════════════════════

use axum::{
    body::Bytes,
    extract::{DefaultBodyLimit, FromRef, Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Json, Response},
    routing::{delete, get, patch, post},
    Router,
};
use serde::Deserialize;
use std::sync::Arc;

use crate::api::{ApiResponse, ApiState};
use crate::db::Database;
use crate::notes::{
    is_valid_asset_name, note_assets_dir, CreateNotePageRequest, CreateThoughtRequest, EnsureContextRequest, ImportLegacyReport, ImportLegacyRequest,
    MoveNotePageRequest, NoteAsset, NotePage, NotePageMeta, NoteSearchHit, NotesUpdateError, RecordPracticeRequest, UpdateNotePageRequest,
    NOTE_ASSET_MAX_BYTES,
};
use crate::notes_index::{
    AnchorContextLink, AnchorSentence, AnchorStat, Backlink, ContextPage, SentenceHit, SentenceVersion, ThoughtCard, ThoughtDay,
};

use crate::notes_vault::{VaultFile, VaultInfo, VaultScanReport, VaultWriteOutcome};
use crate::notes_web_image::{fetch_web_image, FromUrlRequest, WebImage};

type Db = Arc<Database>;

impl FromRef<ApiState> for Db {
    fn from_ref(state: &ApiState) -> Self {
        state.db.clone()
    }
}

/// 想法卡片一次最多取多少张
const THOUGHTS_PAGE_DEFAULT: i64 = 60;

pub fn routes<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
    Db: FromRef<S>,
{
    Router::new()
        .route("/api/notes/pages", get(list_pages).post(create_page))
        .route("/api/notes/pages/{id}", get(get_page).patch(update_page).delete(trash_page))
        .route("/api/notes/pages/{id}/move", post(move_page))
        .route("/api/notes/pages/{id}/restore", post(restore_page))
        .route("/api/notes/pages/{id}/purge", delete(purge_page))
        .route("/api/notes/trash", get(trash_list).delete(empty_trash))
        .route("/api/notes/search", get(search))
        .route(
            "/api/notes/assets",
            // axum 默认请求体上限 2MB，截图 / 照片经常超，单独放宽到附件上限（再留 1MB 余量）
            post(upload_asset).layer(DefaultBodyLimit::max(NOTE_ASSET_MAX_BYTES + 1024 * 1024)),
        )
        .route("/api/notes/assets/from-url", post(asset_from_url))
        .route("/api/notes/assets/{name}", get(get_asset))
        .route("/api/notes/anchor-stats", get(anchor_stats))
        .route("/api/notes/anchor-contexts", get(anchor_context_links))
        .route("/api/notes/practice", post(record_practice))
        .route("/api/notes/import-legacy", post(import_legacy))
        .route("/api/notes/anchors/{id}/sentences", get(anchor_sentences))
        .route("/api/notes/anchors/{id}/backlinks", get(anchor_backlinks))
        .route("/api/notes/anchors/{id}/mentions", get(anchor_mentions))
        .route("/api/notes/anchors/{id}/mentions/mute", post(mention_mute).delete(mention_unmute))
        .route("/api/notes/mention-mutes", get(mention_mutes))
        .route("/api/notes/anchors/{id}/origins", get(anchor_origins))
        .route("/api/notes/anchor-timeline", get(anchor_timeline))
        .route("/api/notes/sentences", get(find_sentences))
        .route("/api/notes/sentences/{page_id}/{block_id}/versions", get(sentence_versions))
        .route("/api/notes/thoughts", get(list_thoughts).post(create_thought))
        .route("/api/notes/thoughts/heatmap", get(thought_heatmap))
        .route("/api/notes/loose-sentences/{id}", patch(update_loose_sentence))
        .route("/api/notes/contexts", get(list_contexts))
        .route("/api/notes/contexts/ensure", post(ensure_context))
        .route("/api/notes/vault", get(vault_get).put(vault_set))
        .route("/api/notes/vault/scan", post(vault_scan))
        .route("/api/notes/vault/files", get(vault_files))
}

fn reply<T: serde::Serialize>(r: Result<T, String>) -> Json<ApiResponse<T>> {
    match r {
        Ok(v) => Json(ApiResponse::ok(v)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn list_pages(State(db): State<Db>) -> Json<ApiResponse<Vec<NotePageMeta>>> {
    reply(db.notes_list_pages().await)
}

async fn create_page(State(db): State<Db>, Json(body): Json<CreateNotePageRequest>) -> Json<ApiResponse<NotePageMeta>> {
    reply(db.notes_create_page(body).await)
}

/// 单页 + 每一块最后改内容的时刻（手机合并时按块比先后；索引和正文对不上时不带）
#[derive(serde::Serialize)]
struct PageWithTimes {
    #[serde(flatten)]
    page: NotePage,
    #[serde(skip_serializing_if = "Option::is_none")]
    block_times: Option<std::collections::HashMap<String, String>>,
}

async fn page_with_times(db: &Database, id: &str) -> Result<Option<PageWithTimes>, String> {
    let Some(page) = db.notes_get_page(id).await? else { return Ok(None) };
    // 读块时刻是另一次加锁：中间要是又存了一次（版本对不上），这一版就不带，对方按整页的时刻比
    let block_times = match db.notes_block_times(id).await {
        Ok(Some((at, times))) if at == page.meta.updated_at => Some(times),
        _ => None,
    };
    Ok(Some(PageWithTimes { page, block_times }))
}

async fn get_page(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<PageWithTimes>> {
    reply(page_with_times(&db, &id).await.and_then(|p| p.ok_or_else(|| "页面不存在".to_string())))
}

/// PATCH 页面的返回。vault = 这次保存写回 md 文件的结果；不是本地笔记的文件页、或者这次没带正文，就是 null
#[derive(serde::Serialize)]
struct UpdatePageReply {
    vault: Option<VaultWriteOutcome>,
    /// 写完以后这一页的 updated_at（和写在同一把锁里读的）
    updated_at: String,
}

/// 版本守卫没过：409，data 里带着库里现在的 updated_at 和整页（含正文），调用方拿它重新合并再存
#[derive(serde::Serialize)]
struct UpdateConflict {
    conflict: bool,
    updated_at: String,
    page: Option<PageWithTimes>,
}

async fn update_page(
    State(db): State<Db>,
    Path(id): Path<String>,
    Json(body): Json<UpdateNotePageRequest>,
) -> Response {
    let has_content = body.content.is_some();
    let updated_at = match db.notes_update_page_guarded(&id, body).await {
        Ok(at) => at,
        Err(NotesUpdateError::Conflict(updated_at)) => {
            let page = page_with_times(&db, &id).await.ok().flatten();
            let reply = ApiResponse {
                success: false,
                data: Some(UpdateConflict { conflict: true, updated_at, page }),
                error: Some("页面在这之后又改过了：按返回的这一版重新合并再存".to_string()),
            };
            return (StatusCode::CONFLICT, Json(reply)).into_response();
        }
        Err(NotesUpdateError::Other(e)) => return Json(ApiResponse::<UpdatePageReply>::error(&e)).into_response(),
    };
    // 库里存好了才写文件；写文件出错不算保存失败，错误带在 vault.reason 里
    let vault = if has_content { db.notes_vault_write_back(&id).await } else { None };
    Json(ApiResponse::ok(UpdatePageReply { vault, updated_at })).into_response()
}

async fn trash_page(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<()>> {
    reply(db.notes_trash_page(&id).await)
}

async fn move_page(
    State(db): State<Db>,
    Path(id): Path<String>,
    Json(body): Json<MoveNotePageRequest>,
) -> Json<ApiResponse<()>> {
    reply(db.notes_move_page(&id, body).await)
}

async fn restore_page(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<NotePageMeta>> {
    reply(db.notes_restore_page(&id).await)
}

async fn purge_page(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<()>> {
    reply(db.notes_purge_page(&id).await)
}

async fn trash_list(State(db): State<Db>) -> Json<ApiResponse<Vec<NotePageMeta>>> {
    reply(db.notes_trash_list().await)
}

async fn empty_trash(State(db): State<Db>) -> Json<ApiResponse<usize>> {
    reply(db.notes_empty_trash().await)
}

#[derive(Deserialize)]
struct SearchQuery {
    #[serde(default)]
    q: String,
}

async fn search(State(db): State<Db>, Query(query): Query<SearchQuery>) -> Json<ApiResponse<Vec<NoteSearchHit>>> {
    reply(db.notes_search(&query.q).await)
}

#[derive(Deserialize)]
struct UploadQuery {
    page_id: Option<String>,
    #[serde(default)]
    name: String,
    /// 调用方起好的文件名（见文件头）
    client_name: Option<String>,
}

async fn upload_asset(
    State(db): State<Db>,
    Query(query): Query<UploadQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Json<ApiResponse<NoteAsset>> {
    let mime = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    reply(db.notes_save_asset_as(query.page_id, &query.name, &mime, &body, query.client_name.as_deref()).await)
}

/// 从网上取一张图存成附件：图片地址直接下，网页取主图（notes_web_image.rs）
async fn asset_from_url(State(db): State<Db>, Json(body): Json<FromUrlRequest>) -> Json<ApiResponse<WebImage>> {
    reply(fetch_web_image(&db, &body.url, body.page_id).await)
}

async fn get_asset(State(db): State<Db>, Path(name): Path<String>) -> Response {
    if !is_valid_asset_name(&name) {
        return (StatusCode::BAD_REQUEST, "bad asset name").into_response();
    }
    let bytes = match tokio::fs::read(note_assets_dir().join(&name)).await {
        Ok(b) => b,
        Err(_) => return (StatusCode::NOT_FOUND, "asset not found").into_response(),
    };
    let mime = db.notes_asset_mime(&name).await;
    (
        [
            (header::CONTENT_TYPE, mime),
            // 文件名是 uuid，内容永不变，可以放心长缓存
            (header::CACHE_CONTROL, "public, max-age=31536000, immutable".to_string()),
        ],
        bytes,
    ).into_response()
}

// ── 锚点 ──

async fn anchor_stats(State(db): State<Db>) -> Json<ApiResponse<Vec<AnchorStat>>> {
    reply(db.notes_anchor_stats().await)
}

async fn import_legacy(State(db): State<Db>, Json(body): Json<ImportLegacyRequest>) -> Json<ApiResponse<ImportLegacyReport>> {
    reply(db.notes_import_legacy(body).await)
}

async fn record_practice(State(db): State<Db>, Json(body): Json<RecordPracticeRequest>) -> Json<ApiResponse<i64>> {
    reply(db.notes_record_practice(body).await)
}

async fn anchor_context_links(State(db): State<Db>) -> Json<ApiResponse<Vec<AnchorContextLink>>> {
    reply(db.notes_anchor_context_links().await)
}

async fn anchor_sentences(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<Vec<AnchorSentence>>> {
    reply(db.notes_anchor_sentences(&id).await)
}

#[derive(Deserialize)]
struct FindSentencesQuery {
    /// motive / view / practice；不传 = 不分类别
    #[serde(default)]
    category: String,
    #[serde(default)]
    q: String,
    limit: Option<i64>,
}

const FIND_SENTENCES_DEFAULT: i64 = 60;

async fn find_sentences(State(db): State<Db>, Query(q): Query<FindSentencesQuery>) -> Json<ApiResponse<Vec<SentenceHit>>> {
    reply(db.notes_find_sentences(q.category.trim(), &q.q, q.limit.unwrap_or(FIND_SENTENCES_DEFAULT)).await)
}

#[derive(Deserialize)]
struct MuteMentionBody {
    page_id: String,
    #[serde(default)]
    block_id: String,
}

async fn mention_mute(State(db): State<Db>, Path(id): Path<String>, Json(body): Json<MuteMentionBody>) -> Json<ApiResponse<()>> {
    reply(db.notes_mute_mention(&id, &body.page_id, &body.block_id).await)
}

async fn mention_unmute(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<()>> {
    reply(db.notes_clear_mention_mutes(&id).await)
}

async fn mention_mutes(State(db): State<Db>) -> Json<ApiResponse<Vec<crate::notes_index::MentionMute>>> {
    reply(db.notes_mention_mutes().await)
}

#[derive(Deserialize)]
struct TimelineQuery {
    before: Option<String>,
    limit: Option<i64>,
}

async fn anchor_timeline(State(db): State<Db>, Query(q): Query<TimelineQuery>) -> Json<ApiResponse<Vec<crate::notes_index::AnchorEvent>>> {
    let before = q.before.as_deref().map(str::trim).filter(|s| !s.is_empty());
    reply(db.notes_anchor_timeline(before, q.limit.unwrap_or(120)).await)
}

async fn anchor_origins(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<Vec<crate::notes_index::Origin>>> {
    reply(db.notes_anchor_origins(&id).await)
}

async fn anchor_mentions(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<crate::notes_index::MentionList>> {
    reply(db.notes_anchor_mentions(&id).await)
}

async fn anchor_backlinks(State(db): State<Db>, Path(id): Path<String>) -> Json<ApiResponse<Vec<Backlink>>> {
    reply(db.notes_anchor_backlinks(&id).await)
}

async fn sentence_versions(
    State(db): State<Db>,
    Path((page_id, block_id)): Path<(String, String)>,
) -> Json<ApiResponse<Vec<SentenceVersion>>> {
    reply(db.notes_sentence_versions(&page_id, &block_id).await)
}

// ── 想法卡片 ──

#[derive(Deserialize)]
struct ThoughtsQuery {
    /// 只要这个时间之前创建的（翻下一页时传上一页最后一张的创建时间）
    before: Option<String>,
    limit: Option<i64>,
}

async fn list_thoughts(State(db): State<Db>, Query(query): Query<ThoughtsQuery>) -> Json<ApiResponse<Vec<ThoughtCard>>> {
    reply(db.notes_list_thoughts(query.before.as_deref(), query.limit.unwrap_or(THOUGHTS_PAGE_DEFAULT)).await)
}

async fn create_thought(State(db): State<Db>, Json(body): Json<CreateThoughtRequest>) -> Json<ApiResponse<NotePageMeta>> {
    reply(db.notes_create_thought(body).await)
}

#[derive(Deserialize)]
struct LooseSentencePatch {
    text: Option<String>,
    category: Option<String>,
    #[serde(default)]
    delete: bool,
}

async fn update_loose_sentence(State(db): State<Db>, Path(id): Path<String>, Json(body): Json<LooseSentencePatch>) -> Json<ApiResponse<()>> {
    reply(db.notes_update_loose_sentence(&id, body.text.as_deref(), body.category.as_deref(), body.delete).await)
}

#[derive(Deserialize)]
struct HeatmapQuery {
    /// 从哪一天起算（2026-01-01）；不传就是全部
    #[serde(default)]
    since: String,
}

async fn thought_heatmap(State(db): State<Db>, Query(query): Query<HeatmapQuery>) -> Json<ApiResponse<Vec<ThoughtDay>>> {
    reply(db.notes_thought_heatmap(&query.since).await)
}

// ── 语境 ──

async fn list_contexts(State(db): State<Db>) -> Json<ApiResponse<Vec<ContextPage>>> {
    reply(db.notes_list_contexts().await)
}

async fn ensure_context(State(db): State<Db>, Json(body): Json<EnsureContextRequest>) -> Json<ApiResponse<NotePageMeta>> {
    reply(db.notes_ensure_context(body).await)
}

// ── 本地笔记（数据层见 notes_vault.rs；这几个端点只读硬盘，写回文件在上面的 update_page 里）──

async fn vault_get(State(db): State<Db>) -> Json<ApiResponse<VaultInfo>> {
    reply(db.notes_vault_get().await)
}

#[derive(Deserialize)]
struct VaultRootBody {
    /// 文件夹的绝对路径；空串 = 取消
    #[serde(default)]
    root: String,
}

async fn vault_set(State(db): State<Db>, Json(body): Json<VaultRootBody>) -> Json<ApiResponse<VaultInfo>> {
    reply(db.notes_vault_set(&body.root).await)
}

async fn vault_scan(State(db): State<Db>) -> Json<ApiResponse<VaultScanReport>> {
    reply(db.notes_vault_scan().await)
}

async fn vault_files(State(db): State<Db>) -> Json<ApiResponse<Vec<VaultFile>>> {
    reply(db.notes_vault_files().await)
}

// ── 开发用：只有笔记端点的独立小服务 ──

/// 拿一个指定的数据目录（开发时给临时目录）单独起笔记端点，任何来源都放行。
/// 只给 examples/notes_dev.rs 用：改笔记功能时不用关掉正在跑的应用，也不往真实的库里写测试内容。
/// 库要在异步运行时外面打开（Database::new 里会同步等锁），所以这里是普通函数，自己起运行时。
pub fn serve_notes_only(data_dir: std::path::PathBuf, port: u16) -> Result<(), String> {
    use tower_http::cors::{Any, CorsLayer};

    if data_dir == Database::default_data_dir() {
        return Err("这是真实的数据目录，开发服务不在上面跑；请给一个临时目录".to_string());
    }
    let db: Db = Arc::new(Database::new(data_dir)?);
    let app = routes::<Db>()
        .layer(CorsLayer::new().allow_origin(Any).allow_methods(Any).allow_headers(Any))
        .with_state(db);
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?
        .block_on(async move {
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
                .await
                .map_err(|e| format!("端口 {} 起不来: {}", port, e))?;
            println!("笔记开发服务：http://127.0.0.1:{}", port);
            axum::serve(listener, app).await.map_err(|e| e.to_string())
        })
}
