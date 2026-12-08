// ══════════════════════════════════════════════
// 本地笔记 · Markdown 文件 ↔ 笔记块（BlockNote 的块 JSON）互转。纯函数，不碰数据库、不碰硬盘
//   硬指标：没动过的内容逐字节不变。所以不靠「解析再写回」，而是按块留原文：
//     · parse 把文件切成一串顶层块，每块记下原样的源文本（连同它后面的空行），front + 各块 src 依次拼接 == 原文件。
//     · render 写回时，块的 id 在 stored 里且指纹没变 → 原样输出存着的 src；改过的、新加的才重新写成 Markdown。
//   切块是手写的按行切分（不依赖第三方解析库）：每一行只属于一个块，拼回去天然相等。
//   拿不准的块级语法（HTML、脚注定义、$$ 数学、%% 注释、缩进代码、链接引用定义、列数对不上的表格）一律是 rawMd 块，原文照存。
//   不认识的行内语法（[[双链]]、==高亮==、$x$、#标签、行内 HTML、反斜杠转义…）留成普通文字，写回时不做任何转义。
//   缩进、空白只认 ASCII 的空格和制表符：全角空格算正文，不会被吃掉。
// ══════════════════════════════════════════════
#![allow(dead_code)]

use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use uuid::Uuid;

const T_PARAGRAPH: &str = "paragraph";
const T_HEADING: &str = "heading";
const T_QUOTE: &str = "quote";
const T_BULLET: &str = "bulletListItem";
const T_NUMBERED: &str = "numberedListItem";
const T_CHECK: &str = "checkListItem";
const T_TABLE: &str = "table";
const T_CODE: &str = "codeBlock";
const T_IMAGE: &str = "image";
const T_DIVIDER: &str = "divider";
const T_RAW: &str = "rawMd";

const MAX_HEADING_LEVEL: usize = 3;
const DEFAULT_LANGUAGE: &str = "text";
const TAB_WIDTH: usize = 4;
/// 重新写出嵌套块时的缩进
const CHILD_INDENT: &str = "    ";
const BOM: char = '\u{feff}';

/// 只存在数据库里、不进 md 的行内样式（thoughtHl 还有 thoughtHl2、thoughtHl3… 几层，按前缀认）
const DB_ONLY_STYLES: [&str; 4] = ["anchorHl", "sentenceHl", "thought", "intentLine"];
const DB_ONLY_STYLE_PREFIX: &str = "thoughtHl";
/// 只存在数据库里的行内件（批注的小图标），算指纹和写 md 时都当它不存在
const DB_ONLY_INLINE: [&str; 1] = ["intent"];

/// CommonMark 里遇到就算 HTML 块、能打断段落的标签
const HTML_BLOCK_TAGS: [&str; 62] = [
    "address", "article", "aside", "base", "basefont", "blockquote", "body", "caption", "center", "col",
    "colgroup", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure",
    "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hr",
    "html", "iframe", "legend", "li", "link", "main", "menu", "menuitem", "nav", "noframes", "ol",
    "optgroup", "option", "p", "param", "search", "section", "summary", "table", "tbody", "td", "tfoot",
    "th", "thead", "title", "tr", "track", "ul",
];
const HTML_RAW_TAGS: [&str; 4] = ["script", "pre", "style", "textarea"];

pub struct ParsedDoc {
    /// 第一个块之前的原文：BOM、YAML frontmatter（含两行 --- ）、以及它们后面的空行。没有就是空串。不变成块
    pub front: String,
    pub blocks: Vec<ParsedBlock>,
}

pub struct ParsedBlock {
    /// 一个 BlockNote 块（带 id）
    pub block: Value,
    /// 这一块的原样源文本（含尾随空行）
    pub src: String,
}

// ───────────────────────── 行的小工具 ─────────────────────────

fn is_ws(c: char) -> bool {
    c == ' ' || c == '\t'
}

fn trim_ws(s: &str) -> &str {
    s.trim_matches(is_ws)
}

fn is_blank(line: &str) -> bool {
    line.bytes().all(|b| b == b' ' || b == b'\t' || b == b'\r')
}

/// 行首缩进：（列数，字节数），制表符进到下一个 4 的倍数
fn indent_of(line: &str) -> (usize, usize) {
    let mut cols = 0;
    let mut bytes = 0;
    for b in line.bytes() {
        match b {
            b' ' => cols += 1,
            b'\t' => cols += TAB_WIDTH - cols % TAB_WIDTH,
            _ => break,
        }
        bytes += 1;
    }
    (cols, bytes)
}

/// 去掉行首最多 width 列的缩进（制表符跨过界就整个吃掉）
fn strip_cols(line: &str, width: usize) -> &str {
    let mut cols = 0;
    let mut bytes = 0;
    for b in line.bytes() {
        if cols >= width {
            break;
        }
        match b {
            b' ' => cols += 1,
            b'\t' => cols += TAB_WIDTH - cols % TAB_WIDTH,
            _ => break,
        }
        bytes += 1;
    }
    &line[bytes..]
}

/// 切成行：（这一行在原文里的起始字节，不含行尾符的内容）
fn split_lines(md: &str) -> Vec<(usize, &str)> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < md.len() {
        let end = md[pos..].find('\n').map(|i| pos + i + 1).unwrap_or(md.len());
        let raw = &md[pos..end];
        let raw = raw.strip_suffix('\n').unwrap_or(raw);
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        out.push((pos, raw));
        pos = end;
    }
    out
}

pub fn detect_newline(md: &str) -> &'static str {
    match md.find('\n') {
        Some(i) if i > 0 && md.as_bytes()[i - 1] == b'\r' => "\r\n",
        _ => "\n",
    }
}

// ───────────────────────── 块的构造 ─────────────────────────

fn new_id() -> String {
    Uuid::new_v4().to_string()
}

fn text_props() -> Value {
    json!({ "backgroundColor": "default", "textColor": "default", "textAlignment": "left" })
}

fn make_block(kind: &str, props: Value, content: Option<Value>, children: Vec<Value>) -> Value {
    let mut map = Map::new();
    map.insert("id".into(), Value::String(new_id()));
    map.insert("type".into(), Value::String(kind.into()));
    map.insert("props".into(), props);
    if let Some(content) = content {
        map.insert("content".into(), content);
    }
    map.insert("children".into(), Value::Array(children));
    Value::Object(map)
}

fn plain_text(text: &str) -> Value {
    json!({ "type": "text", "text": text, "styles": {} })
}

fn raw_block(lines: &[&str]) -> Value {
    make_block(T_RAW, json!({}), Some(json!([plain_text(&lines.join("\n"))])), vec![])
}

fn block_type(block: &Value) -> &str {
    block.get("type").and_then(Value::as_str).unwrap_or("")
}

fn is_list_type(kind: &str) -> bool {
    kind == T_BULLET || kind == T_NUMBERED || kind == T_CHECK
}

fn is_para_like(kind: &str) -> bool {
    kind == T_PARAGRAPH || kind == T_IMAGE
}

// ───────────────────────── 块级：认每一种块的开头 ─────────────────────────

struct Fence {
    indent: usize,
    ch: char,
    len: usize,
    info: String,
}

fn fence_open(line: &str) -> Option<Fence> {
    let (cols, bytes) = indent_of(line);
    if cols > 3 {
        return None;
    }
    let rest = &line[bytes..];
    let ch = rest.chars().next()?;
    if ch != '`' && ch != '~' {
        return None;
    }
    let len = rest.chars().take_while(|&c| c == ch).count();
    if len < 3 {
        return None;
    }
    let info = trim_ws(&rest[len..]);
    if ch == '`' && info.contains('`') {
        return None;
    }
    Some(Fence { indent: cols, ch, len, info: info.to_string() })
}

fn is_fence_close(line: &str, fence: &Fence) -> bool {
    let (cols, bytes) = indent_of(line);
    if cols > 3 {
        return false;
    }
    let rest = &line[bytes..];
    let len = rest.chars().take_while(|&c| c == fence.ch).count();
    len >= fence.len && is_blank(&rest[len..])
}

/// `# 标题`：（# 的个数，标题文字）
fn atx_heading(line: &str) -> Option<(usize, &str)> {
    let (cols, bytes) = indent_of(line);
    if cols > 3 {
        return None;
    }
    let rest = &line[bytes..];
    let level = rest.bytes().take_while(|&b| b == b'#').count();
    if level == 0 || level > 6 {
        return None;
    }
    let after = &rest[level..];
    if !after.is_empty() && !after.starts_with(is_ws) {
        return None;
    }
    let mut text = trim_ws(after);
    // 收尾的一串 #（前面要有空白，或者整行只有它）
    let without = text.trim_end_matches('#');
    if without.len() < text.len() && (without.is_empty() || without.ends_with(is_ws)) {
        text = trim_ws(without);
    }
    Some((level, text))
}

fn is_thematic(line: &str) -> bool {
    let (cols, bytes) = indent_of(line);
    if cols > 3 {
        return false;
    }
    let mut mark = None;
    let mut count = 0;
    for c in line[bytes..].chars() {
        if is_ws(c) || c == '\r' {
            continue;
        }
        if c != '-' && c != '*' && c != '_' {
            return false;
        }
        if *mark.get_or_insert(c) != c {
            return false;
        }
        count += 1;
    }
    count >= 3
}

/// 标题下划线（`===` 一级、`---` 二级），只在段落后面才算
fn setext_underline(line: &str) -> Option<usize> {
    let (cols, bytes) = indent_of(line);
    if cols > 3 {
        return None;
    }
    let rest = trim_ws(&line[bytes..]);
    if rest.is_empty() {
        return None;
    }
    if rest.bytes().all(|b| b == b'=') {
        return Some(1);
    }
    if rest.bytes().all(|b| b == b'-') {
        return Some(2);
    }
    None
}

fn is_quote_line(line: &str) -> bool {
    let (cols, bytes) = indent_of(line);
    cols <= 3 && line[bytes..].starts_with('>')
}

struct Marker<'a> {
    indent: usize,
    /// 有序列表的编号；无序是 None
    ordered: Option<u64>,
    /// 标记后面的文字
    content: &'a str,
    /// 内容从第几列开始（下面的行缩进到这里算这一项的）
    width: usize,
    empty: bool,
}

fn list_marker(line: &str) -> Option<Marker<'_>> {
    let (cols, bytes) = indent_of(line);
    let rest = &line[bytes..];
    let first = rest.bytes().next()?;
    let (marker_len, ordered) = if first == b'-' || first == b'*' || first == b'+' {
        (1, None)
    } else {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || digits > 9 {
            return None;
        }
        let delim = rest.as_bytes().get(digits)?;
        if *delim != b'.' && *delim != b')' {
            return None;
        }
        (digits + 1, Some(rest[..digits].parse::<u64>().ok()?))
    };
    let after = &rest[marker_len..];
    if is_blank(after) {
        return Some(Marker { indent: cols, ordered, content: "", width: cols + marker_len + 1, empty: true });
    }
    if !after.starts_with(is_ws) {
        return None;
    }
    let (space_cols, space_bytes) = indent_of(after);
    if space_cols >= 5 {
        return Some(Marker { indent: cols, ordered, content: &after[1..], width: cols + marker_len + 1, empty: false });
    }
    Some(Marker { indent: cols, ordered, content: &after[space_bytes..], width: cols + marker_len + space_cols, empty: false })
}

/// 这一行在这一层能不能开一个列表项（顶层缩进超过 3 列的不算；嵌套里放宽）
fn list_item_at<'a>(line: &'a str, depth: usize) -> Option<Marker<'a>> {
    if is_thematic(line) {
        return None;
    }
    let marker = list_marker(line)?;
    if depth == 0 && marker.indent > 3 {
        return None;
    }
    Some(marker)
}

/// `$$` 数学块：返回结束行的下一行。找不到收尾就不算
fn math_block_end(lines: &[&str], i: usize) -> Option<usize> {
    let (cols, _) = indent_of(lines[i]);
    let text = trim_ws(lines[i]);
    if cols > 3 || !text.starts_with("$$") {
        return None;
    }
    let rest = &text[2..];
    if rest.ends_with("$$") {
        return Some(i + 1);
    }
    if rest.contains("$$") {
        return None;
    }
    (i + 1..lines.len()).find(|&j| trim_ws(lines[j]).ends_with("$$")).map(|j| j + 1)
}

/// `%%` 注释块：返回结束行的下一行
fn comment_block_end(lines: &[&str], i: usize) -> Option<usize> {
    let (cols, _) = indent_of(lines[i]);
    let text = trim_ws(lines[i]);
    if cols > 3 || !text.starts_with("%%") {
        return None;
    }
    let rest = &text[2..];
    if let Some(pos) = rest.find("%%") {
        return if trim_ws(&rest[pos + 2..]).is_empty() { Some(i + 1) } else { None };
    }
    (i + 1..lines.len()).find(|&j| lines[j].contains("%%")).map(|j| j + 1)
}

fn until_blank(lines: &[&str], i: usize) -> usize {
    (i..lines.len()).find(|&j| is_blank(lines[j])).unwrap_or(lines.len())
}

