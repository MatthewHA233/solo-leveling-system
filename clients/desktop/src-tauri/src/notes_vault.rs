// ══════════════════════════════════════════════
// 本地笔记：应用自己扫一个文件夹里的 .md 文件，每个文件变成一页笔记；在应用里改了这一页，再写回那个文件
//   （md ↔ 块的互转在 notes_md.rs，页面和索引在 notes.rs / notes_index.rs，设计见 docs/洪流域梳理/13）
//   扫描只读硬盘。写文件只有一处：write_back（保存页面正文之后由 PATCH 的处理函数调），它不建新文件、不删文件。
//
//   三张表（只在这台电脑上，不进同步）：
//     · note_vault         只有一行：本地笔记文件夹的绝对路径
//     · note_vault_files   页面 id ↔ 文件：相对路径、修改时间、大小、front（第一个块之前的原文）、换行风格、文件还在不在
//     · note_vault_blocks  每个顶层块的（页面, 块 id, 指纹, 原文），下一步写回文件时用
//
//   规则：
//     · 页面仍是 kind = 'context'、source_kind = 'ai-doc'，source_id =「文件夹自己的名字/文件相对它的路径」（正斜杠）。
//       文件夹指到仓库的 docs 时，算出来的和以前脚本灌的那批页面一样，直接对上，不会建出重复的页。
//     · 文件的修改时间和大小都和上次记的一样 → 不重读。
//     · 标题 = 文件里第一个一级标题；没有就用文件名。标题块留在正文里（文件就是真相，以后要原样写回）。
//     · 库里有页、文件不在了：不删页，报告里列出来。页面在回收站里：不捞、不更新，算「跳过」。
//     · 重读文件时把旧页面上的标记带到新块上：按「块类型 + 纯文字」把旧块和新块对上（同样的文字出现几次就按先后一一对应，
//       不分层级），对上的新块沿用旧块的 id；旧块带着标记（锚点、涂色、批注的话和图标、# 引用）就把标记带过去。
//       算纯文字时不算批注的话（它只存在库里，文件里没有）。
//       带法：只差标记时直接用旧块的行内内容；文件里这一块的粗体、链接之类也变了，就按字的位置把标记挪到新内容上。
//       对不上的旧块如果带着标记，算「丢了的标记」，照实报告。
//     · 存进 note_vault_blocks 的指纹照「库里那一块去掉只存在库里的东西之后」算（file_fingerprint），原文用解析出来的。
//
//   写回（write_back）的规则：
//     · 只存在库里的东西不进文件：批注的话、批注的图标整个去掉，锚点 / 涂色的样式去掉、字留着（strip_db_only）。
//       # 引用、@ 页面写不进 md：含它们的块有原文就当没改、原样输出；是新块就把它们写成那一页的标题。
//     · 没改过的块原样输出记着的原文（notes_md::render）；写出来和文件现在的内容一样就不写，修改时间不动。
//     · 文件的修改时间或大小和记着的不一样 = 在外面被改过：不写，标成「等重读」（needs_rescan）。
//       标了等重读的文件，重读之前都不写（记着的原文已经不可信）；下次扫描不管时间大小都重读，读完清掉。
//     · 第一次写某个文件之前，把它的原样内容拷到 数据目录/vault-backups/<source_id>.<时间>.md，每个文件只留这一份。
//     · 先写同目录的临时文件再改名盖上去，不会写出半截的文件。
//     · 写完把写出去的文本再解析一遍：顶层块和这次写的一一对得上（类型、字、子块）就记下每块的新原文；
//       对不上（比如段落开头打了「# 」，结构变了）就标成等重读，让下次扫描理顺。
//     · 写回出任何错都不影响库里的保存，错误带在结果里。
// ══════════════════════════════════════════════

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

use crate::db::Database;
use crate::notes::{insert_page, now_string};
use crate::notes_index as index;
use crate::notes_md;

const SOURCE_KIND: &str = "ai-doc";
const PAGE_KIND: &str = "context";
const DOC_ICON: &str = "📄";
const MD_EXTENSION: &str = "md";
const TIME_FORMAT: &str = "%Y-%m-%d %H:%M:%S";
/// 不进去找的目录
const SKIP_DIR_NAMES: [&str; 1] = ["node_modules"];
/// 相对路径里含这些字的不收：前一个是别人的文档（人升的 wiki 和它转出来的那份），后一个是机器写的审查报告。
/// 以前灌文档的脚本（scripts/import_ai_docs.py）也跳过它们
const SKIP_PATH_PARTS: [&str; 3] = ["参考软件设计——人升", "自动化监控报告", "附件"];
/// 报告里「丢了的标记」那一块的文字最多留多少字
const LOST_TEXT_MAX_CHARS: usize = 60;

/// 只存在库里、不进 md 的行内样式（和 notes_md.rs 的 DB_ONLY_STYLES 一致，下面有测试盯着）
const DB_ONLY_STYLES: [&str; 4] = ["anchorHl", "sentenceHl", "thought", "intentLine"];
const DB_ONLY_STYLE_PREFIX: &str = "thoughtHl";
/// 批注的话：带这个样式的字只存在库里，文件里没有
const STYLE_THOUGHT: &str = "thought";
/// 只存在库里的行内件（批注的小图标），和 notes_md.rs 的 DB_ONLY_INLINE 一致
const DB_ONLY_INLINE: [&str; 1] = ["intent"];
/// # 引用、@ 页面指向的那一页，id 放在 props 的哪一项里
const REF_ID_PROPS: [&str; 2] = ["pageId", "anchorId"];
/// 第一次写某个文件之前的备份放在 数据目录/这个名字/ 下面
const BACKUP_DIR: &str = "vault-backups";
const BACKUP_STAMP_FORMAT: &str = "%Y%m%d-%H%M%S";
const TEMP_SUFFIX: &str = ".solevup-tmp";
/// 写回结果里的 reason
const REASON_WRITTEN: &str = "written";
const REASON_SAME: &str = "same";
const REASON_EXTERNAL: &str = "external-change";
const REASON_NEEDS_RESCAN: &str = "needs-rescan";
const REASON_ERROR_PREFIX: &str = "error:";
/// 算块的纯文字时，表格的格子之间用它隔开
const CELL_SEPARATOR: char = '\u{1}';

// ── 数据结构 ──

#[derive(Debug, Serialize)]
pub struct VaultInfo {
    pub root: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct LostMark {
    pub page_title: String,
    /// 那一块的文字（截到 60 字）
    pub block_text: String,
    /// 这一块上丢了几处标记
    pub count: usize,
}

#[derive(Debug, Serialize, Default)]
pub struct VaultScanReport {
    pub root: String,
    /// 找到了几个 md 文件
    pub scanned: usize,
    pub created: usize,
    pub updated: usize,
    pub unchanged: usize,
    /// 页面在回收站里的、读不出来的
    pub skipped: usize,
    /// 库里有页、文件不在了的 source_id
    pub missing: Vec<String>,
    pub marks_kept: usize,
    pub marks_lost: Vec<LostMark>,
    /// 读不出来的文件和原因（不是 UTF-8、没权限…）
    pub errors: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct VaultFile {
    pub page_id: String,
    pub source_id: String,
    pub rel_path: String,
    pub title: String,
    /// 文件的修改时间（本地时间）；文件不在了、又从没扫到过的是空串
    pub mtime: String,
    pub size: i64,
    /// 这一页上的批注数
    pub thoughts: i64,
    pub missing: bool,
    /// 等重读：文件在外面被改过，或者上次写回以后块对不上了。下次扫描会重读；重读之前不往这个文件里写
    pub needs_rescan: bool,
}

struct FoundFile {
    path: PathBuf,
    /// 相对文件夹的路径，正斜杠
    rel_path: String,
    mtime: String,
    size: i64,
}

// ── 建表 ──

pub(crate) fn init_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(r#"
        CREATE TABLE IF NOT EXISTS note_vault (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            root TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS note_vault_files (
            page_id TEXT PRIMARY KEY,
            source_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            mtime TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0,
            front TEXT NOT NULL DEFAULT '',
            newline TEXT NOT NULL DEFAULT '',
            missing INTEGER NOT NULL DEFAULT 0,
            scanned_at TEXT NOT NULL,
            needs_rescan INTEGER NOT NULL DEFAULT 0,
            backed_up_at TEXT
        );

        CREATE TABLE IF NOT EXISTS note_vault_blocks (
            page_id TEXT NOT NULL,
            block_id TEXT NOT NULL,
            seq INTEGER NOT NULL DEFAULT 0,
            fingerprint TEXT NOT NULL,
            src TEXT NOT NULL,
            PRIMARY KEY (page_id, block_id)
        );
    "#).map_err(|e| format!("创建本地笔记表失败: {}", e))?;
    // 后加的列：只读那一版建的表没有，补上
    add_column_if_missing(conn, "backed_up_at", "TEXT")?;
    if add_column_if_missing(conn, "needs_rescan", "INTEGER NOT NULL DEFAULT 0")? {
        // 那一版记的指纹是带着批注的字算的，和现在的算法不一样：全部等重读一遍，重读之前不往文件里写
        conn.execute("UPDATE note_vault_files SET needs_rescan = 1", []).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// 给 note_vault_files 补一列。返回是不是这次才加上的
fn add_column_if_missing(conn: &Connection, column: &str, decl: &str) -> Result<bool, String> {
    let exists: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('note_vault_files') WHERE name = ?)", params![column], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    if !exists {
        conn.execute(&format!("ALTER TABLE note_vault_files ADD COLUMN {column} {decl}"), [])
            .map_err(|e| format!("给 note_vault_files 加列 {column} 失败: {}", e))?;
    }
    Ok(!exists)
}

// ── 找文件（只读）──

fn mtime_string(meta: &std::fs::Metadata) -> String {
    meta.modified()
        .ok()
        .map(|t| chrono::DateTime::<chrono::Local>::from(t).format(TIME_FORMAT).to_string())
        .unwrap_or_default()
}

/// 递归找 root 下的 md 文件，按相对路径排好。子目录读不了的记进 errors，不挡别的
fn find_md_files(root: &Path, errors: &mut Vec<String>) -> Result<Vec<FoundFile>, String> {
    let mut found = Vec::new();
    let mut pending: Vec<(PathBuf, String)> = vec![(root.to_path_buf(), String::new())];
    let mut first = true;
    while let Some((dir, rel_dir)) = pending.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if first => return Err(format!("读不了本地笔记文件夹 {}: {}", dir.display(), e)),
            Err(e) => {
                errors.push(format!("{}: 读不了这个目录（{}）", rel_dir, e));
                continue;
            }
        };
        first = false;
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let rel = if rel_dir.is_empty() { name.clone() } else { format!("{rel_dir}/{name}") };
            // file_type 不跟着符号链接走：链接出去的目录和文件都不收，免得绕圈
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if name.starts_with('.') || SKIP_DIR_NAMES.contains(&name.as_str()) {
                    continue;
                }
                pending.push((entry.path(), rel));
            } else if kind.is_file() {
                let is_md = Path::new(&name).extension().is_some_and(|e| e.eq_ignore_ascii_case(MD_EXTENSION));
                if !is_md || SKIP_PATH_PARTS.iter().any(|part| rel.contains(part)) {
                    continue;
                }
                match entry.metadata() {
                    Ok(meta) => found.push(FoundFile { path: entry.path(), rel_path: rel, mtime: mtime_string(&meta), size: meta.len() as i64 }),
                    Err(e) => errors.push(format!("{}: 读不到文件信息（{}）", rel, e)),
                }
            }
        }
    }
    found.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    Ok(found)
}

