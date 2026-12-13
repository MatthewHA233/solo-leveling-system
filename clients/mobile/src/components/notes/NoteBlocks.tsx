// ══════════════════════════════════════════════
// 笔记正文的原生画法：BlockNote 的块数组逐块画成 RN 视图（块和行内件的名字见桌面端 editor/note-schema.tsx）
//   锚点词、锚点意图、# 引用点一下进锚点页；@页面、子页面链接点一下进那一页；链接用系统浏览器开。
//   批注：一枚小图标 + 紫色小字（批注的话），它照亮的原文按层画底色 / 下划线。
//   分栏在手机上竖着排；视频、音频、文件只列名字（手机上放不了）。
//   能改的块（纯文字、没有任何标记）长按改字；待办的方框点一下勾选。
// ══════════════════════════════════════════════

import { memo, useEffect, useState, type ReactNode } from 'react'
import { Image, Linking, Pressable, ScrollView, StyleSheet, Text, View, type TextStyle } from 'react-native'
import { fonts, theme } from '../../theme'
import { noteAssetSource } from '../../lib/notes-api'
import { iconText } from '../../lib/notes/page-icon'
import { inlineItems, isEditableBlock, type NoteBlock } from './block-ops'
import {
  ANCHOR_HOLLOW_BG,
  ANCHOR_SOLID,
  asSentenceCategory,
  BACKGROUND_COLOR,
  CALLOUT_TONE_COLOR,
  SENTENCE_CATEGORY_COLOR,
  SENTENCE_CATEGORY_LABEL,
  SENTENCE_HL_BG,
  TEXT_COLOR,
  THOUGHT_BG,
  THOUGHT_HL,
  THOUGHT_INK,
} from './note-visuals'

type Loose = Record<string, unknown>
const isObj = (v: unknown): v is Loose => typeof v === 'object' && v !== null && !Array.isArray(v)
const str = (v: unknown): string => (typeof v === 'string' ? v : '')

export interface BlockCtx {
  /** 页面 / 锚点的标题（行内引用、子页面链接显示用）；不在镜像里是 '' */
  readonly titleOf: (pageId: string) => string
  readonly iconOf: (pageId: string) => string | null
  readonly openPage: (pageId: string, blockId?: string) => void
  readonly openAnchor: (anchorId: string) => void
  /** 长按能改的块 */
  readonly onEdit?: (block: NoteBlock) => void
  readonly onToggleCheck?: (block: NoteBlock, checked: boolean) => void
  /** 跳过来时要亮一下的那一块 */
  readonly highlightId?: string | null
}

const BASE_SIZE = 15.5
const BASE_LINE = 25

// ── 行内 ──

function textStyleOf(styles: Loose): TextStyle {
  const s: TextStyle = {}
  if (styles.bold) s.fontWeight = '700'
  if (styles.italic) s.fontStyle = 'italic'
  const deco: string[] = []
  if (styles.underline) deco.push('underline')
  if (styles.strike) deco.push('line-through')
  if (styles.code) {
    s.fontFamily = fonts.mono
    s.backgroundColor = theme.sunk
    s.fontSize = BASE_SIZE - 2
  }
  const color = TEXT_COLOR[str(styles.textColor)]
  if (color) s.color = color
  const bg = BACKGROUND_COLOR[str(styles.backgroundColor)]
  if (bg) s.backgroundColor = bg
  if (str(styles.sentenceHl)) s.backgroundColor = SENTENCE_HL_BG
  const layers = ['thoughtHl', 'thoughtHl2', 'thoughtHl3', 'thoughtHl4']
  layers.forEach((key, i) => {
    if (!str(styles[key])) return
    const layer = THOUGHT_HL[i]
    if ('backgroundColor' in layer) s.backgroundColor = layer.backgroundColor
    else {
      deco.push('underline')
      s.textDecorationColor = layer.textDecorationColor
    }
  })
  if (str(styles.intentLine)) {
    deco.push('underline')
    s.textDecorationColor = ANCHOR_SOLID
  }
  if (str(styles.thought)) {
    s.color = THOUGHT_INK
    s.fontSize = BASE_SIZE - 3
  }
  if (deco.length) {
    const set = new Set(deco)
    s.textDecorationLine = set.has('underline') && set.has('line-through')
      ? 'underline line-through'
      : set.has('underline') ? 'underline' : 'line-through'
  }
  return s
}