/// HTML 块：返回结束行的下一行。lone_tag = 也认「整行只有一个标签」的那种（它不能打断段落）
fn html_block_end(lines: &[&str], i: usize, lone_tag: bool) -> Option<usize> {
    let (cols, bytes) = indent_of(lines[i]);
    let rest = &lines[i][bytes..];
    if cols > 3 || !rest.starts_with('<') {
        return None;
    }
    let lower = rest.to_ascii_lowercase();
    let closer: Option<String> = if lower.starts_with("<!--") {
        Some("-->".into())
    } else if lower.starts_with("<![cdata[") {
        Some("]]>".into())
    } else if lower.starts_with("<?") {
        Some("?>".into())
    } else if lower.starts_with("<!") && lower[2..].starts_with(|c: char| c.is_ascii_alphabetic()) {
        Some(">".into())
    } else {
        HTML_RAW_TAGS
            .iter()
            .find(|tag| {
                lower[1..].starts_with(**tag)
                    && lower[1 + tag.len()..].chars().next().map_or(true, |c| c.is_ascii_whitespace() || c == '>')
            })
            .map(|tag| format!("</{tag}>"))
    };
    if let Some(closer) = closer {
        let found = (i..lines.len()).find(|&j| lines[j].to_ascii_lowercase().contains(&closer));
        return Some(found.map(|j| j + 1).unwrap_or_else(|| until_blank(lines, i)));
    }
    let name_part = lower[1..].strip_prefix('/').unwrap_or(&lower[1..]);
    let name_len = name_part.bytes().take_while(|b| b.is_ascii_alphanumeric() || *b == b'-').count();
    let name = &name_part[..name_len];
    if name.is_empty() || !name.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    let after = &name_part[name_len..];
    let boundary = after.is_empty() || after.starts_with(|c: char| c.is_ascii_whitespace() || c == '>') || after.starts_with("/>");
    if !boundary {
        return None;
    }
    if HTML_BLOCK_TAGS.contains(&name) {
        return Some(until_blank(lines, i));
    }
    let whole = trim_ws(rest);
    if lone_tag && whole.ends_with('>') && whole.matches('>').count() == 1 && whole.matches('<').count() == 1 {
        return Some(until_blank(lines, i));
    }
    None
}

/// 脚注定义 `[^id]: …`
fn is_footnote_def(line: &str) -> bool {
    let (cols, bytes) = indent_of(line);
    let rest = &line[bytes..];
    if cols > 3 || !rest.starts_with("[^") {
        return false;
    }
    match rest.find("]:") {
        Some(pos) => pos > 2 && !rest[2..pos].contains(|c: char| c == ']' || c == ' '),
        None => false,
    }
}

/// 链接引用定义 `[id]: 地址`
fn is_link_ref_def(line: &str) -> bool {
    let (cols, bytes) = indent_of(line);
    let rest = &line[bytes..];
    if cols > 3 || !rest.starts_with('[') || rest.starts_with("[[") || rest.starts_with("[^") {
        return false;
    }
    match rest.find("]:") {
        Some(pos) => pos > 1 && !rest[1..pos].contains(|c: char| c == ']' || c == '[') && !trim_ws(&rest[pos + 2..]).is_empty(),
        None => false,
    }
}

/// 表格的一行切成格。`\|` 是格里的竖线
fn split_row(line: &str) -> Vec<String> {
    let text = trim_ws(line);
    let text = text.strip_prefix('|').unwrap_or(text);
    let mut cells = Vec::new();
    let mut cell = String::new();
    let mut chars = text.chars().peekable();
    let mut ended_with_pipe = false;
    while let Some(c) = chars.next() {
        ended_with_pipe = false;
        if c == '\\' && chars.peek() == Some(&'|') {
            chars.next();
            cell.push('|');
        } else if c == '|' {
            cells.push(trim_ws(&cell).to_string());
            cell.clear();
            ended_with_pipe = true;
        } else {
            cell.push(c);
        }
    }
    if !ended_with_pipe {
        cells.push(trim_ws(&cell).to_string());
    }
    cells
}

/// 表头下面那行 `| --- | :-: |`：每列的对齐
fn delimiter_row(line: &str) -> Option<Vec<&'static str>> {
    if !line.contains('-') {
        return None;
    }
    let cells = split_row(line);
    if cells.is_empty() {
        return None;
    }
    cells
        .iter()
        .map(|cell| {
            let left = cell.starts_with(':');
            let right = cell.len() > 1 && cell.ends_with(':');
            let dashes = cell.trim_matches(':');
            if dashes.is_empty() || !dashes.bytes().all(|b| b == b'-') {
                return None;
            }
            Some(match (left, right) {
                (true, true) => "center",
                (false, true) => "right",
                _ => "left",
            })
        })
        .collect()
}

/// 这一行是不是表头（下一行得是列数相同的分隔行）
fn table_start(lines: &[&str], i: usize) -> Option<(Vec<String>, Vec<&'static str>)> {
    let line = lines[i];
    if indent_of(line).0 > 3 || !line.contains('|') || i + 1 >= lines.len() {
        return None;
    }
    let aligns = delimiter_row(lines[i + 1])?;
    let header = split_row(line);
    if header.len() != aligns.len() {
        return None;
    }
    Some((header, aligns))
}

/// 这一行能不能打断一个段落（不算表格）。引用、列表项的顺延行，表格的后续行也用它判断到哪为止
fn interrupts_base(lines: &[&str], i: usize, depth: usize) -> bool {
    let line = lines[i];
    if let Some(marker) = list_item_at(line, depth) {
        // 空的项、不从 1 开始的有序项不能打断段落
        if !marker.empty && marker.ordered.map_or(true, |n| n == 1) {
            return true;
        }
    }
    if indent_of(line).0 > 3 {
        return false;
    }
    fence_open(line).is_some()
        || atx_heading(line).is_some()
        || is_thematic(line)
        || is_quote_line(line)
        || math_block_end(lines, i).is_some()
        || html_block_end(lines, i, false).is_some()
        || is_footnote_def(line)
}

fn interrupts(lines: &[&str], i: usize, depth: usize) -> bool {
    interrupts_base(lines, i, depth) || table_start(lines, i).is_some()
}

// ───────────────────────── 块级：解析 ─────────────────────────

/// 一串行切成块。返回（块，它从第几行开始）；空行归前一个块
fn parse_blocks(lines: &[&str], depth: usize) -> Vec<(Value, usize)> {
    let mut out: Vec<(Value, usize)> = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        if is_blank(lines[i]) {
            i += 1;
            continue;
        }
        let after_numbered = out.last().map_or(false, |(b, _)| block_type(b) == T_NUMBERED);
        let (block, next) = parse_one(lines, i, depth, after_numbered);
        out.push((block, i));
        i = next.max(i + 1);
    }
    out
}

fn parse_one(lines: &[&str], i: usize, depth: usize, after_numbered: bool) -> (Value, usize) {
    let line = lines[i];
    if let Some(fence) = fence_open(line) {
        return parse_code(lines, i, &fence);
    }
    let (cols, _) = indent_of(line);
    if cols >= 4 && list_item_at(line, depth).is_none() {
        return parse_indented(lines, i);
    }
    if let Some((level, text)) = atx_heading(line) {
        return (heading_block(level, text), i + 1);
    }
    if is_thematic(line) {
        return (make_block(T_DIVIDER, json!({}), None, vec![]), i + 1);
    }
    if is_quote_line(line) {
        return parse_quote(lines, i, depth);
    }
    if let Some(marker) = list_item_at(line, depth) {
        return parse_list_item(lines, i, depth, &marker, after_numbered);
    }
    if let Some(end) = math_block_end(lines, i) {
        return (raw_block(&lines[i..end]), end);
    }
    if let Some(end) = comment_block_end(lines, i) {
        return (raw_block(&lines[i..end]), end);
    }
    if let Some(end) = html_block_end(lines, i, true) {
        return (raw_block(&lines[i..end]), end);
    }
    if is_footnote_def(line) || is_link_ref_def(line) {
        let mut j = i + 1;
        while j < lines.len() && !is_blank(lines[j]) && !interrupts(lines, j, depth) {
            j += 1;
        }
        return (raw_block(&lines[i..j]), j);
    }
    if let Some((header, aligns)) = table_start(lines, i) {
        return parse_table(lines, i, depth, header, &aligns);
    }
    parse_paragraph(lines, i, depth)
}

fn heading_block(level: usize, text: &str) -> Value {
    let props = json!({
        "backgroundColor": "default", "textColor": "default", "textAlignment": "left",
        "level": level.min(MAX_HEADING_LEVEL), "isToggleable": false,
    });
    make_block(T_HEADING, props, Some(Value::Array(parse_inlines(text))), vec![])
}

fn parse_code(lines: &[&str], i: usize, fence: &Fence) -> (Value, usize) {
    let mut body: Vec<&str> = Vec::new();
    let mut j = i + 1;
    while j < lines.len() {
        if is_fence_close(lines[j], fence) {
            j += 1;
            break;
        }
        body.push(strip_cols(lines[j], fence.indent));
        j += 1;
    }
    let language = fence.info.split_whitespace().next().unwrap_or(DEFAULT_LANGUAGE);
    let text = body.join("\n");
    let content = if text.is_empty() { json!([]) } else { json!([plain_text(&text)]) };
    (make_block(T_CODE, json!({ "language": language }), Some(content), vec![]), j)
}

/// 缩进 4 列以上的代码块：拿不准，原文照存
fn parse_indented(lines: &[&str], i: usize) -> (Value, usize) {
    let mut end = i + 1;
    let mut j = i + 1;
    while j < lines.len() {
        if is_blank(lines[j]) {
            j += 1;
            continue;
        }
        if indent_of(lines[j]).0 < 4 {
            break;
        }
        j += 1;
        end = j;
    }
    (raw_block(&lines[i..end]), end)
}

fn parse_quote(lines: &[&str], i: usize, depth: usize) -> (Value, usize) {
    let mut texts: Vec<&str> = Vec::new();
    let mut j = i;
    while j < lines.len() {
        let line = lines[j];
        if is_blank(line) {
            break;
        }
        if is_quote_line(line) {
            let (_, bytes) = indent_of(line);
            let rest = &line[bytes + 1..];
            texts.push(rest.strip_prefix(' ').unwrap_or(rest));
        } else if j > i && !interrupts(lines, j, depth) {
            // 没写 > 的顺延行
            texts.push(line.trim_start_matches(is_ws));
        } else {
            break;
        }
        j += 1;
    }
    let text = texts.join("\n");
    let props = json!({ "backgroundColor": "default", "textColor": "default" });
    (make_block(T_QUOTE, props, Some(Value::Array(parse_inlines(text.trim_end_matches(is_ws)))), vec![]), j)
}

fn parse_list_item(lines: &[&str], i: usize, depth: usize, marker: &Marker, after_numbered: bool) -> (Value, usize) {
    // 下面的行缩进到这个列数就算这一项里的（对缩进不规整的嵌套放宽一点）
    let threshold = marker.width.min(marker.indent + 2);
    let mut end = i + 1;
    let mut j = i + 1;
    while j < lines.len() {
        let line = lines[j];
        if is_blank(line) {
            // 空行之后：缩进够才还算这一项的
            let Some(k) = (j..lines.len()).find(|&k| !is_blank(lines[k])) else { break };
            if indent_of(lines[k]).0 < threshold {
                break;
            }
            j = k;
            continue;
        }
        if indent_of(line).0 >= threshold {
            j += 1;
            end = j;
            continue;
        }
        if list_item_at(line, depth).is_some() || interrupts(lines, j, depth) {
            break;
        }
        // 没缩进的顺延行
        j += 1;
        end = j;
    }

    let mut first = marker.content;
    let mut checked: Option<bool> = None;
    if marker.ordered.is_none() {
        let state = if first.starts_with("[ ]") {
            Some(false)
        } else if first.starts_with("[x]") || first.starts_with("[X]") {
            Some(true)
        } else {
            None
        };
        if state.is_some() && (first.len() == 3 || first[3..].starts_with(is_ws)) {
            checked = state;
            first = first[3..].trim_start_matches(is_ws);
        }
    }

    let mut body: Vec<&str> = vec![first];
    body.extend(lines[i + 1..end].iter().map(|line| strip_cols(line, marker.width)));
    let mut subs: Vec<Value> = parse_blocks(&body, depth + 1).into_iter().map(|(b, _)| b).collect();
    let content = if subs.first().map_or(false, |b| block_type(b) == T_PARAGRAPH) {
        subs.remove(0).get("content").cloned().unwrap_or_else(|| json!([]))
    } else {
        json!([])
    };

    let mut props = text_props();
    let kind = match (marker.ordered, checked) {
        (Some(number), _) => {
            if !after_numbered && number != 1 {
                props["start"] = json!(number);
            }
            T_NUMBERED
        }
        (None, Some(done)) => {
            props["checked"] = json!(done);
            T_CHECK
        }
        (None, None) => T_BULLET,
    };
    (make_block(kind, props, Some(content), subs), end)
}

fn table_cell(text: &str, align: &str) -> Value {
    json!({
        "type": "tableCell",
        "content": parse_inlines(text),
        "props": { "colspan": 1, "rowspan": 1, "backgroundColor": "default", "textColor": "default", "textAlignment": align },
    })
}