/// source_id 的前缀：文件夹自己的名字 + "/"（盘符根目录没有名字，就是空串）
fn source_prefix(root: &Path) -> String {
    root.file_name().map(|n| format!("{}/", n.to_string_lossy())).unwrap_or_default()
}

// ── 块的纯文字和标记 ──

fn item_type(item: &Value) -> &str {
    item.get("type").and_then(Value::as_str).unwrap_or("")
}

fn is_db_only_style(name: &str) -> bool {
    DB_ONLY_STYLES.contains(&name) || name.starts_with(DB_ONLY_STYLE_PREFIX)
}

/// 这一片文字带着的、只存在库里的样式
fn db_styles(item: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    if let Some(Value::Object(styles)) = item.get("styles") {
        for (name, value) in styles {
            let on = match value {
                Value::String(s) => !s.is_empty(),
                Value::Bool(b) => *b,
                Value::Null => false,
                _ => true,
            };
            if on && is_db_only_style(name) {
                out.insert(name.clone(), value.clone());
            }
        }
    }
    out
}

/// 批注的话（不是原文的字）
fn is_thought_text(item: &Value) -> bool {
    item_type(item) == "text"
        && item.get("styles").and_then(|s| s.get(STYLE_THOUGHT)).and_then(Value::as_str).is_some_and(|id| !id.is_empty())
}

