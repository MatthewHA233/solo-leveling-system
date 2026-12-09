// ══════════════════════════════════════════════
// B 站转录读取：桌面端在 src/lib/bili-transcript.ts，手机端的实现在 lib/agent/tools/bili-transcript.ts
// （Fairy 工具先用上的，读取经局域网问已配对的桌面端）。这里原样转出去，
// 让和桌面端逐字一致的 components/notes/context-blocks.ts 能按同一个路径导入。
// ══════════════════════════════════════════════

export {
  fetchBiliTranscriptPlain,
  fetchBiliTranscriptSentences,
  jsonlToPlain,
  jsonlToSentences,
  type TranscriptSentence,
} from './agent/tools/bili-transcript'