fn parse_table(lines: &[&str], i: usize, depth: usize, header: Vec<String>, aligns: &[&str]) -> (Value, usize) {
    let columns = aligns.len();
    let mut rows: Vec<Vec<String>> = vec![header];
    let mut too_wide = false;
    let mut j = i + 2;
    while j < lines.len() && !is_blank(lines[j]) && !interrupts_base(lines, j, depth) {
        let mut cells = split_row(lines[j]);
        too_wide |= cells.len() > columns;
        cells.resize(columns.max(cells.len()), String::new());
        rows.push(cells);
        j += 1;
    }
    if too_wide {
        // 有的行比表头多出格子：改写会丢掉多出来的，干脆原文照存
        return (raw_block(&lines[i..j]), j);
    }
    let rows_json: Vec<Value> = rows
        .iter()
        .map(|cells| json!({ "cells": cells.iter().zip(aligns).map(|(c, a)| table_cell(c, a)).collect::<Vec<_>>() }))
        .collect();
    let content = json!({
        "type": "tableContent",
        "columnWidths": vec![Value::Null; columns],
        "headerRows": 1,
        "rows": rows_json,
    });
    (make_block(T_TABLE, json!({ "textColor": "default" }), Some(content), vec![]), j)
}

fn parse_paragraph(lines: &[&str], i: usize, depth: usize) -> (Value, usize) {
    let mut j = i + 1;
    while j < lines.len() {
        let line = lines[j];
        if is_blank(line) {
            break;
        }
        if let Some(level) = setext_underline(line) {
            let text = lines[i..j].iter().map(|l| trim_ws(l)).collect::<Vec<_>>().join(" ");
            return (heading_block(level, &text), j + 1);
        }
        if interrupts(lines, j, depth) {
            break;
        }
        j += 1;
    }
    // 行首缩进去掉；行尾的空白只去最后一行的（中间行尾的两个空格是硬换行，照留）
    let parts: Vec<&str> = lines[i..j].iter().map(|l| l.trim_start_matches(is_ws)).collect();
    let text = parts.join("\n");
    let text = text.trim_end_matches(is_ws);
    if depth == 0 && j == i + 1 {
        if let Some(image) = parse_image_line(text) {
            return (image, j);
        }
    }
    (make_block(T_PARAGRAPH, text_props(), Some(Value::Array(parse_inlines(text))), vec![]), j)
}

/// 整段只有一张 `![名字](地址 "说明")` → 图片块
fn parse_image_line(text: &str) -> Option<Value> {
    let rest = text.strip_prefix("![")?;
    let close = rest.find(']')?;
    let name = &rest[..close];
    if name.contains('[') {
        return None;
    }
    let inner = rest[close + 1..].strip_prefix('(')?.strip_suffix(')')?;
    let (url, tail) = if let Some(angled) = inner.strip_prefix('<') {
        let end = angled.find('>')?;
        (&angled[..end], &angled[end + 1..])
    } else {
        let end = inner.find(is_ws).unwrap_or(inner.len());
        (&inner[..end], &inner[end..])
    };
    let tail = trim_ws(tail);
    let caption = if tail.is_empty() {
        ""
    } else {
        let quoted = tail.strip_prefix('"')?.strip_suffix('"')?;
        if quoted.contains('"') {
            return None;
        }
        quoted
    };
    if url.is_empty() || url.contains(|c: char| c == '(' || c == ')' || c == '<' || c == '>') && !inner.starts_with('<') {
        return None;
    }
    let props = json!({
        "textAlignment": "left", "backgroundColor": "default",
        "name": name, "url": url, "caption": caption, "showPreview": true,
    });
    Some(make_block(T_IMAGE, props, None, vec![]))
}

pub fn parse(md: &str) -> ParsedDoc {
    let mut lines = split_lines(md);
    if let Some(first) = lines.first_mut() {
        if let Some(rest) = first.1.strip_prefix(BOM) {
            *first = (BOM.len_utf8(), rest);
        }
    }
    // frontmatter：第一行是 ---，到下一行 --- 为止；没有收尾就不算
    let mut body_from = 0;
    if lines.first().map_or(false, |(_, l)| l.trim_end() == "---") {
        if let Some(close) = (1..lines.len()).find(|&j| matches!(lines[j].1.trim_end(), "---" | "...")) {
            body_from = close + 1;
        }
    }
    while body_from < lines.len() && is_blank(lines[body_from].1) {
        body_from += 1;
    }
    let front_end = lines.get(body_from).map_or(md.len(), |(pos, _)| *pos);
    let contents: Vec<&str> = lines[body_from..].iter().map(|(_, l)| *l).collect();
    let raw = parse_blocks(&contents, 0);
    let starts: Vec<usize> = raw.iter().map(|(_, line)| lines[body_from + line].0).collect();
    let blocks = raw
        .into_iter()
        .enumerate()
        .map(|(k, (block, _))| {
            let from = if k == 0 { front_end } else { starts[k] };
            let to = starts.get(k + 1).copied().unwrap_or(md.len());
            ParsedBlock { block, src: md[from..to].to_string() }
        })
        .collect();
    ParsedDoc { front: md[..front_end].to_string(), blocks }
}

/// 由解析结果建 render 要的那张表：块 id →（指纹，原文）
pub fn stored_map(doc: &ParsedDoc) -> HashMap<String, (String, String)> {
    doc.blocks
        .iter()
        .filter_map(|pb| {
            let id = pb.block.get("id")?.as_str()?.to_string();
            Some((id, (fingerprint(&pb.block), pb.src.clone())))
        })
        .collect()
}

// ───────────────────────── 行内：解析 ─────────────────────────

#[derive(Clone, Copy, Default, PartialEq)]
struct Styles {
    bold: bool,
    italic: bool,
    strike: bool,
    code: bool,
}

impl Styles {
    fn to_json(self) -> Value {
        let mut map = Map::new();
        for (name, on) in [("bold", self.bold), ("italic", self.italic), ("strike", self.strike), ("code", self.code)] {
            if on {
                map.insert(name.into(), Value::Bool(true));
            }
        }
        Value::Object(map)
    }

    fn from_json(styles: Option<&Value>) -> Styles {
        let on = |name: &str| styles.and_then(|s| s.get(name)).and_then(Value::as_bool).unwrap_or(false);
        Styles { bold: on("bold"), italic: on("italic"), strike: on("strike"), code: on("code") }
    }
}

enum Seg {
    Text { text: String, styles: Styles },
    /// 一串 * _ ~，还没配上对的
    Delim { ch: char, count: usize, orig: usize, open: bool, close: bool, active: bool, styles: Styles },
    Link { href: String, content: Vec<Seg> },
}

fn is_punct(c: char) -> bool {
    c.is_ascii_punctuation()
        || matches!(c,
            '\u{00A1}' | '\u{00A7}' | '\u{00AB}' | '\u{00B6}' | '\u{00B7}' | '\u{00BB}' | '\u{00BF}'
            | '\u{2010}'..='\u{2027}' | '\u{2030}'..='\u{205E}' | '\u{3001}'..='\u{3003}'
            | '\u{3008}'..='\u{3011}' | '\u{3014}'..='\u{301F}' | '\u{FF01}'..='\u{FF0F}'
            | '\u{FF1A}'..='\u{FF20}' | '\u{FF3B}'..='\u{FF40}' | '\u{FF5B}'..='\u{FF65}')
}

fn find_seq(cs: &[char], from: usize, pat: &[char], same_line: bool) -> Option<usize> {
    let mut j = from;
    while j + pat.len() <= cs.len() {
        if same_line && cs[j] == '\n' {
            return None;
        }
        if cs[j..j + pat.len()] == *pat {
            return Some(j);
        }
        j += 1;
    }
    None
}

fn starts_with_at(cs: &[char], i: usize, pat: &str) -> bool {
    let mut j = i;
    for c in pat.chars() {
        if cs.get(j) != Some(&c) {
            return false;
        }
        j += 1;
    }
    true
}

fn run_len(cs: &[char], i: usize) -> usize {
    cs[i..].iter().take_while(|&&c| c == cs[i]).count()
}

/// `[文字](地址)`：返回（地址，] 的位置，整个链接结束的位置）。带标题的、引用式的不认
fn try_link(cs: &[char], i: usize) -> Option<(String, usize, usize)> {
    let n = cs.len();
    let mut depth = 0;
    let mut j = i;
    loop {
        j += 1;
        match *cs.get(j)? {
            '\\' => j += 1,
            '[' => depth += 1,
            ']' if depth == 0 => break,
            ']' => depth -= 1,
            _ => {}
        }
    }
    if j == i + 1 || cs.get(j + 1) != Some(&'(') {
        return None;
    }
    let mut k = j + 2;
    while k < n && is_ws(cs[k]) {
        k += 1;
    }
    let href: String;
    if cs.get(k) == Some(&'<') {
        let end = find_seq(cs, k + 1, &['>'], true)?;
        href = cs[k + 1..end].iter().collect();
        k = end + 1;
    } else {
        let from = k;
        let mut parens = 0;
        while k < n {
            let c = cs[k];
            if c.is_whitespace() {
                break;
            }
            if c == '(' {
                parens += 1;
            } else if c == ')' {
                if parens == 0 {
                    break;
                }
                parens -= 1;
            } else if c == '\\' && k + 1 < n {
                k += 1;
            }
            k += 1;
        }
        href = cs[from..k.min(n)].iter().collect();
    }
    while k < n && is_ws(cs[k]) {
        k += 1;
    }
    if href.is_empty() || cs.get(k) != Some(&')') {
        return None;
    }
    Some((href, j, k + 1))
}

/// 裸网址到哪为止（网址里的下划线不能被当成斜体）
fn bare_url_end(cs: &[char], i: usize) -> usize {
    let mut j = i;
    while j < cs.len() && cs[j].is_ascii() && !cs[j].is_ascii_whitespace() && cs[j] != '<' && cs[j] != '>' {
        j += 1;
    }
    loop {
        let Some(&last) = j.checked_sub(1).and_then(|p| cs.get(p)) else { break };
        let unbalanced_paren = last == ')' && cs[i..j].iter().filter(|&&c| c == ')').count() > cs[i..j].iter().filter(|&&c| c == '(').count();
        if j > i && ("?!.,:;*_~'\"`]".contains(last) || unbalanced_paren) {
            j -= 1;
        } else {
            break;
        }
    }
    j
}

/// 一段不认识的行内语法从 i 开始到哪结束（原样留成文字，里面的 * _ 不算强调）
fn literal_span_end(cs: &[char], i: usize) -> Option<usize> {
    let n = cs.len();
    let next = cs.get(i + 1).copied();
    match cs[i] {
        '[' if next == Some('[') => find_seq(cs, i + 2, &[']', ']'], true).map(|j| j + 2),
        '[' if next == Some('^') => find_seq(cs, i + 2, &[']'], true).map(|j| j + 1),
        '$' if next == Some('$') => find_seq(cs, i + 2, &['$', '$'], true).map(|j| j + 2),
        '$' if next.map_or(false, |c| !c.is_whitespace()) => {
            let mut j = i + 1;
            while j < n && cs[j] != '\n' {
                if cs[j] == '\\' {
                    j += 2;
                    continue;
                }
                let closes = cs[j] == '$' && j > i + 1 && !cs[j - 1].is_whitespace() && !cs.get(j + 1).map_or(false, char::is_ascii_digit);
                if closes {
                    return Some(j + 1);
                }
                j += 1;
            }
            None
        }
        '%' if next == Some('%') => find_seq(cs, i + 2, &['%', '%'], false).map(|j| j + 2),
        '<' if next.map_or(false, |c| c.is_ascii_alphabetic() || c == '/' || c == '!') => {
            let end = find_seq(cs, i + 1, &['>'], true)?;
            if cs[i + 1..end].contains(&'<') {
                None
            } else {
                Some(end + 1)
            }
        }
        'h' if (starts_with_at(cs, i, "http://") || starts_with_at(cs, i, "https://")) && (i == 0 || !cs[i - 1].is_alphanumeric()) => {
            let end = bare_url_end(cs, i);
            (end > i + 7).then_some(end)
        }
        _ => None,
    }
}

fn tokenize(cs: &[char]) -> Vec<Seg> {
    let n = cs.len();
    let mut segs: Vec<Seg> = Vec::new();
    let mut buf = String::new();
    let mut i = 0;
    fn flush(buf: &mut String, segs: &mut Vec<Seg>) {
        if !buf.is_empty() {
            segs.push(Seg::Text { text: std::mem::take(buf), styles: Styles::default() });
        }
    }
    while i < n {
        let c = cs[i];
        if c == '\\' {
            // 反斜杠转义：两个字符都原样留着，后面那个不再当标记
            buf.push(c);
            i += 1;
            if i < n && cs[i].is_ascii_punctuation() {
                buf.push(cs[i]);
                i += 1;
            }
            continue;
        }
        if c == '`' {
            let run = run_len(cs, i);
            let mut j = i + run;
            let mut close = None;
            while j < n {
                if cs[j] == '`' {
                    let len = run_len(cs, j);
                    if len == run {
                        close = Some(j);
                        break;
                    }
                    j += len;
                } else {
                    j += 1;
                }
            }
            if let Some(j) = close {
                flush(&mut buf, &mut segs);
                let mut inner: String = cs[i + run..j].iter().collect();
                if inner.len() >= 2 && inner.starts_with(' ') && inner.ends_with(' ') && !inner.trim().is_empty() {
                    inner = inner[1..inner.len() - 1].to_string();
                }
                segs.push(Seg::Text { text: inner, styles: Styles { code: true, ..Styles::default() } });
                i = j + run;
            } else {
                buf.extend(&cs[i..i + run]);
                i += run;
            }
            continue;
        }
        if let Some(end) = literal_span_end(cs, i) {
            buf.extend(&cs[i..end]);
            i = end;
            continue;
        }
        if c == '[' {
            if let Some((href, text_end, end)) = try_link(cs, i) {
                if i > 0 && cs[i - 1] == '!' {
                    // 行内的图片：原样留着
                    buf.extend(&cs[i..end]);
                } else {
                    flush(&mut buf, &mut segs);
                    segs.push(Seg::Link { href, content: resolve(tokenize(&cs[i + 1..text_end])) });
                }
                i = end;
                continue;
            }
        }
        if c == '*' || c == '_' || c == '~' {
            let run = run_len(cs, i);
            let prev = if i == 0 { ' ' } else { cs[i - 1] };
            let next = cs.get(i + run).copied().unwrap_or(' ');
            if c == '~' && run != 2 {
                buf.extend(&cs[i..i + run]);
                i += run;
                continue;
            }
            let left = !next.is_whitespace() && (!is_punct(next) || prev.is_whitespace() || is_punct(prev));
            let right = !prev.is_whitespace() && (!is_punct(prev) || next.is_whitespace() || is_punct(next));
            let (open, close) = if c == '_' {
                (left && (!right || is_punct(prev)), right && (!left || is_punct(next)))
            } else {
                (left, right)
            };
            flush(&mut buf, &mut segs);
            segs.push(Seg::Delim { ch: c, count: run, orig: run, open, close, active: true, styles: Styles::default() });
            i += run;
            continue;
        }
        buf.push(c);
        i += 1;
    }
    flush(&mut buf, &mut segs);
    segs
}

