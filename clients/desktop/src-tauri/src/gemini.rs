// ══════════════════════════════════════════════
// Google AI Studio（Gemini API，generateContent）：和 Anthropic 一样，请求必须走「网络代理」设置里的端口
//   POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
//   流式是 :streamGenerateContent?alt=sse（gemini_stream.rs）
//   头：x-goog-api-key（Key 存 ai_provider_keys，provider = google）
//   每次调用记进 model_call_log（api_key_id 归属这把 Key）
//   模型清单和价目不写死：和 Claude 一起从 models.dev 取（lib/models/models-dev.ts）
//   路由：POST /api/gemini/test 发一句很短的话，验证代理和 Key
// ══════════════════════════════════════════════

use std::time::Instant;

use axum::{extract::State, response::Json, routing::post, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::anthropic::{build_client, truncate};
use crate::api::{ApiResponse, ApiState};
use crate::db::{Database, LogModelCallRequest, PROVIDER_GOOGLE};

const MODELS_BASE: &str = "https://generativelanguage.googleapis.com/v1beta/models";
/// 测试连接用最便宜的模型
pub const TEST_MODEL: &str = "gemini-3.5-flash-lite";
const ERROR_BODY_CHARS: usize = 300;

pub(crate) const NO_KEY: &str = "还没填 Google AI Studio 的 API Key（模型库 → Key 里添加）";

/// method：generateContent / streamGenerateContent?alt=sse
pub(crate) fn endpoint(model: &str, method: &str) -> String {
    format!("{MODELS_BASE}/{}:{method}", model.trim())
}

pub(crate) fn explain_send_error(e: &reqwest::Error, port: u16) -> String {
    if e.is_connect() {
        format!("连不上代理 127.0.0.1:{port}。确认代理软件开着，端口对得上（齿轮 → 网络代理）：{e}")
    } else if e.is_timeout() {
        "Gemini 超时没响应（代理通了但对面慢，或者线路不稳）".to_string()
    } else {
        format!("请求 Gemini 失败：{e}")
    }
}

/// 出错时的回复体：{"error": {"code", "message", "status"}}。取出 message，取不到就给原文的开头
pub(crate) fn error_text(status: u16, raw: &str) -> String {
    let message = serde_json::from_str::<Value>(raw)
        .ok()
        .and_then(|v| v["error"]["message"].as_str().map(str::to_string));
    format!("Gemini 返回 {status}：{}", truncate(message.as_deref().unwrap_or(raw), ERROR_BODY_CHARS))
}

/// 一次回复的用量（usageMetadata）
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct Usage {
    /// 整次请求的输入（promptTokenCount 本身就含缓存命中的部分，再加上工具用掉的）
    pub prompt: i64,
    /// 其中命中隐式缓存的部分（cachedContentTokenCount）
    pub cached: i64,
    /// 输出按「回复 + 思考」计费
    pub output: i64,
}

impl Usage {
    pub(crate) fn read(&mut self, meta: &Value) {
        if !meta.is_object() {
            return;
        }
        let n = |key: &str| meta[key].as_i64().unwrap_or(0).max(0);
        self.prompt = n("promptTokenCount") + n("toolUsePromptTokenCount");
        self.cached = n("cachedContentTokenCount").min(self.prompt);
        self.output = n("candidatesTokenCount") + n("thoughtsTokenCount");
    }

    /// 调用日志的 metadata：键名和 Claude 那边一样（cacheReadTokens），算钱按 db.rs cache_read_multiplier 的倍率折
    pub(crate) fn cache_metadata(&self) -> Option<String> {
        (self.cached > 0).then(|| json!({ "cacheReadTokens": self.cached }).to_string())
    }
}

pub(crate) fn audit(
    key_id: &str,
    feature: &str,
    model: &str,
    started_at: String,
    duration_ms: i64,
    result: &Result<Usage, String>,
) -> LogModelCallRequest {
    let usage = result.as_ref().ok().copied().unwrap_or_default();
    LogModelCallRequest {
        api_key_id: Some(key_id.to_string()),
        feature: feature.to_string(),
        model_id: model.to_string(),
        started_at,
        duration_ms: Some(duration_ms),
        prompt_text_tokens: usage.prompt,
        prompt_image_tokens: 0,
        prompt_video_tokens: 0,
        prompt_audio_tokens: 0,
        completion_text_tokens: usage.output,
        completion_audio_tokens: 0,
        success: result.is_ok(),
        error_message: result.as_ref().err().cloned(),
        metadata: usage.cache_metadata(),
    }
}

// ── 测试连接：发一句很短的话（非流式） ──

#[derive(Debug, Clone, Serialize)]
struct TestResult {
    model: String,
    reply: String,
    latency_ms: u64,
    input_tokens: i64,
    output_tokens: i64,
}

async fn ask_once(db: &Database, model: &str, text: &str) -> Result<TestResult, String> {
    let key = db.get_active_model_api_key_for(PROVIDER_GOOGLE).await?.ok_or_else(|| NO_KEY.to_string())?;
    let port = db.network_settings().await?.proxy_port;
    let client = build_client(port)?;
    let body = json!({ "contents": [{ "role": "user", "parts": [{ "text": text }] }] });

    let started_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let t0 = Instant::now();
    let outcome: Result<(String, Usage), String> = async {
        let res = client
            .post(endpoint(model, "generateContent"))
            .header("x-goog-api-key", key.api_key.trim())
            .json(&body)
            .send()
            .await
            .map_err(|e| explain_send_error(&e, port))?;
        let status = res.status();
        let raw = res.text().await.map_err(|e| format!("读 Gemini 回复失败：{e}"))?;
        if !status.is_success() {
            return Err(error_text(status.as_u16(), &raw));
        }
        let json: Value = serde_json::from_str(&raw)
            .map_err(|_| format!("Gemini 返回的不是 JSON：{}", truncate(&raw, ERROR_BODY_CHARS)))?;
        let reply: String = json["candidates"][0]["content"]["parts"]
            .as_array()
            .map(|parts| {
                parts
                    .iter()
                    .filter(|p| p["thought"] != true)
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default();
        let mut usage = Usage::default();
        usage.read(&json["usageMetadata"]);
        Ok((reply, usage))
    }
    .await;
    let latency_ms = t0.elapsed().as_millis() as u64;

    let usage_result = outcome.as_ref().map(|(_, u)| *u).map_err(Clone::clone);
    if let Err(e) = db.log_model_call(audit(&key.id, "gemini_test", model, started_at, latency_ms as i64, &usage_result)).await {
        log::warn!("[Gemini] 记模型审计失败: {e}");
    }
    outcome.map(|(reply, usage)| TestResult {
        model: model.to_string(),
        reply,
        latency_ms,
        input_tokens: usage.prompt,
        output_tokens: usage.output,
    })
}

// ── 联网搜索：Gemini 自带的 Google 搜索（grounding），一问一答，给 Fairy 的 WebSearch 工具用 ──

/// 搜索默认用的模型：别名，总指向当前的 flash
const SEARCH_MODEL: &str = "gemini-flash-latest";
const SEARCH_QUERY_MAX_CHARS: usize = 500;
const SEARCH_SOURCES_MAX: usize = 8;

#[derive(Debug, Clone, Serialize)]
struct SearchSource {
    title: String,
    uri: String,
}

#[derive(Debug, Clone, Serialize)]
struct SearchResult {
    model: String,
    answer: String,
    /// 模型实际搜了哪些词
    queries: Vec<String>,
    sources: Vec<SearchSource>,
}

fn search_prompt(query: &str) -> String {
    format!(
        "{query}\n\n请用 Google 搜索查证后用中文回答：只写查到的事实，给出具体的名字、译名和原文写法；查不到或说法不一的照实说，不要编。"
    )
}

fn read_grounding(meta: &Value) -> (Vec<String>, Vec<SearchSource>) {
    let queries = meta["webSearchQueries"]
        .as_array()
        .map(|a| a.iter().filter_map(|q| q.as_str().map(str::to_string)).collect())
        .unwrap_or_default();
    let sources = meta["groundingChunks"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|c| {
                    let web = &c["web"];
                    let uri = web["uri"].as_str()?.to_string();
                    let title = web["title"].as_str().unwrap_or("").to_string();
                    Some(SearchSource { title, uri })
                })
                .take(SEARCH_SOURCES_MAX)
                .collect()
        })
        .unwrap_or_default();
    (queries, sources)
}

async fn search_once(db: &Database, model: &str, query: &str) -> Result<SearchResult, String> {
    let key = db.get_active_model_api_key_for(PROVIDER_GOOGLE).await?.ok_or_else(|| NO_KEY.to_string())?;
    let port = db.network_settings().await?.proxy_port;
    let client = build_client(port)?;
    let body = json!({
        "contents": [{ "role": "user", "parts": [{ "text": search_prompt(query) }] }],
        "tools": [{ "google_search": {} }],
    });

    let started_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let t0 = Instant::now();
    let outcome: Result<(SearchResult, Usage), String> = async {
        let res = client
            .post(endpoint(model, "generateContent"))
            .header("x-goog-api-key", key.api_key.trim())
            .json(&body)
            .send()
            .await
            .map_err(|e| explain_send_error(&e, port))?;
        let status = res.status();
        let raw = res.text().await.map_err(|e| format!("读 Gemini 回复失败：{e}"))?;
        if !status.is_success() {
            return Err(error_text(status.as_u16(), &raw));
        }
        let json: Value = serde_json::from_str(&raw)
            .map_err(|_| format!("Gemini 返回的不是 JSON：{}", truncate(&raw, ERROR_BODY_CHARS)))?;
        let candidate = &json["candidates"][0];
        let answer: String = candidate["content"]["parts"]
            .as_array()
            .map(|parts| {
                parts
                    .iter()
                    .filter(|p| p["thought"] != true)
                    .filter_map(|p| p["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("")
            })
            .unwrap_or_default();
        let (queries, sources) = read_grounding(&candidate["groundingMetadata"]);
        let mut usage = Usage::default();
        usage.read(&json["usageMetadata"]);
        Ok((SearchResult { model: model.to_string(), answer, queries, sources }, usage))
    }
    .await;

    let duration_ms = t0.elapsed().as_millis() as i64;
    let usage_result = outcome.as_ref().map(|(_, u)| *u).map_err(Clone::clone);
    if let Err(e) = db.log_model_call(audit(&key.id, "web_search", model, started_at, duration_ms, &usage_result)).await {
        log::warn!("[Gemini] 记模型审计失败: {e}");
    }
    outcome.map(|(r, _)| r)
}

#[derive(Deserialize)]
struct SearchBody {
    query: String,
    /// 缺省用 SEARCH_MODEL
    model: Option<String>,
}

async fn web_search(State(state): State<ApiState>, Json(body): Json<SearchBody>) -> Json<ApiResponse<SearchResult>> {
    let query = body.query.trim();
    if query.is_empty() {
        return Json(ApiResponse::error("要搜什么（query）是空的"));
    }
    if query.chars().count() > SEARCH_QUERY_MAX_CHARS {
        return Json(ApiResponse::error(&format!("搜索的话太长了（最多 {SEARCH_QUERY_MAX_CHARS} 字）")));
    }
    let model = body
        .model
        .map(|m| m.trim().to_string())
        .filter(|m| m.starts_with("gemini-"))
        .unwrap_or_else(|| SEARCH_MODEL.to_string());
    Json(match search_once(&state.db, &model, query).await {
        Ok(r) => ApiResponse::ok(r),
        Err(e) => ApiResponse::error(&e),
    })
}

pub fn routes() -> Router<ApiState> {
    Router::new()
        .route("/api/gemini/test", post(test_connection))
        .route("/api/gemini/search", post(web_search))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grounding_reads_queries_and_sources() {
        let meta = json!({
            "webSearchQueries": ["火焰纹章 万缕千丝 角色"],
            "groundingChunks": [
                { "web": { "uri": "https://example.com/a", "title": "example.com" } },
                { "maps": { "uri": "https://maps.example.com" } },
                { "web": { "uri": "https://example.org/b" } },
            ],
        });
        let (queries, sources) = read_grounding(&meta);
        assert_eq!(queries, vec!["火焰纹章 万缕千丝 角色".to_string()]);
        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].title, "example.com");
        assert_eq!(sources[1].title, "");
    }

    #[test]
    fn grounding_tolerates_missing_metadata() {
        let (queries, sources) = read_grounding(&Value::Null);
        assert!(queries.is_empty());
        assert!(sources.is_empty());
    }
}

#[derive(Deserialize)]
struct TestBody {
    /// 缺省用最便宜的那个
    model: Option<String>,
}

async fn test_connection(State(state): State<ApiState>, Json(body): Json<TestBody>) -> Json<ApiResponse<TestResult>> {
    let model = body.model.unwrap_or_else(|| TEST_MODEL.to_string());
    Json(match ask_once(&state.db, &model, "只回一个字：好").await {
        Ok(r) => ApiResponse::ok(r),
        Err(e) => ApiResponse::error(&e),
    })
}
