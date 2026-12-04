// 「考我一下」：你给一个锚点词写了一句，让模型出一道这句话可能解释不了的题。
//   模型在这里只给阻力：不评价、不替你改、不讲解、不给答案。答不答、改不改句子都由你。
//   用哪个模型在模型中心里绑（功能名 anchor_challenge）。

import { askModelOnce } from './notes-llm'

const FEATURE = 'anchor_challenge'
const FALLBACK_MODEL = 'qwen3.6-plus'
const PASSAGE_MAX_CHARS = 1200
const QUESTION_MAX_CHARS = 240

const SYSTEM_PROMPT = `有一个人读到一段原文，用自己的话给其中一个词写了一句话，说明这个词在这里是什么意思。你的任务是出一道题来检验这句话，不是评价它。

怎么出：
- 举一个具体的情形、反例或者边界情况，是他这句话解释不了、或者照这句话会判断错的，然后问他怎么看。
- 如果这句话已经很周全，就换一个他没见过的陌生场景，问照他这句话该怎么判断。
- 题目必须具体到一个场景，不要问「你怎么理解」「能否举例」这类空问题。

不要做的：
- 不评价他写得好不好，不夸也不贬。
- 不替他改写，不讲解这个词，不给答案，不给提示。
- 不要超过 80 个字，只出一道。

只输出题目本身，不要任何前后缀。`

export interface ChallengeInput {
  /** 原文里被标出来的那个词 */
  readonly word: string
  /** 他写的那一句 */
  readonly sentence: string
  /** 这个词所在的那一段原文 */
  readonly passage: string
  /** 这个锚点底下别的句子（同一个词在别处的意思），没有就空 */
  readonly others: readonly string[]
}

export async function askChallenge(input: ChallengeInput): Promise<string> {
  const user = [
    `词：${input.word}`,
    `他写的那句：${input.sentence}`,
    `原文那一段：${input.passage.slice(0, PASSAGE_MAX_CHARS)}`,
    ...(input.others.length > 0 ? [`同一个词，他在别处写过的句子：\n${input.others.map((s) => `- ${s}`).join('\n')}`] : []),
  ].join('\n\n')
  const raw = await askModelOnce(FEATURE, FALLBACK_MODEL, SYSTEM_PROMPT, user)
  const question = raw.replace(/^["「『]+|["」』]+$/g, '')
  if (!question) throw new Error('模型没有出题')
  return question.slice(0, QUESTION_MAX_CHARS)
}