fn add_style(seg: &mut Seg, apply: &dyn Fn(&mut Styles)) {
    match seg {
        Seg::Text { styles, .. } | Seg::Delim { styles, .. } => apply(styles),
        Seg::Link { content, .. } => content.iter_mut().for_each(|s| add_style(s, apply)),
    }
}

/// 给成对的 * _ ~ 配对（CommonMark 的做法），配上的把中间那些片段加上样式；没配上的留成文字
fn resolve(mut segs: Vec<Seg>) -> Vec<Seg> {
    for c in 0..segs.len() {
        loop {
            let (ch, c_count, c_orig, c_both) = match &segs[c] {
                Seg::Delim { ch, count, orig, open, close: true, active: true, .. } if *count > 0 => (*ch, *count, *orig, *open),
                _ => break,
            };
            let opener = (0..c).rev().find(|&o| match &segs[o] {
                Seg::Delim { ch: och, count, orig, open: true, close, active: true, .. } if *och == ch && *count > 0 => {
                    let rule_of_three = (c_both || *close) && (orig + c_orig) % 3 == 0 && !(orig % 3 == 0 && c_orig % 3 == 0);
                    ch == '~' || !rule_of_three
                }
                _ => false,
            });
            let Some(o) = opener else { break };
            let o_count = match &segs[o] {
                Seg::Delim { count, .. } => *count,
                _ => 0,
            };
            let used = if ch == '~' || (o_count >= 2 && c_count >= 2) { 2 } else { 1 };
            let apply: &dyn Fn(&mut Styles) = match (ch, used) {
                ('~', _) => &|s| s.strike = true,
                (_, 2) => &|s| s.bold = true,
                _ => &|s| s.italic = true,
            };
            for seg in &mut segs[o + 1..c] {
                add_style(seg, apply);
                if let Seg::Delim { active, .. } = seg {
                    *active = false;
                }
            }
            for idx in [o, c] {
                if let Seg::Delim { count, .. } = &mut segs[idx] {
                    *count -= used;
                }
            }
        }
    }
    // 没用完的标记变回文字，相邻同样式的文字并成一片
    let mut out: Vec<Seg> = Vec::new();
    for seg in segs {
        let seg = match seg {
            Seg::Delim { ch, count, styles, .. } => {
                if count == 0 {
                    continue;
                }
                Seg::Text { text: ch.to_string().repeat(count), styles }
            }
            other => other,
        };
        if let (Seg::Text { text, styles }, Some(Seg::Text { text: last_text, styles: last_styles })) = (&seg, out.last_mut()) {
            if styles == last_styles {
                last_text.push_str(text);
                continue;
            }
        }
        out.push(seg);
    }
    out
}

fn segs_to_json(segs: &[Seg]) -> Vec<Value> {
    segs.iter()
        .filter_map(|seg| match seg {
            Seg::Text { text, styles } => Some(json!({ "type": "text", "text": text, "styles": styles.to_json() })),
            Seg::Link { href, content } => Some(json!({ "type": "link", "href": href, "content": segs_to_json(content) })),
            Seg::Delim { .. } => None,
        })
        .collect()
}

fn parse_inlines(text: &str) -> Vec<Value> {
    if text.is_empty() {
        return Vec::new();
    }
    let cs: Vec<char> = text.chars().collect();
    segs_to_json(&resolve(tokenize(&cs)))
}

// ───────────────────────── 写回 Markdown ─────────────────────────

const STYLE_ORDER: [(&str, &str); 3] = [("strike", "~~"), ("bold", "**"), ("italic", "*")];

fn wants(styles: Styles, name: &str) -> bool {
    match name {
        "strike" => styles.strike,
        "bold" => styles.bold,
        _ => styles.italic,
    }
}

fn code_span(text: &str) -> String {
    let mut longest = 0;
    let mut current = 0;
    for c in text.chars() {
        current = if c == '`' { current + 1 } else { 0 };
        longest = longest.max(current);
    }
    let ticks = "`".repeat(longest + 1);
    let pad = text.starts_with('`') || text.ends_with('`') || (text.starts_with(' ') && text.ends_with(' ') && !text.trim().is_empty());
    if pad {
        format!("{ticks} {text} {ticks}")
    } else {
        format!("{ticks}{text}{ticks}")
    }
}

/// 一串行内内容写成 Markdown。文字原样写，不转义；样式两头的空白挪到标记外面
fn inlines_to_md(content: Option<&Value>) -> String {
    let mut out = String::new();
    let mut stack: Vec<(&str, &str)> = Vec::new();
    let mut pending_ws = String::new();
    let close_all = |stack: &mut Vec<(&str, &str)>, out: &mut String| {
        while let Some((_, mark)) = stack.pop() {
            out.push_str(mark);
        }
    };
    for node in content.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        match node.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                let text = node.get("text").and_then(Value::as_str).unwrap_or("");
                let styles = Styles::from_json(node.get("styles"));
                let (lead, core, trail) = if styles.code {
                    ("", text, "")
                } else {
                    let core_start = text.len() - text.trim_start().len();
                    let core_end = text.trim_end().len().max(core_start);
                    (&text[..core_start], &text[core_start..core_end], &text[core_end..])
                };
                // 这一片不带的样式先收尾（收尾标记写在攒着的空白前面）
                while stack.iter().any(|(name, _)| !wants(styles, name)) {
                    if let Some((_, mark)) = stack.pop() {
                        out.push_str(mark);
                    }
                }
                if core.is_empty() {
                    pending_ws.push_str(text);
                    continue;
                }
                out.push_str(&std::mem::take(&mut pending_ws));
                out.push_str(lead);
                for (name, mark) in STYLE_ORDER {
                    if wants(styles, name) && !stack.iter().any(|(n, _)| *n == name) {
                        stack.push((name, mark));
                        out.push_str(mark);
                    }
                }
                if styles.code {
                    out.push_str(&code_span(core));
                } else {
                    out.push_str(core);
                }
                pending_ws.push_str(trail);
            }
            "link" => {
                close_all(&mut stack, &mut out);
                out.push_str(&std::mem::take(&mut pending_ws));
                let href = node.get("href").and_then(Value::as_str).unwrap_or("");
                let inner = inlines_to_md(node.get("content"));
                out.push_str(&format!("[{inner}]({})", link_target(href)));
            }
            // 别的行内件（页面提及、锚点引用、批注图标）只存在数据库里，md 里写不出来
            _ => {}
        }
    }
    close_all(&mut stack, &mut out);
    out.push_str(&pending_ws);
    out
}

fn link_target(url: &str) -> String {
    if url.contains(|c: char| c.is_whitespace() || c == '(' || c == ')') {
        format!("<{url}>")
    } else {
        url.to_string()
    }
}

fn content_text(block: &Value) -> String {
    block
        .get("content")
        .and_then(Value::as_array)
        .map(|nodes| nodes.iter().filter_map(|n| n.get("text").and_then(Value::as_str)).collect::<String>())
        .unwrap_or_default()
}

fn prop_str<'a>(block: &'a Value, name: &str) -> &'a str {
    block.get("props").and_then(|p| p.get(name)).and_then(Value::as_str).unwrap_or("")
}

fn prop_u64(block: &Value, name: &str) -> Option<u64> {
    block.get("props").and_then(|p| p.get(name)).and_then(Value::as_u64)
}