/// 一块的行内内容：普通块一串，表格每个格子一串
fn runs(block: &Value) -> Vec<&Vec<Value>> {
    match block.get("content") {
        Some(Value::Array(items)) => vec![items],
        Some(Value::Object(table)) => table
            .get("rows")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .flat_map(|row| row.get("cells").and_then(Value::as_array).into_iter().flatten())
            .filter_map(|cell| match cell {
                Value::Array(items) => Some(items),
                other => other.get("content").and_then(Value::as_array),
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn runs_mut(block: &mut Value) -> Vec<&mut Vec<Value>> {
    match block.get_mut("content") {
        Some(Value::Array(items)) => vec![items],
        Some(Value::Object(table)) => table
            .get_mut("rows")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .flat_map(|row| row.get_mut("cells").and_then(Value::as_array_mut).into_iter().flatten())
            .filter_map(|cell| match cell {
                Value::Array(items) => Some(items),
                other => other.get_mut("content").and_then(Value::as_array_mut),
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// 一串行内内容里原文的字（链接取里面的字）。with_thoughts = 批注的话也算上
fn run_text(items: &[Value], with_thoughts: bool, out: &mut String) {
    for item in items {
        match item_type(item) {
            "text" if with_thoughts || !is_thought_text(item) => out.push_str(item.get("text").and_then(Value::as_str).unwrap_or("")),
            "link" => {
                if let Some(inner) = item.get("content").and_then(Value::as_array) {
                    run_text(inner, with_thoughts, out);
                }
            }
            _ => {}
        }
    }
}

fn block_text(block: &Value, with_thoughts: bool, separator: &str) -> String {
    runs(block)
        .iter()
        .map(|run| {
            let mut text = String::new();
            run_text(run, with_thoughts, &mut text);
            text
        })
        .collect::<Vec<_>>()
        .join(separator)
}

/// 对块用的钥匙：块类型 + 原文的字（图片没有字，用地址）
fn match_key(block: &Value) -> String {
    let kind = item_type(block);
    let mut text = block_text(block, false, &CELL_SEPARATOR.to_string());
    if block.get("content").is_none() {
        text = block.get("props").and_then(|p| p.get("url")).and_then(Value::as_str).unwrap_or("").to_string();
    }
    format!("{kind}\u{0}{text}")
}

fn count_marks_in(items: &[Value]) -> usize {
    items
        .iter()
        .map(|item| match item_type(item) {
            "text" => usize::from(!db_styles(item).is_empty()),
            "link" => item.get("content").and_then(Value::as_array).map_or(0, |inner| count_marks_in(inner)),
            // # 引用、@ 页面、批注的图标：都只存在库里
            _ => 1,
        })
        .sum()
}

/// 这一块上有几处只存在库里的东西（带标记的文字片段 + 行内件）。不算子块
fn count_marks(block: &Value) -> usize {
    runs(block).iter().map(|run| count_marks_in(run)).sum()
}

// ── 把旧标记带到新块上 ──

/// 旧内容里一段带标记的字：按「原文的第几个字」记
struct Span {
    start: usize,
    end: usize,
    styles: Map<String, Value>,
}

fn collect_marks(items: &[Value], offset: &mut usize, spans: &mut Vec<Span>, inserts: &mut VecDeque<(usize, Value)>) {
    for item in items {
        match item_type(item) {
            "text" if is_thought_text(item) => inserts.push_back((*offset, item.clone())),
            "text" => {
                let len = item.get("text").and_then(Value::as_str).unwrap_or("").chars().count();
                let styles = db_styles(item);
                if len > 0 && !styles.is_empty() {
                    spans.push(Span { start: *offset, end: *offset + len, styles });
                }
                *offset += len;
            }
            "link" => {
                if let Some(inner) = item.get("content").and_then(Value::as_array) {
                    collect_marks(inner, offset, spans, inserts);
                }
            }
            _ => inserts.push_back((*offset, item.clone())),
        }
    }
}

fn flush_inserts(inserts: &mut Option<&mut VecDeque<(usize, Value)>>, upto: usize, out: &mut Vec<Value>) {
    if let Some(queue) = inserts.as_deref_mut() {
        while queue.front().is_some_and(|(at, _)| *at <= upto) {
            if let Some((_, item)) = queue.pop_front() {
                out.push(item);
            }
        }
    }
}

/// 照新内容重排一遍：文字在标记的边界处切开、加上样式；批注的话和行内件插回原来的位置（链接里面不插，排到链接后面）
fn rebuild(items: &[Value], offset: &mut usize, spans: &[Span], mut inserts: Option<&mut VecDeque<(usize, Value)>>) -> Vec<Value> {
    let mut out = Vec::new();
    for item in items {
        match item_type(item) {
            "text" => {
                let chars: Vec<char> = item.get("text").and_then(Value::as_str).unwrap_or("").chars().collect();
                let start = *offset;
                let end = start + chars.len();
                let mut cuts = vec![start, end];
                cuts.extend(spans.iter().flat_map(|s| [s.start, s.end]).filter(|p| *p > start && *p < end));
                if let Some(queue) = inserts.as_deref() {
                    cuts.extend(queue.iter().map(|(at, _)| *at).filter(|p| *p > start && *p < end));
                }
                cuts.sort_unstable();
                cuts.dedup();
                for pair in cuts.windows(2) {
                    let (from, to) = (pair[0], pair[1]);
                    flush_inserts(&mut inserts, from, &mut out);
                    let mut styles = item.get("styles").and_then(Value::as_object).cloned().unwrap_or_default();
                    for span in spans.iter().filter(|s| s.start <= from && to <= s.end) {
                        styles.extend(span.styles.clone());
                    }
                    let mut piece = item.clone();
                    piece["text"] = Value::String(chars[from - start..to - start].iter().collect());
                    piece["styles"] = Value::Object(styles);
                    out.push(piece);
                }
                *offset = end;
            }
            "link" => {
                flush_inserts(&mut inserts, *offset, &mut out);
                let inner = item.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                let mut link = item.clone();
                link["content"] = Value::Array(rebuild(inner, offset, spans, None));
                out.push(link);
            }
            _ => out.push(item.clone()),
        }
    }
    out
}

/// 按字的位置把旧内容上的标记挪到新内容上（两边原文的字一样）
fn transplant(old: &[Value], new: &mut Vec<Value>) {
    let mut spans = Vec::new();
    let mut inserts = VecDeque::new();
    collect_marks(old, &mut 0, &mut spans, &mut inserts);
    let mut out = rebuild(new, &mut 0, &spans, Some(&mut inserts));
    out.extend(inserts.into_iter().map(|(_, item)| item));
    *new = out;
}

/// 把旧块的标记带到新块上。带不过去（两边格子数对不上）返回 false
fn apply_marks(new_block: &mut Value, old_block: &Value) -> bool {
    // 只差标记：直接用旧的行内内容，库里这一块一个字都不用动
    if let Some(old_content) = old_block.get("content") {
        let mut candidate = new_block.clone();
        candidate["content"] = old_content.clone();
        if notes_md::fingerprint(&candidate) == notes_md::fingerprint(new_block) {
            *new_block = candidate;
            return true;
        }
    }
    let old_runs = runs(old_block);
    let mut new_runs = runs_mut(new_block);
    if old_runs.len() != new_runs.len() {
        return false;
    }
    for (old, new) in old_runs.iter().zip(new_runs.iter_mut()) {
        transplant(old, new);
    }
    true
}

struct OldBlock {
    block: Value,
    marks: usize,
    used: bool,
}

/// 旧页面的全部块（不分层级，按出现的先后），和「钥匙 → 还没用掉的旧块」
struct OldPool {
    blocks: Vec<OldBlock>,
    by_key: HashMap<String, VecDeque<usize>>,
}

impl OldPool {
    fn new(content: &Value) -> Self {
        let mut pool = OldPool { blocks: Vec::new(), by_key: HashMap::new() };
        pool.collect(content);
        pool
    }

    fn collect(&mut self, blocks: &Value) {
        for block in blocks.as_array().into_iter().flatten().filter(|b| b.is_object()) {
            self.by_key.entry(match_key(block)).or_default().push_back(self.blocks.len());
            self.blocks.push(OldBlock { block: block.clone(), marks: count_marks(block), used: false });
            if let Some(children) = block.get("children") {
                self.collect(children);
            }
        }
    }

    /// 新块对上一个旧块：沿用它的 id，带上它的标记。返回带过去了几处
    fn carry(&mut self, block: &mut Value) -> usize {
        let mut kept = 0;
        let found = self.by_key.get_mut(&match_key(block)).and_then(VecDeque::pop_front);
        if let Some(at) = found {
            let old = &mut self.blocks[at];
            let carried = old.marks == 0 || apply_marks(block, &old.block);
            if carried {
                old.used = true;
                kept += old.marks;
                if let Some(id) = old.block.get("id").filter(|id| id.as_str().is_some_and(|s| !s.is_empty())) {
                    block["id"] = id.clone();
                }
            }
        }
        if let Some(children) = block.get_mut("children").and_then(Value::as_array_mut) {
            for child in children.iter_mut() {
                kept += self.carry(child);
            }
        }
        kept
    }

    /// 带着标记却没对上的旧块
    fn lost(&self, page_title: &str) -> Vec<LostMark> {
        self.blocks
            .iter()
            .filter(|old| !old.used && old.marks > 0)
            .map(|old| LostMark {
                page_title: page_title.to_string(),
                block_text: block_text(&old.block, true, " | ").chars().take(LOST_TEXT_MAX_CHARS).collect(),
                count: old.marks,
            })
            .collect()
    }
}

// ── 一个文件 → 一页 ──

/// 页面标题：第一个一级标题的文字；没有就用文件名去掉 .md
fn page_title(blocks: &[Value], rel_path: &str) -> String {
    let heading = blocks
        .iter()
        .filter(|b| item_type(b) == "heading" && b.get("props").and_then(|p| p.get("level")).and_then(Value::as_u64) == Some(1))
        .map(|b| block_text(b, false, " ").trim().to_string())
        .find(|text| !text.is_empty());
    heading.unwrap_or_else(|| {
        let name = rel_path.rsplit('/').next().unwrap_or(rel_path);
        Path::new(name).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| name.to_string())
    })
}

/// 给搜索用的纯文本：每块一行（子块跟在后面）
fn plain_text(blocks: &[Value], out: &mut Vec<String>) {
    for block in blocks {
        let text = block_text(block, true, " | ");
        if !text.trim().is_empty() {
            out.push(text);
        }
        if let Some(children) = block.get("children").and_then(Value::as_array) {
            plain_text(children, out);
        }
    }
}

enum Outcome {
    Created,
    Updated,
    Unchanged,
}

struct Ingested {
    outcome: Outcome,
    marks_kept: usize,
    marks_lost: Vec<LostMark>,
}

/// 读进来的一个文件对到页面上。page_id = 已经有的那一页（没有就新建）。调用方拿着库的锁
fn ingest_file(conn: &Connection, page_id: Option<&str>, source_id: &str, file: &FoundFile, md: &str, now: &str) -> Result<Ingested, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let doc = notes_md::parse(md);
    let (srcs, mut blocks): (Vec<String>, Vec<Value>) = doc.blocks.into_iter().map(|pb| (pb.src, pb.block)).unzip();

    let old: Option<(String, String)> = match page_id {
        Some(id) => conn
            .query_row("SELECT title, content FROM note_pages WHERE id = ?", params![id], |row| Ok((row.get(0)?, row.get(1)?)))
            .optional()
            .map_err(err)?,
        None => None,
    };
    let old_content: Value = old.as_ref().and_then(|(_, raw)| serde_json::from_str(raw).ok()).unwrap_or_else(|| Value::Array(Vec::new()));
    let mut pool = OldPool::new(&old_content);
    let marks_kept: usize = blocks.iter_mut().map(|block| pool.carry(block)).sum();

    let title = page_title(&blocks, &file.rel_path);
    let marks_lost = pool.lost(&title);
    let mut lines = Vec::new();
    plain_text(&blocks, &mut lines);
    let content_text = lines.join("\n");
    let mut content = Value::Array(blocks);

    let outcome = match (page_id, old) {
        (Some(id), Some((old_title, old_raw))) => {
            let tx = conn.unchecked_transaction().map_err(err)?;
            let same = old_title == title && old_raw == content.to_string();
            if !same {
                index::sync_page_index(&tx, id, &mut content, now)?;
                let raw = content.to_string();
                tx.execute(
                    // updated_at 同一秒也往后挪一秒（同 notes.rs update_page_locked）：版本守卫靠它认出这次重读
                    "UPDATE note_pages SET title = ?1, content = ?2, content_text = ?3, blocks_stamp = ?4,
                     updated_at = CASE WHEN updated_at >= ?5 THEN datetime(updated_at, '+1 second') ELSE ?5 END WHERE id = ?6",
                    params![&title, &raw, &content_text, index::content_stamp(&raw), now, id],
                ).map_err(err)?;
            }
            write_file_rows(&tx, id, source_id, file, &doc.front, notes_md::detect_newline(md), &content, &srcs, now)?;
            tx.commit().map_err(err)?;
            if same { Outcome::Unchanged } else { Outcome::Updated }
        }
        _ => {
            // insert_page 自己开事务；它建好页以后再记文件那两张表（中间断了也没事：下次扫会按文字把块对回同一批 id）
            let meta = insert_page(conn, None, PAGE_KIND, &title, Some(DOC_ICON.to_string()), content.clone(), &content_text, Some((SOURCE_KIND, source_id)))?;
            let tx = conn.unchecked_transaction().map_err(err)?;
            write_file_rows(&tx, &meta.id, source_id, file, &doc.front, notes_md::detect_newline(md), &content, &srcs, now)?;
            tx.commit().map_err(err)?;
            Outcome::Created
        }
    };
    Ok(Ingested { outcome, marks_kept, marks_lost })
}

/// 记下「这一页是照哪个文件的哪一版对的」和每个顶层块的指纹、原文
#[allow(clippy::too_many_arguments)]
fn write_file_rows(
    conn: &Connection,
    page_id: &str,
    source_id: &str,
    file: &FoundFile,
    front: &str,
    newline: &str,
    content: &Value,
    srcs: &[String],
    now: &str,
) -> Result<(), String> {
    let err = |e: rusqlite::Error| e.to_string();
    conn.execute(
        "INSERT INTO note_vault_files (page_id, source_id, rel_path, mtime, size, front, newline, missing, scanned_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)
         ON CONFLICT(page_id) DO UPDATE SET source_id = ?2, rel_path = ?3, mtime = ?4, size = ?5, front = ?6, newline = ?7, missing = 0, needs_rescan = 0, scanned_at = ?8",
        params![page_id, source_id, &file.rel_path, &file.mtime, file.size, front, newline, now],
    ).map_err(err)?;
    conn.execute("DELETE FROM note_vault_blocks WHERE page_id = ?", params![page_id]).map_err(err)?;
    let blocks = content.as_array().map(Vec::as_slice).unwrap_or(&[]);
    for (seq, (block, src)) in blocks.iter().zip(srcs).enumerate() {
        let id = block.get("id").and_then(Value::as_str).unwrap_or("");
        conn.execute(
            "INSERT OR REPLACE INTO note_vault_blocks (page_id, block_id, seq, fingerprint, src) VALUES (?, ?, ?, ?, ?)",
            params![page_id, id, seq as i64, file_fingerprint(block), src],
        ).map_err(err)?;
    }
    Ok(())
}

fn read_root(conn: &Connection) -> Result<Option<String>, String> {
    conn.query_row("SELECT root FROM note_vault WHERE id = 1", [], |row| row.get::<_, String>(0))
        .optional()
        .map_err(|e| e.to_string())
}

/// 这个来源的页：（id, 在不在回收站）。活着的优先
fn find_page(conn: &Connection, source_id: &str) -> Result<Option<(String, bool)>, String> {
    conn.query_row(
        "SELECT id, deleted_at IS NOT NULL FROM note_pages WHERE kind = ?1 AND source_kind = ?2 AND source_id = ?3
         ORDER BY (deleted_at IS NULL) DESC, updated_at DESC LIMIT 1",
        params![PAGE_KIND, SOURCE_KIND, source_id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    ).optional().map_err(|e| e.to_string())
}

// ── 去掉只存在库里的东西 ──

fn strip_run(items: &[Value]) -> Vec<Value> {
    let mut out = Vec::new();
    for item in items {
        match item_type(item) {
            "text" if is_thought_text(item) => {}
            "text" => {
                let mut piece = item.clone();
                if let Some(styles) = piece.get_mut("styles").and_then(Value::as_object_mut) {
                    styles.retain(|name, _| !is_db_only_style(name));
                }
                out.push(piece);
            }
            "link" => {
                let inner = item.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                let mut link = item.clone();
                link["content"] = Value::Array(strip_run(inner));
                out.push(link);
            }
            kind if DB_ONLY_INLINE.contains(&kind) => {}
            _ => out.push(item.clone()),
        }
    }
    out
}

/// 一个块去掉只存在库里的东西（连子块）：批注的话和图标整个去掉，锚点 / 涂色的样式去掉、字留着。
/// # 引用、@ 页面留在原处（写回时另外处理）。写回文件和算指纹都用去掉之后的块
fn strip_db_only(block: &Value) -> Value {
    let mut out = block.clone();
    for run in runs_mut(&mut out) {
        *run = strip_run(run);
    }
    if let Some(children) = out.get_mut("children").and_then(Value::as_array_mut) {
        for child in children.iter_mut() {
            *child = strip_db_only(child);
        }
    }
    out
}

/// 存进 note_vault_blocks、写回时拿来比的指纹
fn file_fingerprint(block: &Value) -> String {
    notes_md::fingerprint(&strip_db_only(block))
}

fn children_of(block: &Value) -> &[Value] {
    block.get("children").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

fn run_has_refs(items: &[Value]) -> bool {
    items.iter().any(|item| match item_type(item) {
        "text" => false,
        "link" => item.get("content").and_then(Value::as_array).is_some_and(|inner| run_has_refs(inner)),
        _ => true,
    })
}

/// 这一块（连子块）里有没有写不进 md 的行内件（# 引用、@ 页面…）
fn has_refs(block: &Value) -> bool {
    runs(block).iter().any(|run| run_has_refs(run)) || children_of(block).iter().any(has_refs)
}

fn replace_refs_in(items: &[Value], title_of: &dyn Fn(&str) -> Option<String>) -> Vec<Value> {
    let mut out = Vec::new();
    for item in items {
        match item_type(item) {
            "text" => out.push(item.clone()),
            "link" => {
                let inner = item.get("content").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
                let mut link = item.clone();
                link["content"] = Value::Array(replace_refs_in(inner, title_of));
                out.push(link);
            }
            _ => {
                let props = item.get("props");
                let target = REF_ID_PROPS.iter().find_map(|key| props.and_then(|p| p.get(*key)).and_then(Value::as_str)).unwrap_or("");
                // 拿不到那一页的标题就略过
                if let Some(title) = title_of(target).filter(|t| !t.trim().is_empty()) {
                    out.push(serde_json::json!({ "type": "text", "text": title, "styles": {} }));
                }
            }
        }
    }
    out
}

/// 新块里的 # 引用、@ 页面写成那一页的标题（连子块）
fn replace_refs(block: &mut Value, title_of: &dyn Fn(&str) -> Option<String>) {
    for run in runs_mut(block) {
        *run = replace_refs_in(run, title_of);
    }
    if let Some(children) = block.get_mut("children").and_then(Value::as_array_mut) {
        for child in children.iter_mut() {
            replace_refs(child, title_of);
        }
    }
}

/// 没有字也没有子块的段落：md 里表示不了，写回时会被跳过（和 notes_md.rs 的 is_empty_paragraph 一个意思）
fn is_empty_paragraph(block: &Value) -> bool {
    item_type(block) == "paragraph" && block_text(block, true, "").trim().is_empty() && children_of(block).is_empty()
}

/// 写出去的块和把写出去的文本再解析出来的块是不是同一个样子：类型、字、子块都一样
fn same_shape(written: &Value, parsed: &Value) -> bool {
    if match_key(written) != match_key(parsed) {
        return false;
    }
    let mine: Vec<&Value> = children_of(written).iter().filter(|b| !is_empty_paragraph(b)).collect();
    let theirs = children_of(parsed);
    mine.len() == theirs.len() && mine.iter().zip(theirs).all(|(a, b)| same_shape(a, b))
}

// ── 写回文件 ──

#[derive(Debug, Serialize, Clone, PartialEq)]
pub struct VaultWriteOutcome {
    pub written: bool,
    /// written 写了 / same 内容没变 / external-change 文件在外面被改过，没写 /
    /// needs-rescan 这个文件等重读，没写 / error:<消息>
    pub reason: String,
    /// 这次留的备份的路径（只有第一次写这个文件时有）
    pub backup: Option<String>,
}

impl VaultWriteOutcome {
    fn skipped(reason: &str) -> Self {
        VaultWriteOutcome { written: false, reason: reason.to_string(), backup: None }
    }
}

struct FileRecord {
    source_id: String,
    mtime: String,
    size: i64,
    front: String,
    newline: String,
    needs_rescan: bool,
    backed_up: bool,
}

/// 路径的每一段都得是普通的名字（挡住 .. 和盘符，写出去的路径不会跑到文件夹外面）
fn safe_relative(rel: &str) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for part in rel.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':']) {
            return None;
        }
        out.push(part);
    }
    (!rel.is_empty()).then_some(out)
}

/// 这一页是不是现在这个文件夹里的文件页。是 → （文件的路径，记着的信息）
fn write_target(conn: &Connection, page_id: &str) -> Result<Option<(PathBuf, FileRecord)>, String> {
    let Some(root) = read_root(conn)? else { return Ok(None) };
    let row: Option<(String, FileRecord)> = conn.query_row(
        "SELECT f.rel_path, f.source_id, f.mtime, f.size, f.front, f.newline, f.needs_rescan, f.backed_up_at IS NOT NULL
         FROM note_vault_files f JOIN note_pages p ON p.id = f.page_id
         WHERE f.page_id = ? AND f.missing = 0 AND p.deleted_at IS NULL",
        params![page_id],
        |row| {
            Ok((row.get(0)?, FileRecord {
                source_id: row.get(1)?,
                mtime: row.get(2)?,
                size: row.get(3)?,
                front: row.get(4)?,
                newline: row.get(5)?,
                needs_rescan: row.get::<_, i64>(6)? != 0,
                backed_up: row.get(7)?,
            }))
        },
    ).optional().map_err(|e| e.to_string())?;
    let Some((rel_path, record)) = row else { return Ok(None) };
    let root = Path::new(&root);
    let prefix = source_prefix(root);
    if record.source_id != format!("{prefix}{rel_path}") {
        // 别的文件夹留下的记录
        return Ok(None);
    }
    Ok(safe_relative(&rel_path).map(|rel| (root.join(rel), record)))
}

/// 先写同目录的临时文件再改名盖上去
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let name = path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
    let temp = path.with_file_name(format!(".{name}.{}{TEMP_SUFFIX}", uuid::Uuid::new_v4().simple()));
    let written = std::fs::File::create(&temp).and_then(|mut file| {
        file.write_all(bytes)?;
        file.sync_all()
    });
    if let Err(e) = written {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("写临时文件失败: {}", e));
    }
    let Err(first) = std::fs::rename(&temp, path) else { return Ok(()) };
    // 盖不上去（有的文件系统不让改名覆盖）：先删再改名。删不掉就收手，原文件还在
    if let Err(e) = std::fs::remove_file(path) {
        let _ = std::fs::remove_file(&temp);
        return Err(format!("换不掉原文件: {}（{}）", first, e));
    }
    std::fs::rename(&temp, path).map_err(|e| format!("原文件已经删掉、新的没能改名过去，内容在 {}: {}", temp.display(), e))
}

fn backup_file(backup_root: &Path, source_id: &str, bytes: &[u8]) -> Result<PathBuf, String> {
    let rel = safe_relative(source_id).ok_or_else(|| format!("备份的路径不对：{}", source_id))?;
    let stamp = chrono::Local::now().format(BACKUP_STAMP_FORMAT);
    let mut name = rel.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(format!(".{stamp}.{MD_EXTENSION}"));
    let path = backup_root.join(rel).with_file_name(name);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("建备份目录失败: {}", e))?;
    }
    std::fs::write(&path, bytes).map_err(|e| format!("写备份失败: {}", e))?;
    Ok(path)
}

