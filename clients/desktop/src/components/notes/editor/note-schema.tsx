// ══════════════════════════════════════════════
// 笔记编辑器的块定义：BlockNote 自带的全部块 + 三个 Notion 式的自定义件（界面在 note-blocks.tsx）
//   · callout     提示框：图标 + 色调 + 一段行内文字
//   · pageLink    子页面链接块：显示目标页的图标和标题，点了跳过去
//   · pageMention 行内 @页面
//   锚点和批注（后端 src-tauri/src/notes_index.rs 按这些名字从正文里抽数据，改名要两边一起改）：
//   · anchorSentence 锚点句块（锚点页里的一条句子，category = 动机 / 观点 / 实践）
//   · anchorRef      行内 #锚点（sentenceId 非空 = 点到了其中某一句）
//   · intent         行内的锚点意图图标（一条批注的把手，props.id = 批注 id）
//   · thought / thoughtHl… 文字样式：批注的话 / 它照亮的原文，交叠的批注分在不同的层（见 thought-marks.ts）
//   · anchorHl       文字样式：原文里被标成锚点的词（值 = 锚点 id，可以再跟一个空格和这里对应的锚点句的块 id）
//   · sentenceHl     文字样式：原文里被原地设成锚点句的那一片（值 = 锚点页里那句的块 id）
//   · transcriptLine 语境页里的一句转录（start = 这句从第几秒开始）
//   代码块换成带语法高亮的版本，默认语言 = 纯文本。
// ══════════════════════════════════════════════

import { BlockNoteSchema, createCodeBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs, defaultStyleSpecs } from '@blocknote/core'
import { codeBlockOptions } from '@blocknote/code-block'
import { createReactBlockSpec, createReactInlineContentSpec } from '@blocknote/react'
import { asSentenceCategory, CALLOUT_TONES, SENTENCE_CATEGORIES } from '../note-visuals'
import { AnchorRefChip, AnchorSentenceView, TranscriptLineView } from './anchor-blocks'
import { columnBlockSpec, columnListBlockSpec } from './columns'
import { anchorHlStyleSpec } from './anchor-highlight'
import { intentLineStyleSpec } from './anchor-intent'
import { AnchorIntentChip, IntentChip } from './intent-chip'
import { TOPIC_BLOCK, TopicView } from './topic-block'
import { CalloutView, MentionChip, PageLinkView } from './note-blocks'
import { sentenceHlStyleSpec, THOUGHT_HL_STYLES, thoughtHlStyleSpecs, thoughtStyleSpec } from './thought-marks'

// 「``` + 空格」建代码块时语言是空串：BlockNote 在支持列表里找不到就直接抛错，整个转换作废（Notion 用户最常用的就是这个手势）。
// 给纯文本挂一个空串别名，空语言就落到纯文本
const NOTE_CODE_OPTIONS = {
  ...codeBlockOptions,
  defaultLanguage: 'text',
  supportedLanguages: {
    ...codeBlockOptions.supportedLanguages,
    text: {
      ...codeBlockOptions.supportedLanguages.text,
      name: '纯文本',
      aliases: [...(codeBlockOptions.supportedLanguages.text.aliases ?? []), ''],
    },
  },
}

const createCalloutBlock = createReactBlockSpec(
  {
    type: 'callout',
    propSchema: {
      emoji: { default: '💡' },
      tone: { default: 'amber', values: CALLOUT_TONES },
    },
    content: 'inline',
  },
  {
    render: ({ block, editor, contentRef }) => (
      <CalloutView
        emoji={block.props.emoji}
        tone={block.props.tone}
        editable={editor.isEditable}
        contentRef={contentRef}
        onChange={(props) => editor.updateBlock(block, { props })}
      />
    ),
  },
)

const createPageLinkBlock = createReactBlockSpec(
  {
    type: 'pageLink',
    propSchema: { pageId: { default: '' } },
    content: 'none',
  },
  {
    render: ({ block }) => <PageLinkView pageId={block.props.pageId} />,
  },
)

const pageMention = createReactInlineContentSpec(
  {
    type: 'pageMention',
    propSchema: { pageId: { default: '' } },
    content: 'none',
  },
  {
    render: ({ inlineContent }) => <MentionChip pageId={inlineContent.props.pageId} />,
  },
)

const createAnchorSentenceBlock = createReactBlockSpec(
  {
    type: 'anchorSentence',
    // yields：这一句产生了哪几个词（逗号隔开的锚点 id），后端 notes_index.rs anchor_origins 按它反查
    propSchema: { category: { default: '', values: SENTENCE_CATEGORIES }, yields: { default: '' } },
    content: 'inline',
  },
  {
    render: ({ block, editor, contentRef }) => (
      <AnchorSentenceView
        blockId={block.id}
        category={asSentenceCategory(block.props.category)}
        editable={editor.isEditable}
        contentRef={contentRef}
        onCategory={(category) => editor.updateBlock(block, { props: { category } })}
        yields={block.props.yields}
        onYields={(ids) => editor.updateBlock(block, { props: { yields: ids.join(',') } })}
        onAddPicture={() => appendChild(editor, block.id, 'image')}
      />
    ),
  },
)

