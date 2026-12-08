// ══════════════════════════════════════════════
// 协议志 · 协议的 HTTP 端点（挂在本地 API 39733 上；数据层 protocol.rs，执行 protocol_watch.rs）
//   GET    /api/protocols                           协议列表
//   POST   /api/protocols                           新建
//   PATCH  /api/protocols/{id}                      改名 / 用意 / 白名单 / 强度 / 每日目标
//   DELETE /api/protocols/{id}                      删除（藏起来，历史局还在）
//   GET    /api/protocols/{id}/charter              章程：来路（关联的锚点句）/ 条文 / 期限 / 循环 / 磨合期到哪
//   PUT    /api/protocols/{id}/charter              整份换掉 { charter, via?, reason? }（磨合期过了要 via = fairy 加理由）
//   GET    /api/protocols/{id}/charter/versions     各版章程，最近的在前
//   POST   /api/protocols/{id}/start                开局 { minutes? }
//   GET/POST /api/watch-presets、PATCH/DELETE /api/watch-presets/{id}、POST …/{id}/clone   全局的预设（见 watch_rules.rs）
//   GET/POST /api/watch-rules、  PATCH/DELETE /api/watch-rules/{id}、  POST …/{id}/clone   全局的监督规则
//   GET    /api/protocol-session                    进行中的一局（没有 = null）
//   POST   /api/protocol-session/stop               申请结束 / 冷却到了就结束
//   GET    /api/lock-screen/apps                    锁屏上那排应用：exe 名 + 正式名称
//   POST   /api/lock-screen/open-app                锁屏上打开白名单里的应用（只限本机）
//   POST   /api/lock-screen/main                    锁屏上回 Solevup（只限本机）
//   POST   /api/protocol-session/stop/cancel        撤回结束申请
//   GET    /api/protocol-sessions?date=YYYY-MM-DD   某天的各局
//   GET    /api/protocol-sessions/{id}/intercepts   这一局的拦截记录
//   GET    /api/protocol-sessions/{id}/judgments    这一局灰色地带的 AI 判断记录
//   GET    /api/protocol-app-usage?days=7           最近常用应用（白名单候选）
//   POST   /api/protocol-passes                     开小道 { target, reason, kind? }（只限本机；规则见 protocol_pass.rs）
//   POST   /api/protocol-passes/{id}/close          收回小道（只限本机）
//   GET    /api/protocol-passes?date=YYYY-MM-DD     某天开过的小道；不带 date = 现在还开着的
//   GET    /api/protocol-judgments?date=YYYY-MM-DD  某天各局的灰色地带判断记录（复盘用）
//   POST   /api/island-lock/sync                    浮岛 / 日程的锁对齐到此刻想要的 { want: {...} | null }
//   GET    /api/protocol-genesis                    最近一次开局（两份清单 / 回应 / 金字塔 / 年表；没开过 = null）
//   PUT    /api/protocol-genesis                    存开局 { id?, doc }（给了 id 覆盖，没给新开一份）
//   GET    /api/jev/config                          灰色地带判断的连接（Key 只给后四位）+ 两个功能位绑的模型
//   PUT    /api/jev/config                          改地址 / Key（模型在模型库里换）
//   POST   /api/jev/test                            拿一个窗口标题试判一次 { intent?, app?, title? }
// ══════════════════════════════════════════════

use axum::{
    extract::{Path, Query, State},
    response::Json,
    routing::{get, patch, post},
    Router,
};
use serde::Deserialize;

use crate::api::{ApiResponse, ApiState};
use crate::jev::{self, ChoiceOutcome, JevConfigView, UpdateJevConfigRequest};
use crate::protocol::{
    AppTagLink, AppUsage, CreateProtocolRequest, DayJudgment, SetAppTagsRequest, IslandLockSyncRequest, IslandLockSyncResult, Protocol, ProtocolIntercept, ProtocolJudgment,
    ProtocolSession, StartSessionRequest, UpdateProtocolRequest,
};
use crate::protocol_pass::{OpenPassRequest, ProtocolPass};
use crate::protocol_charter::{CharterVersion, CharterView, SaveCharterRequest};
use crate::protocol_genesis::Genesis;
use crate::protocol_watch::{apply_session, notify_changed};
use crate::watch_rules::{
    CreatePresetRequest, CreateRuleRequest, UpdatePresetRequest, UpdateRuleRequest, WatchPreset, WatchRule,
};

