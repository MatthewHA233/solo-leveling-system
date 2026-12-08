// ══════════════════════════════════════════════
// 聊天录音文件（语音气泡的 .wav）
//
// 消息行的 audioPath 是相对路径 "<会话 id>/<文件名>.wav"，跟着聊天同步到别的设备；
// 文件本身每轮同步后由后端另外拉（规则见 src-tauri/src/chat_audio.rs，手机端在 SyncClient.kt pullChatAudio）。
// 所以别的设备录的语音，文件可能还没到这台电脑：没到之前不给播放地址，气泡只显示文字。
// ══════════════════════════════════════════════

import { invoke } from '@tauri-apps/api/core'

/** 后端拉到了新的录音文件（sync:chat-audio 事件、或一轮同步的结果里 chat_audio > 0） */
export const CHAT_AUDIO_UPDATED = 'chat-audio-updated'

/**
 * 这些消息挂着的录音里，哪些文件在这台电脑上。
 * 问不到（后端是旧版本）返回 null：按以前的做法，当作都在。
 */
export async function chatAudioHere(
  msgs: readonly { readonly audioPath?: string | null }[],
): Promise<ReadonlySet<string> | null> {
  const paths = [...new Set(msgs.flatMap((m) => (m.audioPath ? [m.audioPath] : [])))]
  if (paths.length === 0) return new Set()
  try {
    return new Set(await invoke<string[]>('existing_chat_audio', { paths }))
  } catch {
    return null
  }
}