function anchorPill(solid: boolean): TextStyle {
  return solid
    ? { color: '#FFFFFF', backgroundColor: ANCHOR_SOLID, fontWeight: '600' }
    : { color: ANCHOR_SOLID, backgroundColor: ANCHOR_HOLLOW_BG, fontWeight: '600' }
}

function InlineItem({ item, ctx }: { item: unknown; ctx: BlockCtx }): ReactNode {
  if (typeof item === 'string') return item
  if (!isObj(item)) return null
  const props = isObj(item.props) ? item.props : {}
  switch (item.type) {
    case 'text': {
      const styles = isObj(item.styles) ? item.styles : {}
      const text = str(item.text)
      const mark = str(styles.anchorHl).trim()
      if (mark) {
        const [anchorId, sentenceId] = mark.split(/\s+/)
        return (
          <Text style={[textStyleOf(styles), anchorPill(!!sentenceId)]} onPress={() => ctx.openAnchor(anchorId)}>
            {` ${text} `}
          </Text>
        )
      }
      return <Text style={textStyleOf(styles)}>{text}</Text>
    }
    case 'link': {
      const href = str(item.href)
      return (
        <Text style={styles.link} onPress={() => { if (href) void Linking.openURL(href).catch(() => {}) }}>
          {inlineItems(item.content).map((sub, i) => <InlineItem key={i} item={sub} ctx={ctx} />)}
        </Text>
      )
    }
    case 'pageMention': {
      const pageId = str(props.pageId)
      return (
        <Text style={styles.mention} onPress={() => pageId && ctx.openPage(pageId)}>
          @{ctx.titleOf(pageId) || '找不到的页面'}
        </Text>
      )
    }
    case 'anchorRef': {
      const anchorId = str(props.anchorId)
      return (
        <Text style={anchorPill(!!str(props.sentenceId))} onPress={() => anchorId && ctx.openAnchor(anchorId)}>
          {` ${ctx.titleOf(anchorId) || '锚点'} `}
        </Text>
      )
    }
    case 'intent': {
      const anchorId = str(props.anchorId)
      if (anchorId && anchorId !== 'pick') {
        return (
          <Text style={anchorPill(!!str(props.sentenceId))} onPress={() => ctx.openAnchor(anchorId)}>
            {` ${ctx.titleOf(anchorId) || '锚点'} `}
          </Text>
        )
      }
      // 批注的把手：后面紧跟着批注的话
      return <Text style={styles.intentChip}>{' ✎ '}</Text>
    }
    default:
      return null
  }
}

function Inline({ content, ctx, style }: { content: unknown; ctx: BlockCtx; style?: TextStyle | TextStyle[] }) {
  const items = inlineItems(content)
  if (items.length === 0) return null
  return (
    <Text style={[styles.text, style]}>
      {items.map((item, i) => <InlineItem key={i} item={item} ctx={ctx} />)}
    </Text>
  )
}

// ── 块 ──

/** 一串兄弟块里，编号列表项各是第几（不是编号项的位置是 0） */
export function listNumbers(blocks: readonly NoteBlock[]): number[] {
  const out: number[] = []
  let n = 0
  for (const b of blocks) {
    if (b.type === 'numberedListItem') {
      const start = typeof b.props.start === 'number' ? b.props.start : null
      n = n === 0 && start != null ? start : n + 1
      out.push(n)
    } else {
      n = 0
      out.push(0)
    }
  }
  return out
}

