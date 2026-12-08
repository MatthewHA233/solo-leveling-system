// ══════════════════════════════════════════════
// Gemini 流式聊天（streamGenerateContent）：Fairy 聊天 / 智能体用。和 Claude 一样在 Rust 里发（走网络代理端口）
//   前端组好 Gemini 格式的 body（systemInstruction / contents / tools，见 lib/llm/gemini-stream.ts），
//   这里转发、解析 SSE，并把事件统一成前端 ApiStreamChunk 的形状，推到 gemini-stream-{streamId}
//   chunk：textDelta / reasoningDelta / toolCallDelta / done / error（与 lib/llm/api.ts 一致）
//   done 之前先推一个 usageLogged（带调用日志的 id）：前端取回这条记录，气泡上才有费用
//
//   每个 SSE 事件是一份 GenerateContentResponse：candidates[0].content.parts 里是这一小段的内容。
//   - 文字 part：thought = true 的是思考摘要（reasoningDelta），其余是回复（textDelta）
//   - functionCall part：参数一次给全。Gemini 3 / 4 会在 part 上带 thoughtSignature，下一次请求必须原样带回去，
//     否则 400；这里跟着 toolCallDelta 的 signature 交给前端，存在那条工具调用上
//   用量：promptTokenCount 含命中隐式缓存的部分，命中的记进 metadata 的 cacheReadTokens
// ══════════════════════════════════════════════

use std::sync::Arc;
use std::time::Instant;

use serde_json::{json, Value};
use tauri::{AppHandle, Emitter};

use crate::anthropic::build_client;
use crate::db::{Database, PROVIDER_GOOGLE};
use crate::gemini::{audit, endpoint, error_text, explain_send_error, Usage, NO_KEY};

pub fn event_name(stream_id: &str) -> String {
    format!("gemini-stream-{stream_id}")
}

/// 启动一条流：立刻返回，事件从后台推送。model 在 URL 里，不在 body 里
pub async fn start_stream(
    app: AppHandle,
    db: Arc<Database>,
    stream_id: String,
    feature: String,
    model: String,
    body: Value,
) -> Result<(), String> {
    let key = db.get_active_model_api_key_for(PROVIDER_GOOGLE).await?.ok_or_else(|| NO_KEY.to_string())?;
    let port = db.network_settings().await?.proxy_port;
    let client = build_client(port)?;

    tauri::async_runtime::spawn(async move {
        let started_at = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        let t0 = Instant::now();
        let result = run(&app, &client, port, &key.api_key, &stream_id, &model, &body).await;
        let duration_ms = t0.elapsed().as_millis() as i64;
        let event = event_name(&stream_id);
        let usage_result = result.as_ref().map(|d| d.usage).map_err(Clone::clone);
        match db.log_model_call(audit(&key.id, &feature, &model, started_at, duration_ms, &usage_result)).await {
            Ok(id) => emit(&app, &event, json!({ "type": "usageLogged", "id": id })),
            Err(e) => log::warn!("[Gemini] 记流式审计失败: {e}"),
        }
        // 记完账再收尾：前端收到 done 时这条记录已经能查到
        match result {
            Ok(done) => emit(&app, &event, json!({
                "type": "done", "stopReason": done.stop_reason,
                // 和 Claude 通道同一个口径：inputTokens 不含读缓存的部分
                "inputTokens": done.usage.prompt - done.usage.cached, "outputTokens": done.usage.output,
                "cacheReadTokens": done.usage.cached, "cacheCreationTokens": 0,
            })),
            Err(message) => emit(&app, &event, json!({ "type": "error", "status": 0, "message": message })),
        }
    });
    Ok(())
}

struct Done {
    usage: Usage,
    /// 已经换成前端的说法（stop / tool_calls / length）
    stop_reason: &'static str,
}

/// 收尾时怎么算：有工具调用就是 tool_calls（Gemini 没有专门的结束原因，看 parts 里有没有 functionCall）；
/// 被截断是 length；正常结束是 stop；其余（安全拦截、工具调用格式坏了、缺思考签名……）按出错报
fn finish(finish_reason: &str, tool_calls: i64, got_text: bool) -> Result<&'static str, String> {
    if tool_calls > 0 {
        return Ok("tool_calls");
    }
    match finish_reason {
        "MAX_TOKENS" => Ok("length"),
        "" | "STOP" | "FINISH_REASON_UNSPECIFIED" => Ok("stop"),
        // 已经出了字又被中途拦下：把出来的留着，按正常结束
        _ if got_text => Ok("stop"),
        other => Err(format!("Gemini 没有给出回复（{other}）")),
    }
}