fn write_to_file(conn: &Connection, backup_root: &Path, page_id: &str, path: &Path, record: &FileRecord) -> Result<VaultWriteOutcome, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let meta = std::fs::metadata(path).map_err(|e| format!("读不到文件 {}: {}", path.display(), e))?;
    if mtime_string(&meta) != record.mtime || meta.len() as i64 != record.size {
        conn.execute("UPDATE note_vault_files SET needs_rescan = 1 WHERE page_id = ?", params![page_id]).map_err(err)?;
        return Ok(VaultWriteOutcome::skipped(REASON_EXTERNAL));
    }
    if record.needs_rescan {
        return Ok(VaultWriteOutcome::skipped(REASON_NEEDS_RESCAN));
    }

    let raw: String = conn.query_row("SELECT content FROM note_pages WHERE id = ?", params![page_id], |row| row.get(0)).map_err(err)?;
    let content: Vec<Value> = serde_json::from_str(&raw).map_err(|e| format!("正文读不出来: {}", e))?;
    let mut stored: HashMap<String, (String, String)> = {
        let mut stmt = conn.prepare("SELECT block_id, fingerprint, src FROM note_vault_blocks WHERE page_id = ?").map_err(err)?;
        let rows = stmt.query_map(params![page_id], |row| Ok((row.get::<_, String>(0)?, (row.get(1)?, row.get(2)?)))).map_err(err)?;
        rows.collect::<Result<_, _>>().map_err(err)?
    };
    let title_of = |id: &str| -> Option<String> {
        conn.query_row("SELECT title FROM note_pages WHERE id = ?", params![id], |row| row.get(0)).optional().ok().flatten()
    };

    // 要写的块（去掉空段落），和各自要记下的指纹
    let mut blocks: Vec<Value> = Vec::new();
    let mut prints: Vec<String> = Vec::new();
    for block in content.iter().map(strip_db_only).filter(|b| !is_empty_paragraph(b)) {
        let print = notes_md::fingerprint(&block);
        let mut block = block;
        if has_refs(&block) {
            match block.get("id").and_then(Value::as_str).and_then(|id| stored.get_mut(id)) {
                // 有原文：当它没改，原样输出
                Some(entry) => entry.0 = print.clone(),
                None => replace_refs(&mut block, &title_of),
            }
        }
        blocks.push(block);
        prints.push(print);
    }
    let newline = if record.newline.is_empty() { "\n" } else { record.newline.as_str() };
    let text = notes_md::render(&record.front, &blocks, &stored, newline);

    let current = std::fs::read(path).map_err(|e| format!("读不了文件 {}: {}", path.display(), e))?;
    if current == text.as_bytes() {
        return Ok(VaultWriteOutcome::skipped(REASON_SAME));
    }

    let mut backup = None;
    if !record.backed_up {
        let saved = backup_file(backup_root, &record.source_id, &current)?;
        conn.execute("UPDATE note_vault_files SET backed_up_at = ? WHERE page_id = ?", params![now_string(), page_id]).map_err(err)?;
        backup = Some(saved.to_string_lossy().to_string());
    }
    write_atomic(path, text.as_bytes())?;

    // 记下文件的新样子。往后出错也算「写了」：文件已经换了，把它标成等重读就行
    let outcome = VaultWriteOutcome { written: true, reason: REASON_WRITTEN.to_string(), backup };
    let recorded = (|| -> Result<(), String> {
        let meta = std::fs::metadata(path).map_err(|e| e.to_string())?;
        let doc = notes_md::parse(&text);
        let aligned = doc.blocks.len() == blocks.len() && blocks.iter().zip(&doc.blocks).all(|(mine, parsed)| same_shape(mine, &parsed.block));
        let tx = conn.unchecked_transaction().map_err(err)?;
        tx.execute(
            "UPDATE note_vault_files SET mtime = ?, size = ?, front = ?, needs_rescan = ?, scanned_at = ? WHERE page_id = ?",
            params![mtime_string(&meta), meta.len() as i64, &doc.front, !aligned, now_string(), page_id],
        ).map_err(err)?;
        if aligned {
            tx.execute("DELETE FROM note_vault_blocks WHERE page_id = ?", params![page_id]).map_err(err)?;
            for (seq, ((block, print), parsed)) in blocks.iter().zip(&prints).zip(&doc.blocks).enumerate() {
                let id = block.get("id").and_then(Value::as_str).unwrap_or("");
                tx.execute(
                    "INSERT OR REPLACE INTO note_vault_blocks (page_id, block_id, seq, fingerprint, src) VALUES (?, ?, ?, ?, ?)",
                    params![page_id, id, seq as i64, print, &parsed.src],
                ).map_err(err)?;
            }
        }
        tx.commit().map_err(err)
    })();
    if let Err(e) = recorded {
        log::warn!("[NotesVault] 文件写了但记录没跟上（标成等重读）{}: {}", path.display(), e);
        let _ = conn.execute("UPDATE note_vault_files SET needs_rescan = 1 WHERE page_id = ?", params![page_id]);
    }
    Ok(outcome)
}

/// 把一页写回它的 md 文件。不是文件页返回 None；出错不往外抛，带在结果里
fn write_back(conn: &Connection, backup_root: &Path, page_id: &str) -> Option<VaultWriteOutcome> {
    let result = match write_target(conn, page_id) {
        Ok(None) => return None,
        Ok(Some((path, record))) => write_to_file(conn, backup_root, page_id, &path, &record),
        Err(e) => Err(e),
    };
    Some(result.unwrap_or_else(|e| {
        log::warn!("[NotesVault] 写回文件失败（页面 {}）: {}", page_id, e);
        VaultWriteOutcome::skipped(&format!("{REASON_ERROR_PREFIX}{e}"))
    }))
}

// ── 对外 ──

impl Database {
    pub async fn notes_vault_get(&self) -> Result<VaultInfo, String> {
        let conn = self.conn.lock().await;
        Ok(VaultInfo { root: read_root(&conn)? })
    }