function fmtStart(sec: number): string {
  const s = Math.max(0, Math.floor(sec))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const pad = (x: number) => String(x).padStart(2, '0')
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`
}

function Children({ blocks, ctx, indent = true }: { blocks: readonly NoteBlock[]; ctx: BlockCtx; indent?: boolean }) {
  if (blocks.length === 0) return null
  const numbers = listNumbers(blocks)
  return (
    <View style={indent ? styles.children : undefined}>
      {blocks.map((b, i) => <NoteBlockView key={b.id || i} block={b} ctx={ctx} number={numbers[i]} />)}
    </View>
  )
}

function NoteImage({ url, caption }: { url: string; caption: string }) {
  const [source, setSource] = useState<{ uri: string; headers?: Record<string, string> } | null>(null)
  const [ratio, setRatio] = useState(16 / 9)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    noteAssetSource(url)
      .then((s) => {
        if (!alive) return
        if (!s) { setFailed(true); return }
        setSource(s)
        Image.getSizeWithHeaders(s.uri, s.headers ?? {}, (w, h) => { if (alive && w > 0 && h > 0) setRatio(w / h) }, () => {})
      })
      .catch(() => { if (alive) setFailed(true) })
    return () => { alive = false }
  }, [url])
  return (
    <View style={styles.media}>
      {source && !failed ? (
        <Image source={source} style={[styles.image, { aspectRatio: ratio }]} resizeMode="contain" onError={() => setFailed(true)} />
      ) : (
        <View style={styles.imagePlaceholder}>
          <Text style={styles.faint}>{failed ? '图片（连上电脑才能看）' : '图片加载中…'}</Text>
        </View>
      )}
      {!!caption && <Text style={styles.caption}>{caption}</Text>}
    </View>
  )
}

function TableView({ content, ctx }: { content: Loose; ctx: BlockCtx }) {
  const rows = Array.isArray(content.rows) ? content.rows : []
  return (
    <ScrollView horizontal style={styles.table} showsHorizontalScrollIndicator={false}>
      <View>
        {rows.map((row, ri) => {
          const cells = isObj(row) && Array.isArray(row.cells) ? row.cells : []
          return (
            <View key={ri} style={[styles.tableRow, ri === 0 && styles.tableHead]}>
              {cells.map((cell, ci) => (
                <View key={ci} style={styles.tableCell}>
                  <Inline content={isObj(cell) ? cell.content : cell} ctx={ctx} style={styles.tableText} />
                </View>
              ))}
            </View>
          )
        })}
      </View>
    </ScrollView>
  )
}

function ToggleItem({ block, ctx }: { block: NoteBlock; ctx: BlockCtx }) {
  const [open, setOpen] = useState(false)
  return (
    <View>
      <View style={styles.row}>
        <Pressable hitSlop={8} onPress={() => setOpen((v) => !v)}>
          <Text style={styles.marker}>{open ? '▾' : '▸'}</Text>
        </Pressable>
        <View style={styles.flex}><Inline content={block.content} ctx={ctx} /></View>
      </View>
      {open && <Children blocks={block.children} ctx={ctx} />}
    </View>
  )
}

function BlockBody({ block, ctx, number }: { block: NoteBlock; ctx: BlockCtx; number: number }) {
  const p = block.props
  const baseColor = TEXT_COLOR[str(p.textColor)]
  const base: TextStyle | undefined = baseColor ? { color: baseColor } : undefined
  switch (block.type) {
    case 'heading': {
      const level = typeof p.level === 'number' ? p.level : 1
      const size = level === 1 ? 23 : level === 2 ? 20 : level === 3 ? 17.5 : 16
      return <Inline content={block.content} ctx={ctx} style={[{ fontSize: size, lineHeight: size * 1.45, fontWeight: '700' }, base ?? {}]} />
    }
    case 'bulletListItem':
      return (
        <View style={styles.row}>
          <Text style={styles.marker}>•</Text>
          <View style={styles.flex}><Inline content={block.content} ctx={ctx} style={base} /></View>
        </View>
      )
    case 'numberedListItem':
      return (
        <View style={styles.row}>
          <Text style={[styles.marker, styles.number]}>{number || 1}.</Text>
          <View style={styles.flex}><Inline content={block.content} ctx={ctx} style={base} /></View>
        </View>
      )
    case 'checkListItem': {
      const checked = p.checked === true
      return (
        <View style={styles.row}>
          <Pressable
            hitSlop={10}
            disabled={!ctx.onToggleCheck}
            onPress={() => ctx.onToggleCheck?.(block, !checked)}
            style={[styles.checkbox, checked && styles.checkboxOn]}
          >
            {checked && <Text style={styles.checkmark}>✓</Text>}
          </Pressable>
          <View style={styles.flex}>
            <Inline content={block.content} ctx={ctx} style={checked ? styles.checkedText : base} />
          </View>
        </View>
      )
    }
    case 'quote':
      return (
        <View style={styles.quote}>
          <Inline content={block.content} ctx={ctx} style={[styles.quoteText, base ?? {}]} />
        </View>
      )
    case 'codeBlock':
      return (
        <ScrollView horizontal style={styles.code} showsHorizontalScrollIndicator={false}>
          <Inline content={block.content} ctx={ctx} style={styles.codeText} />
        </ScrollView>
      )
    case 'table':
      return isObj(block.content) ? <TableView content={block.content} ctx={ctx} /> : null
    case 'image':
      return <NoteImage url={str(p.url)} caption={str(p.caption)} />
    case 'video':
    case 'audio':
    case 'file': {
      const label = block.type === 'video' ? '视频' : block.type === 'audio' ? '音频' : '文件'
      return (
        <View style={styles.fileRow}>
          <Text style={styles.faint}>{`${label} · ${str(p.name) || str(p.url) || '未命名'}（手机上放不了）`}</Text>
        </View>
      )
    }
    case 'divider':
      return <View style={styles.divider} />
    case 'callout': {
      const tone = CALLOUT_TONE_COLOR[str(p.tone)] ?? CALLOUT_TONE_COLOR.amber
      return (
        <View style={[styles.callout, { borderColor: tone, backgroundColor: `${tone}14` }]}>
          <Text style={styles.calloutEmoji}>{str(p.emoji) || '💡'}</Text>
          <View style={styles.flex}><Inline content={block.content} ctx={ctx} style={base} /></View>
        </View>
      )
    }
    case 'pageLink': {
      const pageId = str(p.pageId)
      return (
        <Pressable style={styles.pageLink} onPress={() => pageId && ctx.openPage(pageId)}>
          <Text style={styles.pageLinkIcon}>{iconText(ctx.iconOf(pageId)) || '📄'}</Text>
          <Text style={styles.pageLinkText} numberOfLines={1}>{ctx.titleOf(pageId) || '找不到的页面'}</Text>
          <Text style={styles.faint}>↗</Text>
        </Pressable>
      )
    }
    case 'anchorSentence': {
      const cat = asSentenceCategory(p.category)
      const color = SENTENCE_CATEGORY_COLOR[cat]
      return (
        <View style={[styles.sentence, { borderLeftColor: color }]}>
          <Text style={[styles.sentenceTag, { color }]}>{SENTENCE_CATEGORY_LABEL[cat]}</Text>
          <Inline content={block.content} ctx={ctx} style={styles.sentenceText} />
        </View>
      )
    }
    case 'topic':
      return (
        <View style={styles.row}>
          <Text style={styles.topicMark}>?</Text>
          <View style={styles.flex}><Inline content={block.content} ctx={ctx} style={styles.topicText} /></View>
        </View>
      )
    case 'transcriptLine': {
      const start = typeof p.start === 'number' ? p.start : -1
      return (
        <View style={styles.transcript}>
          {start >= 0 && <Text style={styles.transcriptTime}>{fmtStart(start)}</Text>}
          <Inline content={block.content} ctx={ctx} style={base} />
        </View>
      )
    }
    case 'rawMd':
      return <Inline content={block.content} ctx={ctx} style={styles.rawMd} />
    case 'columnList':
    case 'column':
      return null
    default:
      return <Inline content={block.content} ctx={ctx} style={base} />
  }
}

/** 这几种块的子块由自己画（或者不缩进） */
const OWN_CHILDREN = new Set(['toggleListItem', 'columnList', 'column'])

export const NoteBlockView = memo(function NoteBlockView({ block, ctx, number = 0 }: {
  block: NoteBlock
  ctx: BlockCtx
  number?: number
}) {
  const bg = BACKGROUND_COLOR[str(block.props.backgroundColor)]
  const editable = !!ctx.onEdit && isEditableBlock(block)
  const lit = ctx.highlightId != null && ctx.highlightId === block.id
  const body = block.type === 'toggleListItem'
    ? <ToggleItem block={block} ctx={ctx} />
    : <BlockBody block={block} ctx={ctx} number={number} />
  return (
    <View style={[styles.block, bg ? { backgroundColor: bg } : null, lit && styles.lit]}>
      {editable ? (
        <Pressable delayLongPress={350} onLongPress={() => ctx.onEdit?.(block)}>
          {({ pressed }) => <View style={pressed ? styles.pressed : undefined}>{body}</View>}
        </Pressable>
      ) : body}
      {block.type === 'columnList' || block.type === 'column'
        ? <Children blocks={block.children} ctx={ctx} indent={false} />
        : !OWN_CHILDREN.has(block.type) && <Children blocks={block.children} ctx={ctx} />}
    </View>
  )
})

const styles = StyleSheet.create({
  block: { paddingVertical: 3, borderRadius: 6 },
  lit: { backgroundColor: theme.accentSoft },
  pressed: { backgroundColor: theme.sunk, borderRadius: 6 },
  text: { fontSize: BASE_SIZE, lineHeight: BASE_LINE, color: theme.ink },
  link: { color: theme.accent, textDecorationLine: 'underline' },
  mention: { color: theme.accent, fontWeight: '600' },
  intentChip: { color: THOUGHT_INK, backgroundColor: THOUGHT_BG, fontSize: BASE_SIZE - 3 },
  children: { paddingLeft: 18 },
  row: { flexDirection: 'row', alignItems: 'flex-start' },
  flex: { flex: 1, minWidth: 0 },
  marker: { width: 18, fontSize: BASE_SIZE, lineHeight: BASE_LINE, color: theme.inkSoft },
  number: { width: 24, fontSize: BASE_SIZE - 1 },
  checkbox: {
    width: 18, height: 18, marginTop: 4, marginRight: 8, borderRadius: 4,
    borderWidth: 1.5, borderColor: theme.inkFaint, alignItems: 'center', justifyContent: 'center',
  },
  checkboxOn: { backgroundColor: theme.accent, borderColor: theme.accent },
  checkmark: { color: '#FFFFFF', fontSize: 12, lineHeight: 14, fontWeight: '700' },
  checkedText: { color: theme.inkFaint, textDecorationLine: 'line-through' },
  quote: { borderLeftWidth: 3, borderLeftColor: theme.line, paddingLeft: 10 },
  quoteText: { color: theme.inkSoft },
  code: { backgroundColor: theme.sunk, borderRadius: 8, padding: 10 },
  codeText: { fontFamily: fonts.mono, fontSize: 13, lineHeight: 19 },
  table: { borderWidth: StyleSheet.hairlineWidth, borderColor: theme.line, borderRadius: 6 },
  tableRow: { flexDirection: 'row' },
  tableHead: { backgroundColor: theme.lineSoft },
  tableCell: {
    width: 140, padding: 6, borderRightWidth: StyleSheet.hairlineWidth, borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.line,
  },
  tableText: { fontSize: 13.5, lineHeight: 20 },
  media: { marginVertical: 4 },
  image: { width: '100%', borderRadius: 6, backgroundColor: theme.sunk },
  imagePlaceholder: {
    height: 80, borderRadius: 6, backgroundColor: theme.sunk, alignItems: 'center', justifyContent: 'center',
  },
  caption: { fontSize: 12, color: theme.inkSoft, marginTop: 4, textAlign: 'center' },
  faint: { fontSize: 13, color: theme.inkFaint },
  fileRow: { paddingVertical: 6, paddingHorizontal: 10, borderRadius: 6, backgroundColor: theme.sunk },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: theme.line, marginVertical: 10 },
  callout: { flexDirection: 'row', gap: 8, padding: 10, borderRadius: 8, borderWidth: 1 },
  calloutEmoji: { fontSize: 17, lineHeight: BASE_LINE },
  pageLink: {
    flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 6, paddingHorizontal: 8,
    borderRadius: 6, backgroundColor: theme.lineSoft,
  },
  pageLinkIcon: { fontSize: 16 },
  pageLinkText: { flex: 1, fontSize: BASE_SIZE, color: theme.ink, textDecorationLine: 'underline', textDecorationColor: theme.line },
  sentence: { borderLeftWidth: 3, paddingLeft: 10, paddingVertical: 2 },
  sentenceTag: { fontSize: 11, fontWeight: '700', marginBottom: 1 },
  sentenceText: { fontSize: BASE_SIZE, lineHeight: BASE_LINE },
  topicMark: {
    width: 20, fontSize: 16, lineHeight: BASE_LINE, fontWeight: '800', color: ANCHOR_SOLID,
  },
  topicText: { fontSize: 16.5, fontWeight: '700' },
  transcript: { paddingVertical: 2 },
  transcriptTime: { fontSize: 11, color: theme.inkFaint, fontFamily: fonts.mono, marginBottom: 1 },
  rawMd: { fontFamily: fonts.mono, fontSize: 13, color: theme.inkSoft },
})
