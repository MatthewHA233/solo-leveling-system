// ══════════════════════════════════════════════
// Local API — Axum HTTP Server
// 局域网访问: http://<ip>:39733
// ══════════════════════════════════════════════

use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Path, Query, Request, State},
    http::{header, HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{IntoResponse, Json, Response},
    routing::{delete, get, patch, post, put},
    Router,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use uuid;
use tauri::{AppHandle, Emitter};
use tokio::sync::{oneshot, Mutex};
use tower_http::cors::{AllowOrigin, Any, CorsLayer};

use crate::db::{
    AppendChatMessagesRequest, ChatMessage, ChatSession, Database, UpdateChatSessionRequest,
    BiliHistoryRow, UpsertBiliItem, BiliSpan, BiliDayCount, Goal, PresenceSpan,
    ActivityCategory, ActivityTag, ActivityBlock, ActivityPalette, PlanNode, PlannedBlock,
    ContextFeedItem, BindingRow, AnchorRef, AnchorEmbeddingRow,
    AddCategoryRequest, AddTagRequest, SetTagAliasesRequest, PaintBlocksRequest, EraseBlocksRequest,
    AddPlanNodeRequest, UpdatePlanNodeRequest, MovePlanNodeRequest, PaintPlannedBlocksRequest,
    UpdateCategoryRequest, RenamePathRequest, PerceptionSpan, SyncExport, SyncImportResult,
    ChatSyncPage, ChatSyncImportResult, LinkedDevice, SyncSetting,
};
use crate::bili_download::{BiliDownloadState, PlayUrlMeta, QualityProbe, deliver_playurl_result, deliver_probe_result};
use crate::sync_discovery::{SyncDiscoveryState, SyncPeer};
use crate::sync_engine::{self, SyncRoundResult};

// ── Bilibili 回调状态 ──

pub struct BiliState {
    pub pending: Mutex<Option<oneshot::Sender<Result<serde_json::Value, String>>>>,
    pub pending_nav: Mutex<Option<oneshot::Sender<Result<serde_json::Value, String>>>>,
}

impl BiliState {
    pub fn new() -> Self {
        Self {
            pending: Mutex::new(None),
            pending_nav: Mutex::new(None),
        }
    }
}

// ── API State ──

pub struct BailianState {
    pub pending_quota: Mutex<Option<PendingQuota>>,
    pub pending_account: Mutex<Option<PendingAccount>>,
    pub quota_progress: Mutex<VecDeque<serde_json::Value>>,
}

pub struct PendingQuota {
    pub token: String,
    pub tx: oneshot::Sender<Result<Vec<crate::db::ModelFreeQuota>, String>>,
}

pub struct PendingAccount {
    pub token: String,
    pub tx: oneshot::Sender<Result<serde_json::Value, String>>,
}

impl BailianState {
    pub fn new() -> Self {
        Self {
            pending_quota: Mutex::new(None),
            pending_account: Mutex::new(None),
            quota_progress: Mutex::new(VecDeque::new()),
        }
    }
}

#[derive(Clone)]
pub struct ApiState {
    pub db: Arc<Database>,
    pub bili: Arc<BiliState>,
    pub bailian: Arc<BailianState>,
    pub bili_dl: Arc<BiliDownloadState>,
    pub sync_discovery: Arc<SyncDiscoveryState>,
    // ⚠️ 必须包 Arc：AppHandle::clone 会透传到内部 Rc<tao::EventLoopRunner>，
    // axum 每收一个 HTTP 请求都会 Clone 整个 ApiState，落在 tokio-rt-worker
    // 上 → 非主线程 Rc::clone = UB → CPU illegal instruction abort。
    // Arc<AppHandle>::clone 是原子计数，永远不触发内层 Rc::clone。
    // emit 通过 Deref 拿 &AppHandle，不需要 clone。
    // 详见 tauri issue #15408。
    pub app_handle: Arc<AppHandle>,
    pub pairing: Arc<std::sync::Mutex<crate::sync_auth::PairingState>>,
}

// ── Response Types ──

#[derive(Serialize)]
pub struct ApiResponse<T> {
    pub success: bool,
    pub data: Option<T>,
    pub error: Option<String>,
}

impl<T: Serialize> ApiResponse<T> {
    pub fn ok(data: T) -> Self {
        Self { success: true, data: Some(data), error: None }
    }

    pub fn error(msg: &str) -> Self {
        Self { success: false, data: None, error: Some(msg.to_string()) }
    }
}

// ── Query Params ──

#[derive(Deserialize)]
struct DateQuery {
    date: String,
}

#[derive(Deserialize)]
struct ProjectTagQuery {
    project_tag_id: i64,
}

#[derive(Deserialize)]
struct LimitQuery {
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct SessionSearchQuery {
    q: String,
    limit: Option<i64>,
}

#[derive(Deserialize)]
struct BiliResultPayload {
    ok: Option<serde_json::Value>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct BailianQuotaPayload {
    token: Option<String>,
    ok: Option<Vec<crate::db::ModelFreeQuota>>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct BailianAccountPayload {
    token: Option<String>,
    ok: Option<serde_json::Value>,
    error: Option<String>,
}

#[derive(Deserialize)]
struct BiliHistoryQuery {
    page: Option<i64>,
    page_size: Option<i64>,
    unlinked_only: Option<bool>,
}

#[derive(Deserialize)]
struct BiliSearchQuery {
    q: String,
    limit: Option<i64>,
    offset: Option<i64>,
}

#[derive(Deserialize)]
struct BiliDayCountQuery {
    from: String,   // "YYYY-MM-DD"
    to: String,     // "YYYY-MM-DD"
}

#[derive(Serialize)]
struct BiliHistoryPageResult {
    items: Vec<BiliHistoryRow>,
    total: i64,
    page: i64,
    page_size: i64,
}

#[derive(Deserialize)]
struct LinkBiliPayload {
    bvids: Vec<String>,
    event_id: String,
}

#[derive(Deserialize)]
struct SyncExportQuery {
    since: Option<String>,
}

#[derive(Serialize)]
struct SyncHello {
    device_id: String,
    pair_code: String,
    server_time: String,
    protocol_version: i32,
    tables: Vec<&'static str>,
    alias: String,
    device_type: String,
    device_model: String,
    /// 问话方是已配对设备时的挑战应答（规则见 sync_auth.rs）
    #[serde(skip_serializing_if = "Option::is_none")]
    proof: Option<String>,
}

#[derive(Deserialize)]
struct SyncHelloQuery {
    peer: Option<String>,
    challenge: Option<String>,
}

#[derive(Deserialize)]
struct SetAliasPayload {
    alias: String,
}

#[derive(Deserialize)]
struct AddLinkPayload {
    device_id: String,
    last_base: String,
    code: String,
}

#[derive(Deserialize)]
struct PairPayload {
    code: String,
    device_id: String,
    alias: String,
}

#[derive(Serialize)]
struct PairResult {
    token: String,
    device_id: String,
    alias: String,
}

#[derive(Serialize)]
struct PairCode {
    code: String,
    ttl_seconds: u64,
}

// ── Handlers ──

/// GET /api/health
async fn health() -> Json<ApiResponse<&'static str>> {
    Json(ApiResponse::ok("ok"))
}

/// GET /api/perception/screenshot?date=2026-04-04&time=13:30:00
async fn get_perception_screenshot(
    Query(query): Query<ScreenshotQuery>,
) -> Response {
    let path = tokio::task::spawn_blocking({
        let date = query.date.clone();
        let time = query.time.clone();
        move || crate::perception::find_screenshot_near(&date, &time)
    }).await.ok().flatten();

    match path {
        None => (StatusCode::NOT_FOUND, "no screenshot").into_response(),
        Some(p) => {
            match tokio::fs::read(&p).await {
                Err(_) => (StatusCode::NOT_FOUND, "file unreadable").into_response(),
                Ok(bytes) => {
                    ([(axum::http::header::CONTENT_TYPE, image_mime_for_path(&p))], bytes).into_response()
                }
            }
        }
    }
}

/// GET /api/ocr/frame?path=<abs> —— 供前端浏览抽取的视频帧（仅服务 *_ocrframes 目录下的图片）
async fn get_ocr_frame(Query(query): Query<OcrFrameQuery>) -> Response {
    let p = std::path::PathBuf::from(&query.path);
    let in_frames_dir = p
        .components()
        .any(|c| c.as_os_str().to_string_lossy().ends_with("_ocrframes"));
    let is_image = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| matches!(e.to_ascii_lowercase().as_str(), "jpg" | "jpeg" | "png" | "webp"))
        .unwrap_or(false);
    if !in_frames_dir || !is_image {
        return (StatusCode::FORBIDDEN, "forbidden path").into_response();
    }
    match tokio::fs::read(&p).await {
        Err(_) => (StatusCode::NOT_FOUND, "frame not found").into_response(),
        Ok(bytes) => {
            ([(axum::http::header::CONTENT_TYPE, image_mime_for_path(&p))], bytes).into_response()
        }
    }
}

#[derive(Deserialize)]
struct OcrFrameQuery {
    path: String,
}

fn image_mime_for_path(path: &std::path::Path) -> &'static str {
    match path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("bmp") => "image/bmp",
        _ => "image/jpeg",
    }
}

#[derive(Deserialize)]
struct ScreenshotQuery {
    date: String,
    time: String,
}

/// GET /api/perception/app-icon?name=<group_name>
async fn get_perception_app_icon(
    State(state): State<ApiState>,
    Query(query): Query<AppIconQuery>,
) -> Response {
    let name = query.name.clone();
    // 要大图（锁屏）：从程序文件里现取，记在内存里
    #[cfg(windows)]
    if let Some(size) = query.size.filter(|s| *s > 32) {
        if let Some(png) = large_app_icon(&state, &name, size.clamp(48, 256)).await {
            return ([(axum::http::header::CONTENT_TYPE, "image/png")], png).into_response();
        }
    }
    if let Some(bytes) = state.db.get_perception_app_icon_png(&name).await.ok().flatten() {
        #[cfg(windows)]
        let bytes = crate::perception::straight_alpha_bmp(bytes);
        return ([(axum::http::header::CONTENT_TYPE, "image/bmp")], bytes).into_response();
    }

    (StatusCode::NOT_FOUND, "no icon").into_response()
}

#[derive(Deserialize)]
struct AppIconQuery {
    name: String,
    /// 要多大的图标（像素）。不给或 ≤ 32 用感知层存的那份
    size: Option<i32>,
}

/// 大图标：（应用, 大小）→ PNG；取不到的也记下，不反复去读程序文件
#[cfg(windows)]
static LARGE_ICONS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<(String, i32), Option<Vec<u8>>>>> =
    std::sync::LazyLock::new(Default::default);

#[cfg(windows)]
async fn large_app_icon(state: &ApiState, name: &str, size: i32) -> Option<Vec<u8>> {
    let key = (name.to_lowercase(), size);
    if let Some(hit) = LARGE_ICONS.lock().ok()?.get(&key) {
        return hit.clone();
    }
    let path = state.db.app_exe_path(name).await.ok().flatten();
    let png = match path {
        Some(p) => tokio::task::spawn_blocking(move || crate::perception::app_icon_png(&p, size)).await.ok().flatten(),
        None => None,
    };
    LARGE_ICONS.lock().ok()?.insert(key, png.clone());
    png
}