    /// 设置本地笔记文件夹（绝对路径，要是存在的目录）；空串 = 取消
    pub async fn notes_vault_set(&self, root: &str) -> Result<VaultInfo, String> {
        let root = root.trim();
        let conn = self.conn.lock().await;
        if root.is_empty() {
            conn.execute("DELETE FROM note_vault", []).map_err(|e| e.to_string())?;
            return Ok(VaultInfo { root: None });
        }
        let path = Path::new(root);
        if !path.is_absolute() {
            return Err("本地笔记文件夹要给绝对路径".to_string());
        }
        if !path.is_dir() {
            return Err(format!("这不是一个存在的文件夹：{}", root));
        }
        conn.execute(
            "INSERT INTO note_vault (id, root, updated_at) VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET root = ?1, updated_at = ?2",
            params![root, now_string()],
        ).map_err(|e| e.to_string())?;
        Ok(VaultInfo { root: Some(root.to_string()) })
    }

    /// 扫一遍文件夹：新文件建页、改过的文件更新页面（带着旧标记）、没变的跳过。只读硬盘
    pub async fn notes_vault_scan(&self) -> Result<VaultScanReport, String> {
        let err = |e: rusqlite::Error| e.to_string();
        let root = { read_root(&*self.conn.lock().await)? }.ok_or_else(|| "还没设置本地笔记文件夹".to_string())?;
        let root_path = PathBuf::from(&root);
        if !root_path.is_dir() {
            return Err(format!("本地笔记文件夹不存在：{}", root));
        }
        let mut report = VaultScanReport { root: root.clone(), ..Default::default() };
        let files = find_md_files(&root_path, &mut report.errors)?;
        report.scanned = files.len();
        let prefix = source_prefix(&root_path);
        let now = now_string();

        let conn = self.conn.lock().await;
        // 页面彻底删掉以后留下的记录
        conn.execute_batch(
            "DELETE FROM note_vault_files WHERE page_id NOT IN (SELECT id FROM note_pages);
             DELETE FROM note_vault_blocks WHERE page_id NOT IN (SELECT id FROM note_pages);",
        ).map_err(err)?;

        let mut seen: HashSet<String> = HashSet::new();
        for file in &files {
            let source_id = format!("{prefix}{}", file.rel_path);
            seen.insert(source_id.clone());
            let page = find_page(&conn, &source_id)?;
            if matches!(page, Some((_, true))) {
                report.skipped += 1;
                continue;
            }
            let page_id = page.map(|(id, _)| id);
            if let Some(id) = page_id.as_deref() {
                // 标了「等重读」的不管修改时间和大小有没有变都重读（读完由 write_file_rows 清掉标记）
                let known: Option<(String, i64)> = conn
                    .query_row("SELECT mtime, size FROM note_vault_files WHERE page_id = ? AND needs_rescan = 0", params![id], |row| Ok((row.get(0)?, row.get(1)?)))
                    .optional()
                    .map_err(err)?;
                if known.is_some_and(|(mtime, size)| !mtime.is_empty() && mtime == file.mtime && size == file.size) {
                    conn.execute("UPDATE note_vault_files SET missing = 0 WHERE page_id = ? AND missing != 0", params![id]).map_err(err)?;
                    report.unchanged += 1;
                    continue;
                }
            }
            let md = match std::fs::read(&file.path).map_err(|e| e.to_string()).and_then(|bytes| String::from_utf8(bytes).map_err(|_| "不是 UTF-8 编码".to_string())) {
                Ok(md) => md,
                Err(e) => {
                    report.errors.push(format!("{}: {}", source_id, e));
                    report.skipped += 1;
                    continue;
                }
            };
            let done = ingest_file(&conn, page_id.as_deref(), &source_id, file, &md, &now)?;
            match done.outcome {
                Outcome::Created => report.created += 1,
                Outcome::Updated => report.updated += 1,
                Outcome::Unchanged => report.unchanged += 1,
            }
            report.marks_kept += done.marks_kept;
            report.marks_lost.extend(done.marks_lost);
        }

        // 库里有页、文件不在了：不删页，记一笔
        let gone: Vec<(String, String)> = {
            let mut stmt = conn.prepare(
                "SELECT id, source_id FROM note_pages
                 WHERE kind = ?1 AND source_kind = ?2 AND deleted_at IS NULL AND source_id IS NOT NULL ORDER BY source_id",
            ).map_err(err)?;
            let rows = stmt.query_map(params![PAGE_KIND, SOURCE_KIND], |row| Ok((row.get(0)?, row.get(1)?))).map_err(err)?;
            rows.filter_map(|r| r.ok()).filter(|(_, source): &(String, String)| source.starts_with(&prefix) && !seen.contains(source)).collect()
        };
        for (page_id, source_id) in gone {
            conn.execute(
                "INSERT INTO note_vault_files (page_id, source_id, rel_path, missing, scanned_at) VALUES (?1, ?2, ?3, 1, ?4)
                 ON CONFLICT(page_id) DO UPDATE SET missing = 1",
                params![&page_id, &source_id, &source_id[prefix.len()..], &now],
            ).map_err(err)?;
            report.missing.push(source_id);
        }
        Ok(report)
    }

    /// 备份放在哪：和库文件同一个数据目录下
    fn vault_backup_dir(&self) -> PathBuf {
        self.get_db_path().parent().map(Path::to_path_buf).unwrap_or_else(Database::default_data_dir).join(BACKUP_DIR)
    }

    /// 保存了一页的正文之后调：这一页是本地笔记的文件页就写回它的 md 文件。不是文件页返回 None
    pub async fn notes_vault_write_back(&self, page_id: &str) -> Option<VaultWriteOutcome> {
        let backup_root = self.vault_backup_dir();
        let conn = self.conn.lock().await;
        write_back(&conn, &backup_root, page_id)
    }

    /// 现在这个文件夹里已经扫到的文件（页面在回收站里的不列）
    pub async fn notes_vault_files(&self) -> Result<Vec<VaultFile>, String> {
        let err = |e: rusqlite::Error| e.to_string();
        let conn = self.conn.lock().await;
        let Some(root) = read_root(&conn)? else { return Ok(Vec::new()) };
        let prefix = source_prefix(Path::new(&root));
        let mut stmt = conn.prepare(
            "SELECT f.page_id, f.source_id, f.rel_path, p.title, f.mtime, f.size,
                    (SELECT COUNT(*) FROM note_thoughts t WHERE t.page_id = p.id AND t.deleted_at IS NULL),
                    f.missing, f.needs_rescan
             FROM note_vault_files f JOIN note_pages p ON p.id = f.page_id
             WHERE p.deleted_at IS NULL
             ORDER BY f.rel_path",
        ).map_err(err)?;
        let rows = stmt.query_map([], |row| {
            Ok(VaultFile {
                page_id: row.get(0)?,
                source_id: row.get(1)?,
                rel_path: row.get(2)?,
                title: row.get(3)?,
                mtime: row.get(4)?,
                size: row.get(5)?,
                thoughts: row.get(6)?,
                missing: row.get::<_, i64>(7)? != 0,
                needs_rescan: row.get::<_, i64>(8)? != 0,
            })
        }).map_err(err)?;
        Ok(rows.filter_map(|r| r.ok()).filter(|f| f.source_id.starts_with(&prefix)).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes::{EnsureContextRequest, UpdateNotePageRequest};
    use serde_json::json;
    use std::collections::BTreeMap;
    use uuid::Uuid;

    const DOC_A: &str = "---\ntags: [虚构]\n---\n\n# 星港日志\n\n第一段讲灯塔。\n\n第二段讲潮汐和**风**。\n\n| 项目 | 数值 |\n| --- | --- |\n| 甲 | 1 |\n\n- 外层\n    - 内层一\n    - 内层二\n";
    const DOC_B: &str = "只有一段，没有标题。\r\n\r\n> 一句引用\r\n";

    /// 临时库 + 临时文件夹（文件夹叫 docs，算出来的 source_id 就是 docs/…）
    struct Fixture {
        dir: PathBuf,
        vault: PathBuf,
        db: Database,
    }

    impl Fixture {
        fn new() -> Self {
            let dir = std::env::temp_dir().join(format!("solevup-vault-test-{}", Uuid::new_v4()));
            let vault = dir.join("files").join("docs");
            std::fs::create_dir_all(&vault).expect("临时文件夹建不了");
            let db = Database::new(dir.join("data")).expect("临时库打不开");
            Fixture { dir, vault, db }
        }

        fn write(&self, rel: &str, text: &str) {
            let path = self.vault.join(rel);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, text).unwrap();
        }

        fn with_docs() -> Self {
            let f = Fixture::new();
            f.write("a.md", DOC_A);
            f.write("小册/b.md", DOC_B);
            f.write(".obsidian/x.md", "# 不该收\n");
            f.write("node_modules/pkg/y.md", "# 不该收\n");
            f.write("自动化监控报告/z.md", "# 不该收\n");
            f.write("notes.txt", "不是 md\n");
            block_on(f.db.notes_vault_set(f.vault.to_str().unwrap())).unwrap();
            f
        }

        /// 文件夹下每个文件的内容
        fn snapshot(&self) -> BTreeMap<PathBuf, Vec<u8>> {
            let mut out = BTreeMap::new();
            let mut pending = vec![self.vault.clone()];
            while let Some(dir) = pending.pop() {
                for entry in std::fs::read_dir(dir).unwrap().flatten() {
                    if entry.file_type().unwrap().is_dir() {
                        pending.push(entry.path());
                    } else {
                        out.insert(entry.path(), std::fs::read(entry.path()).unwrap());
                    }
                }
            }
            out
        }

        fn scan(&self) -> VaultScanReport {
            block_on(self.db.notes_vault_scan()).unwrap()
        }

        fn page_id(&self, source_id: &str) -> String {
            block_on(async { find_page(&*self.db.conn.lock().await, source_id) }).unwrap().expect("没有这一页").0
        }

        fn content(&self, page_id: &str) -> Vec<Value> {
            block_on(self.db.notes_get_page(page_id)).unwrap().unwrap().content.as_array().cloned().unwrap()
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread().enable_all().build().expect("起不了运行时").block_on(f)
    }

    fn find_block<'a>(blocks: &'a [Value], text: &str) -> &'a Value {
        blocks.iter().find(|b| block_text(b, false, " | ") == text).unwrap_or_else(|| panic!("没有这一块：{text}"))
    }

    fn id_of(block: &Value) -> String {
        block["id"].as_str().unwrap().to_string()
    }

    /// 模拟主人把「第一段讲灯塔。」里的「灯塔」标成锚点
    fn mark_lighthouse(f: &Fixture, page_id: &str) -> String {
        let mut blocks = f.content(page_id);
        let at = blocks.iter().position(|b| block_text(b, false, "") == "第一段讲灯塔。").unwrap();
        blocks[at]["content"] = json!([
            { "type": "text", "text": "第一段讲", "styles": {} },
            { "type": "text", "text": "灯塔", "styles": { "anchorHl": "anchor-lighthouse" } },
            { "type": "text", "text": "。", "styles": {} },
        ]);
        let id = id_of(&blocks[at]);
        let req = UpdateNotePageRequest { content: Some(Value::Array(blocks)), ..Default::default() };
        block_on(f.db.notes_update_page(page_id, req)).unwrap();
        id
    }