/** 在某个块底下（它的子块末尾）添一块，光标落进去 */
function appendChild(editor: unknown, blockId: string, type: string): void {
  // 这里拿到的 editor 是带着整份 schema 的类型，而 schema 正在本文件里定义（会绕成一圈），所以只按用到的形状取
  const ed = editor as {
    getBlock: (id: string) => { id: string; children: unknown[] } | undefined
    updateBlock: (id: string, update: { children: unknown[] }) => unknown
    setTextCursorPosition: (id: string, at: 'start' | 'end') => void
    focus: () => void
  }
  const block = ed.getBlock(blockId)
  if (!block) return
  ed.updateBlock(blockId, { children: [...block.children, { type }] })
  const added = ed.getBlock(blockId)?.children.at(-1) as { id: string } | undefined
  if (!added) return
  try { ed.setTextCursorPosition(added.id, 'end') } catch { /* 图片这类块里放不了光标，不要紧 */ }
  ed.focus()
}

// 原样的 Markdown：本地笔记里那些这边不认识的写法（HTML、脚注、数学块、Obsidian 的注释块……）。
// 不解释它，照原文摆着；改它就是改那几行原文。后端 notes_md.rs 读文件时生成它，写回文件时把字原样写出去。
const createRawMdBlock = createReactBlockSpec(
  {
    type: 'rawMd',
    propSchema: {},
    content: 'inline',
  },
  {
    render: ({ contentRef }) => (
      <div className="nt-rawmd" data-tip="这一段是这边不认识的 Markdown 写法，照原文显示">
        <div className="nt-rawmd-body" ref={contentRef} />
      </div>
    ),
  },
)

const createTopicBlock = createReactBlockSpec(
  {
    type: TOPIC_BLOCK,
    propSchema: {},
    content: 'inline',
  },
  {
    render: ({ block, editor, contentRef }) => (
      <TopicView
        editable={editor.isEditable}
        contentRef={contentRef}
        onAddSentence={() => appendChild(editor, block.id, 'anchorSentence')}
        onSplit={() => appendChild(editor, block.id, TOPIC_BLOCK)}
      />
    ),
  },
)

const createTranscriptLineBlock = createReactBlockSpec(
  {
    type: 'transcriptLine',
    // 没有时间戳的行是 -1
    propSchema: { start: { default: -1 } },
    content: 'inline',
  },
  {
    render: ({ block, contentRef }) => <TranscriptLineView start={block.props.start} contentRef={contentRef} />,
  },
)

const anchorRef = createReactInlineContentSpec(
  {
    type: 'anchorRef',
    propSchema: { anchorId: { default: '' }, sentenceId: { default: '' } },
    content: 'none',
  },
  {
    render: ({ inlineContent, updateInlineContent, editor }) => (
      <AnchorRefChip
        anchorId={inlineContent.props.anchorId}
        sentenceId={inlineContent.props.sentenceId}
        editable={editor.isEditable}
        onPickSentence={(sentenceId) => updateInlineContent({
          type: 'anchorRef',
          props: { anchorId: inlineContent.props.anchorId, sentenceId },
        })}
      />
    ),
  },
)

// 锚点意图的图标：一条意图在正文里的把手，可以拖到别处（见 intent-chip.tsx / thought-marks.ts）
const intent = createReactInlineContentSpec(
  {
    type: 'intent',
    // anchorId 有值 = 指向一个锚点的意图（显示成紫色的锚点词，见 anchor-intent.ts）；
    // 'pick' = 刚插进来还没选锚点；空 = 批注的那一种（一个小图标，后面跟着你的话）
    // ink = 指向锚点的意图画线用的笔法（空 = 按 id 挑一种，见 intent-ink.tsx）
    // sentenceId = 指向锚点的意图挑的那一句锚点句（空 = 只指到锚点）
    propSchema: { id: { default: '' }, anchorId: { default: '' }, ink: { default: '' }, sentenceId: { default: '' } },
    content: 'none',
  },
  {
    render: ({ inlineContent, editor }) => (inlineContent.props.anchorId
      ? (
        <AnchorIntentChip
          id={inlineContent.props.id}
          anchorId={inlineContent.props.anchorId === 'pick' ? '' : inlineContent.props.anchorId}
          ink={inlineContent.props.ink}
          sentenceId={inlineContent.props.sentenceId}
          editable={editor.isEditable}
          view={() => editor.prosemirrorView}
        />
      )
      : <IntentChip id={inlineContent.props.id} editable={editor.isEditable} view={() => editor.prosemirrorView} />),
  },
)

export const noteSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    codeBlock: createCodeBlockSpec(NOTE_CODE_OPTIONS),
    callout: createCalloutBlock(),
    pageLink: createPageLinkBlock(),
    anchorSentence: createAnchorSentenceBlock(),
    topic: createTopicBlock(),
    rawMd: createRawMdBlock(),
    transcriptLine: createTranscriptLineBlock(),
    // 分栏：自己写的（见 columns.ts）
    columnList: columnListBlockSpec,
    column: columnBlockSpec,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    pageMention,
    anchorRef,
    intent,
  },
  styleSpecs: {
    ...defaultStyleSpecs,
    thought: thoughtStyleSpec,
    // 原文里被标成锚点的词（Ctrl+Shift+R），见 anchor-highlight.ts
    anchorHl: anchorHlStyleSpec,
    // 原文里被设成锚点句的那一片
    sentenceHl: sentenceHlStyleSpec,
    // 指向锚点的意图画的波浪线（值 = 那个 intent 的 id），见 anchor-intent.ts
    intentLine: intentLineStyleSpec,
    // 涂色的几层（thoughtHl、thoughtHl2…），见 thought-marks.ts
    ...Object.fromEntries(THOUGHT_HL_STYLES.map((name, i) => [name, thoughtHlStyleSpecs[i]])),
  },
})

export type NoteEditorInstance = typeof noteSchema.BlockNoteEditor
export type NotePartialBlock = typeof noteSchema.PartialBlock