fn children_of(block: &Value) -> &[Value] {
    block.get("children").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// 没有文字也没有子块的段落：md 里表示不了（编辑器末尾总带一个），写回时跳过
fn is_empty_paragraph(block: &Value) -> bool {
    block_type(block) == T_PARAGRAPH && inlines_to_md(block.get("content")).trim().is_empty() && children_of(block).is_empty()
}

/// 一格写成 md。格子可能是 tableCell 对象，也可能直接是一串行内内容（旧格式）
fn cell_md(cell: &Value) -> String {
    let content = if cell.is_array() { Some(cell) } else { cell.get("content") };
    inlines_to_md(content).replace('|', "\\|").replace('\n', "<br>")
}

fn cell_inlines(cell: &Value) -> &[Value] {
    let content = if cell.is_array() { Some(cell) } else { cell.get("content") };
    content.and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn table_rows(block: &Value) -> &[Value] {
    block.get("content").and_then(|c| c.get("rows")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn row_cells(row: &Value) -> &[Value] {
    row.get("cells").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// 一格的内容（文字 + 样式）规范化后的样子，用来比这一格变没变
fn cell_key(cell: Option<&Value>) -> String {
    let mut out = String::new();
    canonical(&normal_inlines(cell.map(cell_inlines).unwrap_or(&[])), &mut out);
    out
}

fn row_keys(row: &Value, columns: usize) -> Vec<String> {
    let cells = row_cells(row);
    (0..columns).map(|k| cell_key(cells.get(k))).collect()
}

/// 这张表的行原来是怎么写的：两头有没有 |、| 两边有没有空格、行首缩进
struct RowStyle<'a> {
    indent: &'a str,
    lead: bool,
    trail: bool,
    spaced: bool,
}

fn row_style(line: &str) -> RowStyle<'_> {
    let (_, bytes) = indent_of(line);
    let text = trim_ws(line);
    RowStyle {
        indent: &line[..bytes],
        lead: text.starts_with('|'),
        trail: text.ends_with('|') && !text.ends_with("\\|"),
        spaced: text.contains("| ") || text.contains(" |"),
    }
}

fn styled_row(row: &Value, columns: usize, style: &RowStyle) -> String {
    let mut cells: Vec<String> = row_cells(row).iter().map(cell_md).collect();
    cells.resize(columns, String::new());
    // 两头不写 | 的写法，碰上头尾是空格子或只有一列就认不回来了，这一行两头都写
    let edge_empty = cells.first().map_or(true, String::is_empty) || cells.last().map_or(true, String::is_empty);
    let both = columns == 1 || edge_empty;
    let gap = if style.spaced { " " } else { "" };
    let mut out = String::from(style.indent);
    if style.lead || both {
        out.push('|');
        out.push_str(gap);
    }
    out.push_str(&cells.join(&format!("{gap}|{gap}")));
    if style.trail || both {
        out.push_str(gap);
        out.push('|');
    }
    out
}

/// 表格改了几个格子：只重写变了的那几行，别的行、分隔行照原文一个字节不动。
/// 返回整块的新原文（含原来的尾随空行）。拿不准就返回 None，由调用方整张表重写：
///   原文认不成一张表、列数变了、表头的对齐变了、拼出来再读回去和新块对不上
fn patch_table(block: &Value, src: &str, newline: &str) -> Option<String> {
    let old_doc = parse(src);
    if !old_doc.front.is_empty() || old_doc.blocks.len() != 1 || block_type(&old_doc.blocks[0].block) != T_TABLE {
        return None;
    }
    let old_rows = table_rows(&old_doc.blocks[0].block);
    let new_rows = table_rows(block);
    let columns = row_cells(old_rows.first()?).len();
    if new_rows.is_empty() || new_rows.iter().map(|r| row_cells(r).len()).max() != Some(columns) {
        return None;
    }
    let align = |row: &Value, k: usize| -> String {
        let value = row_cells(row).get(k).map(|cell| prop_str(cell, "textAlignment")).unwrap_or("");
        (if value.is_empty() { "left" } else { value }).to_string()
    };
    if (0..columns).any(|k| align(&old_rows[0], k) != align(&new_rows[0], k)) {
        return None;
    }
    // 原文的行：第 0 行表头、第 1 行分隔行、后面每行一条数据
    let lines = split_lines(src);
    let table_len = old_rows.len() + 1;
    if lines.len() < table_len {
        return None;
    }
    let line_end = |i: usize| -> &str {
        let from = lines[i].0 + lines[i].1.len();
        &src[from..lines.get(i + 1).map_or(src.len(), |(pos, _)| *pos)]
    };
    let old_line = |row: usize| if row == 0 { 0 } else { row + 1 };

    // 新的每一行去原表里找「各格内容（文字和样式）都一样」的那一行，找到就用它的原文：
    // 先看同一个位置的，不是再按顺序找还没用过的第一行。表头只和表头对。找不到的（改过的、新加的）重写
    let old_keys: Vec<Vec<String>> = old_rows.iter().map(|r| row_keys(r, columns)).collect();
    let mut used = vec![false; old_rows.len()];
    let style = row_style(lines[0].1);
    let mut pieces: Vec<(String, &str)> = Vec::new();
    for (n, row) in new_rows.iter().enumerate() {
        let keys = row_keys(row, columns);
        let reuse = if n == 0 {
            (old_keys[0] == keys).then_some(0)
        } else if n < old_rows.len() && !used[n] && old_keys[n] == keys {
            Some(n)
        } else {
            (1..old_rows.len()).find(|&o| !used[o] && old_keys[o] == keys)
        };
        match reuse {
            Some(o) => {
                used[o] = true;
                pieces.push((lines[old_line(o)].1.to_string(), line_end(old_line(o))));
            }
            None => pieces.push((styled_row(row, columns, &style), "")),
        }
        if n == 0 {
            pieces.push((lines[1].1.to_string(), line_end(1)));
        }
    }
    let mut out = String::new();
    let last = pieces.len() - 1;
    for (k, (text, end)) in pieces.iter().enumerate() {
        out.push_str(text);
        if k < last {
            out.push_str(if end.is_empty() { newline } else { end });
        }
    }
    out.push_str(line_end(table_len - 1));
    out.push_str(&src[lines.get(table_len).map_or(src.len(), |(pos, _)| *pos)..]);

    // 兜底：拼出来的再读一遍，得是同一张表
    let check = parse(&out);
    let ok = check.front.is_empty()
        && check.blocks.len() == 1
        && block_type(&check.blocks[0].block) == T_TABLE
        && table_rows(&check.blocks[0].block).iter().map(|r| row_keys(r, columns)).collect::<Vec<_>>()
            == new_rows.iter().map(|r| row_keys(r, columns)).collect::<Vec<_>>();
    ok.then_some(out)
}

fn table_lines(block: &Value) -> Vec<String> {
    let rows = block.get("content").and_then(|c| c.get("rows")).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let cells_of = |row: &Value| -> Vec<Value> { row.get("cells").and_then(Value::as_array).cloned().unwrap_or_default() };
    let columns = rows.iter().map(|r| cells_of(r).len()).max().unwrap_or(0);
    if columns == 0 {
        return Vec::new();
    }
    let row_line = |row: &Value| -> String {
        let mut cells: Vec<String> = cells_of(row).iter().map(cell_md).collect();
        cells.resize(columns, String::new());
        format!("| {} |", cells.join(" | "))
    };
    let header = cells_of(&rows[0]);
    let delimiter: Vec<&str> = (0..columns)
        .map(|k| match header.get(k).map(|cell| prop_str(cell, "textAlignment")).unwrap_or("") {
            "center" => ":---:",
            "right" => "---:",
            _ => "---",
        })
        .collect();
    let mut lines = vec![row_line(&rows[0]), format!("| {} |", delimiter.join(" | "))];
    lines.extend(rows[1..].iter().map(row_line));
    lines
}

fn code_lines(block: &Value) -> Vec<String> {
    let text = content_text(block);
    let longest = text
        .lines()
        .map(|l| l.trim_start().bytes().take_while(|&b| b == b'`').count())
        .max()
        .unwrap_or(0);
    let fence = "`".repeat(longest.max(2) + 1);
    let language = prop_str(block, "language");
    let language = if language == DEFAULT_LANGUAGE { "" } else { language };
    let mut lines = vec![format!("{fence}{language}")];
    if !text.is_empty() {
        lines.extend(text.split('\n').map(str::to_string));
    }
    lines.push(fence);
    lines
}

/// 一个块自己的那几行（不含子块）。number = 有序列表项的编号；hashes = 标题写几个 #
fn own_lines(block: &Value, number: u64, hashes: Option<usize>) -> Vec<String> {
    let kind = block_type(block);
    let text = || inlines_to_md(block.get("content"));
    let split = |s: String| -> Vec<String> { s.split('\n').map(str::to_string).collect() };
    match kind {
        T_HEADING => {
            let level = prop_u64(block, "level").unwrap_or(1).clamp(1, 6) as usize;
            let hashes = hashes.unwrap_or(level);
            vec![format!("{} {}", "#".repeat(hashes), text().replace('\n', " ")).trim_end().to_string()]
        }
        T_QUOTE => split(text()).into_iter().map(|l| if l.is_empty() { ">".to_string() } else { format!("> {l}") }).collect(),
        T_BULLET | T_NUMBERED | T_CHECK => {
            let (marker, pad) = match kind {
                T_NUMBERED => (format!("{number}. "), number.to_string().len() + 2),
                T_CHECK => {
                    let done = block.get("props").and_then(|p| p.get("checked")).and_then(Value::as_bool).unwrap_or(false);
                    ((if done { "- [x] " } else { "- [ ] " }).to_string(), 2)
                }
                _ => ("- ".to_string(), 2),
            };
            split(text())
                .into_iter()
                .enumerate()
                .map(|(k, l)| if k == 0 { format!("{marker}{l}").trim_end().to_string() } else { format!("{}{l}", " ".repeat(pad)) })
                .collect()
        }
        T_TABLE => table_lines(block),
        T_CODE => code_lines(block),
        T_IMAGE => {
            let caption = prop_str(block, "caption");
            let title = if caption.is_empty() { String::new() } else { format!(" \"{caption}\"") };
            vec![format!("![{}]({}{title})", prop_str(block, "name"), link_target(prop_str(block, "url")))]
        }
        T_DIVIDER => vec!["---".to_string()],
        T_RAW => split(content_text(block)),
        // 段落，以及不认识的块：有行内内容就按段落写
        _ => split(text()),
    }
}

/// 两个挨着的块之间要不要隔一个空行。cur_is_src = 后一个是没改过的原文
/// 对「原文里本来就能不隔空行挨着」的组合必须返回 false，否则没改过的文件写回去会多出空行
fn needs_blank(prev: &str, cur: &str, cur_lines: &[&str], cur_is_src: bool) -> bool {
    if is_list_type(prev) && is_list_type(cur) {
        return false;
    }
    if !cur_is_src {
        return !matches!(prev, T_HEADING | T_DIVIDER | T_CODE);
    }
    // 前一块的最后一行会把后面的普通行吸进去的几种
    let absorbs = is_para_like(prev) || prev == T_QUOTE || is_list_type(prev) || prev == T_TABLE;
    if !absorbs {
        return false;
    }
    if is_para_like(cur) || (prev == T_QUOTE && cur == T_QUOTE) || (prev == T_TABLE && cur == T_TABLE) {
        return true;
    }
    let Some(first) = cur_lines.first() else { return false };
    if is_para_like(prev) && setext_underline(first).is_some() {
        return true;
    }
    !interrupts(cur_lines, 0, 0)
}

/// 一个块连同子块的全部行（末尾不带空行）
fn block_lines(block: &Value, number: u64, hashes: Option<usize>) -> Vec<String> {
    let kind = block_type(block);
    let mut lines = own_lines(block, number, hashes);
    let nested = is_list_type(kind);
    let mut prev_kind = kind.to_string();
    let mut prev_number: Option<u64> = None;
    for child in children_of(block) {
        if is_empty_paragraph(child) {
            continue;
        }
        let child_kind = block_type(child);
        let child_number = if child_kind == T_NUMBERED {
            prev_number.map(|n| n + 1).or_else(|| prop_u64(child, "start")).unwrap_or(1)
        } else {
            0
        };
        prev_number = (child_kind == T_NUMBERED).then_some(child_number);
        let child_lines = block_lines(child, child_number, None);
        let refs: Vec<&str> = child_lines.iter().map(String::as_str).collect();
        // 列表项的子块缩进写在它下面；别的块 md 里没法嵌套，子块平铺在后面
        if !nested || needs_blank(&prev_kind, child_kind, &refs, false) {
            lines.push(String::new());
        }
        for line in child_lines {
            lines.push(if nested && !line.is_empty() { format!("{CHILD_INDENT}{line}") } else { line });
        }
        prev_kind = child_kind.to_string();
    }
    lines
}

/// 把一个块重新写成 Markdown（用于被改过的块和新块），末尾带一个空行
pub fn serialize_block(block: &Value, newline: &str) -> String {
    let number = prop_u64(block, "start").unwrap_or(1);
    let mut out = block_lines(block, number, None).join(newline);
    out.push_str(newline);
    out.push_str(newline);
    out
}

/// 原文里最后一行内容之后的部分（那一行的行尾符 + 尾随空行）
fn trailing_of(src: &str) -> &str {
    let content_end = src.trim_end_matches(|c: char| c == ' ' || c == '\t' || c == '\r' || c == '\n').len();
    let rest = &src[content_end..];
    let skip = rest.find(|c: char| c == '\r' || c == '\n').unwrap_or(rest.len());
    &rest[skip..]
}

fn ends_with_blank_line(out: &str) -> bool {
    out.ends_with("\n\n") || out.ends_with("\n\r\n")
}

/// 整篇写回。stored = 上次 parse 时每个块 id 对应的（指纹，原文）
///   · id 在 stored 里且指纹没变 → 原样输出存着的原文
///   · 改过的块 → 重新写，后面的空行沿用它原来的（表格只重写变了的那几行，见 patch_table）；新块 → 后面隔一个空行（紧挨着的列表项之间不隔）
///   · 空段落跳过；两块之间缺了必要的空行就补上（比如中间的块被删了，前后两段会粘成一段）
pub fn render(front: &str, blocks: &[Value], stored: &HashMap<String, (String, String)>, newline: &str) -> String {
    let kept: Vec<&Value> = blocks.iter().filter(|b| !is_empty_paragraph(b)).collect();
    let mut out = String::from(front);
    let mut prev_kind: Option<&str> = None;
    let mut prev_number: Option<u64> = None;
    for (idx, block) in kept.iter().enumerate() {
        let kind = block_type(block);
        let old = block.get("id").and_then(Value::as_str).and_then(|id| stored.get(id));
        let unchanged = old.filter(|(print, _)| *print == fingerprint(block));
        let (piece, number) = match (unchanged, old) {
            (Some((_, src)), _) => {
                let number = src.lines().next().and_then(list_marker).and_then(|m| m.ordered);
                (src.clone(), number)
            }
            (None, old) => {
                let number = prev_number.map(|n| n + 1).or_else(|| prop_u64(block, "start")).unwrap_or(1);
                // 四级以上的标题在编辑器里是三级：改了字也留着原来的 # 个数
                let hashes = old.filter(|_| kind == T_HEADING && prop_u64(block, "level") == Some(MAX_HEADING_LEVEL as u64)).and_then(|(_, src)| {
                    atx_heading(src.lines().next().unwrap_or("")).map(|(level, _)| level).filter(|l| *l > MAX_HEADING_LEVEL)
                });
                // 表格只重写变了的行
                let patched = old.filter(|_| kind == T_TABLE).and_then(|(_, src)| patch_table(block, src, newline));
                let whole = patched.is_some();
                let mut text = patched.unwrap_or_else(|| block_lines(block, number, hashes).join(newline));
                match old {
                    Some(_) if whole => {}
                    Some((_, src)) => text.push_str(trailing_of(src)),
                    None => {
                        let next_kind = kept.get(idx + 1).map(|b| block_type(b));
                        text.push_str(newline);
                        let tight = is_list_type(kind) && next_kind.map_or(false, is_list_type);
                        if next_kind.is_some() && !tight {
                            text.push_str(newline);
                        }
                    }
                }
                (text, (kind == T_NUMBERED).then_some(number))
            }
        };
        let bare = out.trim_start_matches(BOM);
        if !bare.is_empty() && !out.ends_with('\n') {
            out.push_str(newline);
        }
        if let Some(prev) = prev_kind {
            let piece_lines: Vec<&str> = piece.lines().collect();
            if needs_blank(prev, kind, &piece_lines, unchanged.is_some()) && !ends_with_blank_line(&out) {
                out.push_str(newline);
            }
        }
        out.push_str(&piece);
        prev_kind = Some(kind);
        prev_number = if kind == T_NUMBERED { number } else { None };
    }
    out
}

// ───────────────────────── 指纹 ─────────────────────────

fn is_db_only_style(name: &str) -> bool {
    DB_ONLY_STYLES.contains(&name) || name.starts_with(DB_ONLY_STYLE_PREFIX)
}

fn is_default_prop(name: &str, value: &Value) -> bool {
    match name {
        "backgroundColor" | "textColor" => value == "default",
        "textAlignment" => value == "left",
        "level" | "colspan" | "rowspan" => value == 1,
        "isToggleable" | "checked" => value == false,
        "showPreview" => value == true,
        "language" => value == DEFAULT_LANGUAGE,
        "caption" | "name" | "url" => value == "",
        _ => value.is_null(),
    }
}

fn normal_props(props: Option<&Value>) -> Value {
    let mut out = Map::new();
    if let Some(Value::Object(map)) = props {
        for (name, value) in map {
            if !is_default_prop(name, value) {
                out.insert(name.clone(), value.clone());
            }
        }
    }
    Value::Object(out)
}

fn normal_styles(styles: Option<&Value>) -> Value {
    let mut out = Map::new();
    if let Some(Value::Object(map)) = styles {
        for (name, value) in map {
            let off = value.is_null() || value == false || value == "default";
            if !off && !is_db_only_style(name) {
                out.insert(name.clone(), value.clone());
            }
        }
    }
    Value::Object(out)
}

fn normal_inlines(content: &[Value]) -> Value {
    let mut out: Vec<Value> = Vec::new();
    for node in content {
        let kind = node.get("type").and_then(Value::as_str).unwrap_or("");
        match kind {
            "text" => {
                let text = node.get("text").and_then(Value::as_str).unwrap_or("");
                if text.is_empty() {
                    continue;
                }
                let styles = normal_styles(node.get("styles"));
                if let Some(last) = out.last_mut() {
                    if last.get("s") == Some(&styles) {
                        let joined = format!("{}{text}", last["t"].as_str().unwrap_or(""));
                        last["t"] = Value::String(joined);
                        continue;
                    }
                }
                out.push(json!({ "t": text, "s": styles }));
            }
            "link" => {
                let inner = node.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                out.push(json!({ "href": node.get("href").cloned().unwrap_or(Value::Null), "c": normal_inlines(inner) }));
            }
            _ if DB_ONLY_INLINE.contains(&kind) => {}
            _ => out.push(json!({ "x": kind, "p": normal_props(node.get("props")) })),
        }
    }
    Value::Array(out)
}

fn normal_block(block: &Value) -> Value {
    let content = match block.get("content") {
        Some(Value::Array(nodes)) => normal_inlines(nodes),
        Some(Value::Object(table)) => {
            // 表格：只看每格的内容和非默认属性（列宽、表头行数 md 里存不了，不算改动）
            let rows = table.get("rows").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
            let normal_rows: Vec<Value> = rows
                .iter()
                .map(|row| {
                    let cells = row.get("cells").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                    Value::Array(
                        cells
                            .iter()
                            .map(|cell| match cell {
                                Value::Array(nodes) => json!({ "c": normal_inlines(nodes), "p": {} }),
                                _ => {
                                    let nodes = cell.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                                    json!({ "c": normal_inlines(nodes), "p": normal_props(cell.get("props")) })
                                }
                            })
                            .collect(),
                    )
                })
                .collect();
            Value::Array(normal_rows)
        }
        Some(other) => other.clone(),
        None => Value::Null,
    };
    json!({
        "type": block_type(block),
        "p": normal_props(block.get("props")),
        "c": content,
        "k": children_of(block).iter().map(normal_block).collect::<Vec<_>>(),
    })
}

/// 键按字典序写出，不依赖 serde_json 的键顺序
fn canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (n, key) in keys.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                out.push_str(&Value::String((*key).clone()).to_string());
                out.push(':');
                canonical(&map[*key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (n, item) in items.iter().enumerate() {
                if n > 0 {
                    out.push(',');
                }
                canonical(item, out);
            }
            out.push(']');
        }
        other => out.push_str(&other.to_string()),
    }
}

/// 一个块的「内容指纹」，用来判断它有没有被改过。
/// 不看：id（包括子块的）、等于默认值的 props、只存在数据库里的行内样式和批注图标、相邻同样式文字怎么分片、表格的列宽。
/// 用 SHA-256 而不是标准库的哈希：指纹会存下来，换了 Rust 版本也得算出同一个值
pub fn fingerprint(block: &Value) -> String {
    let mut text = String::new();
    canonical(&normal_block(block), &mut text);
    Sha256::digest(text.as_bytes()).iter().take(16).map(|b| format!("{b:02x}")).collect()
}

// ───────────────────────── 测试 ─────────────────────────

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn blocks_of(doc: &ParsedDoc) -> Vec<Value> {
        doc.blocks.iter().map(|b| b.block.clone()).collect()
    }

    fn kinds(doc: &ParsedDoc) -> Vec<String> {
        doc.blocks.iter().map(|b| block_type(&b.block).to_string()).collect()
    }

    fn joined(doc: &ParsedDoc) -> String {
        let mut out = doc.front.clone();
        doc.blocks.iter().for_each(|b| out.push_str(&b.src));
        out
    }

    /// 没改过的整篇写回去
    fn rerender(md: &str) -> String {
        let doc = parse(md);
        render(&doc.front, &blocks_of(&doc), &stored_map(&doc), detect_newline(md))
    }

    fn assert_roundtrip(md: &str) {
        let doc = parse(md);
        assert_eq!(joined(&doc), md, "拼接不等于原文");
        assert_eq!(rerender(md), md, "写回不等于原文");
    }

    /// 把第 index 块里的 from 换成 to（只换文字节点），返回新的块列表
    fn edit_text(doc: &ParsedDoc, index: usize, from: &str, to: &str) -> Vec<Value> {
        let mut blocks = blocks_of(doc);
        let nodes = blocks[index]["content"].as_array_mut().expect("这个块没有行内内容");
        let mut hit = false;
        for node in nodes.iter_mut() {
            let text = node["text"].as_str().unwrap_or("").to_string();
            if text.contains(from) {
                node["text"] = json!(text.replacen(from, to, 1));
                hit = true;
                break;
            }
        }
        assert!(hit, "没找到要改的字：{from}");
        blocks
    }

    fn collect_md(dir: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            let shown = path.to_string_lossy().to_string();
            if shown.contains("参考软件设计——人升") || shown.contains("自动化监控报告") {
                continue;
            }
            if path.is_dir() {
                collect_md(&path, out);
            } else if path.extension().map_or(false, |e| e == "md") {
                out.push(path);
            }
        }
    }

    fn first_diff(a: &str, b: &str) -> usize {
        a.bytes().zip(b.bytes()).position(|(x, y)| x != y).unwrap_or(a.len().min(b.len()))
    }

    fn excerpt(text: &str, at: usize) -> String {
        let bytes = text.as_bytes();
        let from = at.saturating_sub(40);
        let to = (at + 40).min(bytes.len());
        String::from_utf8_lossy(&bytes[from..to]).to_string()
    }

    // 1. 仓库 docs/ 下的真实文件：拼接、写回都要和原文逐字节相等（只读）
    #[test]
    fn real_docs_roundtrip_byte_for_byte() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../docs");
        let mut files = Vec::new();
        collect_md(&root, &mut files);
        files.sort();
        assert!(!files.is_empty(), "没找到 docs 下的 md 文件：{}", root.display());

        let mut failures: Vec<String> = Vec::new();
        let (mut tested, mut total_blocks, mut raw_blocks, mut stable, mut unstable) = (0, 0, 0, 0, 0);
        let mut unstable_samples: Vec<String> = Vec::new();
        for path in &files {
            let Ok(md) = std::fs::read_to_string(path) else {
                println!("跳过（不是 UTF-8）：{}", path.display());
                continue;
            };
            tested += 1;
            let doc = parse(&md);
            let glued = joined(&doc);
            if glued != md {
                let at = first_diff(&glued, &md);
                failures.push(format!("{} 拼接不等，第 {at} 字节附近：{:?}", path.display(), excerpt(&md, at)));
                continue;
            }
            let newline = detect_newline(&md);
            let written = render(&doc.front, &blocks_of(&doc), &stored_map(&doc), newline);
            if written != md {
                let at = first_diff(&written, &md);
                failures.push(format!("{} 写回不等，第 {at} 字节附近：原文 {:?} / 写回 {:?}", path.display(), excerpt(&md, at), excerpt(&written, at)));
            }
            // 再解析一遍，指纹逐块相同
            let again = parse(&md);
            assert_eq!(doc.blocks.len(), again.blocks.len());
            for (a, b) in doc.blocks.iter().zip(&again.blocks) {
                assert_eq!(fingerprint(&a.block), fingerprint(&b.block), "{} 两次解析指纹不同", path.display());
            }
            // 统计：每块重新写成 md 再解析，是不是还是同一个块（不做断言，只看比例）
            for pb in &doc.blocks {
                total_blocks += 1;
                if block_type(&pb.block) == T_RAW {
                    raw_blocks += 1;
                }
                let back = parse(&serialize_block(&pb.block, "\n"));
                if back.blocks.len() == 1 && fingerprint(&back.blocks[0].block) == fingerprint(&pb.block) {
                    stable += 1;
                } else {
                    unstable += 1;
                    if unstable_samples.len() < 12 {
                        unstable_samples.push(format!("[{}] {:?}", block_type(&pb.block), excerpt(&pb.src, 40)));
                    }
                }
            }
        }
        println!("真实文件往返：一共测了 {tested} 个文件，{} 个不相等", failures.len());
        println!("顶层块 {total_blocks} 个，其中 rawMd {raw_blocks} 个；重写再解析还是同一块的 {stable} 个，不是的 {unstable} 个");
        for sample in &unstable_samples {
            println!("  重写后变了的例子：{sample}");
        }
        assert!(failures.is_empty(), "有文件没能逐字节往返：\n{}", failures.join("\n"));
    }

    // 2. 指纹
    #[test]
    fn fingerprint_is_stable_and_ignores_db_only_marks() {
        let md = "# 标题\n\n一段**示例**文字。\n\n- 甲\n    - 乙\n";
        let (a, b) = (parse(md), parse(md));
        for (x, y) in a.blocks.iter().zip(&b.blocks) {
            assert_ne!(x.block["id"], y.block["id"]);
            assert_eq!(fingerprint(&x.block), fingerprint(&y.block));
        }
        let original = &a.blocks[1].block;
        let print = fingerprint(original);

        // 把一片文字拆成两片，其中一片加上 anchorHl / thoughtHl2，再塞一个批注图标：指纹不变
        let mut marked = original.clone();
        marked["content"] = json!([
            { "type": "text", "text": "一", "styles": { "anchorHl": "anc s1" } },
            { "type": "intent", "props": { "id": "t1" } },
            { "type": "text", "text": "段", "styles": { "thoughtHl2": "t1", "sentenceHl": "s9" } },
            { "type": "text", "text": "示例", "styles": { "bold": true, "thought": "t1" } },
            { "type": "text", "text": "文字。", "styles": {} },
        ]);
        marked["props"]["textAlignment"] = json!("left");
        assert_eq!(fingerprint(&marked), print);

        let mut edited = original.clone();
        edited["content"][2]["text"] = json!("文字！");
        assert_ne!(fingerprint(&edited), print);

        let mut restyled = original.clone();
        restyled["props"]["textAlignment"] = json!("center");
        assert_ne!(fingerprint(&restyled), print);

        // 子块的 id 不算，子块的字算
        let mut list = a.blocks[2].block.clone();
        let list_print = fingerprint(&list);
        list["children"][0]["id"] = json!("别的-id");
        assert_eq!(fingerprint(&list), list_print);
        list["children"][0]["content"][0]["text"] = json!("丙");
        assert_ne!(fingerprint(&list), list_print);
    }

    // 3. 每种块各一个小例子
    #[test]
    fn parses_headings_and_paragraphs() {
        let doc = parse("# 一\n\n## 二\n\n#### 四\n\n普通段落\n第二行\n\n下划线标题\n===\n");
        assert_eq!(kinds(&doc), ["heading", "heading", "heading", "paragraph", "heading"]);
        assert_eq!(doc.blocks[0].block["props"]["level"], 1);
        assert_eq!(doc.blocks[1].block["props"]["level"], 2);
        assert_eq!(doc.blocks[2].block["props"]["level"], 3);
        assert_eq!(doc.blocks[1].block["props"]["isToggleable"], false);
        assert_eq!(doc.blocks[3].block["content"][0]["text"], "普通段落\n第二行");
        assert_eq!(doc.blocks[3].block["props"]["textAlignment"], "left");
        assert_eq!(doc.blocks[4].block["content"][0]["text"], "下划线标题");
        for pb in &doc.blocks {
            assert!(Uuid::parse_str(pb.block["id"].as_str().unwrap()).is_ok());
            assert!(pb.block["children"].is_array());
        }
        // 没有空格的 # 是标签，不是标题
        assert_eq!(kinds(&parse("#标签 开头的一段\n")), ["paragraph"]);
    }

    #[test]
    fn parses_inline_styles_and_links() {
        let doc = parse("前**粗**中*斜*后`码`再~~删~~和[链接](https://example.com/a_b)尾\n");
        let content = doc.blocks[0].block["content"].as_array().unwrap();
        let find = |text: &str| content.iter().find(|n| n["text"] == text).unwrap_or_else(|| panic!("没有片段 {text}"));
        assert_eq!(find("粗")["styles"], json!({ "bold": true }));
        assert_eq!(find("斜")["styles"], json!({ "italic": true }));
        assert_eq!(find("码")["styles"], json!({ "code": true }));
        assert_eq!(find("删")["styles"], json!({ "strike": true }));
        assert_eq!(find("前")["styles"], json!({}));
        let link = content.iter().find(|n| n["type"] == "link").unwrap();
        assert_eq!(link["href"], "https://example.com/a_b");
        assert_eq!(link["content"][0]["text"], "链接");

        let both = parse("***又粗又斜*** 和 snake_case_name 和 2 * 3 * 4\n");
        let content = both.blocks[0].block["content"].as_array().unwrap();
        assert_eq!(content[0]["styles"], json!({ "bold": true, "italic": true }));
        assert_eq!(content[1]["text"], " 和 snake_case_name 和 2 * 3 * 4");
    }

    #[test]
    fn parses_quote_and_callout() {
        let doc = parse("> 第一行\n> 第二行\n\n> [!note] 提示\n> 内容\n");
        assert_eq!(kinds(&doc), ["quote", "quote"]);
        assert_eq!(doc.blocks[0].block["content"][0]["text"], "第一行\n第二行");
        assert_eq!(doc.blocks[0].block["props"], json!({ "backgroundColor": "default", "textColor": "default" }));
        assert_eq!(doc.blocks[1].block["content"][0]["text"], "[!note] 提示\n内容");
    }

    #[test]
    fn parses_lists_with_nesting_and_checks() {
        let md = "- 甲\n  - 甲一\n    - 甲一子\n  - 甲二\n- 乙\n\n1. 壹\n2. 贰\n   - 贰下\n\n- [ ] 没做\n- [x] 做了\n\t- [X] 子项\n";
        let doc = parse(md);
        assert_eq!(
            kinds(&doc),
            ["bulletListItem", "bulletListItem", "numberedListItem", "numberedListItem", "checkListItem", "checkListItem"]
        );
        let first = &doc.blocks[0].block;
        assert_eq!(first["content"][0]["text"], "甲");
        assert_eq!(first["children"].as_array().unwrap().len(), 2);
        assert_eq!(first["children"][0]["type"], "bulletListItem");
        assert_eq!(first["children"][0]["children"][0]["content"][0]["text"], "甲一子");
        assert_eq!(first["children"][1]["content"][0]["text"], "甲二");
        assert_eq!(doc.blocks[0].src, "- 甲\n  - 甲一\n    - 甲一子\n  - 甲二\n");
        assert_eq!(doc.blocks[1].src, "- 乙\n\n");
        assert_eq!(doc.blocks[3].block["children"][0]["content"][0]["text"], "贰下");
        assert_eq!(doc.blocks[4].block["props"]["checked"], false);
        assert_eq!(doc.blocks[5].block["props"]["checked"], true);
        assert_eq!(doc.blocks[5].block["children"][0]["type"], "checkListItem");
        assert_eq!(doc.blocks[5].block["children"][0]["props"]["checked"], true);
        assert_roundtrip(md);

        // 不从 1 开始的有序列表记在第一项的 start 上
        let from_five = parse("5. 五\n6. 六\n");
        assert_eq!(from_five.blocks[0].block["props"]["start"], 5);
        assert!(from_five.blocks[1].block["props"].get("start").is_none());
    }

    #[test]
    fn parses_table() {
        let md = "| 名字 | 数量 | 备注 |\n| --- | :-: | --: |\n| 苹果 | 3 | 含 \\| 竖线 |\n| 梨 | 5 |\n";
        let doc = parse(md);
        assert_eq!(kinds(&doc), ["table"]);
        let content = &doc.blocks[0].block["content"];
        assert_eq!(content["type"], "tableContent");
        assert_eq!(content["headerRows"], 1);
        assert_eq!(content["columnWidths"], json!([null, null, null]));
        let rows = content["rows"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert!(rows.iter().all(|r| r["cells"].as_array().unwrap().len() == 3));
        assert_eq!(rows[0]["cells"][0]["type"], "tableCell");
        assert_eq!(rows[0]["cells"][0]["content"][0]["text"], "名字");
        assert_eq!(rows[0]["cells"][0]["props"]["colspan"], 1);
        assert_eq!(rows[1]["cells"][1]["props"]["textAlignment"], "center");
        assert_eq!(rows[1]["cells"][2]["props"]["textAlignment"], "right");
        assert_eq!(rows[1]["cells"][2]["content"][0]["text"], "含 | 竖线");
        assert_eq!(rows[2]["cells"][2]["content"], json!([]));
        assert_eq!(doc.blocks[0].block["props"], json!({ "textColor": "default" }));
    }

    #[test]
    fn parses_code_image_divider() {
        let md = "```ts\nlet a = 1\n\nlet b = 2\n```\n\n~~~\n没写语言\n~~~\n\n![示意图](https://example.com/a.png)\n\n---\n\n***\n";
        let doc = parse(md);
        assert_eq!(kinds(&doc), ["codeBlock", "codeBlock", "image", "divider", "divider"]);
        assert_eq!(doc.blocks[0].block["props"], json!({ "language": "ts" }));
        assert_eq!(doc.blocks[0].block["content"][0]["text"], "let a = 1\n\nlet b = 2");
        assert_eq!(doc.blocks[1].block["props"]["language"], "text");
        let image = &doc.blocks[2].block;
        assert_eq!(image["props"]["name"], "示意图");
        assert_eq!(image["props"]["url"], "https://example.com/a.png");
        assert_eq!(image["props"]["caption"], "");
        assert_eq!(image["props"]["showPreview"], true);
        assert!(image.get("content").is_none());
        assert_eq!(doc.blocks[3].block["props"], json!({}));
        assert_roundtrip(md);
    }

    // 4. 重新写成 md 再解析，还是同一个块
    #[test]
    fn serialize_then_parse_keeps_fingerprint() {
        let samples = [
            "# 一级标题\n",
            "### 带**粗体**的标题\n",
            "一段文字，有**粗**、*斜*、`代码`、~~删除~~、***粗斜***和[链接](https://example.com)。\n",
            "两行的段落\n第二行 [[双链]] ==高亮== #标签\n",
            "*第一行斜体*\n*第二行斜体*\n",
            "**粗体里 有空格**和**粗***紧跟着斜*\n",
            "> 引用第一行\n> 第二行\n>\n> 隔了一行\n",
            "> [!warning] 注意\n> 这是 callout\n",
            "- 无序项\n",
            "- 父项\n  - 子项一\n    - 孙项\n  - 子项二\n",
            "1. 有序项\n",
            "7. 从七开始\n",
            "1. 有序父项\n   1. 子一\n   2. 子二\n   - 混着的无序\n",
            "- [ ] 待办\n",
            "- [x] 做完的\n  - [ ] 下面还有\n",
            "- 带代码的项\n\n  ```py\n  print(1)\n  ```\n",
            "- 项里的第一段\n\n  项里的第二段\n",
            "| 甲 | 乙 |\n| --- | ---: |\n| 1 | **2** |\n| 含 \\| 线 |  |\n",
            "```ts\nlet a = 1\n```\n",
            "```\n没有语言\n  缩进留着\n```\n",
            "````md\n```\n里面有围栏\n```\n````\n",
            "![图](https://example.com/a.png)\n",
            "![带说明](<https://example.com/a b.png> \"说明文字\")\n",
            "---\n",
            "<div class=\"box\">\n原样的 HTML\n</div>\n",
            "$$\nE = mc^2\n$$\n",
            "[^1]: 一条脚注\n",
        ];
        for sample in samples {
            let doc = parse(sample);
            assert_eq!(doc.blocks.len(), 1, "例子应该只有一个块：{sample:?}");
            let block = &doc.blocks[0].block;
            for newline in ["\n", "\r\n"] {
                let written = serialize_block(block, newline);
                assert!(written.ends_with(&format!("{newline}{newline}")), "末尾要带一个空行：{written:?}");
                let back = parse(&written);
                assert_eq!(back.blocks.len(), 1, "重写后不是一个块：{written:?}");
                assert_eq!(fingerprint(&back.blocks[0].block), fingerprint(block), "重写后指纹变了：{sample:?} → {written:?}");
            }
        }
    }

    #[test]
    fn serializes_expected_markdown() {
        let block = |md: &str| parse(md).blocks.remove(0).block;
        assert_eq!(serialize_block(&block("##   标题  ##\n"), "\n"), "## 标题\n\n");
        assert_eq!(serialize_block(&block("* 星号项\n"), "\n"), "- 星号项\n\n");
        assert_eq!(serialize_block(&block("__粗__ 和 _斜_\n"), "\n"), "**粗** 和 *斜*\n\n");
        assert_eq!(serialize_block(&block("- 父\n\t- 子\n"), "\r\n"), "- 父\r\n    - 子\r\n\r\n");
        // 样式两头的空白挪到标记外面
        let spaced = json!({ "type": "paragraph", "props": {}, "children": [], "content": [
            { "type": "text", "text": "前", "styles": {} },
            { "type": "text", "text": " 粗体 ", "styles": { "bold": true } },
            { "type": "text", "text": "后", "styles": {} },
        ]});
        assert_eq!(serialize_block(&spaced, "\n"), "前 **粗体** 后\n\n");
        // 文字原样写，不转义
        let literal = json!({ "type": "paragraph", "props": {}, "children": [], "content": [
            { "type": "text", "text": "a_b [x] 1*2 [[链]] \\* <b>", "styles": {} },
        ]});
        assert_eq!(serialize_block(&literal, "\n"), "a_b [x] 1*2 [[链]] \\* <b>\n\n");
    }

    // 5. frontmatter、CRLF、末尾没有换行、不认识的行内语法
    #[test]
    fn front_matter_is_kept_out_of_blocks() {
        let md = "---\ntitle: 示例\ntags: [a, b]\n---\n\n# 正文\n\n一段。\n";
        let doc = parse(md);
        assert_eq!(doc.front, "---\ntitle: 示例\ntags: [a, b]\n---\n\n");
        assert_eq!(kinds(&doc), ["heading", "paragraph"]);
        assert_roundtrip(md);

        // 没有收尾的 --- 不算 frontmatter
        let open = "---\n不是 frontmatter\n";
        assert_eq!(parse(open).front, "");
        assert_roundtrip(open);

        // 开头的空行、BOM 也归到 front
        let padded = "\u{feff}\n\n正文\n";
        assert_eq!(parse(padded).front, "\u{feff}\n\n");
        assert_eq!(parse(padded).blocks[0].block["content"][0]["text"], "正文");
        assert_roundtrip(padded);
        assert_roundtrip("");
        assert_roundtrip("\n\n");
        assert_roundtrip("---\na: 1\n---");
    }

    #[test]
    fn crlf_and_missing_final_newline_survive() {
        let crlf = "---\r\na: 1\r\n---\r\n\r\n# 标题\r\n\r\n第一段  \r\n第二行\r\n\r\n- 甲\r\n- 乙\r\n\r\n\r\n结尾没有换行";
        assert_eq!(detect_newline(crlf), "\r\n");
        assert_eq!(detect_newline("a\nb\r\n"), "\n");
        assert_eq!(detect_newline("没有换行"), "\n");
        assert_roundtrip(crlf);
        let doc = parse(crlf);
        assert_eq!(doc.blocks[1].src, "第一段  \r\n第二行\r\n\r\n");
        assert_eq!(doc.blocks[1].block["content"][0]["text"], "第一段  \n第二行");
        assert_eq!(doc.blocks.last().unwrap().src, "结尾没有换行");

        // 改中间一块：别的块逐字节不动，换行还是 CRLF，原来的空行数留着
        let blocks = edit_text(&doc, 3, "乙", "丙");
        let written = render(&doc.front, &blocks, &stored_map(&doc), "\r\n");
        assert_eq!(written, crlf.replace("- 乙", "- 丙"));

        // 改最后一块：末尾还是没有换行
        let blocks = edit_text(&doc, 4, "没有", "仍然没有");
        let written = render(&doc.front, &blocks, &stored_map(&doc), "\r\n");
        assert_eq!(written, crlf.replace("结尾没有", "结尾仍然没有"));
        for md in ["一行", "一行\n", "一行\n\n\n", "- 甲\n- 乙", "```\n没关的围栏", "> 引用", "尾部空格  \n \n\t\n"] {
            assert_roundtrip(md);
        }
    }

    #[test]
    fn unknown_inline_syntax_survives_an_edit() {
        let line = "见 [[某页|别名]] 和 ![[图.png]]，==高亮==、%%注释%%、#标签/子、$a_1 * b_2$、脚注[^1]、<span class=\"x\">行内</span>、\\*不是斜体\\*、https://example.com/a_b_c 完";
        let md = format!("# 标题\n\n{line}\n\n别的段落\n");
        let doc = parse(&md);
        let content = doc.blocks[1].block["content"].as_array().unwrap();
        assert_eq!(content.len(), 1, "不认识的语法应该整段是一片普通文字：{content:?}");
        assert_eq!(content[0]["text"], line);
        assert_eq!(content[0]["styles"], json!({}));

        let blocks = edit_text(&doc, 1, "完", "改过了");
        let written = render(&doc.front, &blocks, &stored_map(&doc), "\n");
        assert_eq!(written, md.replace("完", "改过了"));
        assert!(!written.contains("\\[") && !written.contains("\\_") && !written.contains("\\="));

        // 表格里的双链别名要写成 \|，改了别的格以后还在
        let table = "| 页 | 说明 |\n| --- | --- |\n| [[某页\\|别名]] | 旧 |\n";
        let doc = parse(table);
        let mut blocks = blocks_of(&doc);
        blocks[0]["content"]["rows"][1]["cells"][1]["content"][0]["text"] = json!("新");
        assert_eq!(render(&doc.front, &blocks, &stored_map(&doc), "\n"), table.replace("旧", "新"));
    }

    // 6. rawMd
    #[test]
    fn raw_blocks_are_kept_or_written_verbatim() {
        let md = "前面一段\n\n<div align=\"center\">\n  <img src=\"a.png\">\n</div>\n\n$$\n\\sum_{i=1}^n i\n$$\n\n%%\n藏起来的话\n%%\n\n[^1]: 脚注的内容\n\n    缩进的代码\n\n<!-- 注释 -->\n后面一段\n";
        let doc = parse(md);
        assert_eq!(kinds(&doc), ["paragraph", "rawMd", "rawMd", "rawMd", "rawMd", "rawMd", "rawMd", "paragraph"]);
        assert_eq!(doc.blocks[1].block["content"][0]["text"], "<div align=\"center\">\n  <img src=\"a.png\">\n</div>");
        assert_eq!(doc.blocks[1].block["props"], json!({}));
        assert_eq!(doc.blocks[2].block["content"][0]["text"], "$$\n\\sum_{i=1}^n i\n$$");
        assert_eq!(doc.blocks[5].block["content"][0]["text"], "    缩进的代码");
        assert_roundtrip(md);

        // 改了以后输出的就是改后的文字本身：不加围栏、不转义
        let mut blocks = blocks_of(&doc);
        blocks[2]["content"][0]["text"] = json!("$$\na_1 * [b]_2\n$$");
        let written = render(&doc.front, &blocks, &stored_map(&doc), "\n");
        assert_eq!(written, md.replace("\\sum_{i=1}^n i", "a_1 * [b]_2"));
        assert_eq!(serialize_block(&blocks[2], "\n"), "$$\na_1 * [b]_2\n$$\n\n");

        // 行比表头宽的表格拿不准，也是 rawMd
        assert_eq!(kinds(&parse("| a | b |\n| - | - |\n| 1 | 2 | 3 |\n")), ["rawMd"]);
    }

    // 写回时的增、删、改
    #[test]
    fn render_handles_new_deleted_and_changed_blocks() {
        let md = "# 标题\n正文紧跟标题\n\n\n- 甲\n- 乙\n\n#### 四级标题\n\n3. 三\n4. 四\n\n结尾\n";
        let doc = parse(md);
        let stored = stored_map(&doc);
        assert_eq!(kinds(&doc), ["heading", "paragraph", "bulletListItem", "bulletListItem", "heading", "numberedListItem", "numberedListItem", "paragraph"]);

        // 改一段：前后都不动，原来后面的两个空行留着
        let blocks = edit_text(&doc, 1, "正文", "内容");
        assert_eq!(render(&doc.front, &blocks, &stored, "\n"), md.replace("正文", "内容"));

        // 四级标题改字：还是四个 #
        let blocks = edit_text(&doc, 4, "四级", "仍是四级");
        assert_eq!(render(&doc.front, &blocks, &stored, "\n"), md.replace("四级标题", "仍是四级标题"));

        // 改有序列表的第二项：编号接着前一项
        let blocks = edit_text(&doc, 6, "四", "肆");
        assert_eq!(render(&doc.front, &blocks, &stored, "\n"), md.replace("4. 四", "4. 肆"));

        // 紧凑列表中间插一项：不多出空行；编辑器末尾的空段落不写进文件
        let mut blocks = blocks_of(&doc);
        let mut added = blocks[2].clone();
        added["id"] = json!("新的-id");
        added["content"][0]["text"] = json!("新项");
        blocks.insert(3, added);
        blocks.push(json!({ "id": "空的", "type": "paragraph", "props": {}, "content": [], "children": [] }));
        assert_eq!(render(&doc.front, &blocks, &stored, "\n"), md.replace("- 甲\n", "- 甲\n- 新项\n"));

        // 末尾加一段
        let mut blocks = blocks_of(&doc);
        blocks.push(json!({ "id": "尾巴", "type": "paragraph", "props": {}, "content": [plain_text("新的一段")], "children": [] }));
        assert_eq!(render(&doc.front, &blocks, &stored, "\n"), format!("{md}\n新的一段\n"));

        // 删掉标题和正文之间没有空行的那个标题……这里删的是夹在两段中间的块：前后两段不能粘成一段
        let glued = "第一段\n# 中间\n第二段\n";
        let doc = parse(glued);
        let mut blocks = blocks_of(&doc);
        blocks.remove(1);
        let written = render(&doc.front, &blocks, &stored_map(&doc), "\n");
        assert_eq!(written, "第一段\n\n第二段\n");
        assert_eq!(parse(&written).blocks.len(), 2);

        // 原文末尾没有换行，后面又加了块
        let doc = parse("只有一行");
        let mut blocks = blocks_of(&doc);
        blocks.push(json!({ "id": "x", "type": "heading", "props": { "level": 2 }, "content": [plain_text("新标题")], "children": [] }));
        assert_eq!(render(&doc.front, &blocks, &stored_map(&doc), "\n"), "只有一行\n\n## 新标题\n");
    }

    // 表格改了格子：只动变了的行
    fn table_doc(md: &str) -> (ParsedDoc, usize) {
        let doc = parse(md);
        let index = doc.blocks.iter().position(|b| block_type(&b.block) == T_TABLE).expect("例子里要有一张表");
        (doc, index)
    }

    fn set_cell(blocks: &mut [Value], table: usize, row: usize, col: usize, text: &str) {
        blocks[table]["content"]["rows"][row]["cells"][col]["content"] = json!([plain_text(text)]);
    }

    /// 写回，并确认写出去再读回来是同一张表
    fn render_table(doc: &ParsedDoc, blocks: &[Value], table: usize, newline: &str) -> String {
        let written = render(&doc.front, blocks, &stored_map(doc), newline);
        let back = parse(&written);
        let again = back.blocks.iter().find(|b| block_type(&b.block) == T_TABLE).expect("写回后表格没了");
        assert_eq!(fingerprint(&again.block), fingerprint(&blocks[table]), "写出去再读回来不是同一张表：{written:?}");
        written
    }

    #[test]
    fn table_edit_rewrites_only_the_changed_row_compact() {
        let md = "前一段\n\n|甲|乙|\n|---|---|\n|一|二|\n|三|四|\n|五|六|\n\n\n后一段\n";
        let (doc, t) = table_doc(md);
        let mut blocks = blocks_of(&doc);
        set_cell(&mut blocks, t, 2, 1, "肆");
        assert_eq!(render_table(&doc, &blocks, t, "\n"), md.replace("|三|四|", "|三|肆|"));

        // 只是样式变了也算变：那一行重写，别的不动
        let mut blocks = blocks_of(&doc);
        blocks[t]["content"]["rows"][1]["cells"][0]["content"][0]["styles"] = json!({ "bold": true });
        assert_eq!(render_table(&doc, &blocks, t, "\n"), md.replace("|一|二|", "|**一**|二|"));

        // 清空一格
        let mut blocks = blocks_of(&doc);
        blocks[t]["content"]["rows"][3]["cells"][1]["content"] = json!([]);
        assert_eq!(render_table(&doc, &blocks, t, "\n"), md.replace("|五|六|", "|五||"));
    }

    #[test]
    fn table_edit_keeps_hand_aligned_rows_and_delimiter() {
        let md = "| 名字   |  数量 | 备注     |\n| :--    |  :-:  |      --: |\n| 苹果   |     3 | 脆       |\n| 梨     |    12 | [[某页\\|别名]] |\n| 橘子   |     7 |          |\n";
        let (doc, t) = table_doc(md);
        let mut blocks = blocks_of(&doc);
        set_cell(&mut blocks, t, 1, 1, "30");
        let written = render_table(&doc, &blocks, t, "\n");
        assert_eq!(written, md.replace("| 苹果   |     3 | 脆       |", "| 苹果 | 30 | 脆 |"));
        assert!(written.contains("| :--    |  :-:  |      --: |\n"));

        // 改表头格：只有表头行变
        let mut blocks = blocks_of(&doc);
        set_cell(&mut blocks, t, 0, 2, "说明");
        assert_eq!(render_table(&doc, &blocks, t, "\n"), md.replace("| 名字   |  数量 | 备注     |", "| 名字 | 数量 | 说明 |"));
    }

    #[test]
    fn table_edit_follows_the_tables_own_row_style() {
        // 两头不写 | 的表
        let md = "甲 | 乙\n--- | ---\n一 | 二\n三 | 四";
        let (doc, t) = table_doc(md);
        let mut blocks = blocks_of(&doc);
        set_cell(&mut blocks, t, 1, 0, "壹");
        assert_eq!(render_table(&doc, &blocks, t, "\n"), "甲 | 乙\n--- | ---\n壹 | 二\n三 | 四");
        // 头上的格子空了，不写 | 就认不回来：这一行两头都写
        let mut blocks = blocks_of(&doc);
        set_cell(&mut blocks, t, 2, 0, "");
        blocks[t]["content"]["rows"][2]["cells"][0]["content"] = json!([]);
        assert_eq!(render_table(&doc, &blocks, t, "\n"), "甲 | 乙\n--- | ---\n一 | 二\n|  | 四 |");
    }

    #[test]
    fn table_rows_added_removed_and_changed_keep_the_rest() {
        let md = "|项|值|\n|:-|-:|\n|  一  |1|\n|二 | 2|\n| 三|3 |\n|四|4|\n\n尾巴\n";
        let (doc, t) = table_doc(md);

        // 加一行（放在「二」后面）
        let mut blocks = blocks_of(&doc);
        let mut added = blocks[t]["content"]["rows"][1].clone();
        added["cells"][0]["content"] = json!([plain_text("新")]);
        added["cells"][1]["content"] = json!([plain_text("9")]);
        blocks[t]["content"]["rows"].as_array_mut().unwrap().insert(3, added.clone());
        assert_eq!(render_table(&doc, &blocks, t, "\n"), md.replace("|二 | 2|\n", "|二 | 2|\n|新|9|\n"));

        // 删一行
        let mut blocks = blocks_of(&doc);
        blocks[t]["content"]["rows"].as_array_mut().unwrap().remove(2);
        assert_eq!(render_table(&doc, &blocks, t, "\n"), md.replace("|二 | 2|\n", ""));

        // 加一行、删一行、同时改一行：没动的行原样
        let mut blocks = blocks_of(&doc);
        let rows = blocks[t]["content"]["rows"].as_array_mut().unwrap();
        rows.remove(1);
        rows.push(added);
        set_cell(&mut blocks, t, 2, 1, "33");
        assert_eq!(render_table(&doc, &blocks, t, "\n"), "|项|值|\n|:-|-:|\n|二 | 2|\n|三|33|\n|四|4|\n|新|9|\n\n尾巴\n");

        // 内容一样的两行：按顺序各用各的原文
        let twin = "|a|b|\n|-|-|\n| x | y |\n|x|y|\n|z|w|\n";
        let (doc, t) = table_doc(twin);
        let mut blocks = blocks_of(&doc);
        blocks[t]["content"]["rows"].as_array_mut().unwrap().remove(3);
        assert_eq!(render_table(&doc, &blocks, t, "\n"), "|a|b|\n|-|-|\n| x | y |\n|x|y|\n");
    }

    #[test]
    fn table_with_a_new_column_is_rewritten_whole() {
        let md = "|甲|乙|\n|---|--:|\n|一|二|\n\n后面\n";
        let (doc, t) = table_doc(md);
        let mut blocks = blocks_of(&doc);
        for row in blocks[t]["content"]["rows"].as_array_mut().unwrap() {
            let mut cell = row["cells"][0].clone();
            cell["content"] = json!([plain_text("新列")]);
            row["cells"].as_array_mut().unwrap().push(cell);
        }
        let written = render_table(&doc, &blocks, t, "\n");
        assert_eq!(written, "| 甲 | 乙 | 新列 |\n| --- | ---: | --- |\n| 一 | 二 | 新列 |\n\n后面\n");

        // 改了表头的对齐：分隔行得跟着变，也是整张重写
        let mut blocks = blocks_of(&doc);
        blocks[t]["content"]["rows"][0]["cells"][0]["props"]["textAlignment"] = json!("center");
        blocks[t]["content"]["rows"][1]["cells"][0]["props"]["textAlignment"] = json!("center");
        assert_eq!(render_table(&doc, &blocks, t, "\n"), "| 甲 | 乙 |\n| :---: | ---: |\n| 一 | 二 |\n\n后面\n");
    }

    #[test]
    fn table_edit_keeps_crlf_and_missing_final_newline() {
        let md = "|甲|乙|\r\n|---|---|\r\n|一|二|\r\n|三|四|\r\n\r\n后面\r\n";
        let (doc, t) = table_doc(md);
        let mut blocks = blocks_of(&doc);
        set_cell(&mut blocks, t, 1, 0, "壹");
        let written = render_table(&doc, &blocks, t, "\r\n");
        assert_eq!(written, md.replace("|一|二|", "|壹|二|"));
        assert_eq!(written.matches('\n').count(), written.matches("\r\n").count());

        // 文件以表格最后一行结尾、没有换行：往后加一行，原来的最后一行补上行尾，新的最后一行还是没有
        let bare = "|甲|乙|\r\n|---|---|\r\n|一|二|";
        let (doc, t) = table_doc(bare);
        let mut blocks = blocks_of(&doc);
        let mut added = blocks[t]["content"]["rows"][1].clone();
        added["cells"][0]["content"] = json!([plain_text("三")]);
        blocks[t]["content"]["rows"].as_array_mut().unwrap().push(added);
        assert_eq!(render_table(&doc, &blocks, t, "\r\n"), "|甲|乙|\r\n|---|---|\r\n|一|二|\r\n|三|二|");
    }

    #[test]
    fn obsidian_flavoured_document_roundtrips() {
        let md = "---\naliases: [示例]\n---\n# 一篇虚构的笔记\n正文里有 [[链接#小节|别名]] 和 ![[附件.pdf]]。\n> [!tip]- 折叠的提示\n> - 引用里的列表\n> ```\n> 引用里的代码\n> ```\n\n- 项目 #标签\n\t- 制表符缩进\n\t\t- 再一层\n- [/] 自定义状态\n* 另一种符号\n+ 第三种\n\n1) 括号编号\n2) 第二项\n\n| 左 | 右 |\n|:--|--:|\n| `a|b` | x |\n没有竖线的一行\n\nSetext 标题\n---\n\n段落后面直接跟列表\n- 甲\n- 乙\n***\n\t缩进代码\n\n<details>\n<summary>折叠</summary>\n\n里面的内容\n\n</details>\n\n$$x^2$$\n\n最后一段 $E=mc^2$ 结束  ";
        assert_roundtrip(md);
        assert_roundtrip(&md.replace('\n', "\r\n"));
    }
}