    fn ref_count(f: &Fixture, page_id: &str, block_id: &str) -> i64 {
        block_on(async {
            f.db.conn.lock().await.query_row(
                "SELECT COUNT(*) FROM note_refs WHERE page_id = ? AND block_id = ? AND anchor_id = 'anchor-lighthouse'",
                params![page_id, block_id],
                |row| row.get(0),
            ).unwrap()
        })
    }

    #[test]
    fn scan_builds_pages_then_everything_is_unchanged() {
        let f = Fixture::with_docs();
        let before = f.snapshot();
        let report = f.scan();
        assert_eq!((report.scanned, report.created, report.updated, report.unchanged, report.skipped), (2, 2, 0, 0, 0));
        assert!(report.missing.is_empty() && report.marks_lost.is_empty() && report.errors.is_empty());

        let files = block_on(f.db.notes_vault_files()).unwrap();
        let listed: Vec<(&str, &str, &str)> = files.iter().map(|x| (x.source_id.as_str(), x.rel_path.as_str(), x.title.as_str())).collect();
        assert_eq!(listed, vec![("docs/a.md", "a.md", "星港日志"), ("docs/小册/b.md", "小册/b.md", "b")]);
        assert!(files.iter().all(|x| !x.missing && x.thoughts == 0 && x.size > 0));
        assert!(files.iter().all(|x| chrono::NaiveDateTime::parse_from_str(&x.mtime, TIME_FORMAT).is_ok()), "修改时间的格式");

        // 标题块留在正文里；表格是真的表格；嵌套列表还在
        let page = block_on(f.db.notes_get_page(&files[0].page_id)).unwrap().unwrap();
        assert_eq!((page.meta.kind.as_str(), page.meta.icon.as_deref(), page.source_kind.as_deref()), ("context", Some("📄"), Some("ai-doc")));
        let blocks = page.content.as_array().unwrap();
        let kinds: Vec<&str> = blocks.iter().map(|b| item_type(b)).collect();
        assert_eq!(kinds, vec!["heading", "paragraph", "paragraph", "table", "bulletListItem"]);
        assert_eq!(blocks[4]["children"].as_array().unwrap().len(), 2);

        // front、换行风格、每个顶层块的原文都记下了：拼起来就是原文件
        let (front, newline, srcs): (String, String, Vec<String>) = block_on(async {
            let conn = f.db.conn.lock().await;
            let (front, newline) = conn
                .query_row("SELECT front, newline FROM note_vault_files WHERE page_id = ?", params![&files[1].page_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap();
            let mut stmt = conn.prepare("SELECT src FROM note_vault_blocks WHERE page_id = ? ORDER BY seq").unwrap();
            let srcs = stmt.query_map(params![&files[1].page_id], |row| row.get(0)).unwrap().filter_map(|r| r.ok()).collect();
            (front, newline, srcs)
        });
        assert_eq!(newline, "\r\n");
        assert_eq!(format!("{front}{}", srcs.concat()), DOC_B);

        let again = f.scan();
        assert_eq!((again.scanned, again.created, again.updated, again.unchanged), (2, 0, 0, 2));
        assert_eq!(f.snapshot(), before, "扫描不能动文件");
    }

    #[test]
    fn edited_file_updates_page_and_keeps_untouched_block_ids() {
        let f = Fixture::with_docs();
        f.scan();
        let page_id = f.page_id("docs/a.md");
        let old = f.content(&page_id);

        f.write("a.md", &DOC_A.replace("第二段讲潮汐和**风**。", "第二段改成讲洋流了。").replace("# 星港日志", "# 星港新日志"));
        let before = f.snapshot();
        let report = f.scan();
        assert_eq!((report.created, report.updated, report.unchanged), (0, 1, 1));
        assert_eq!(f.snapshot(), before);

        let new = f.content(&page_id);
        assert_eq!(block_on(f.db.notes_get_page(&page_id)).unwrap().unwrap().meta.title, "星港新日志");
        for text in ["第一段讲灯塔。", "外层"] {
            assert_eq!(id_of(find_block(&old, text)), id_of(find_block(&new, text)), "没变的块 id 不变：{text}");
        }
        assert_eq!(id_of(&old[3]), id_of(&new[3]), "表格没变，id 不变");
        assert_eq!(old[4]["children"][1]["id"], new[4]["children"][1]["id"], "嵌套的子块 id 不变");
        let changed = find_block(&new, "第二段改成讲洋流了。");
        assert!(old.iter().all(|b| b["id"] != changed["id"]), "改过的段落是新 id");
    }

    #[test]
    fn marks_follow_their_block_and_are_reported_when_lost() {
        let f = Fixture::with_docs();
        f.scan();
        let page_id = f.page_id("docs/a.md");
        let marked_id = mark_lighthouse(&f, &page_id);
        assert_eq!(ref_count(&f, &page_id, &marked_id), 1);

        // 改另一段：标记还在、那一块的 id 没变
        f.write("a.md", &DOC_A.replace("第二段讲潮汐和**风**。", "第二段换了个说法。"));
        let report = f.scan();
        assert_eq!((report.updated, report.marks_kept), (1, 1));
        assert!(report.marks_lost.is_empty());
        let blocks = f.content(&page_id);
        let block = find_block(&blocks, "第一段讲灯塔。");
        assert_eq!(id_of(block), marked_id);
        assert_eq!(block["content"][1]["styles"]["anchorHl"], "anchor-lighthouse");
        assert_eq!(ref_count(&f, &page_id, &marked_id), 1, "索引表里的引用还在");

        // 文件里给这一段加了粗体（字没变）：粗体进来了，标记也还在
        f.write("a.md", &DOC_A.replace("第一段讲灯塔。", "第一段讲**灯塔。**").replace("第二段讲潮汐和**风**。", "第二段换了个说法。"));
        let report = f.scan();
        assert_eq!(report.marks_kept, 1);
        assert!(report.marks_lost.is_empty());
        let blocks = f.content(&page_id);
        let block = find_block(&blocks, "第一段讲灯塔。");
        assert_eq!(id_of(block), marked_id);
        let pieces = block["content"].as_array().unwrap();
        let hit = pieces.iter().find(|p| p["text"] == "灯塔").expect("「灯塔」还是单独一片");
        assert_eq!((hit["styles"]["anchorHl"].as_str(), hit["styles"]["bold"].as_bool()), (Some("anchor-lighthouse"), Some(true)));

        // 把带标记的那一段也改掉：丢了，照实报
        f.write("a.md", &DOC_A.replace("第一段讲灯塔。", "第一段改讲码头。"));
        let report = f.scan();
        assert_eq!(report.marks_kept, 0);
        assert_eq!(report.marks_lost.len(), 1);
        assert_eq!((report.marks_lost[0].page_title.as_str(), report.marks_lost[0].block_text.as_str(), report.marks_lost[0].count), ("星港日志", "第一段讲灯塔。", 1));
        assert_eq!(ref_count(&f, &page_id, &marked_id), 0);
    }

    #[test]
    fn legacy_script_page_is_matched_by_source_id() {
        let f = Fixture::with_docs();
        // 模拟脚本灌的旧页：没有标题块、块 id 是别的、表格拆成了段落，其中一段和一行表格上标了锚点
        let legacy = json!([
            { "id": "old-1", "type": "paragraph", "props": {}, "children": [], "content": [
                { "type": "text", "text": "第一段讲", "styles": {} },
                { "type": "text", "text": "灯塔", "styles": { "anchorHl": "anchor-lighthouse sentence-1" } },
                { "type": "text", "text": "。", "styles": {} },
            ] },
            { "id": "old-2", "type": "paragraph", "props": {}, "children": [], "content": [
                { "type": "text", "text": "第二段讲潮汐和", "styles": {} },
                { "type": "text", "text": "风", "styles": { "bold": true } },
                { "type": "text", "text": "。", "styles": {} },
            ] },
            { "id": "old-3", "type": "paragraph", "props": {}, "children": [], "content": [
                { "type": "text", "text": "甲", "styles": { "bold": true, "anchorHl": "anchor-first" } },
                { "type": "text", "text": " ｜ 1", "styles": {} },
            ] },
            { "id": "old-4", "type": "bulletListItem", "props": {}, "content": [{ "type": "text", "text": "外层", "styles": {} }], "children": [
                { "id": "old-5", "type": "bulletListItem", "props": {}, "content": [{ "type": "text", "text": "内层一", "styles": {} }], "children": [] },
            ] },
        ]);
        let made = block_on(f.db.notes_ensure_context(EnsureContextRequest {
            source_kind: "ai-doc".into(),
            source_id: "docs/a.md".into(),
            title: Some("星港日志".into()),
            icon: Some("📄".into()),
            content: Some(legacy),
            content_text: Some(String::new()),
        })).unwrap();

        let report = f.scan();
        assert_eq!((report.created, report.updated), (1, 1), "a.md 对上旧页，只有 b.md 是新建的");
        assert_eq!(f.page_id("docs/a.md"), made.id);
        let total: i64 = block_on(async {
            f.db.conn.lock().await.query_row("SELECT COUNT(*) FROM note_pages WHERE source_kind = 'ai-doc'", [], |row| row.get(0)).unwrap()
        });
        assert_eq!(total, 2);

        let blocks = f.content(&made.id);
        assert_eq!(item_type(&blocks[0]), "heading");
        assert_eq!(id_of(find_block(&blocks, "第一段讲灯塔。")), "old-1");
        assert_eq!(find_block(&blocks, "第一段讲灯塔。")["content"][1]["styles"]["anchorHl"], "anchor-lighthouse sentence-1");
        assert_eq!(id_of(find_block(&blocks, "第二段讲潮汐和风。")), "old-2");
        assert_eq!(id_of(find_block(&blocks, "外层")), "old-4");
        assert_eq!(blocks[4]["children"][0]["id"], "old-5");
        // 拆成段落的表格行对不上真的表格：这一处标记丢了，照实报
        assert_eq!(report.marks_kept, 1);
        assert_eq!(report.marks_lost.len(), 1);
        assert_eq!((report.marks_lost[0].block_text.as_str(), report.marks_lost[0].count), ("甲 ｜ 1", 1));
    }

    #[test]
    fn trashed_page_is_skipped_and_gone_file_is_listed_not_deleted() {
        let f = Fixture::with_docs();
        f.scan();
        let a = f.page_id("docs/a.md");
        let b = f.page_id("docs/小册/b.md");

        block_on(f.db.notes_trash_page(&a)).unwrap();
        f.write("a.md", &format!("{DOC_A}\n多了一段。\n"));
        std::fs::remove_file(f.vault.join("小册").join("b.md")).unwrap();
        let report = f.scan();
        assert_eq!((report.scanned, report.skipped, report.created, report.updated), (1, 1, 0, 0));
        assert_eq!(report.missing, vec!["docs/小册/b.md".to_string()]);
        let trashed = block_on(f.db.notes_get_page(&a)).unwrap().unwrap();
        assert!(trashed.meta.deleted_at.is_some(), "回收站里的不捞回来");
        assert!(!trashed.content.to_string().contains("多了一段"), "也不更新");
        assert!(block_on(f.db.notes_get_page(&b)).unwrap().unwrap().meta.deleted_at.is_none(), "文件不在了也不删页");

        let files = block_on(f.db.notes_vault_files()).unwrap();
        assert_eq!(files.len(), 1, "回收站里的那页不列");
        assert_eq!((files[0].page_id.as_str(), files[0].missing), (b.as_str(), true));

        // 文件回来了：不再算丢
        f.write("小册/b.md", DOC_B);
        assert!(f.scan().missing.is_empty());
        assert!(!block_on(f.db.notes_vault_files()).unwrap()[0].missing);
    }

    #[test]
    fn root_must_be_set_and_exist() {
        let f = Fixture::new();
        assert!(block_on(f.db.notes_vault_get()).unwrap().root.is_none());
        assert!(block_on(f.db.notes_vault_scan()).unwrap_err().contains("还没设置"));
        assert!(block_on(f.db.notes_vault_files()).unwrap().is_empty());

        let ghost = f.dir.join("没有这个文件夹");
        assert!(block_on(f.db.notes_vault_set(ghost.to_str().unwrap())).is_err());
        assert!(block_on(f.db.notes_vault_set("相对/路径")).is_err());

        let real = f.dir.join("files").join("会被删掉");
        std::fs::create_dir_all(&real).unwrap();
        let set = block_on(f.db.notes_vault_set(real.to_str().unwrap())).unwrap();
        assert_eq!(set.root.as_deref(), real.to_str());
        assert_eq!(block_on(f.db.notes_vault_get()).unwrap().root.as_deref(), real.to_str());
        std::fs::remove_dir_all(&real).unwrap();
        assert!(block_on(f.db.notes_vault_scan()).unwrap_err().contains("不存在"));

        assert!(block_on(f.db.notes_vault_set("  ")).unwrap().root.is_none());
        assert!(block_on(f.db.notes_vault_get()).unwrap().root.is_none());
    }

    #[test]
    fn transplant_keeps_thought_words_icons_and_marks_inside_links() {
        // 旧块：一片涂色 + 批注图标 + 批注的话；文件里把「潮汐」改成了链接
        let old = json!({ "id": "o", "type": "paragraph", "props": {}, "children": [], "content": [
            { "type": "text", "text": "看", "styles": {} },
            { "type": "text", "text": "潮汐表", "styles": { "thoughtHl": "t1" } },
            { "type": "intent", "props": { "id": "t1" } },
            { "type": "text", "text": "（记一下）", "styles": { "thought": "t1" } },
            { "type": "text", "text": "再出门", "styles": {} },
        ] });
        let mut new = notes_md::parse("看[潮汐](https://example.com/tide)表再出门\n").blocks.remove(0).block;
        assert_eq!(match_key(&old), match_key(&new), "批注的话不算进对块用的文字");
        assert_eq!(count_marks(&old), 3);
        assert!(apply_marks(&mut new, &old));

        let pieces = new["content"].as_array().unwrap();
        let kinds: Vec<&str> = pieces.iter().map(item_type).collect();
        assert_eq!(kinds, vec!["text", "link", "text", "intent", "text", "text"]);
        assert_eq!(pieces[1]["content"][0]["styles"]["thoughtHl"], "t1", "链接里的字也带上涂色");
        assert_eq!((pieces[2]["text"].as_str(), pieces[2]["styles"]["thoughtHl"].as_str()), (Some("表"), Some("t1")));
        assert_eq!(pieces[4]["styles"]["thought"], "t1");
        assert_eq!(pieces[5]["text"], "再出门");
        assert_eq!(block_text(&new, true, ""), "看潮汐表（记一下）再出门");
    }

    #[test]
    fn db_only_styles_agree_with_fingerprint() {
        let plain = json!({ "id": "a", "type": "paragraph", "props": {}, "children": [], "content": [{ "type": "text", "text": "字", "styles": {} }] });
        for name in ["anchorHl", "sentenceHl", "thought", "thoughtHl", "thoughtHl3"] {
            let mut marked = plain.clone();
            marked["content"][0]["styles"][name] = json!("x");
            assert!(is_db_only_style(name));
            assert_eq!(notes_md::fingerprint(&marked), notes_md::fingerprint(&plain), "{name} 不该影响指纹");
        }
        assert!(!is_db_only_style("bold"));
    }

    // ── 写回文件 ──

    const DOC_W: &str = "---\ntitle: 虚构手册\n---\n\n# 潮汐手册\n\n第一段提到 [[灯塔]] 和 ==高亮== 的字。\n\n第二段是要改的。\n\n| 项目   |  数值 |\n| :----- | ----: |\n| 甲     |     1 |\n| 乙     |     2 |\n\n- 外层\n    - 内层一\n    - 内层二\n\n```rust\nfn main() {}\n```\n\n最后一段。\n";
    const SECOND: &str = "第二段是要改的。";

    /// 文件夹里只有一篇 w.md，扫过一遍。返回（环境，那一页的 id）
    fn writer(md: &str) -> (Fixture, String) {
        let f = Fixture::new();
        f.write("w.md", md);
        block_on(f.db.notes_vault_set(f.vault.to_str().unwrap())).unwrap();
        assert_eq!(f.scan().created, 1);
        let page_id = f.page_id("docs/w.md");
        (f, page_id)
    }

    /// 照应用里保存的路子走一遍：先存库，再写回文件
    fn save(f: &Fixture, page_id: &str, blocks: Vec<Value>) -> Option<VaultWriteOutcome> {
        block_on(async {
            let req = UpdateNotePageRequest { content: Some(Value::Array(blocks)), ..Default::default() };
            f.db.notes_update_page(page_id, req).await.expect("保存本身不能失败");
            f.db.notes_vault_write_back(page_id).await
        })
    }

    fn reason(outcome: &Option<VaultWriteOutcome>) -> &str {
        outcome.as_ref().map(|o| o.reason.as_str()).unwrap_or("不是文件页")
    }

    fn plain(text: &str) -> Value {
        json!([{ "type": "text", "text": text, "styles": {} }])
    }

    fn paragraph(text: &str) -> Value {
        json!({ "id": Uuid::new_v4().to_string(), "type": "paragraph", "props": {}, "content": plain(text), "children": [] })
    }

    fn at(blocks: &[Value], text: &str) -> usize {
        blocks.iter().position(|b| block_text(b, false, " | ") == text).unwrap_or_else(|| panic!("没有这一块：{text}"))
    }

    fn file_text(f: &Fixture) -> String {
        std::fs::read_to_string(f.vault.join("w.md")).unwrap()
    }

    fn backups(f: &Fixture) -> Vec<PathBuf> {
        let mut out = Vec::new();
        let mut pending = vec![f.dir.join("data").join(BACKUP_DIR)];
        while let Some(dir) = pending.pop() {
            for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
                if entry.file_type().unwrap().is_dir() { pending.push(entry.path()) } else { out.push(entry.path()) }
            }
        }
        out
    }

    fn needs_rescan(f: &Fixture) -> bool {
        block_on(f.db.notes_vault_files()).unwrap()[0].needs_rescan
    }

    /// 记着的每个顶层块的 id（按顺序）
    fn recorded_ids(f: &Fixture, page_id: &str) -> Vec<String> {
        block_on(async {
            let conn = f.db.conn.lock().await;
            let mut stmt = conn.prepare("SELECT block_id FROM note_vault_blocks WHERE page_id = ? ORDER BY seq").unwrap();
            let ids = stmt.query_map(params![page_id], |row| row.get(0)).unwrap().filter_map(|r| r.ok()).collect();
            ids
        })
    }

    #[test]
    fn saving_without_real_changes_never_touches_the_file() {
        let (f, page_id) = writer(DOC_W);
        let before = f.snapshot();

        // 原样再存一次（编辑器末尾总带一个空段落）
        let mut blocks = f.content(&page_id);
        blocks.push(paragraph(""));
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "same");

        // 只标锚点、只加批注（图标 + 批注的话 + 涂色）
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = json!([
            { "type": "text", "text": "第二段", "styles": { "anchorHl": "anchor-x sentence-y" } },
            { "type": "text", "text": "是要改的", "styles": { "thoughtHl": "t1", "sentenceHl": "s1" } },
            { "type": "intent", "props": { "id": "t1" } },
            { "type": "text", "text": "（这是批注）", "styles": { "thought": "t1" } },
            { "type": "text", "text": "。", "styles": {} },
        ]);
        let outcome = save(&f, &page_id, blocks);
        assert_eq!(outcome, Some(VaultWriteOutcome { written: false, reason: "same".into(), backup: None }));

        assert_eq!(f.snapshot(), before, "文件一个字节都没动");
        assert!(backups(&f).is_empty(), "没写就没有备份");
        assert!(!needs_rescan(&f));
    }