const DEFAULT_USAGE_DAYS: i64 = 7;

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/api/protocols", get(list).post(create))
        .route("/api/protocols/{id}", patch(update).delete(remove))
        .route("/api/protocols/{id}/charter", get(charter_get).put(charter_save))
        .route("/api/protocols/{id}/charter/versions", get(charter_versions))
        .route("/api/protocols/{id}/start", post(start))
        .route("/api/watch-presets", get(presets_list).post(preset_create))
        .route("/api/watch-presets/{id}", patch(preset_update).delete(preset_delete))
        .route("/api/watch-presets/{id}/clone", post(preset_clone))
        .route("/api/watch-rules", get(rules_list).post(rule_create))
        .route("/api/watch-rules/{id}", patch(rule_update).delete(rule_delete))
        .route("/api/watch-rules/{id}/clone", post(rule_clone))
        .route("/api/lock-screen/apps", get(lock_apps))
        .route("/api/lock-screen/open-app", post(lock_open_app))
        .route("/api/lock-screen/main", post(lock_show_main))
        .route("/api/protocol-session", get(current))
        .route("/api/protocol-session/stop", post(stop))
        .route("/api/protocol-session/stop/cancel", post(cancel_stop))
        .route("/api/protocol-sessions", get(sessions_for_date))
        .route("/api/protocol-sessions/{id}/intercepts", get(intercepts))
        .route("/api/protocol-sessions/{id}/judgments", get(judgments))
        .route("/api/protocol-passes", get(passes).post(pass_open))
        .route("/api/protocol-passes/{id}/close", post(pass_close))
        .route("/api/protocol-judgments", get(judgments_for_date))
        .route("/api/protocol-app-usage", get(app_usage))
        .route("/api/app-tags", get(app_tags).put(app_tags_set))
        .route("/api/island-lock/sync", post(island_lock_sync))
        .route("/api/protocol-genesis", get(genesis_latest).put(genesis_save))
        .route("/api/jev/config", get(jev_config).put(jev_config_update))
        .route("/api/jev/test", post(jev_test))
}

fn reply<T: serde::Serialize>(r: Result<T, String>) -> Json<ApiResponse<T>> {
    match r {
        Ok(v) => Json(ApiResponse::ok(v)),
        Err(e) => Json(ApiResponse::error(&e)),
    }
}

/// 局的状态变了：交给专注锁执行 + 通知前端
fn session_changed(state: &ApiState, session: &ProtocolSession) {
    apply_session(Some(session));
    notify_changed(&state.app_handle);
}

async fn list(State(state): State<ApiState>) -> Json<ApiResponse<Vec<Protocol>>> {
    reply(state.db.protocols_list().await)
}

async fn create(State(state): State<ApiState>, Json(req): Json<CreateProtocolRequest>) -> Json<ApiResponse<Protocol>> {
    reply(state.db.protocols_create(req).await)
}

async fn update(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateProtocolRequest>,
) -> Json<ApiResponse<Protocol>> {
    reply(state.db.protocols_update(&id, req).await)
}