/// GET /api/perception/spans?date=2026-04-04
async fn get_perception_spans(
    State(state): State<ApiState>,
    Query(query): Query<DateQuery>,
) -> Json<ApiResponse<Vec<PerceptionSpan>>> {
    match state.db.get_perception_spans_for_date(&query.date).await {
        Ok(spans) => Json(ApiResponse::ok(spans)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/activities/data-days?from=2026-04-01&to=2026-04-30
/// 返回区间内"有数据"的日期列表（聚合 activity_blocks / bili / presence / perception）
async fn get_data_days(
    State(state): State<ApiState>,
    Query(query): Query<BiliDayCountQuery>,
) -> Json<ApiResponse<Vec<String>>> {
    match state.db.get_data_days(&query.from, &query.to).await {
        Ok(days) => Json(ApiResponse::ok(days)),
        Err(e)   => Json(ApiResponse::error(&e)),
    }
}

// ── 活动记录：标签库 + 5min 块 ──

/// GET /api/activities/palette — 整库 categories + tags
async fn get_activity_palette(
    State(state): State<ApiState>,
) -> Json<ApiResponse<ActivityPalette>> {
    match state.db.get_activity_palette().await {
        Ok(palette) => Json(ApiResponse::ok(palette)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/activities/categories
async fn add_activity_category(
    State(state): State<ApiState>,
    Json(body): Json<AddCategoryRequest>,
) -> Json<ApiResponse<ActivityCategory>> {
    match state.db.add_activity_category(body).await {
        Ok(c) => Json(ApiResponse::ok(c)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// DELETE /api/activities/categories/{id}
async fn delete_activity_category(
    State(state): State<ApiState>,
    Path(id): Path<i64>,
) -> Json<ApiResponse<()>> {
    match state.db.delete_activity_category(id).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// PATCH /api/activities/categories/{id} — 改名 / 改颜色，级联更新 tag 路径
async fn update_activity_category(
    State(state): State<ApiState>,
    Path(id): Path<i64>,
    Json(mut body): Json<UpdateCategoryRequest>,
) -> Json<ApiResponse<()>> {
    body.id = id;
    match state.db.update_activity_category(body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/activities/tags/rename — 重命名标签路径中的某段（叶子或中间）
async fn rename_activity_path(
    State(state): State<ApiState>,
    Json(body): Json<RenamePathRequest>,
) -> Json<ApiResponse<()>> {
    match state.db.rename_activity_path(body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/activities/tags
async fn add_activity_tag(
    State(state): State<ApiState>,
    Json(body): Json<AddTagRequest>,
) -> Json<ApiResponse<ActivityTag>> {
    match state.db.add_activity_tag(body).await {
        Ok(t) => Json(ApiResponse::ok(t)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/activities/tags/aliases — 改主人对标签的说法（整组替换）
async fn set_activity_tag_aliases(
    State(state): State<ApiState>,
    Json(body): Json<SetTagAliasesRequest>,
) -> Json<ApiResponse<()>> {
    match state.db.set_activity_tag_aliases(body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// DELETE /api/activities/tags/{id}
async fn delete_activity_tag(
    State(state): State<ApiState>,
    Path(id): Path<i64>,
) -> Json<ApiResponse<()>> {
    match state.db.delete_activity_tag(id).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/activities/blocks?date=2026-04-04
async fn get_activity_blocks(
    State(state): State<ApiState>,
    Query(query): Query<DateQuery>,
) -> Json<ApiResponse<Vec<ActivityBlock>>> {
    match state.db.get_activity_blocks_by_date(&query.date).await {
        Ok(blocks) => Json(ApiResponse::ok(blocks)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/activities/blocks/paint
async fn paint_activity_blocks(
    State(state): State<ApiState>,
    Json(body): Json<PaintBlocksRequest>,
) -> Json<ApiResponse<i64>> {
    match state.db.paint_activity_blocks(body).await {
        Ok(n) => Json(ApiResponse::ok(n)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/activities/blocks/erase
async fn erase_activity_blocks(
    State(state): State<ApiState>,
    Json(body): Json<EraseBlocksRequest>,
) -> Json<ApiResponse<i64>> {
    match state.db.erase_activity_blocks(body).await {
        Ok(n) => Json(ApiResponse::ok(n)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/plans/nodes?project_tag_id=123
async fn get_plan_nodes(
    State(state): State<ApiState>,
    Query(query): Query<ProjectTagQuery>,
) -> Json<ApiResponse<Vec<PlanNode>>> {
    match state.db.get_plan_nodes_by_project(query.project_tag_id).await {
        Ok(nodes) => Json(ApiResponse::ok(nodes)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/plans/nodes/all — 全部任务（协议志清单跨清单视图）
async fn get_all_plan_nodes(
    State(state): State<ApiState>,
) -> Json<ApiResponse<Vec<PlanNode>>> {
    match state.db.get_all_plan_nodes().await {
        Ok(nodes) => Json(ApiResponse::ok(nodes)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/plans/nodes/{id}/move — 换清单 / 换父节点 / 换位置
async fn move_plan_node(
    State(state): State<ApiState>,
    Path(id): Path<i64>,
    Json(mut body): Json<MovePlanNodeRequest>,
) -> Json<ApiResponse<()>> {
    body.id = id;
    match state.db.move_plan_node(body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/plans/nodes
async fn add_plan_node(
    State(state): State<ApiState>,
    Json(body): Json<AddPlanNodeRequest>,
) -> Json<ApiResponse<PlanNode>> {
    match state.db.add_plan_node(body).await {
        Ok(node) => Json(ApiResponse::ok(node)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// PATCH /api/plans/nodes/{id}
async fn update_plan_node(
    State(state): State<ApiState>,
    Path(id): Path<i64>,
    Json(mut body): Json<UpdatePlanNodeRequest>,
) -> Json<ApiResponse<()>> {
    body.id = id;
    match state.db.update_plan_node(body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// DELETE /api/plans/nodes/{id}
async fn delete_plan_node(
    State(state): State<ApiState>,
    Path(id): Path<i64>,
) -> Json<ApiResponse<()>> {
    match state.db.delete_plan_node(id).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/plans/blocks?date=2026-04-04
async fn get_planned_blocks(
    State(state): State<ApiState>,
    Query(query): Query<DateQuery>,
) -> Json<ApiResponse<Vec<PlannedBlock>>> {
    match state.db.get_planned_blocks_by_date(&query.date).await {
        Ok(blocks) => Json(ApiResponse::ok(blocks)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/plans/blocks/paint
async fn paint_planned_blocks(
    State(state): State<ApiState>,
    Json(body): Json<PaintPlannedBlocksRequest>,
) -> Json<ApiResponse<i64>> {
    match state.db.paint_planned_blocks(body).await {
        Ok(n) => Json(ApiResponse::ok(n)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/plans/blocks/erase
async fn erase_planned_blocks(
    State(state): State<ApiState>,
    Json(body): Json<EraseBlocksRequest>,
) -> Json<ApiResponse<i64>> {
    match state.db.erase_planned_blocks(body).await {
        Ok(n) => Json(ApiResponse::ok(n)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sync/hello
async fn sync_hello(
    State(state): State<ApiState>,
    Query(query): Query<SyncHelloQuery>,
) -> Json<ApiResponse<SyncHello>> {
    match state.db.sync_device_id().await {
        Ok(device_id) => {
            let alias = state.sync_discovery.alias();
            let proof = match (&query.peer, &query.challenge) {
                (Some(peer), Some(challenge)) => state.db.linked_device_token(peer).await.ok().flatten()
                    .map(|token| crate::sync_auth::peer_proof(&token, challenge, &device_id)),
                _ => None,
            };
            Json(ApiResponse::ok(SyncHello {
                pair_code: crate::db::sync_pair_code(&device_id),
                proof,
                device_id,
                server_time: chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string(),
                protocol_version: 2,
                tables: vec![
                    "activity_categories",
                    "activity_tags",
                    "activity_blocks",
                    "plan_nodes",
                    "planned_blocks",
                    "model_api_keys",
                    "model_call_log",
                    "model_free_quota",
                    "feature_bindings",
                    "model_registry",
                    "chat_sessions",
                    "chat_messages",
                ],
                alias,
                device_type: state.sync_discovery.device_type.to_string(),
                device_model: state.sync_discovery.device_model.to_string(),
            }))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sync/alias  — 改本机别名（写入 sync_meta + 广播状态）
async fn sync_set_alias(
    State(state): State<ApiState>,
    Json(payload): Json<SetAliasPayload>,
) -> Json<ApiResponse<String>> {
    match state.db.set_sync_alias(payload.alias).await {
        Ok(stored) => {
            state.sync_discovery.set_alias(stored.clone());
            // 通知 LAN 上其他设备别名已更新（让对端缓存的 alias 也刷新）
            let announcer = state.sync_discovery.clone();
            tokio::spawn(async move {
                let _ = announcer.send_announcement().await;
            });
            Json(ApiResponse::ok(stored))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sync/export?since=YYYY-MM-DD%20HH:MM:SS
async fn sync_export(
    State(state): State<ApiState>,
    Query(query): Query<SyncExportQuery>,
) -> Json<ApiResponse<SyncExport>> {
    match state.db.export_sync(query.since).await {
        Ok(snapshot) => Json(ApiResponse::ok(snapshot)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sync/import
async fn sync_import(
    State(state): State<ApiState>,
    Json(payload): Json<SyncExport>,
) -> Json<ApiResponse<SyncImportResult>> {
    let from_device_id = payload.device_id.clone();
    match state.db.import_sync(payload).await {
        Ok(result) => {
            crate::sync_engine::note_inbound_sync(&from_device_id);
            // 通知前端：数据库被对端 import 改过了，全局重拉
            // AUDIT-035：旧 5 表 + 模型 4 表都要算进 total，否则模型-only 同步
            // 不会 emit sync:imported，前端日志和模型设置 UI 都不刷新
            let total = result.activity_categories
                + result.activity_tags
                + result.activity_blocks
                + result.plan_nodes
                + result.planned_blocks
                + result.model_api_keys
                + result.model_call_log
                + result.model_free_quota
                + result.feature_bindings
                + result.model_registry
                + result.settings;
            if total > 0 {
                let _ = state.app_handle.emit("sync:imported", serde_json::json!({
                    "from_device_id": from_device_id,
                    "changed": total,
                    "result": &result,
                }));
            }
            Json(ApiResponse::ok(result))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Debug, Deserialize)]
struct SaveSettingPayload {
    key: String,
    value: String,
    #[serde(default)]
    seed: bool,
}

/// GET /api/sync/settings — 在设备间共享的设置
async fn sync_settings_list(State(state): State<ApiState>) -> Json<ApiResponse<Vec<SyncSetting>>> {
    match state.db.list_synced_settings().await {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// PUT /api/sync/settings — 本机改了设置
async fn sync_settings_save(
    State(state): State<ApiState>,
    Json(payload): Json<SaveSettingPayload>,
) -> Json<ApiResponse<()>> {
    match state.db.save_synced_setting(&payload.key, &payload.value, payload.seed).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sync/chat-image/{id} — 聊天图片文件（规则见 src/lib/agent/chat-images.ts）
async fn sync_chat_image(Path(id): Path<String>) -> Response {
    if !crate::is_chat_image_id(&id) {
        return StatusCode::NOT_FOUND.into_response();
    }
    match tokio::fs::read(crate::chat_image_root().join(format!("{}.jpg", id))).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "image/jpeg")], bytes).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct ChatAudioQuery {
    path: String,
}

/// GET /api/sync/chat-audio?path=<会话 id>/<文件名>.wav — 聊天录音文件（规则见 chat_audio.rs）
async fn sync_chat_audio(Query(query): Query<ChatAudioQuery>) -> Response {
    let Some(file) = crate::chat_audio::local_file(&query.path) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match tokio::fs::read(file).await {
        Ok(bytes) => ([(header::CONTENT_TYPE, "audio/wav")], bytes).into_response(),
        Err(_) => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct ChatSyncQuery {
    #[serde(default)]
    since: i64,
    peer: Option<String>,
    max_bytes: Option<usize>,
}

/// GET /api/sync/chat?since=N&peer=DEVICE_ID — 聊天记录增量分页
async fn sync_chat_page(
    State(state): State<ApiState>,
    Query(query): Query<ChatSyncQuery>,
) -> Json<ApiResponse<ChatSyncPage>> {
    let max_bytes = query.max_bytes.unwrap_or(sync_engine::CHAT_PAGE_BYTES);
    match state.db.chat_sync_page(query.since, query.peer.as_deref(), max_bytes).await {
        Ok(page) => Json(ApiResponse::ok(page)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sync/chat — 对端推过来的一页聊天记录
async fn sync_chat_import(
    State(state): State<ApiState>,
    Json(page): Json<ChatSyncPage>,
) -> Json<ApiResponse<ChatSyncImportResult>> {
    let from_device_id = page.device_id.clone();
    match state.db.chat_sync_import(page).await {
        Ok(result) => {
            if result.chat_sessions + result.chat_messages > 0 {
                let _ = state.app_handle.emit("sync:imported", serde_json::json!({
                    "from_device_id": from_device_id,
                    "changed": result.chat_sessions + result.chat_messages,
                    "result": &result,
                }));
            }
            // 对端直推过来的消息可能带图、带录音：不等下一轮，马上去拉文件
            if result.chat_messages > 0 {
                sync_engine::pull_chat_files_from(state.db.clone(), state.app_handle.clone(), from_device_id);
            }
            Json(ApiResponse::ok(result))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sync/links — 已链接（持久自动同步）设备列表
async fn sync_links(State(state): State<ApiState>) -> Json<ApiResponse<Vec<LinkedDevice>>> {
    match state.db.list_linked_devices().await {
        Ok(list) => Json(ApiResponse::ok(list)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sync/pair-code — 生成配对码给主人看（只给本机页面，见 sync_auth::check_access）
async fn sync_pair_code(State(state): State<ApiState>) -> Json<ApiResponse<PairCode>> {
    let code = state.pairing.lock().unwrap_or_else(|e| e.into_inner()).generate();
    Json(ApiResponse::ok(PairCode { code, ttl_seconds: crate::sync_auth::PAIR_CODE_TTL.as_secs() }))
}

/// POST /api/sync/pair — 对方拿配对码来换令牌。两边都记成已链接，之后不用再输
async fn sync_pair(
    State(state): State<ApiState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    Json(body): Json<PairPayload>,
) -> Json<ApiResponse<PairResult>> {
    let device_id = match state.db.sync_device_id().await {
        Ok(id) => id,
        Err(e) => return Json(ApiResponse::error(&e)),
    };
    if body.device_id.trim().is_empty() || body.device_id == device_id {
        return Json(ApiResponse::error("对方设备 ID 不对"));
    }
    let verified = state.pairing.lock().unwrap_or_else(|e| e.into_inner()).verify(&body.code);
    if let Err(reason) = verified {
        log::warn!("[API] {} 配对失败: {}", peer.ip(), reason);
        return Json(ApiResponse::error(reason));
    }
    let token = crate::sync_auth::new_token();
    // 对方的 API 端口和本机相同（两端都固定 39733）
    let base = format!("http://{}:{}", peer.ip(), state.sync_discovery.port);
    if let Err(e) = state.db.add_linked_device(body.device_id, body.alias, base, token.clone()).await {
        return Json(ApiResponse::error(&e));
    }
    let _ = state.app_handle.emit("sync:links-changed", ());
    Json(ApiResponse::ok(PairResult { token, device_id, alias: state.sync_discovery.alias() }))
}

/// POST /api/sync/unpair — 对方解除了链接，这边也删掉。令牌说明了是谁
async fn sync_unpair(State(state): State<ApiState>, headers: HeaderMap) -> Json<ApiResponse<()>> {
    let token = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok());
    let Some(token) = crate::sync_auth::bearer_token(token) else {
        return Json(ApiResponse::error("缺少令牌"));
    };
    let device_id = match state.db.linked_device_by_token(token).await {
        Ok(Some(id)) => id,
        Ok(None) => return Json(ApiResponse::error("令牌无效")),
        Err(e) => return Json(ApiResponse::error(&e)),
    };
    match state.db.remove_linked_device(&device_id).await {
        Ok(()) => {
            let _ = state.app_handle.emit("sync:links-changed", ());
            Json(ApiResponse::ok(()))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sync/links — 拿对方屏幕上的配对码换令牌，写入 linked_devices 并立刻同步一轮
async fn sync_link_add(
    State(state): State<ApiState>,
    Json(body): Json<AddLinkPayload>,
) -> Json<ApiResponse<LinkedDevice>> {
    let self_id = match state.db.sync_device_id().await {
        Ok(id) => id,
        Err(e) => return Json(ApiResponse::error(&e)),
    };
    let paired = match sync_engine::pair_with_peer(&body.last_base, &body.code, &self_id, &state.sync_discovery.alias()).await {
        Ok(p) => p,
        Err(e) => return Json(ApiResponse::error(&e)),
    };
    if paired.device_id != body.device_id {
        return Json(ApiResponse::error("这个地址上已经不是刚才那台设备"));
    }
    match state.db.add_linked_device(paired.device_id, paired.alias, body.last_base.clone(), paired.token).await {
        Ok(link) => {
            let db_for_sync = state.db.clone();
            let app_for_sync = state.app_handle.clone();
            let for_sync = link.clone();
            tokio::spawn(async move {
                let device_id = &for_sync.device_id;
                let _ = app_for_sync.emit("sync:started", serde_json::json!({ "device_id": device_id }));
                let result = sync_engine::bidirectional_sync(db_for_sync.clone(), &for_sync, sync_engine::RoundMode::Fast).await;
                if result.is_ok() {
                    let _ = db_for_sync.touch_link_synced(device_id, &for_sync.last_base).await;
                }
                let _ = app_for_sync.emit("sync:finished", serde_json::json!({
                    "device_id": device_id,
                    "ok": result.is_ok(),
                    "error": result.as_ref().err().map(|s| s.as_str()),
                    "result": result.as_ref().ok(),
                }));
            });
            Json(ApiResponse::ok(link))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// DELETE /api/sync/links/{device_id} — 解除链接
async fn sync_link_remove(
    State(state): State<ApiState>,
    Path(device_id): Path<String>,
) -> Json<ApiResponse<()>> {
    let link = state.db.list_linked_devices().await.ok()
        .and_then(|links| links.into_iter().find(|l| l.device_id == device_id));
    match state.db.remove_linked_device(&device_id).await {
        Ok(()) => {
            if let Some(link) = link {
                tokio::spawn(async move { sync_engine::notify_unpair(&link.last_base, &link.auth_token).await });
            }
            Json(ApiResponse::ok(()))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sync/links/{device_id}/sync — 立即手动同步一次
async fn sync_link_run(
    State(state): State<ApiState>,
    Path(device_id): Path<String>,
) -> Json<ApiResponse<SyncRoundResult>> {
    let links = match state.db.list_linked_devices().await {
        Ok(l) => l,
        Err(e) => return Json(ApiResponse::error(&e)),
    };
    let Some(link) = links.into_iter().find(|l| l.device_id == device_id) else {
        return Json(ApiResponse::error("设备未链接"));
    };
    let _ = state.app_handle.emit("sync:started", serde_json::json!({ "device_id": &device_id }));
    let result = sync_engine::bidirectional_sync(state.db.clone(), &link, sync_engine::RoundMode::Fast).await;
    let _ = state.app_handle.emit("sync:finished", serde_json::json!({
        "device_id": &device_id,
        "ok": result.is_ok(),
        "error": result.as_ref().err().map(|s| s.as_str()),
        "result": result.as_ref().ok(),
    }));
    match result {
        Ok(round) => {
            let _ = state.db.touch_link_synced(&device_id, &link.last_base).await;
            Json(ApiResponse::ok(round))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sync/peers
async fn sync_peers(State(state): State<ApiState>) -> Json<ApiResponse<Vec<SyncPeer>>> {
    Json(ApiResponse::ok(state.sync_discovery.peers().await))
}

/// POST /api/sync/discover —— 分阶段发现：组播 + 探测已链接设备，1 秒没确认到设备再扫网段
async fn sync_discover(State(state): State<ApiState>) -> Json<ApiResponse<Vec<SyncPeer>>> {
    Json(ApiResponse::ok(state.sync_discovery.discover_round().await))
}

#[derive(Deserialize)]
struct SyncProbeQuery {
    target: String,
}

/// GET /api/sync/probe?target=192.168.1.10[:port]
/// 由后端去请求对端 /api/sync/hello（纯查询，不登记不同步）。
/// 前端不能直连对端：页面跑在 localhost:5172，直连局域网设备属于跨域，对端没开 CORS 就会被 WebView2 拦下。
async fn sync_probe(
    State(state): State<ApiState>,
    Query(query): Query<SyncProbeQuery>,
) -> Json<ApiResponse<crate::sync_discovery::ProbeResult>> {
    match state.sync_discovery.probe(&query.target).await {
        Ok(result) => Json(ApiResponse::ok(result)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sessions?limit=N
async fn list_chat_sessions(
    State(state): State<ApiState>,
    Query(query): Query<LimitQuery>,
) -> Json<ApiResponse<Vec<ChatSession>>> {
    let limit = query.limit.unwrap_or(20).min(100);
    match state.db.get_recent_chat_sessions(limit).await {
        Ok(sessions) => Json(ApiResponse::ok(sessions)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sessions/search?q=xxx&limit=N
async fn search_chat_sessions(
    State(state): State<ApiState>,
    Query(query): Query<SessionSearchQuery>,
) -> Json<ApiResponse<Vec<crate::db::SessionSearchHit>>> {
    let q = query.q.trim();
    if q.is_empty() {
        return Json(ApiResponse::ok(Vec::new()));
    }
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    match state.db.search_chat_sessions(q, limit).await {
        Ok(hits) => Json(ApiResponse::ok(hits)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sessions
async fn create_chat_session(
    State(state): State<ApiState>,
) -> Json<ApiResponse<ChatSession>> {
    match state.db.create_chat_session().await {
        Ok(session) => Json(ApiResponse::ok(session)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/sessions/:id/messages
async fn get_chat_messages(
    State(state): State<ApiState>,
    Path(id): Path<String>,
) -> Json<ApiResponse<Vec<ChatMessage>>> {
    match state.db.get_chat_messages(&id).await {
        Ok(messages) => Json(ApiResponse::ok(messages)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// POST /api/sessions/:id/messages
async fn append_chat_messages(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<AppendChatMessagesRequest>,
) -> Json<ApiResponse<()>> {
    match state.db.append_chat_messages(&id, body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// PATCH /api/sessions/:id
async fn update_chat_session(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateChatSessionRequest>,
) -> Json<ApiResponse<()>> {
    match state.db.update_chat_session(&id, body).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// DELETE /api/sessions/:id
async fn delete_chat_session(
    State(state): State<ApiState>,
    Path(id): Path<String>,
) -> Json<ApiResponse<()>> {
    match state.db.delete_chat_session(&id).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct CleanupQuery {
    except: Option<String>,
}

/// POST /api/sessions/cleanup_empty?except=ID
/// 删除所有没有任何 chat_messages 的会话；except 参数排除当前正在使用的会话 id。
/// 返回被删的 session id 列表，前端用于本地状态同步。
async fn cleanup_empty_chat_sessions(
    State(state): State<ApiState>,
    Query(q): Query<CleanupQuery>,
) -> Json<ApiResponse<Vec<String>>> {
    match state.db.delete_empty_chat_sessions(q.except.as_deref()).await {
        Ok(ids) => Json(ApiResponse::ok(ids)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct LocalFileQuery {
    path: String,
}

/// GET /api/local-video?path=<absolute-path>
/// 本地视频流端点（绕过 Tauri asset.localhost — 它响应里漏 Accept-Ranges 头，Chromium 不肯走流式）
/// 完整支持 Range：返回 206 + Content-Range + Accept-Ranges: bytes
async fn serve_local_video(
    Query(q): Query<LocalFileQuery>,
    headers: axum::http::HeaderMap,
) -> Response {
    use axum::body::Body;
    use axum::http::header;
    use tokio::fs::File;
    use tokio::io::{AsyncReadExt, AsyncSeekExt, SeekFrom};
    use tokio_util::io::ReaderStream;

    let path = std::path::PathBuf::from(&q.path);

    // 安全：拒绝目录跳转 + 仅允许常见视频/音频后缀
    let ok_ext = path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .map(|e| matches!(e.as_str(), "mp4" | "m4v" | "mov" | "webm" | "mkv" | "wav" | "mp3" | "m4a" | "aac"))
        .unwrap_or(false);
    if !ok_ext {
        return (StatusCode::BAD_REQUEST, "unsupported extension").into_response();
    }

    let mut file = match File::open(&path).await {
        Ok(f) => f,
        Err(_) => return (StatusCode::NOT_FOUND, "file not found").into_response(),
    };
    let total = match file.metadata().await {
        Ok(m) => m.len(),
        Err(_) => return (StatusCode::INTERNAL_SERVER_ERROR, "metadata failed").into_response(),
    };

    let content_type = path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .map(|e| match e.as_str() {
            "mp4" | "m4v" => "video/mp4",
            "mov"         => "video/quicktime",
            "webm"        => "video/webm",
            "mkv"         => "video/x-matroska",
            "wav"         => "audio/wav",
            "mp3"         => "audio/mpeg",
            "m4a" | "aac" => "audio/mp4",
            _ => "application/octet-stream",
        })
        .unwrap_or("application/octet-stream");

    // 解析 Range: bytes=START-END （END 可省）
    let range_str = headers.get(header::RANGE).and_then(|v| v.to_str().ok());
    let (start, end, status) = match range_str.and_then(|s| parse_byte_range(s, total)) {
        Some((s, e)) => (s, e, StatusCode::PARTIAL_CONTENT),
        None => (0, total.saturating_sub(1), StatusCode::OK),
    };

    if start >= total {
        return (StatusCode::RANGE_NOT_SATISFIABLE, "out of range").into_response();
    }
    if let Err(_) = file.seek(SeekFrom::Start(start)).await {
        return (StatusCode::INTERNAL_SERVER_ERROR, "seek failed").into_response();
    }
    let length = end - start + 1;
    let limited = file.take(length);
    let body = Body::from_stream(ReaderStream::new(limited));

    let mut resp = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_LENGTH, length.to_string())
        .header(header::CACHE_CONTROL, "no-cache");

    if status == StatusCode::PARTIAL_CONTENT {
        resp = resp.header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", start, end, total),
        );
    }

    resp.body(body).unwrap_or_else(|_| {
        (StatusCode::INTERNAL_SERVER_ERROR, "build body failed").into_response()
    })
}

/// 解析 "bytes=START-END" / "bytes=START-" 形式；返回闭区间 (start, end)。
/// 不支持 multi-range（少见，<video> 不会发）
fn parse_byte_range(s: &str, total: u64) -> Option<(u64, u64)> {
    let s = s.strip_prefix("bytes=")?;
    let (lo, hi) = s.split_once('-')?;
    let start: u64 = lo.trim().parse().ok()?;
    let end: u64 = if hi.trim().is_empty() {
        total.saturating_sub(1)
    } else {
        hi.trim().parse().ok()?
    };
    if end >= total { Some((start, total - 1)) } else { Some((start, end)) }
}

/// 从 Bilibili API JSON 响应中提取可 upsert 的条目
fn extract_bili_items(data: &serde_json::Value) -> Vec<UpsertBiliItem> {
    let list = data
        .get("data").and_then(|d| d.get("list"))
        .and_then(|l| l.as_array())
        .cloned()
        .unwrap_or_default();

    list.iter().filter_map(|item| {
        let history = item.get("history")?;
        let bvid = history.get("bvid")?.as_str().unwrap_or("").to_string();
        if bvid.is_empty() { return None; }
        Some(UpsertBiliItem {
            bvid,
            oid:         history.get("oid").and_then(|v| v.as_i64()).unwrap_or(0),
            title:       item.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            author_name: item.get("author_name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            cover:       item.get("cover").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            duration:    item.get("duration").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
            progress:    item.get("progress").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
            view_at:     item.get("view_at").and_then(|v| v.as_i64()).unwrap_or(0),
        })
    }).collect()
}

/// POST /api/bilibili/nav_result — 接收 bilibili 内嵌 WebView 调 nav 接口的回调（仅用于读用户名/登录状态）
async fn recv_bili_nav_result(
    State(state): State<ApiState>,
    Json(body): Json<BiliResultPayload>,
) -> Json<ApiResponse<()>> {
    let result = match body.ok {
        Some(data) => Ok(data),
        None => Err(body.error.unwrap_or_else(|| "未知错误".to_string())),
    };
    let mut guard = state.bili.pending_nav.lock().await;
    if let Some(tx) = guard.take() {
        let _ = tx.send(result);
    }
    Json(ApiResponse::ok(()))
}

/// POST /api/bilibili/result — 接收 bilibili 内嵌 WebView 注入 JS 的回调结果，同时入库
async fn recv_bili_result(
    State(state): State<ApiState>,
    Json(body): Json<BiliResultPayload>,
) -> Json<ApiResponse<()>> {
    let result = if let Some(ref data) = body.ok {
        // 解析并入库
        let items = extract_bili_items(data);
        if !items.is_empty() {
            if let Err(e) = state.db.upsert_bili_history(&items).await {
                log::warn!("[Bili] upsert 失败: {}", e);
            } else {
                log::info!("[Bili] upsert {} 条历史", items.len());
            }
        }
        Ok(body.ok.unwrap())
    } else {
        Err(body.error.unwrap_or_else(|| "未知错误".to_string()))
    };

    let mut guard = state.bili.pending.lock().await;
    if let Some(tx) = guard.take() {
        let _ = tx.send(result);
    }

    Json(ApiResponse::ok(()))
}

// ── B站下载 playurl 回调 ──

async fn recv_bailian_quota_result(
    State(state): State<ApiState>,
    Json(body): Json<BailianQuotaPayload>,
) -> Json<ApiResponse<()>> {
    let pending = {
        let mut guard = state.bailian.pending_quota.lock().await;
        let Some(pending) = guard.as_ref() else {
            log::warn!("[Bailian] ignore quota_result without pending request");
            return Json(ApiResponse::ok(()));
        };
        if body.token.as_deref() != Some(pending.token.as_str()) {
            log::warn!("[Bailian] ignore quota_result with invalid token");
            return Json(ApiResponse::ok(()));
        }
        guard.take()
    };
    let result = match body.ok {
        Some(rows) => {
            if let Err(e) = state.db.upsert_model_free_quotas(&rows).await {
                log::warn!("[Bailian] quota cache upsert failed: {}", e);
            }
            Ok(rows)
        }
        None => Err(body.error.unwrap_or_else(|| "unknown error".to_string())),
    };
    if let Some(pending) = pending {
        let _ = pending.tx.send(result);
    }

    Json(ApiResponse::ok(()))
}

async fn recv_bailian_account_result(
    State(state): State<ApiState>,
    Json(body): Json<BailianAccountPayload>,
) -> Json<ApiResponse<()>> {
    let pending = {
        let mut guard = state.bailian.pending_account.lock().await;
        let Some(pending) = guard.as_ref() else {
            log::warn!("[Bailian] ignore account_result without pending request");
            return Json(ApiResponse::ok(()));
        };
        if body.token.as_deref() != Some(pending.token.as_str()) {
            log::warn!("[Bailian] ignore account_result with invalid token");
            return Json(ApiResponse::ok(()));
        }
        guard.take()
    };
    let result = match body.ok {
        Some(data) => Ok(data),
        None => Err(body.error.unwrap_or_else(|| "unknown error".to_string())),
    };
    if let Some(pending) = pending {
        let _ = pending.tx.send(result);
    }

    Json(ApiResponse::ok(()))
}

async fn recv_bailian_quota_progress(
    State(state): State<ApiState>,
    Json(mut body): Json<serde_json::Value>,
) -> Json<ApiResponse<()>> {
    let token = body.get("token").and_then(|v| v.as_str()).map(|s| s.to_string());
    let valid = {
        let guard = state.bailian.pending_quota.lock().await;
        guard.as_ref().map(|p| Some(p.token.as_str()) == token.as_deref()).unwrap_or(false)
    };
    if !valid {
        log::warn!("[Bailian] ignore quota_progress with invalid token");
        return Json(ApiResponse::ok(()));
    }
    if let Some(obj) = body.as_object_mut() {
        obj.remove("token");
    }
    let mut progress = state.bailian.quota_progress.lock().await;
    if progress.len() >= 160 {
        progress.pop_front();
    }
    progress.push_back(body);
    Json(ApiResponse::ok(()))
}

#[derive(Deserialize)]
struct PlayUrlResultPayload {
    ok: Option<PlayUrlMeta>,
    error: Option<String>,
}

/// POST /api/bilibili/playurl_result — 接收 WebView 注入 JS 拿到的 DASH 流地址
async fn recv_bili_playurl_result(
    State(state): State<ApiState>,
    Json(body): Json<PlayUrlResultPayload>,
) -> Json<ApiResponse<()>> {
    let result = match body.ok {
        Some(meta) => Ok(meta),
        None => Err(body.error.unwrap_or_else(|| "未知错误".to_string())),
    };
    deliver_playurl_result(&state.bili_dl, result).await;
    Json(ApiResponse::ok(()))
}

#[derive(Deserialize)]
struct QualitiesResultPayload {
    ok: Option<QualityProbe>,
    error: Option<String>,
}

/// POST /api/bilibili/qualities_result — 接收清晰度探测回调
async fn recv_bili_qualities_result(
    State(state): State<ApiState>,
    Json(body): Json<QualitiesResultPayload>,
) -> Json<ApiResponse<()>> {
    let result = match body.ok {
        Some(probe) => Ok(probe),
        None => Err(body.error.unwrap_or_else(|| "未知错误".to_string())),
    };
    deliver_probe_result(&state.bili_dl, result).await;
    Json(ApiResponse::ok(()))
}

/// GET /api/bilibili/spans/day?date=2026-04-06
async fn get_bili_spans_day(
    State(state): State<ApiState>,
    Query(query): Query<DateQuery>,
) -> Json<ApiResponse<Vec<BiliSpan>>> {
    match state.db.get_bili_spans_for_date(&query.date).await {
        Ok(spans) => Json(ApiResponse::ok(spans)),
        Err(e)    => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/bilibili/day-counts?from=2026-04-01&to=2026-04-30
async fn get_bili_day_counts(
    State(state): State<ApiState>,
    Query(query): Query<BiliDayCountQuery>,
) -> Json<ApiResponse<Vec<BiliDayCount>>> {
    match state.db.get_bili_day_counts(&query.from, &query.to).await {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e)   => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct BiliTranscriptQuery {
    path: String,
}

/// GET /api/bilibili/transcripts?path=<download_path> — Tauri 命令 get_bili_transcripts 的 HTTP 版，给手机端用。
/// path 只是数据库查询键，不读文件；历史版本不传（最多 80 份全文，手机端用不上）
async fn get_bili_transcripts(
    State(state): State<ApiState>,
    Query(query): Query<BiliTranscriptQuery>,
) -> Json<ApiResponse<crate::db::BiliTranscriptCache>> {
    match state.db.get_bili_transcripts_by_path(&query.path).await {
        Ok(mut cache) => {
            cache.history.clear();
            Json(ApiResponse::ok(cache))
        }
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct TranscriptSearchQuery {
    video: Option<String>,
    /// 内容词，换行分开
    keywords: Option<String>,
    after_sec: Option<f64>,
    per_video: Option<usize>,
    limit: Option<usize>,
}

/// GET /api/bilibili/transcripts/search — 在转录好的视频里按标题或内容找（Fairy 两端共用）
async fn search_bili_transcripts(
    State(state): State<ApiState>,
    Query(query): Query<TranscriptSearchQuery>,
) -> Json<ApiResponse<Vec<crate::db::BiliTranscriptHit>>> {
    let keywords: Vec<String> = query
        .keywords
        .as_deref()
        .unwrap_or("")
        .lines()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let per_video = query.per_video.unwrap_or(20).min(200);
    let limit = query.limit.unwrap_or(10).clamp(1, 50);
    match state
        .db
        .search_bili_transcripts(query.video.as_deref().unwrap_or(""), &keywords, query.after_sec.unwrap_or(0.0), per_video, limit)
        .await
    {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct TranscribeRequestPayload {
    bvids: Vec<String>,
    /// audio（默认）| visual（按间隔截图读字）
    kind: Option<String>,
    interval_sec: Option<f64>,
}

#[derive(Serialize)]
struct TranscribeRequestResult {
    accepted: Vec<crate::db::BiliVideoRef>,
    /// 不在观看记录里的 BV 号
    unknown: Vec<String>,
    kind: String,
}

const TRANSCRIBE_REQUEST_MAX: usize = 20;

/// POST /api/bilibili/transcribe-request — Fairy（本机或手机）让电脑下载并转录。
/// 这里只核对 BV 号、把请求交给界面里的任务面板（BiliJobsWidget），下载和转录由它排队。
async fn request_bili_transcribe(
    State(state): State<ApiState>,
    Json(body): Json<TranscribeRequestPayload>,
) -> Json<ApiResponse<TranscribeRequestResult>> {
    let kind = body.kind.unwrap_or_else(|| "audio".to_string());
    if kind != "audio" && kind != "visual" {
        return Json(ApiResponse::error("kind 只能是 audio 或 visual"));
    }
    let mut bvids: Vec<String> = Vec::new();
    for b in body.bvids.iter().map(|b| b.trim().to_string()).filter(|b| !b.is_empty()) {
        if !bvids.contains(&b) { bvids.push(b); }
    }
    if bvids.is_empty() {
        return Json(ApiResponse::error("没有给 BV 号"));
    }
    if bvids.len() > TRANSCRIBE_REQUEST_MAX {
        return Json(ApiResponse::error(&format!("一次最多 {} 个视频", TRANSCRIBE_REQUEST_MAX)));
    }
    let accepted = match state.db.get_bili_video_refs(&bvids).await {
        Ok(rows) => rows,
        Err(e) => return Json(ApiResponse::error(&e)),
    };
    let unknown: Vec<String> = bvids.into_iter().filter(|b| !accepted.iter().any(|a| &a.bvid == b)).collect();
    if !accepted.is_empty() {
        // 先记成「排队」：盖掉上一次留下的失败状态，任务面板接手后会报真实进度
        for v in &accepted {
            put_bili_job_status(BiliJobStatus {
                bvid: v.bvid.clone(), title: v.title.clone(), phase: "download".to_string(), stage: "queued".to_string(),
                percent: None, message: None, updated_ms: 0, age_sec: 0,
            });
        }
        let _ = state.app_handle.emit("bili:transcribe-request", serde_json::json!({
            "videos": &accepted,
            "kind": &kind,
            "interval_sec": body.interval_sec,
        }));
    }
    Json(ApiResponse::ok(TranscribeRequestResult { accepted, unknown, kind }))
}

/// 一个视频的下载 / 转录进度。任务面板（BiliJobsWidget）每次变化报上来，只放内存，应用重启就清空。
/// Fairy 靠它回答「好了吗」，失败时马上知道，不用等到超时
#[derive(Clone, Serialize, Deserialize)]
struct BiliJobStatus {
    bvid: String,
    #[serde(default)]
    title: String,
    /// download | transcribe
    phase: String,
    stage: String,
    #[serde(default)]
    percent: Option<f64>,
    #[serde(default)]
    message: Option<String>,
    /// 上次变化的时刻（毫秒时间戳），只在服务端用
    #[serde(default, skip_serializing)]
    updated_ms: i64,
    /// 距上次变化过了几秒（读的时候算；两台设备的钟可能不一样，不直接给时刻）
    #[serde(default, skip_deserializing)]
    age_sec: i64,
}

const BILI_JOB_STATUS_MAX: usize = 300;

fn bili_job_statuses() -> &'static std::sync::Mutex<std::collections::HashMap<String, BiliJobStatus>> {
    static STORE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, BiliJobStatus>>> = std::sync::OnceLock::new();
    STORE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

fn put_bili_job_status(mut status: BiliJobStatus) {
    let Ok(mut map) = bili_job_statuses().lock() else { return };
    status.updated_ms = chrono::Utc::now().timestamp_millis();
    if status.title.is_empty() {
        if let Some(old) = map.get(&status.bvid) { status.title = old.title.clone(); }
    }
    if map.len() >= BILI_JOB_STATUS_MAX && !map.contains_key(&status.bvid) {
        // 满了：丢掉最久没动的一条
        if let Some(oldest) = map.values().min_by_key(|s| s.updated_ms).map(|s| s.bvid.clone()) {
            map.remove(&oldest);
        }
    }
    map.insert(status.bvid.clone(), status);
}

/// POST /api/bilibili/job-status — 任务面板报一条进度
async fn report_bili_job_status(Json(body): Json<BiliJobStatus>) -> Json<ApiResponse<bool>> {
    if body.bvid.trim().is_empty() || body.stage.trim().is_empty() {
        return Json(ApiResponse::error("缺 bvid 或 stage"));
    }
    if body.phase != "download" && body.phase != "transcribe" {
        return Json(ApiResponse::error("phase 只能是 download 或 transcribe"));
    }
    put_bili_job_status(body);
    Json(ApiResponse::ok(true))
}

#[derive(Deserialize)]
struct BiliJobStatusQuery {
    /// BV 号，逗号分开；不给 = 全部
    bvids: Option<String>,
}

/// GET /api/bilibili/job-status?bvids=a,b — 这些视频现在下载 / 转录到哪一步（最近动过的排前面）
async fn get_bili_job_status(Query(query): Query<BiliJobStatusQuery>) -> Json<ApiResponse<Vec<BiliJobStatus>>> {
    let wanted: Vec<String> = query
        .bvids
        .as_deref()
        .unwrap_or("")
        .split(',')
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let now = chrono::Utc::now().timestamp_millis();
    let mut rows: Vec<BiliJobStatus> = match bili_job_statuses().lock() {
        Ok(map) => map
            .values()
            .filter(|s| wanted.is_empty() || wanted.contains(&s.bvid))
            .cloned()
            .collect(),
        Err(_) => Vec::new(),
    };
    rows.sort_by_key(|s| std::cmp::Reverse(s.updated_ms));
    for s in rows.iter_mut() { s.age_sec = ((now - s.updated_ms) / 1000).max(0); }
    Json(ApiResponse::ok(rows))
}

/// GET /api/bilibili/history?page=0&page_size=50&unlinked_only=false
async fn get_bili_history(
    State(state): State<ApiState>,
    Query(query): Query<BiliHistoryQuery>,
) -> Json<ApiResponse<BiliHistoryPageResult>> {
    let page      = query.page.unwrap_or(0).max(0);
    let page_size = query.page_size.unwrap_or(50).clamp(1, 200);
    let unlinked  = query.unlinked_only.unwrap_or(false);

    match state.db.get_bili_history(page, page_size, unlinked).await {
        Ok((items, total)) => Json(ApiResponse::ok(BiliHistoryPageResult { items, total, page, page_size })),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/bilibili/history/search?q=xxx&limit=30 — 模糊搜索 title/author/bvid
async fn search_bili_history(
    State(state): State<ApiState>,
    Query(query): Query<BiliSearchQuery>,
) -> Json<ApiResponse<Vec<BiliHistoryRow>>> {
    let limit = query.limit.unwrap_or(40).clamp(1, 200);
    let offset = query.offset.unwrap_or(0).max(0);
    match state.db.search_bili_history(&query.q, limit, offset).await {
        Ok(items) => Json(ApiResponse::ok(items)),
        Err(e)    => Json(ApiResponse::error(&e)),
    }
}

/// PUT /api/bilibili/history/link — 将 bvids 关联到事件
async fn link_bili_to_event(
    State(state): State<ApiState>,
    Json(body): Json<LinkBiliPayload>,
) -> Json<ApiResponse<()>> {
    match state.db.link_bili_to_event(&body.bvids, &body.event_id).await {
        Ok(()) => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

// ── Bilibili 封面图片代理 ──

#[derive(Deserialize)]
struct CoverQuery {
    url: String,
}

/// GET /api/bilibili/cover?url=https://i0.hdslb.com/...
/// 带正确 Referer 头代理请求 B站图片，绕过防盗链
async fn proxy_bili_cover(
    Query(query): Query<CoverQuery>,
) -> Response {
    // 只允许 B站 CDN 域名，防止 SSRF
    let allowed = ["i0.hdslb.com", "i1.hdslb.com", "i2.hdslb.com", "hdslb.com"];
    let is_allowed = url::Url::parse(&query.url)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_string()))
        .map(|host| allowed.iter().any(|a| host == *a || host.ends_with(&format!(".{}", a))))
        .unwrap_or(false);

    if !is_allowed {
        return (StatusCode::FORBIDDEN, "不允许的图片域名").into_response();
    }

    let client = match reqwest::Client::builder()
        .user_agent("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36")
        .build()
    {
        Ok(c) => c,
        Err(e) => return (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response(),
    };

    let resp = match client
        .get(&query.url)
        .header("Referer", "https://www.bilibili.com/")
        .header("Origin", "https://www.bilibili.com")
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    };

    if !resp.status().is_success() {
        return (StatusCode::BAD_GATEWAY, format!("上游返回 {}", resp.status())).into_response();
    }

    let content_type = resp
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("image/jpeg")
        .to_string();

    let bytes = match resp.bytes().await {
        Ok(b) => b,
        Err(e) => return (StatusCode::BAD_GATEWAY, e.to_string()).into_response(),
    };

    (
        StatusCode::OK,
        [(axum::http::header::CONTENT_TYPE, content_type),
         (axum::http::header::CACHE_CONTROL, "public, max-age=86400".to_string())],
        bytes,
    ).into_response()
}

// ── Server ──

// ── Goals ──

#[derive(Deserialize)]
struct GoalStatusQuery { status: Option<String> }

#[derive(Deserialize)]
struct CreateGoalBody { title: String, tags: Option<Vec<String>> }

#[derive(Deserialize)]
struct UpdateGoalBody {
    title: Option<String>,
    status: Option<String>,
    tags: Option<Vec<String>>,
}

async fn get_goals(
    State(s): State<ApiState>,
    Query(q): Query<GoalStatusQuery>,
) -> Json<ApiResponse<Vec<Goal>>> {
    match s.db.get_goals(q.status.as_deref()).await {
        Ok(goals) => Json(ApiResponse::ok(goals)),
        Err(e)    => Json(ApiResponse::error(&e)),
    }
}

async fn create_goal(
    State(s): State<ApiState>,
    Json(body): Json<CreateGoalBody>,
) -> Json<ApiResponse<Goal>> {
    let tags_json = serde_json::to_string(&body.tags.unwrap_or_default()).unwrap_or_else(|_| "[]".into());
    let goal = Goal {
        id: uuid::Uuid::new_v4().to_string(),
        title: body.title,
        status: "active".into(),
        tags: tags_json,
        created_at: chrono::Utc::now().to_rfc3339(),
        completed_at: None,
    };
    match s.db.create_goal(&goal).await {
        Ok(_)  => Json(ApiResponse::ok(goal)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn update_goal(
    State(s): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateGoalBody>,
) -> Json<ApiResponse<()>> {
    let tags_json = body.tags.as_ref().map(|t| serde_json::to_string(t).unwrap_or_else(|_| "[]".into()));
    match s.db.update_goal(&id, body.title.as_deref(), body.status.as_deref(), tags_json.as_deref()).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn delete_goal(
    State(s): State<ApiState>,
    Path(id): Path<String>,
) -> Json<ApiResponse<()>> {
    match s.db.delete_goal(&id).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

// ── Context Cards（语境卡流）──

async fn get_context_feed(
    State(s): State<ApiState>,
) -> Json<ApiResponse<Vec<ContextFeedItem>>> {
    let mut items = match s.db.context_feed().await {
        Ok(items) => items,
        Err(e)    => return Json(ApiResponse::error(&e)),
    };
    // 迁移以后新记的想法卡片只在笔记里：补进来，Fairy 的老工具才找得到
    match s.db.notes_thoughts_for_legacy_feed().await {
        Ok(extra) => {
            items.extend(extra.into_iter().map(|t| ContextFeedItem {
                id: t.id,
                kind: "thought".to_string(),
                text: t.text,
                title: None,
                cover_url: None,
                bvid: None,
                ref_path: None,
                source_label: None,
                source_card_id: t.source_id,
                created_at: t.created_at,
                link_broken: false,
            }));
            items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
        }
        Err(e) => log::warn!("[Notes] 读笔记里的想法卡片失败: {}", e),
    }
    Json(ApiResponse::ok(items))
}

#[derive(Deserialize)]
struct AddContextCardBody {
    text: String,
    source_label: Option<String>,
    source_card_id: Option<String>, // 来源语境卡 id（语境标签点击跳转用）
    created_at: Option<String>,  // 迁移老想法卡时传入以保留原始时间
    /// 这张卡是听哪段原文想到的（视频转录里的一句等），放成卡片最上面的引用块；旧版本不带
    quote: Option<String>,
}

async fn add_context_card(
    State(s): State<ApiState>,
    Json(body): Json<AddContextCardBody>,
) -> Json<ApiResponse<String>> {
    // 新记的想法卡片直接进笔记（旧表不再进新卡）。带 created_at 的是老的迁移脚本，照旧走旧表
    if body.created_at.is_none() {
        return match s.db.notes_fairy_thought(&body.text, body.source_card_id.as_deref(), body.quote.as_deref()).await {
            Ok(id) => {
                let _ = s.app_handle.emit("notes:index-changed", ());
                Json(ApiResponse::ok(id))
            }
            Err(e) => Json(ApiResponse::error(&e)),
        };
    }
    let id = uuid::Uuid::new_v4().to_string();
    let created_at = body.created_at.unwrap_or_else(|| chrono::Utc::now().to_rfc3339());
    match s.db.add_context_card(&id, &body.text, body.source_label.as_deref(), body.source_card_id.as_deref(), &created_at).await {
        Ok(_)  => Json(ApiResponse::ok(id)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn delete_context_card(
    State(s): State<ApiState>,
    Path(id): Path<String>,
) -> Json<ApiResponse<()>> {
    match s.db.delete_context_card(&id).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

// ── 锚点绑定（语境片段 ↔ 原话 ↔ 关键词）──

#[derive(Deserialize)]
struct AnchorInput {
    keyword: String,
    category: String,   // 'motive' | 'view' | 'practice'
}

#[derive(Deserialize)]
struct AddBindingBody {
    card_id: String,
    start_pos: i64,
    end_pos: i64,
    selected_text: String,
    user_speech: String,
    anchors: Vec<AnchorInput>,
    source_card_id: Option<String>, // 同源想法卡 id（删它时本绑定级联）
}

async fn add_binding(
    State(s): State<ApiState>,
    Json(body): Json<AddBindingBody>,
) -> Json<ApiResponse<BindingRow>> {
    let anchors: Vec<(String, String)> = body.anchors.into_iter()
        .map(|a| (a.keyword, a.category))
        .collect();
    // 卡在笔记里：句子挂到卡片上游离着，等整理时再归到锚点底下
    if s.db.notes_is_thought_page(&body.card_id).await {
        return match s.db.notes_add_loose_sentences(&body.card_id, &anchors).await {
            Ok(rows) => {
                let _ = s.app_handle.emit("notes:index-changed", ());
                Json(ApiResponse::ok(loose_binding(&body.card_id, &body.selected_text, &body.user_speech, rows)))
            }
            Err(e) => Json(ApiResponse::error(&e)),
        };
    }
    match s.db.add_anchor_binding(
        &body.card_id, body.start_pos, body.end_pos,
        &body.selected_text, &body.user_speech, &anchors,
        body.source_card_id.as_deref(),
    ).await {
        Ok(row) => Json(ApiResponse::ok(row)),
        Err(e)  => Json(ApiResponse::error(&e)),
    }
}

/// 笔记里一张想法卡片的句子，装成旧入口认识的一条「整卡绑定」
fn loose_binding(card_id: &str, selected_text: &str, user_speech: &str, rows: Vec<crate::notes_loose::CardSentence>) -> BindingRow {
    BindingRow {
        id: format!("note-{}", card_id),
        card_id: card_id.to_string(),
        start_pos: 0,
        end_pos: selected_text.chars().count() as i64,
        selected_text: selected_text.to_string(),
        user_speech: user_speech.to_string(),
        created_at: chrono::Utc::now().to_rfc3339(),
        anchors: rows.into_iter().map(|r| AnchorRef { id: r.id, keyword: r.text, category: r.category }).collect(),
    }
}

async fn get_card_bindings(
    State(s): State<ApiState>,
    Path(id): Path<String>,
) -> Json<ApiResponse<Vec<BindingRow>>> {
    match s.db.list_bindings_for_card(&id).await {
        Ok(rows) if rows.is_empty() && s.db.notes_is_thought_page(&id).await => {
            match s.db.notes_card_sentences(&id).await {
                Ok(sentences) if !sentences.is_empty() => Json(ApiResponse::ok(vec![loose_binding(&id, "", "", sentences)])),
                Ok(_) => Json(ApiResponse::ok(Vec::new())),
                Err(e) => Json(ApiResponse::error(&e)),
            }
        }
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e)   => Json(ApiResponse::error(&e)),
    }
}

/// GET /api/context/all-bindings — 一次取全部绑定（前端按 card_id 分组，消除每卡一请求 + N+1）
async fn get_all_bindings(
    State(s): State<ApiState>,
) -> Json<ApiResponse<Vec<BindingRow>>> {
    match s.db.list_all_bindings().await {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e)   => Json(ApiResponse::error(&e)),
    }
}

async fn delete_binding(
    State(s): State<ApiState>,
    Path(id): Path<String>,
) -> Json<ApiResponse<()>> {
    match s.db.delete_anchor_binding(&id).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct UpdateContextCardBody {
    text: String,
    source_label: Option<String>,   // 语境来源标签（如 "语境·xxx"）；缺省不改
}

async fn update_context_card(
    State(s): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateContextCardBody>,
) -> Json<ApiResponse<()>> {
    let text = body.text.trim().to_string();
    if text.is_empty() {
        return Json(ApiResponse::error("正文不能为空"));
    }
    if s.db.notes_is_thought_page(&id).await {
        // 最上面的引用块（这张卡是听哪段原文想到的）留着，只换下面的话
        let (content, content_text) = match s.db.notes_thought_rewrite(&id, &text).await {
            Ok(v) => v,
            Err(e) => return Json(ApiResponse::error(&e)),
        };
        let req = crate::notes::UpdateNotePageRequest {
            content: Some(content),
            content_text: Some(content_text),
            ..Default::default()
        };
        return match s.db.notes_update_page(&id, req).await {
            Ok(_) => {
                let _ = s.app_handle.emit("notes:index-changed", ());
                Json(ApiResponse::ok(()))
            }
            Err(e) => Json(ApiResponse::error(&e)),
        };
    }
    match s.db.update_context_card_text(&id, &text, body.source_label.as_deref()).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct UpdateAnchorBody {
    keyword: Option<String>,
    category: Option<String>, // motive | view | practice
}

const ANCHOR_CATEGORIES: [&str; 3] = ["motive", "view", "practice"];

async fn update_anchor(
    State(s): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateAnchorBody>,
) -> Json<ApiResponse<()>> {
    let keyword = body.keyword.map(|k| k.trim().to_string());
    if let Some(k) = &keyword {
        if k.is_empty() {
            return Json(ApiResponse::error("锚点句不能为空"));
        }
    }
    if let Some(c) = &body.category {
        if !ANCHOR_CATEGORIES.contains(&c.as_str()) {
            return Json(ApiResponse::error("非法锚点类别"));
        }
    }
    match s.db.update_anchor(&id, keyword.as_deref(), body.category.as_deref()).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct AddBindingAnchorBody {
    keyword: String,
    category: String,
}

/// POST /api/context/bindings/{id}/anchors — 往已有绑定追加一条锚点（同名同类复用）
async fn add_binding_anchor(
    State(s): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<AddBindingAnchorBody>,
) -> Json<ApiResponse<AnchorRef>> {
    let keyword = body.keyword.trim().to_string();
    if keyword.is_empty() {
        return Json(ApiResponse::error("锚点句不能为空"));
    }
    if !ANCHOR_CATEGORIES.contains(&body.category.as_str()) {
        return Json(ApiResponse::error("非法锚点类别"));
    }
    match s.db.add_anchor_to_binding(&id, &keyword, &body.category).await {
        Ok(a)  => Json(ApiResponse::ok(a)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

// ── Anchor Embeddings（锚点域地图：语义向量 + 簇名缓存）──

async fn get_anchor_embeddings(
    State(s): State<ApiState>,
) -> Json<ApiResponse<Vec<AnchorEmbeddingRow>>> {
    match s.db.list_anchor_embeddings().await {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e)   => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct UpsertEmbeddingItem {
    anchor_id: String,
    model: String,
    dims: i64,
    vector: String,  // JSON 数组文本
}

#[derive(Deserialize)]
struct UpsertEmbeddingsBody {
    items: Vec<UpsertEmbeddingItem>,
}

async fn upsert_anchor_embeddings(
    State(s): State<ApiState>,
    Json(body): Json<UpsertEmbeddingsBody>,
) -> Json<ApiResponse<()>> {
    for it in &body.items {
        if let Err(e) = s.db.upsert_anchor_embedding(&it.anchor_id, &it.model, it.dims, &it.vector).await {
            return Json(ApiResponse::error(&e));
        }
    }
    Json(ApiResponse::ok(()))
}

#[derive(serde::Serialize)]
struct ClusterNameRow {
    member_hash: String,
    name: String,
}

async fn get_cluster_names(
    State(s): State<ApiState>,
) -> Json<ApiResponse<Vec<ClusterNameRow>>> {
    match s.db.list_cluster_names().await {
        Ok(rows) => Json(ApiResponse::ok(
            rows.into_iter().map(|(member_hash, name)| ClusterNameRow { member_hash, name }).collect(),
        )),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct UpsertClusterNameBody {
    member_hash: String,
    name: String,
}

async fn upsert_cluster_name(
    State(s): State<ApiState>,
    Json(body): Json<UpsertClusterNameBody>,
) -> Json<ApiResponse<()>> {
    match s.db.upsert_cluster_name(&body.member_hash, &body.name).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

// ── 协议志·动机云 ──

/// GET /api/motives/protocols —— 所有动机的去向与蓝图（没记录的动机前端视为 cloud）
async fn list_motive_protocols(
    State(s): State<ApiState>,
) -> Json<ApiResponse<Vec<crate::db::MotiveProtocol>>> {
    match s.db.list_motive_protocols().await {
        Ok(rows) => Json(ApiResponse::ok(rows)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

#[derive(Deserialize)]
struct UpsertMotiveProtocolBody {
    /// 不传 = 保持原去向
    destiny: Option<String>,
    /// 传了就覆盖蓝图
    blueprint_json: Option<String>,
    /// true = 清空蓝图（优先于 blueprint_json）
    #[serde(default)]
    clear_blueprint: bool,
}

/// PUT /api/motives/protocols/{anchor_id} —— 改去向 / 存蓝图（只动传入的字段）
async fn upsert_motive_protocol(
    State(s): State<ApiState>,
    Path(anchor_id): Path<String>,
    Json(body): Json<UpsertMotiveProtocolBody>,
) -> Json<ApiResponse<crate::db::MotiveProtocol>> {
    let blueprint = if body.clear_blueprint {
        Some(None)
    } else {
        body.blueprint_json.as_deref().map(Some)
    };
    match s.db.upsert_motive_protocol(&anchor_id, body.destiny.as_deref(), blueprint).await {
        Ok(row) => Json(ApiResponse::ok(row)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

// ── Presence Spans ──

#[derive(Deserialize)]
struct PresenceDateQuery { date: Option<String> }

#[derive(Deserialize)]
struct UpsertPresenceBody {
    id: String,
    start_time: String,
    end_time: Option<String>,
    state: String,
}

#[derive(Deserialize)]
struct ClosePresenceBody {
    end_time: String,
}

async fn get_presence_spans(
    State(s): State<ApiState>,
    Query(q): Query<PresenceDateQuery>,
) -> Json<ApiResponse<Vec<PresenceSpan>>> {
    let date = q.date.unwrap_or_else(|| chrono::Utc::now().format("%Y-%m-%d").to_string());
    match s.db.get_presence_spans_by_date(&date).await {
        Ok(spans) => Json(ApiResponse::ok(spans)),
        Err(e)    => Json(ApiResponse::error(&e)),
    }
}

async fn upsert_presence_span(
    State(s): State<ApiState>,
    Json(body): Json<UpsertPresenceBody>,
) -> Json<ApiResponse<()>> {
    let span = PresenceSpan {
        id: body.id,
        start_time: body.start_time,
        end_time: body.end_time,
        state: body.state,
    };
    match s.db.upsert_presence_span(&span).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

async fn close_presence_span(
    State(s): State<ApiState>,
    Path(id): Path<String>,
    Json(body): Json<ClosePresenceBody>,
) -> Json<ApiResponse<()>> {
    match s.db.close_presence_span(&id, &body.end_time).await {
        Ok(_)  => Json(ApiResponse::ok(())),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

const SYNC_BODY_LIMIT: usize = 64 * 1024 * 1024;
/// 配对接口不用令牌就能调，没必要给它留同步数据那么大的额度
const PAIR_BODY_LIMIT: usize = 4 * 1024;

pub fn create_router(
    db: Arc<Database>,
    bili: Arc<BiliState>,
    bailian: Arc<BailianState>,
    bili_dl: Arc<BiliDownloadState>,
    sync_discovery: Arc<SyncDiscoveryState>,
    app_handle: Arc<AppHandle>,
) -> Router {
    let state = ApiState {
        db,
        bili,
        bailian,
        bili_dl,
        sync_discovery,
        app_handle,
        pairing: Arc::new(std::sync::Mutex::new(Default::default())),
    };

    Router::new()
        .route("/api/health", get(health))
        .route("/api/activities/data-days", get(get_data_days))
        .route("/api/activities/palette", get(get_activity_palette))
        .route("/api/activities/categories", post(add_activity_category))
        .route("/api/activities/categories/{id}", delete(delete_activity_category).patch(update_activity_category))
        .route("/api/activities/tags", post(add_activity_tag))
        .route("/api/activities/tags/{id}", delete(delete_activity_tag))
        .route("/api/activities/tags/rename", post(rename_activity_path))
        .route("/api/activities/tags/aliases", post(set_activity_tag_aliases))
        .route("/api/activities/blocks", get(get_activity_blocks))
        .route("/api/activities/blocks/paint", post(paint_activity_blocks))
        .route("/api/activities/blocks/erase", post(erase_activity_blocks))
        .route("/api/plans/nodes", get(get_plan_nodes).post(add_plan_node))
        .route("/api/plans/nodes/all", get(get_all_plan_nodes))
        .route("/api/plans/nodes/{id}", patch(update_plan_node).delete(delete_plan_node))
        .route("/api/plans/nodes/{id}/move", post(move_plan_node))
        .route("/api/plans/blocks", get(get_planned_blocks))
        .route("/api/plans/blocks/paint", post(paint_planned_blocks))
        .route("/api/plans/blocks/erase", post(erase_planned_blocks))
        .route("/api/sync/hello", get(sync_hello))
        .route("/api/sync/pair", post(sync_pair).layer(DefaultBodyLimit::max(PAIR_BODY_LIMIT)))
        .route("/api/sync/pair-code", post(sync_pair_code))
        .route("/api/sync/unpair", post(sync_unpair))
        .route("/api/sync/alias", post(sync_set_alias))
        .route("/api/sync/export", get(sync_export))
        .route("/api/sync/import", post(sync_import))
        .route("/api/sync/chat", get(sync_chat_page).post(sync_chat_import))
        .route("/api/sync/chat-image/{id}", get(sync_chat_image))
        .route("/api/sync/chat-audio", get(sync_chat_audio))
        .route("/api/sync/settings", get(sync_settings_list).put(sync_settings_save))
        .route("/api/sync/peers", get(sync_peers))
        .route("/api/sync/discover", post(sync_discover))
        .route("/api/sync/probe", get(sync_probe))
        .route("/api/sync/links", get(sync_links).post(sync_link_add))
        .route("/api/sync/links/{device_id}", delete(sync_link_remove))
        .route("/api/sync/links/{device_id}/sync", post(sync_link_run))
        .route("/api/sessions", get(list_chat_sessions).post(create_chat_session))
        .route("/api/sessions/search", get(search_chat_sessions))
        .route("/api/sessions/cleanup_empty", post(cleanup_empty_chat_sessions))
        .route("/api/local-video", get(serve_local_video))
        .route("/api/sessions/{id}/messages", get(get_chat_messages).post(append_chat_messages))
        .route("/api/sessions/{id}", patch(update_chat_session).delete(delete_chat_session))
        .route("/api/bilibili/result", post(recv_bili_result))
        .route("/api/bailian/quota_result", post(recv_bailian_quota_result))
        .route("/api/bailian/account_result", post(recv_bailian_account_result))
        .route("/api/bailian/quota_progress", post(recv_bailian_quota_progress))
        .route("/api/bilibili/nav_result", post(recv_bili_nav_result))
        .route("/api/bilibili/playurl_result", post(recv_bili_playurl_result))
        .route("/api/bilibili/qualities_result", post(recv_bili_qualities_result))
        .route("/api/bilibili/history", get(get_bili_history))
        .route("/api/bilibili/history/search", get(search_bili_history))
        .route("/api/bilibili/day-counts", get(get_bili_day_counts))
        .route("/api/bilibili/transcripts", get(get_bili_transcripts))
        .route("/api/bilibili/transcripts/search", get(search_bili_transcripts))
        .route("/api/bilibili/transcribe-request", post(request_bili_transcribe))
        .route("/api/bilibili/job-status", get(get_bili_job_status).post(report_bili_job_status))
        .route("/api/bilibili/history/link", axum::routing::put(link_bili_to_event))
        .route("/api/bilibili/cover", get(proxy_bili_cover))
        .route("/api/bilibili/spans/day", get(get_bili_spans_day))
        .route("/api/perception/spans", get(get_perception_spans))
        .route("/api/perception/screenshot", get(get_perception_screenshot))
        .route("/api/ocr/frame", get(get_ocr_frame))
        .route("/api/perception/app-icon", get(get_perception_app_icon))
        .route("/api/goals", get(get_goals).post(create_goal))
        .route("/api/goals/{id}", axum::routing::put(update_goal).delete(delete_goal))
        .route("/api/presence/spans", get(get_presence_spans).post(upsert_presence_span))
        .route("/api/presence/spans/{id}/close", axum::routing::put(close_presence_span))
        .route("/api/focus/rules", get(get_focus_rules))
        .route("/api/focus/heartbeat", post(recv_focus_heartbeat))
        .route("/api/focus/active-tab", post(recv_active_tab))
        .route("/api/context/feed", get(get_context_feed))
        .route("/api/context/cards", post(add_context_card))
        .route("/api/context/cards/{id}", delete(delete_context_card).patch(update_context_card))
        .route("/api/context/cards/{id}/bindings", get(get_card_bindings))
        .route("/api/context/all-bindings", get(get_all_bindings))
        .route("/api/context/bindings", post(add_binding))
        .route("/api/context/bindings/{id}", delete(delete_binding))
        .route("/api/context/bindings/{id}/anchors", post(add_binding_anchor))
        .route("/api/anchors/embeddings", get(get_anchor_embeddings).post(upsert_anchor_embeddings))
        .route("/api/anchors/cluster-names", get(get_cluster_names).post(upsert_cluster_name))
        .route("/api/motives/protocols", get(list_motive_protocols))
        .route("/api/motives/protocols/{anchor_id}", put(upsert_motive_protocol))
        .route("/api/anchors/{id}", patch(update_anchor))
        .merge(crate::notes_api::routes())
        .merge(crate::protocols_api::routes())
        .merge(crate::islands::routes())
        .merge(crate::sync_conflicts::routes())
        .merge(crate::sync_videos::routes())
        .merge(crate::day_plan::routes())
        .merge(crate::network::routes())
        .merge(crate::anthropic::routes())
        .merge(crate::gemini::routes())
        .layer(middleware::from_fn(notify_daynight_change))
        // axum 默认只收 2MB，全量同步一超过就 413，整轮失败
        .layer(DefaultBodyLimit::max(SYNC_BODY_LIMIT))
        .layer(middleware::from_fn_with_state(state.clone(), access_guard))
        // 最外层：预检请求不带令牌，要在 access_guard 之前答复
        .layer(
            CorsLayer::new()
                .allow_origin(AllowOrigin::predicate(|origin, parts| {
                    origin.to_str().is_ok_and(|o| crate::sync_auth::origin_allowed(o, parts.uri.path()))
                }))
                .allow_methods(Any)
                .allow_headers(Any),
        )
        .with_state(state)
}

/// 昼夜表、协议志、同步设置、聊天的写请求成功后，让同步引擎把变化推给已链接设备
/// （对端推进来的走 /api/sync/import 和 /api/sync/chat，不经过这里，不会来回弹）。
/// 笔记的写请求成功后告诉手机哪几页变了（sync_engine::note_notes_change，手机端再经 /api/notes/* 拉）
async fn notify_daynight_change(request: Request, next: Next) -> Response {
    let path = request.uri().path();
    let write = request.method() != axum::http::Method::GET && request.method() != axum::http::Method::OPTIONS;
    let data = write
        && (path.starts_with("/api/activities/")
            || path.starts_with("/api/plans/")
            || path.starts_with("/api/islands")
            || path == "/api/island-checks"
            || path == "/api/sync/settings"
            // 协议志的定义类（规则见 protocol_sync.rs）；局的变化在 protocol.rs session_changed 里推
            || path.starts_with("/api/protocols")
            || path.starts_with("/api/watch-presets")
            || path.starts_with("/api/watch-rules")
            || path == "/api/protocol-genesis");
    let chat = write && (path == "/api/sessions" || path.starts_with("/api/sessions/"));
    let notes = if write { notes_change_of(request.method(), path) } else { None };
    let response = next.run(request).await;
    if response.status().is_success() {
        if data {
            sync_engine::note_local_change();
        }
        if chat {
            sync_engine::note_chat_change();
        }
        if let Some(page_id) = notes {
            sync_engine::note_notes_change(page_id);
        }
    }
    response
}

/// 这个写请求会不会改笔记页面：None = 不会；Some(None) = 会，但不知道是哪几页；Some(Some(id)) = 只改了这一页。
/// 只有「改一页」（PATCH /api/notes/pages/{id}）认得出页 id：新建、挪动（兄弟的顺序也变）、进出回收站（整棵子树）都说不准
fn notes_change_of(method: &axum::http::Method, path: &str) -> Option<Option<String>> {
    // 改笔记的旧入口：想法卡片、语境卡片的写入已经转进笔记
    if path.starts_with("/api/context/cards") || path.starts_with("/api/context/bindings") {
        return Some(None);
    }
    let rest = path.strip_prefix("/api/notes/")?;
    // 不碰页面的：练习记录、附件、「提到」里静音、同步冲突的记录（它自己发 notes:conflicts-changed，手机轮询时拉）
    if rest == "practice" || rest.starts_with("assets") || rest.contains("/mentions/mute") || rest.starts_with("conflicts") {
        return None;
    }
    if method == axum::http::Method::PATCH {
        if let Some(id) = rest.strip_prefix("pages/") {
            if !id.is_empty() && !id.contains('/') {
                return Some(Some(id.to_string()));
            }
        }
    }
    Some(None)
}

/// 规则见 sync_auth::check_access
async fn access_guard(
    State(state): State<ApiState>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
    next: Next,
) -> Response {
    let headers = request.headers();
    let header_str = |name| headers.get(name).and_then(|v: &header::HeaderValue| v.to_str().ok());
    let token_valid = match crate::sync_auth::bearer_token(header_str(header::AUTHORIZATION)) {
        Some(token) => matches!(state.db.linked_device_by_token(token).await, Ok(Some(_))),
        None => false,
    };
    let access = crate::sync_auth::check_access(
        request.uri().path(),
        is_loopback(peer.ip()),
        header_str(header::HOST),
        header_str(header::ORIGIN),
        token_valid,
    );
    let (status, message) = match access {
        crate::sync_auth::Access::Allow => {
            // 已配对设备（带着有效令牌，即手机）改了笔记：写成了就告诉电脑上的笔记界面，开着那几页的编辑器把手里没存的合上去再重读。
            // 电脑自己的界面走本机、不带令牌，不发。page_ids 空 = 说不准是哪几页（规则同 notes_change_of）
            let method = request.method();
            let write = method != axum::http::Method::GET && method != axum::http::Method::HEAD && method != axum::http::Method::OPTIONS;
            let remote_notes = if token_valid && write { notes_change_of(method, request.uri().path()) } else { None };
            let response = next.run(request).await;
            if let Some(page_id) = remote_notes {
                if response.status().is_success() {
                    let page_ids: Vec<String> = page_id.into_iter().collect();
                    let _ = state.app_handle.emit("notes:remote-changed", serde_json::json!({ "page_ids": page_ids }));
                }
            }
            return response;
        }
        crate::sync_auth::Access::Unauthorized => (StatusCode::UNAUTHORIZED, "这台设备还没有配对"),
        crate::sync_auth::Access::Forbidden => (StatusCode::FORBIDDEN, "拒绝访问"),
    };
    log::warn!("[API] 拒绝 {} {} {}（{}）", peer.ip(), request.method(), request.uri().path(), message);
    (status, Json(ApiResponse::<()>::error(message))).into_response()
}

fn is_loopback(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback(),
        IpAddr::V6(v6) => v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()),
    }
}

// ── 专注锁：扩展规则下发 + 心跳 ──
// nm_host 轮询取规则（GET）并上报扩展在线（POST）。无需 ApiState，直接读全局共享态。

async fn get_focus_rules() -> Json<ApiResponse<crate::focus_lock::FocusRulesSnapshot>> {
    let snapshot = crate::focus_lock::shared().lock().unwrap().snapshot.clone();
    Json(ApiResponse::ok(snapshot))
}

async fn recv_focus_heartbeat() -> Json<ApiResponse<()>> {
    crate::focus_lock::shared().lock().unwrap().last_ext_heartbeat_ms =
        crate::focus_lock::now_ms();
    Json(ApiResponse::ok(()))
}

/// 扩展上报的当前标签页（经 nm_host 转来）
#[derive(Deserialize)]
struct ActiveTabReport {
    url: String,
    #[serde(default)]
    title: String,
}

const ACTIVE_TAB_URL_MAX: usize = 2048;
const ACTIVE_TAB_TITLE_MAX: usize = 300;

async fn recv_active_tab(Json(report): Json<ActiveTabReport>) -> Json<ApiResponse<()>> {
    crate::focus_lock::set_active_tab(
        report.url.chars().take(ACTIVE_TAB_URL_MAX).collect(),
        report.title.chars().take(ACTIVE_TAB_TITLE_MAX).collect(),
    );
    Json(ApiResponse::ok(()))
}

pub async fn start_server(
    db: Arc<Database>,
    bili: Arc<BiliState>,
    bailian: Arc<BailianState>,
    bili_dl: Arc<BiliDownloadState>,
    app_handle: Arc<AppHandle>,
    port: u16,
) {
    let sync_discovery = crate::sync_discovery::start(db.clone(), app_handle.clone(), port).await;
    let app = create_router(db, bili, bailian, bili_dl, sync_discovery, app_handle);
    let addr = format!("0.0.0.0:{}", port);

    log::info!("[API] HTTP 服务器启动: http://{}", addr);

    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            log::error!("[API] 无法绑定端口 {}: {}", port, e);
            return;
        }
    };

    // 关键：禁用 socket 句柄继承
    // Windows 上 std::process::Command::spawn 默认会让所有 handle 被子进程继承。
    // 主进程退出时，子进程（webview2 + 我们 spawn 的 cmd helper）会继续持有
    // listener socket 的句柄 → OS 不释放端口 → 新进程 bind 永远失败 → 数据全空。
    // 在 listener 创建后立即 SetHandleInformation HANDLE_FLAG_INHERIT=0 修这个问题。
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawSocket;
        use windows_sys::Win32::Foundation::{HANDLE, SetHandleInformation, HANDLE_FLAG_INHERIT};
        let raw_socket = listener.as_raw_socket();
        unsafe {
            // SOCKET 是 usize/HANDLE 别名，可直接当 HANDLE 用
            if SetHandleInformation(raw_socket as HANDLE, HANDLE_FLAG_INHERIT, 0) == 0 {
                let err = std::io::Error::last_os_error();
                log::warn!("[API] SetHandleInformation 失败: {} (重启可能仍 hang)", err);
            } else {
                log::info!("[API] socket 句柄已禁用继承（防止 webview 子进程持有）");
            }
        }
    }

    if let Err(e) = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).await {
        log::error!("[API] 服务器错误: {}", e);
    }
}
