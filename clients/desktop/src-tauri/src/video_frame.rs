//! 视频截图：转录回放小窗上的「截图」键（TranscriptPlayerWindow.tsx → components/notes/video-shot.ts）。
//!   用打包的 ffmpeg 截原视频某一秒的那一帧，长边压到 1920，JPEG。截原文件而不是网页里的 <video>：
//!   画面是原画质，也不受跨域画布的限制（播放走的是 39733 的流）。返回 base64，前端再存成笔记附件。

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::AppHandle;
use tokio::process::Command;

use crate::ffmpeg::{ffmpeg_bin_name, find_ffmpeg_dir_pub};

const CAPTURE_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_EDGE: u32 = 1920;

#[tauri::command]
pub async fn capture_video_frame(file_path: String, sec: f64, app: AppHandle) -> Result<String, String> {
    let input = PathBuf::from(&file_path);
    if !input.is_file() {
        return Err(format!("视频文件不在了：{}", input.display()));
    }
    let at = if sec.is_finite() { sec.max(0.0) } else { 0.0 };
    let ffmpeg = find_ffmpeg_dir_pub(&app)?.join(ffmpeg_bin_name());
    // JPEG 要全范围的 YUV：视频多是有限范围的，有的源不转一下 mjpeg 编码器打不开
    let filter = format!("scale='min({MAX_EDGE},iw)':-2:out_range=full,format=yuvj420p");

    let mut cmd = Command::new(&ffmpeg);
    // -ss 放在 -i 前面：先跳到附近的关键帧再解到准确的那一帧，长视频也快
    cmd.args(["-hide_banner", "-nostats", "-loglevel", "error"])
        .args(["-ss", &format!("{at:.3}")])
        .arg("-i")
        .arg(&input)
        .args(["-frames:v", "1", "-vf", &filter, "-q:v", "2", "-f", "image2", "-vcodec", "mjpeg", "pipe:1"])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW

    let output = tokio::time::timeout(CAPTURE_TIMEOUT, cmd.output())
        .await
        .map_err(|_| "截图超时".to_string())?
        .map_err(|e| format!("ffmpeg 启动失败：{e}"))?;
    if !output.status.success() || output.stdout.is_empty() {
        return Err(explain_failure(&String::from_utf8_lossy(&output.stderr)));
    }
    Ok(STANDARD.encode(&output.stdout))
}

/// ffmpeg 的报错很长：截不到帧（超过视频长度）说人话，别的只留最后一行
fn explain_failure(stderr: &str) -> String {
    let err = stderr.trim();
    if err.is_empty() || err.contains("Nothing was written") || err.contains("received no packets") {
        return "这一秒截不到画面（可能超过了视频长度）".to_string();
    }
    let last = err.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or(err);
    format!("ffmpeg 截图失败：{last}")
}

#[cfg(test)]
mod tests {
    use super::explain_failure;

    #[test]
    fn no_frame_reads_as_past_the_end() {
        let raw = "[mjpeg @ 0x1] Error while opening encoder
[out#0/image2 @ 0x2] Nothing was written into output file, because at least one of its streams received no packets.";
        assert_eq!(explain_failure(raw), "这一秒截不到画面（可能超过了视频长度）");
        assert_eq!(explain_failure(""), "这一秒截不到画面（可能超过了视频长度）");
        assert_eq!(explain_failure("line one
Invalid data found when processing input
"), "ffmpeg 截图失败：Invalid data found when processing input");
    }
}