async fn remove(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<()>> {
    reply(state.db.protocols_delete(&id).await)
}

async fn charter_get(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<CharterView>> {
    reply(state.db.charter_get(&id).await)
}

async fn charter_save(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(req): Json<SaveCharterRequest>,
) -> Json<ApiResponse<CharterView>> {
    reply(state.db.charter_save(&id, req).await)
}

async fn charter_versions(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<Vec<CharterVersion>>> {
    reply(state.db.charter_versions(&id).await)
}

async fn presets_list(State(state): State<ApiState>) -> Json<ApiResponse<Vec<WatchPreset>>> {
    reply(state.db.watch_presets_list().await)
}

async fn preset_create(State(state): State<ApiState>, Json(req): Json<CreatePresetRequest>) -> Json<ApiResponse<WatchPreset>> {
    reply(state.db.watch_preset_create(req).await)
}

async fn preset_update(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(req): Json<UpdatePresetRequest>,
) -> Json<ApiResponse<WatchPreset>> {
    reply(state.db.watch_preset_update(&id, req).await)
}

async fn preset_clone(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<WatchPreset>> {
    reply(state.db.watch_preset_clone(&id).await)
}

async fn preset_delete(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<()>> {
    reply(state.db.watch_preset_delete(&id).await)
}

async fn rules_list(State(state): State<ApiState>) -> Json<ApiResponse<Vec<WatchRule>>> {
    reply(state.db.watch_rules_list().await)
}

async fn rule_create(State(state): State<ApiState>, Json(req): Json<CreateRuleRequest>) -> Json<ApiResponse<WatchRule>> {
    reply(state.db.watch_rule_create(req).await)
}

async fn rule_update(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateRuleRequest>,
) -> Json<ApiResponse<WatchRule>> {
    reply(state.db.watch_rule_update(&id, req).await)
}

async fn rule_clone(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<WatchRule>> {
    reply(state.db.watch_rule_clone(&id).await)
}

async fn rule_delete(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<()>> {
    reply(state.db.watch_rule_delete(&id).await)
}

async fn start(
    State(state): State<ApiState>,
    Path(id): Path<String>,
    Json(req): Json<StartSessionRequest>,
) -> Json<ApiResponse<ProtocolSession>> {
    let result = state.db.protocol_session_start(&id, req).await;
    if let Ok(session) = &result {
        session_changed(&state, session);
    }
    reply(result)
}

#[derive(Deserialize)]
struct LockOpenAppBody {
    app: String,
}

/// 锁屏上点白名单里的一个应用：开着的拿到前面，没开着的启动（lock_screen.rs open_app）
async fn lock_open_app(State(state): State<ApiState>, Json(body): Json<LockOpenAppBody>) -> Json<ApiResponse<&'static str>> {
    reply(crate::lock_screen::open_app(&state.db, &body.app).await)
}

async fn lock_apps(State(state): State<ApiState>) -> Json<ApiResponse<Vec<crate::lock_screen::LockApp>>> {
    reply(crate::lock_screen::apps(&state.db).await)
}

/// 锁屏上点「回 Solevup」
async fn lock_show_main(State(state): State<ApiState>) -> Json<ApiResponse<bool>> {
    reply(crate::lock_screen::show_main(state.app_handle.as_ref()))
}

async fn current(State(state): State<ApiState>) -> Json<ApiResponse<Option<ProtocolSession>>> {
    reply(state.db.protocol_session_current().await)
}

async fn stop(State(state): State<ApiState>) -> Json<ApiResponse<ProtocolSession>> {
    let result = state.db.protocol_session_request_stop().await;
    if let Ok(session) = &result {
        session_changed(&state, session);
    }
    reply(result)
}

async fn cancel_stop(State(state): State<ApiState>) -> Json<ApiResponse<ProtocolSession>> {
    let result = state.db.protocol_session_cancel_stop().await;
    if let Ok(session) = &result {
        session_changed(&state, session);
    }
    reply(result)
}

#[derive(Deserialize)]
struct DateQuery {
    date: String,
}

async fn sessions_for_date(
    State(state): State<ApiState>,
    Query(q): Query<DateQuery>,
) -> Json<ApiResponse<Vec<ProtocolSession>>> {
    reply(state.db.protocol_sessions_for_date(&q.date).await)
}

async fn intercepts(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<Vec<ProtocolIntercept>>> {
    reply(state.db.protocol_intercepts(&id).await)
}

async fn judgments(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<Vec<ProtocolJudgment>>> {
    reply(state.db.protocol_judgments(&id).await)
}

#[derive(Deserialize)]
struct UsageQuery {
    days: Option<i64>,
}

async fn app_usage(State(state): State<ApiState>, Query(q): Query<UsageQuery>) -> Json<ApiResponse<Vec<AppUsage>>> {
    reply(state.db.protocol_app_usage(q.days.unwrap_or(DEFAULT_USAGE_DAYS)).await)
}

/// GET /api/app-tags — 每个应用挂了哪些活动标签
async fn app_tags(State(state): State<ApiState>) -> Json<ApiResponse<Vec<AppTagLink>>> {
    reply(state.db.list_app_tags().await)
}

/// PUT /api/app-tags — 把一个应用的标签整份换掉
async fn app_tags_set(State(state): State<ApiState>, Json(body): Json<SetAppTagsRequest>) -> Json<ApiResponse<AppTagLink>> {
    reply(state.db.set_app_tags(body).await)
}

async fn island_lock_sync(
    State(state): State<ApiState>,
    Json(req): Json<IslandLockSyncRequest>,
) -> Json<ApiResponse<IslandLockSyncResult>> {
    let result = state.db.island_lock_sync(req).await;
    if let Ok(outcome) = &result {
        if outcome.changed {
            apply_session(outcome.session.as_ref());
            notify_changed(&state.app_handle);
        }
    }
    reply(result)
}

#[derive(Deserialize)]
struct OptionalDateQuery {
    date: Option<String>,
}

async fn passes(State(state): State<ApiState>, Query(q): Query<OptionalDateQuery>) -> Json<ApiResponse<Vec<ProtocolPass>>> {
    reply(state.db.protocol_passes(q.date.as_deref()).await)
}

async fn pass_open(State(state): State<ApiState>, Json(req): Json<OpenPassRequest>) -> Json<ApiResponse<ProtocolPass>> {
    // 没人盯着的小道等于直接解锁：判断模型没配好就不开
    match state.db.jev_config_for(jev::FEATURE_GRAY).await {
        Ok(cfg) if !cfg.api_key.is_empty() => {}
        Ok(_) => return reply(Err("判断模型还没填 Key，小道开了没人盯着，不能开".to_string())),
        Err(e) => return reply(Err(e)),
    }
    let result = state.db.protocol_pass_open(req).await;
    if let Ok((_, session)) = &result {
        session_changed(&state, session);
    }
    reply(result.map(|(pass, _)| pass))
}

async fn pass_close(State(state): State<ApiState>, Path(id): Path<String>) -> Json<ApiResponse<ProtocolPass>> {
    let result = state.db.protocol_pass_close(&id, "fairy").await;
    if let Ok((_, Some(session))) = &result {
        session_changed(&state, session);
    }
    reply(result.map(|(pass, _)| pass))
}

async fn judgments_for_date(State(state): State<ApiState>, Query(q): Query<OptionalDateQuery>) -> Json<ApiResponse<Vec<DayJudgment>>> {
    let date = q.date.unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d").to_string());
    reply(state.db.protocol_judgments_for_date(&date).await)
}

async fn genesis_latest(State(state): State<ApiState>) -> Json<ApiResponse<Option<Genesis>>> {
    reply(state.db.genesis_latest().await)
}

#[derive(Deserialize)]
struct SaveGenesisRequest {
    id: Option<String>,
    doc: serde_json::Value,
}

async fn genesis_save(State(state): State<ApiState>, Json(req): Json<SaveGenesisRequest>) -> Json<ApiResponse<Genesis>> {
    reply(state.db.genesis_save(req.id.as_deref(), &req.doc).await)
}

async fn jev_config(State(state): State<ApiState>) -> Json<ApiResponse<JevConfigView>> {
    reply(state.db.jev_config_view().await)
}

async fn jev_config_update(
    State(state): State<ApiState>,
    Json(req): Json<UpdateJevConfigRequest>,
) -> Json<ApiResponse<JevConfigView>> {
    reply(state.db.jev_config_update(req).await)
}

/// 试判的默认样本：Playground 里实测过 99.6% 判「直接服务」
const TEST_INTENT: &str = "推进 Solevup 桌面端开发，写代码、看文档、和 Claude 一起改";
const TEST_APP: &str = "chrome.exe";
const TEST_TITLE: &str = "Tauri 2 无边框透明窗口完整教程 - 哔哩哔哩";

#[derive(Deserialize)]
struct JevTestRequest {
    intent: Option<String>,
    app: Option<String>,
    title: Option<String>,
}

async fn jev_test(State(state): State<ApiState>, Json(req): Json<JevTestRequest>) -> Json<ApiResponse<ChoiceOutcome>> {
    let cfg = match state.db.jev_config_for(jev::FEATURE_GRAY).await {
        Ok(c) => c,
        Err(e) => return reply(Err(e)),
    };
    let pick = |v: Option<String>, fallback: &str| v.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| fallback.to_string());
    let text = jev::relation_state(
        &pick(req.intent, TEST_INTENT),
        &pick(req.app, TEST_APP),
        &pick(req.title, TEST_TITLE),
    );
    reply(jev::decide_choice(&state.db, jev::FEATURE_GRAY, &cfg, &jev::DecideState::Text(&text), &jev::relation_question()).await)
}
