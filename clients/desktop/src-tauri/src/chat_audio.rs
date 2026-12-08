// ══════════════════════════════════════════════
// 聊天录音文件（语音气泡的 .wav）在设备之间同步
//
// 规则两端各有一份，改要同时改（手机端 SyncProtocol.kt isChatAudioPath / isWavHeader、
// SyncClient.kt pullChatAudio、SyncHttpServer.kt handleChatAudio）：
//   · 文件在 <数据目录>/audio/<会话 id>/<文件名>.wav，消息行的 audio_path 存的就是
//     "<会话 id>/<文件名>.wav" 这个相对路径，两端一样，跟着聊天增量同步
//   · 文件本身不进同步协议：每轮同步后、收到聊天直推后，发起方经
//     GET /api/sync/chat-audio?path=<相对路径>（要令牌）拉本机缺的（sync_engine.rs pull_chat_audio）
//   · 相对路径会拼进本机路径，只收两端自己会生成的形状（is_chat_audio_path）
//   · 还没拉到时界面不给播放地址，只显示文字（src/lib/agent/chat-audio.ts）
// ══════════════════════════════════════════════

use std::path::PathBuf;

/// 单个录音文件的上限。朗读的回复几分钟就有几十 MB
pub const CHAT_AUDIO_MAX_BYTES: usize = 64 * 1024 * 1024;

const SEGMENT_MAX_LEN: usize = 96;

/// 只收 "<会话 id>/<文件名>.wav"：
///   · 正好两段，用 `/` 分开（没有反斜杠、盘符、`..`、空段）
///   · 会话 id：字母、数字、`-`、`_`
///   · 文件名：数字开头（是时间戳，顺带挡掉 Windows 的保留设备名），字母、数字、`-`、`_`、`+`，以 `.wav` 结尾
pub fn is_chat_audio_path(path: &str) -> bool {
    let mut parts = path.split('/');
    let (Some(session), Some(file), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    let Some(stem) = file.strip_suffix(".wav") else { return false };
    let session_ok = !session.is_empty()
        && session.len() <= SEGMENT_MAX_LEN
        && session.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'));
    let stem_ok = stem.len() <= SEGMENT_MAX_LEN
        && stem.bytes().next().is_some_and(|b| b.is_ascii_digit())
        && stem.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'+'));
    session_ok && stem_ok
}

/// 对端回的是不是一个 WAV（旧版手机端没有这个接口时回的是 200 + JSON）
pub fn is_wav_header(bytes: &[u8]) -> bool {
    bytes.len() >= 12 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WAVE"
}

/// 相对路径在本机的位置；形状不对返回 None
pub fn local_file(path: &str) -> Option<PathBuf> {
    if !is_chat_audio_path(path) {
        return None;
    }
    let (session, file) = path.split_once('/')?;
    Some(crate::audio_root().join(session).join(file))
}

/// 把拉到的录音写到 root 下的同一个相对路径。先写临时文件再改名：中途断了不会留下半个文件
pub fn save_pulled(root: &std::path::Path, path: &str, bytes: &[u8]) -> Result<(), String> {
    if !is_chat_audio_path(path) {
        return Err("录音路径不对".to_string());
    }
    let (session, file) = path.split_once('/').ok_or("录音路径不对")?;
    let dir = root.join(session);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let part = dir.join(format!("{}.part", file));
    std::fs::write(&part, bytes).map_err(|e| e.to_string())?;
    std::fs::rename(&part, dir.join(file)).map_err(|e| {
        let _ = std::fs::remove_file(&part);
        e.to_string()
    })
}