async fn run(
    app: &AppHandle,
    client: &reqwest::Client,
    port: u16,
    api_key: &str,
    stream_id: &str,
    model: &str,
    body: &Value,
) -> Result<Done, String> {
    let event = event_name(stream_id);
    let mut res = client
        .post(endpoint(model, "streamGenerateContent?alt=sse"))
        .header("x-goog-api-key", api_key.trim())
        .json(body)
        .send()
        .await
        .map_err(|e| explain_send_error(&e, port))?;
    let status = res.status();
    if !status.is_success() {
        let text = res.text().await.unwrap_or_default();
        return Err(error_text(status.as_u16(), &text));
    }

    let mut buf: Vec<u8> = Vec::new();   // 按字节攒，事件以空行结束（ASCII 边界，不会切断汉字）
    let mut usage = Usage::default();
    let mut finish_reason = String::new();
    let mut tool_calls: i64 = 0;
    let mut got_text = false;
    // 没带 id 的工具调用给一个本地的（前端发回结果时不带 id，见 gemini-stream.ts LOCAL_CALL_ID）
    let local_id = |n: i64| format!("local_{}_{n}", &stream_id[..stream_id.len().min(8)]);

    while let Some(chunk) = res.chunk().await.map_err(|e| format!("读 Gemini 流失败：{e}"))? {
        buf.extend_from_slice(&chunk);
        while let Some((pos, sep)) = find_event_end(&buf) {
            let raw: Vec<u8> = buf.drain(..pos + sep).collect();
            let text = String::from_utf8_lossy(&raw);
            let Some(data) = data_line(&text) else { continue };
            let Ok(ev) = serde_json::from_str::<Value>(&data) else { continue };

            if let Some(message) = ev["error"]["message"].as_str() {
                return Err(format!("Gemini 流错误：{message}"));
            }
            if let Some(reason) = ev["promptFeedback"]["blockReason"].as_str() {
                return Err(format!("Gemini 没有回复：这次的内容被拦下了（{reason}）"));
            }
            usage.read(&ev["usageMetadata"]);

            let candidate = &ev["candidates"][0];
            if let Some(reason) = candidate["finishReason"].as_str() {
                finish_reason = reason.to_string();
            }
            let Some(parts) = candidate["content"]["parts"].as_array() else { continue };
            for part in parts {
                if let Some(call) = part.get("functionCall").filter(|c| c.is_object()) {
                    let index = tool_calls;
                    tool_calls += 1;
                    let id = call["id"].as_str().filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| local_id(index));
                    let args = if call["args"].is_object() { call["args"].to_string() } else { "{}".to_string() };
                    emit(app, &event, json!({
                        "type": "toolCallDelta", "index": index,
                        "id": id, "name": call["name"], "argsDelta": args,
                        "signature": part["thoughtSignature"],
                    }));
                } else if let Some(t) = part["text"].as_str().filter(|t| !t.is_empty()) {
                    if part["thought"] == true {
                        emit(app, &event, json!({ "type": "reasoningDelta", "delta": t }));
                    } else {
                        got_text = true;
                        emit(app, &event, json!({ "type": "textDelta", "delta": t }));
                    }
                }
            }
        }
    }
    Ok(Done { usage, stop_reason: finish(&finish_reason, tool_calls, got_text)? })
}

fn emit(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit(event, payload);
}

/// 缓冲里第一个完整事件（以空行结束）的位置：返回（分隔符的起始下标，分隔符长度）。两种换行都认
fn find_event_end(buf: &[u8]) -> Option<(usize, usize)> {
    let lf = buf.windows(2).position(|w| w == b"\n\n").map(|p| (p, 2));
    let crlf = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| (p, 4));
    match (lf, crlf) {
        (Some(a), Some(b)) => Some(if a.0 <= b.0 { a } else { b }),
        (a, b) => a.or(b),
    }
}

/// 一个事件里 data: 那一行（可能有多行 data 时拼起来）
fn data_line(event: &str) -> Option<String> {
    let parts: Vec<&str> = event
        .lines()
        .filter_map(|l| l.strip_prefix("data:"))
        .map(|s| s.trim_start())
        .collect();
    (!parts.is_empty()).then(|| parts.join("\n"))
}
