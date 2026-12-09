// ══════════════════════════════════════════════
// 手机端笔记的配色：锚点句三类、提示框色调、BlockNote 的文字 / 底色名
//   含义和桌面端 note-visuals.ts 一致；桌面端是深色界面，这里换成浅底上读得清的同色系
// ══════════════════════════════════════════════

export const SENTENCE_CATEGORIES = ['', 'motive', 'view', 'practice'] as const
export type SentenceCategory = (typeof SENTENCE_CATEGORIES)[number]

export const SENTENCE_CATEGORY_LABEL: Record<SentenceCategory, string> = {
  '': '未分类',
  motive: '动机',
  view: '观点',
  practice: '实践',
}

export const SENTENCE_CATEGORY_COLOR: Record<SentenceCategory, string> = {
  '': '#8A8F98',
  motive: '#E8743B',
  view: '#3E8ED0',
  practice: '#3FA66A',
}

export function asSentenceCategory(v: unknown): SentenceCategory {
  return (SENTENCE_CATEGORIES as readonly unknown[]).includes(v) ? (v as SentenceCategory) : ''
}

export const CALLOUT_TONE_COLOR: Record<string, string> = {
  amber: '#E8913B', steel: '#7E8A90', green: '#3FA66A', blue: '#3E8ED0', red: '#D9534F',
}

/** BlockNote 的文字颜色名 → 浅底上的颜色 */
export const TEXT_COLOR: Record<string, string> = {
  gray: '#8A8F98', brown: '#8B6B4A', red: '#D9534F', orange: '#E8743B', yellow: '#C9A227',
  green: '#3FA66A', blue: '#3E8ED0', purple: '#8A63C9', pink: '#D26591',
}

/** BlockNote 的底色名 → 浅底上的淡底色 */
export const BACKGROUND_COLOR: Record<string, string> = {
  gray: '#EEEEEC', brown: '#F1E8DF', red: '#FBE4E3', orange: '#FCEADD', yellow: '#FBF3D6',
  green: '#E2F3E8', blue: '#E1EEF9', purple: '#EEE6F8', pink: '#FAE4EE',
}

/** 锚点词：写了锚点句的是实心紫，没写的是淡底紫字 */
export const ANCHOR_SOLID = '#6B5CE7'
export const ANCHOR_HOLLOW_BG = 'rgba(107, 92, 231, 0.12)'
/** 批注的话、批注图标 */
export const THOUGHT_INK = '#8A6FD6'
export const THOUGHT_BG = 'rgba(160, 130, 235, 0.16)'
/** 批注照亮的原文，四层 */
export const THOUGHT_HL = [
  { backgroundColor: 'rgba(160, 130, 235, 0.18)' },
  { textDecorationLine: 'underline' as const, textDecorationColor: '#E8743B' },
  { textDecorationLine: 'underline' as const, textDecorationColor: '#3AA79A' },
  { backgroundColor: 'rgba(120, 200, 190, 0.2)' },
]
/** 原地设成锚点句的那一片 */
export const SENTENCE_HL_BG = 'rgba(232, 116, 59, 0.12)'