/// 界面问：这些相对路径里哪些文件在本机（别的设备录的语音，文件可能还没拉到）
#[tauri::command]
pub async fn existing_chat_audio(paths: Vec<String>) -> Vec<String> {
    paths
        .into_iter()
        .filter(|p| local_file(p).is_some_and(|f| f.is_file()))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_paths_both_ends_generate() {
        // 会话 id 是 UUID，文件名是把 ISO 时间里的 : 和 . 换成 - 之后加 .wav
        assert!(is_chat_audio_path("3f2b8c1e-0d4a-4b6f-9a7e-5c1d2e3f4a5b/2030-01-02T03-04-05-678Z.wav"));
        assert!(is_chat_audio_path("session_1/2030-01-02T03-04-05+08-00.wav"));
    }

    #[test]
    fn rejects_paths_that_could_leave_the_audio_dir() {
        for bad in [
            "",
            "2030-01-02T03-04-05-678Z.wav",
            "a/b/2030.wav",
            "../2030.wav",
            "a/../2030.wav",
            "a/..wav",
            "a\\2030.wav",
            "a/2030.wav\\..\\x.wav",
            "C:/2030.wav",
            "/2030.wav",
            "a/",
            "a/.wav",
            "a/2030.WAV",
            "a/2030.wav.exe",
            "a/2030.mp3",
            "a/con.wav",
            "a/NUL.wav",
            "a b/2030.wav",
            "a/20 30.wav",
            "a/2030%2F.wav",
            "会话/2030.wav",
        ] {
            assert!(!is_chat_audio_path(bad), "应该拒收: {bad:?}");
        }
        let long = "a".repeat(SEGMENT_MAX_LEN + 1);
        assert!(!is_chat_audio_path(&format!("{long}/2030.wav")));
        assert!(!is_chat_audio_path(&format!("a/2{long}.wav")));
    }

    #[test]
    fn wav_header_check() {
        let mut wav = b"RIFF\x24\x00\x00\x00WAVEfmt ".to_vec();
        wav.extend_from_slice(&[0u8; 16]);
        assert!(is_wav_header(&wav));
        assert!(!is_wav_header(b"RIFF"));
        assert!(!is_wav_header(br#"{"success":false,"error":"not found: /api/sync/chat-audio"}"#));
    }

    #[test]
    fn save_pulled_writes_same_relative_path() {
        let root = std::env::temp_dir().join(format!("solevup-chat-audio-test-{}", uuid::Uuid::new_v4()));
        let path = "session-a/2030-01-02T03-04-05-678Z.wav";
        save_pulled(&root, path, b"RIFF\x04\x00\x00\x00WAVE").unwrap();
        let saved = root.join("session-a").join("2030-01-02T03-04-05-678Z.wav");
        assert_eq!(std::fs::read(&saved).unwrap(), b"RIFF\x04\x00\x00\x00WAVE");
        // 临时文件不留下
        assert_eq!(std::fs::read_dir(root.join("session-a")).unwrap().count(), 1);
        assert!(save_pulled(&root, "../escape.wav", b"x").is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().expect("起不了运行时").block_on(f)
    }

    fn reply(id: &str, audio_path: Option<&str>) -> crate::db::AppendChatMessagesRequest {
        crate::db::AppendChatMessagesRequest {
            messages: vec![crate::db::CreateChatMessageRequest {
                id: Some(id.to_string()),
                role: "assistant".to_string(),
                content: Some("今天先把周报写完".to_string()),
                tool_calls: None,
                tool_call_id: None,
                name: None,
                timestamp: "2030-01-02T03:04:05.678Z".to_string(),
                audio_path: audio_path.map(str::to_string),
                duration_ms: audio_path.map(|_| 4200),
                usage_json: None,
                reasoning: None,
            }],
        }
    }

    /// 朗读的录音落盘比回复晚：回复先同步出去，之后补上的录音路径也要到对端，对端才知道来拉文件
    #[test]
    fn audio_path_added_later_reaches_the_peer() {
        let dir = std::env::temp_dir().join(format!("solevup-chat-audio-db-test-{}", uuid::Uuid::new_v4()));
        // 库要在异步运行时外面打开
        let a = crate::db::Database::new(dir.join("a")).expect("临时库打不开");
        let b = crate::db::Database::new(dir.join("b")).expect("临时库打不开");
        let path = "session-a/2030-01-02T03-04-06-000Z.wav";
        block_on(async {
            let session = a.create_chat_session().await.unwrap();
            let b_id = b.sync_device_id().await.unwrap();
            a.append_chat_messages(&session.id, reply("reply-1", None)).await.unwrap();
            let first = a.chat_sync_page(0, Some(&b_id), 1_000_000).await.unwrap();
            assert_eq!(first.messages.len(), 1);
            assert_eq!(b.chat_sync_import(first.clone()).await.unwrap().chat_messages, 1);
            assert!(b.chat_audio_paths().await.unwrap().is_empty());

            // 录音落盘：同一个 id 再写一次，只多了路径和时长
            a.append_chat_messages(&session.id, reply("reply-1", Some(path))).await.unwrap();
            let second = a.chat_sync_page(first.seq, Some(&b_id), 1_000_000).await.unwrap();
            assert_eq!(second.messages.len(), 1, "补上录音路径要登记同步日志");
            assert_eq!(second.messages[0].audio_path.as_deref(), Some(path));

            let merged = b.chat_sync_import(second.clone()).await.unwrap();
            assert_eq!(merged.chat_messages, 1, "内容没变长也要把录音路径补上");
            assert_eq!(b.chat_audio_paths().await.unwrap(), vec![path.to_string()]);

            // 再来一次不算改动；也不会被发回给来源
            assert_eq!(b.chat_sync_import(second).await.unwrap().chat_messages, 0);
            let a_id = a.sync_device_id().await.unwrap();
            assert!(b.chat_sync_page(0, Some(&a_id), 1_000_000).await.unwrap().messages.is_empty());

            // 只补用量、不带录音的重写不登记日志
            let seq = a.chat_sync_page(0, Some(&b_id), 1_000_000).await.unwrap().seq;
            a.append_chat_messages(&session.id, reply("reply-1", Some(path))).await.unwrap();
            assert!(a.chat_sync_page(seq, Some(&b_id), 1_000_000).await.unwrap().messages.is_empty());
        });
        drop(a);
        drop(b);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