    #[test]
    fn editing_one_paragraph_rewrites_only_that_paragraph_and_backs_up_once() {
        let (f, page_id) = writer(DOC_W);
        let mut blocks = f.content(&page_id);
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = plain("第二段改过了。");
        let outcome = save(&f, &page_id, blocks.clone()).unwrap();
        assert_eq!((outcome.written, outcome.reason.as_str()), (true, "written"));
        assert_eq!(file_text(&f), DOC_W.replace(SECOND, "第二段改过了。"), "别的行逐字节不变");

        // 备份：数据目录/vault-backups/docs/w.md.<时间>.md，内容是原样的
        let saved = backups(&f);
        assert_eq!(saved.len(), 1);
        assert_eq!(outcome.backup.as_deref(), saved[0].to_str());
        assert_eq!(saved[0].parent().unwrap(), f.dir.join("data").join("vault-backups").join("docs"));
        let name = saved[0].file_name().unwrap().to_string_lossy().to_string();
        assert!(name.starts_with("w.md.") && name.ends_with(".md") && name.len() == "w.md.20260101-000000.md".len(), "备份的名字：{name}");
        assert_eq!(std::fs::read_to_string(&saved[0]).unwrap(), DOC_W);

        // 再改一次：写了，不再备份
        blocks[i]["content"] = plain("第二段又改了。");
        let outcome = save(&f, &page_id, blocks.clone()).unwrap();
        assert_eq!((outcome.written, outcome.backup), (true, None));
        assert_eq!(file_text(&f), DOC_W.replace(SECOND, "第二段又改了。"));
        assert_eq!(backups(&f).len(), 1);

        // 不改东西再保存：不写
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "same");
        // 记录和文件一致：再扫是没变，块 id 也没变
        let report = f.scan();
        assert_eq!((report.unchanged, report.updated), (1, 0));
        let ids = |list: &[Value]| list.iter().map(id_of).collect::<Vec<_>>();
        assert_eq!(ids(&f.content(&page_id)), ids(&blocks));
        assert_eq!(recorded_ids(&f, &page_id), ids(&blocks));
    }

    #[test]
    fn adding_deleting_and_editing_a_table_cell_change_only_those_places() {
        let (f, page_id) = writer(DOC_W);
        let mut blocks = f.content(&page_id);
        // 加一段、删最后一段、改表格里一个格子
        blocks.insert(at(&blocks, SECOND) + 1, paragraph("新加的一段。"));
        blocks.remove(at(&blocks, "最后一段。"));
        let table = blocks.iter().position(|b| item_type(b) == "table").unwrap();
        blocks[table]["content"]["rows"][2]["cells"][0]["content"] = plain("丙");
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "written");

        let expected = "---\ntitle: 虚构手册\n---\n\n# 潮汐手册\n\n第一段提到 [[灯塔]] 和 ==高亮== 的字。\n\n第二段是要改的。\n\n新加的一段。\n\n| 项目   |  数值 |\n| :----- | ----: |\n| 甲     |     1 |\n| 丙 | 2 |\n\n- 外层\n    - 内层一\n    - 内层二\n\n```rust\nfn main() {}\n```\n\n";
        assert_eq!(file_text(&f), expected);

        // 写回以后记录跟上了文件：再扫没变、块 id 不变、再存不写
        assert!(!needs_rescan(&f));
        let report = f.scan();
        assert_eq!((report.unchanged, report.updated), (1, 0));
        let ids = |list: &[Value]| list.iter().map(id_of).collect::<Vec<_>>();
        assert_eq!(ids(&f.content(&page_id)), ids(&blocks));
        assert_eq!(recorded_ids(&f, &page_id), ids(&blocks));
        assert_eq!(reason(&save(&f, &page_id, blocks)), "same");
        assert_eq!(file_text(&f), expected);
    }

    #[test]
    fn file_changed_outside_is_left_alone_until_rescanned() {
        let (f, page_id) = writer(DOC_W);
        let outside = DOC_W.replace("最后一段。", "最后一段在外面被改长了。");
        f.write("w.md", &outside);

        let mut blocks = f.content(&page_id);
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = plain("应用里改的。");
        let outcome = save(&f, &page_id, blocks.clone());
        assert_eq!(outcome, Some(VaultWriteOutcome { written: false, reason: "external-change".into(), backup: None }));
        assert_eq!(file_text(&f), outside, "文件保持外面改的样子");
        assert!(needs_rescan(&f));
        assert!(f.content(&page_id).iter().any(|b| block_text(b, false, "") == "应用里改的。"), "库里的正文照存");
        // 重读之前再存也不写
        assert_eq!(reason(&save(&f, &page_id, blocks)), "external-change");

        // 再扫：页面跟上文件，标记清掉，之后又能正常写
        assert_eq!(f.scan().updated, 1);
        assert!(!needs_rescan(&f));
        let mut blocks = f.content(&page_id);
        at(&blocks, "最后一段在外面被改长了。");
        at(&blocks, SECOND);
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "same");
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = plain("这回写得进去。");
        assert_eq!(reason(&save(&f, &page_id, blocks)), "written");
        assert_eq!(file_text(&f), outside.replace(SECOND, "这回写得进去。"));
    }

    #[test]
    fn thought_words_never_reach_the_file() {
        let (f, page_id) = writer(DOC_W);
        let mut blocks = f.content(&page_id);
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = json!([
            { "type": "text", "text": "第二段", "styles": { "anchorHl": "anchor-x", "bold": true } },
            { "type": "intent", "props": { "id": "t1" } },
            { "type": "text", "text": "（这是批注）", "styles": { "thought": "t1" } },
            { "type": "text", "text": "改了别的字。", "styles": { "thoughtHl": "t1" } },
        ]);
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "written");
        assert_eq!(file_text(&f), DOC_W.replace(SECOND, "**第二段**改了别的字。"));
        assert!(!needs_rescan(&f));
        assert_eq!(reason(&save(&f, &page_id, blocks)), "same");
        // 库里的批注还在
        let kept = f.content(&page_id);
        assert_eq!(kept[i]["content"][2]["styles"]["thought"], "t1");
    }

    #[test]
    fn crlf_and_missing_final_newline_are_kept() {
        let original = "第一行。\r\n\r\n第二行。";
        let (f, page_id) = writer(original);
        let mut blocks = f.content(&page_id);
        blocks[0]["content"] = plain("改了。");
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "written");
        assert_eq!(file_text(&f), "改了。\r\n\r\n第二行。");
        blocks[1]["content"] = plain("也改了。");
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "written");
        assert_eq!(file_text(&f), "改了。\r\n\r\n也改了。", "末尾本来没有换行，还是没有");
        blocks.push(paragraph("新的一段。"));
        assert_eq!(reason(&save(&f, &page_id, blocks)), "written");
        assert_eq!(file_text(&f), "改了。\r\n\r\n也改了。\r\n\r\n新的一段。\r\n");
        assert!(!needs_rescan(&f));
    }

    #[test]
    fn write_failure_does_not_fail_the_save() {
        let (f, page_id) = writer(DOC_W);
        let moved = f.dir.join("files").join("挪走了");
        std::fs::rename(&f.vault, &moved).unwrap();

        let mut blocks = f.content(&page_id);
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = plain("文件夹不在了也要存得进库。");
        let outcome = save(&f, &page_id, blocks).unwrap();
        assert!(!outcome.written && outcome.reason.starts_with("error:"), "{}", outcome.reason);
        assert!(f.content(&page_id).iter().any(|b| block_text(b, false, "") == "文件夹不在了也要存得进库。"));
        assert_eq!(std::fs::read_to_string(moved.join("w.md")).unwrap(), DOC_W);
    }

    #[test]
    fn structure_change_is_written_then_sorted_out_by_the_next_scan() {
        let (f, page_id) = writer(DOC_W);
        let mut blocks = f.content(&page_id);
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = plain("# 变成标题了");
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "written");
        let written = DOC_W.replace(SECOND, "# 变成标题了");
        assert_eq!(file_text(&f), written);
        assert!(needs_rescan(&f), "写出去是标题、库里还是段落：等重读");

        // 重读之前不再往这个文件里写
        blocks[0]["content"] = plain("标题也改了");
        assert_eq!(reason(&save(&f, &page_id, blocks)), "needs-rescan");
        assert_eq!(file_text(&f), written);

        // 时间和大小没变也重读；读完块对得上
        let report = f.scan();
        assert_eq!((report.updated, report.unchanged), (1, 0));
        assert!(!needs_rescan(&f));
        let blocks = f.content(&page_id);
        assert_eq!(item_type(&blocks[at(&blocks, "变成标题了")]), "heading");
        assert_eq!(recorded_ids(&f, &page_id), blocks.iter().map(id_of).collect::<Vec<_>>());
        assert_eq!(reason(&save(&f, &page_id, blocks)), "same");
        assert_eq!(file_text(&f), written);
    }

    #[test]
    fn page_refs_keep_old_blocks_as_they_were_and_become_titles_in_new_blocks() {
        let (f, page_id) = writer(DOC_W);
        // 不是文件页：没有 vault 这回事
        let other = block_on(f.db.notes_create_page(crate::notes::CreateNotePageRequest {
            id: None, parent_id: None, title: Some("灯塔守则".into()), icon: None, kind: None, alias_of: None,
        })).unwrap();
        assert_eq!(save(&f, &other.id, vec![paragraph("随便写点")]), None);

        let mention = json!({ "type": "pageMention", "props": { "pageId": other.id } });
        let mut blocks = f.content(&page_id);
        // 原有的块里插了一个 @ 页面：写不进 md，这一块当没改
        let i = at(&blocks, SECOND);
        blocks[i]["content"] = json!([{ "type": "text", "text": SECOND, "styles": {} }, mention.clone()]);
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "same");

        // 新块里的 @ 页面写成那一页的标题；指向不存在的页的略过
        let mut fresh = paragraph("");
        fresh["content"] = json!([
            { "type": "text", "text": "见 ", "styles": {} },
            mention,
            { "type": "pageMention", "props": { "pageId": "没有这一页" } },
        ]);
        blocks.push(fresh);
        assert_eq!(reason(&save(&f, &page_id, blocks.clone())), "written");
        assert_eq!(file_text(&f), format!("{DOC_W}\n见 灯塔守则\n"));
        assert_eq!(reason(&save(&f, &page_id, blocks)), "same");
    }

    #[test]
    fn stripping_removes_only_what_lives_in_the_database() {
        let block = json!({ "id": "a", "type": "bulletListItem", "props": {}, "content": [
            { "type": "text", "text": "外", "styles": { "bold": true, "anchorHl": "x", "thoughtHl2": "t" } },
            { "type": "intent", "props": { "id": "t" } },
            { "type": "text", "text": "（批注）", "styles": { "thought": "t" } },
            { "type": "anchorRef", "props": { "anchorId": "x" } },
        ], "children": [
            { "id": "b", "type": "paragraph", "props": {}, "children": [], "content": [{ "type": "text", "text": "（子块里的批注）", "styles": { "thought": "t" } }] },
        ] });
        let stripped = strip_db_only(&block);
        assert_eq!(stripped["content"], json!([
            { "type": "text", "text": "外", "styles": { "bold": true } },
            { "type": "anchorRef", "props": { "anchorId": "x" } },
        ]));
        assert_eq!(stripped["children"][0]["content"], json!([]));
        assert!(has_refs(&stripped) && is_empty_paragraph(&stripped["children"][0]));
        assert_eq!(file_fingerprint(&block), notes_md::fingerprint(&stripped));
        assert!(safe_relative("docs/小册/b.md").is_some());
        assert!(safe_relative("docs/../x.md").is_none() && safe_relative("C:/x.md").is_none() && safe_relative("").is_none());
    }

    #[test]
    fn tables_from_the_read_only_version_get_columns_and_wait_for_a_rescan() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE note_vault_files (page_id TEXT PRIMARY KEY, source_id TEXT NOT NULL, rel_path TEXT NOT NULL, mtime TEXT NOT NULL DEFAULT '',
                size INTEGER NOT NULL DEFAULT 0, front TEXT NOT NULL DEFAULT '', newline TEXT NOT NULL DEFAULT '', missing INTEGER NOT NULL DEFAULT 0, scanned_at TEXT NOT NULL);
             INSERT INTO note_vault_files (page_id, source_id, rel_path, scanned_at) VALUES ('p', 'docs/a.md', 'a.md', '2026-01-01 00:00:00');",
        ).unwrap();
        init_tables(&conn).unwrap();
        let (flag, backed): (i64, Option<String>) = conn.query_row("SELECT needs_rescan, backed_up_at FROM note_vault_files", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
        assert_eq!((flag, backed), (1, None), "旧记录的指纹是老算法算的，先等重读");
        conn.execute("UPDATE note_vault_files SET needs_rescan = 0", []).unwrap();
        init_tables(&conn).unwrap();
        assert_eq!(conn.query_row("SELECT needs_rescan FROM note_vault_files", [], |row| row.get::<_, i64>(0)).unwrap(), 0, "只在加列的那一次标");
    }
}
