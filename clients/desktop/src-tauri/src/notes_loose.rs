// ══════════════════════════════════════════════
// 游离的锚点句：Fairy 记想法卡片时顺手拟的句子。
//   笔记里的锚点句本来写在某个锚点（一个词）底下。Fairy 拟句子的那一刻不起词，
//   句子先挂在它那张想法卡片上游离着（表 note_loose_sentences），之后一批一批整理：
//   归到哪个锚点、那个锚点挂在哪个领域底下，由模型提议、主人认。
//   认下以后句子成为那个锚点里的一个锚点句块（块 id 沿用这里的 id），这一行留着，
//   记下去了哪个锚点，想法卡片下面的小条靠它继续找到那一句。
//
//   旧的记卡入口（/api/context/cards、/api/context/bindings，手机端和桌面端的 Fairy 都在用）
//   由 api.rs 转到这里，所以没更新的手机端记的卡也进笔记。
//   Fairy 记的卡可以带一段引用（这张卡是听哪段原文想到的，比如视频转录里的一句），放成卡片最上面的引用块；
//   之后改卡片的字只换引用块下面的话，引用块留着。
// ══════════════════════════════════════════════

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use uuid::Uuid;

use crate::db::Database;
use crate::notes::{insert_page, now_string, text_to_blocks};

pub const CATEGORIES: [&str; 3] = ["motive", "view", "practice"];
/// 一张卡片底下最多挂几句游离的句子
const MAX_PER_CARD: usize = 6;
const SENTENCE_MAX_CHARS: usize = 200;
/// 这么多秒之内、说的是同一件事的第二张卡不另建（Fairy 的工具和后台沉淀会各记一次）
const DUPLICATE_WINDOW_SECS: i64 = 180;
/// 两段话的相同二字片段占到这个比例就算同一件事
const DUPLICATE_SIMILARITY: f64 = 0.5;

pub(crate) fn init_tables(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS note_loose_sentences (
            id TEXT PRIMARY KEY,
            card_id TEXT NOT NULL,
            category TEXT NOT NULL DEFAULT '',
            text TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            anchor_id TEXT,
            placed_at TEXT,
            proposal TEXT,
            proposed_at TEXT,
            deleted_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_note_loose_card ON note_loose_sentences(card_id);",
    ).map_err(|e| format!("创建游离锚点句表失败: {}", e))
}

/// 想法卡片下面的一句锚点句
#[derive(Debug, Serialize, Clone)]
pub struct CardSentence {
    pub id: String,
    /// motive / view / practice，没标是空串
    pub category: String,
    pub text: String,
    /// 在哪个锚点底下；还游离着是空
    pub anchor_id: Option<String>,
    pub anchor_title: String,
}

fn similarity(a: &str, b: &str) -> f64 {
    let grams = |s: &str| -> std::collections::HashSet<(char, char)> {
        let chars: Vec<char> = s.chars().filter(|c| c.is_alphanumeric()).collect();
        chars.windows(2).map(|w| (w[0], w[1])).collect()
    };
    let (ga, gb) = (grams(a), grams(b));
    let smaller = ga.len().min(gb.len());
    if smaller == 0 {
        return 0.0;
    }
    ga.intersection(&gb).count() as f64 / smaller as f64
}

/// 一张卡片底下的句子：正文里标了锚点并点到某一句的（note_refs） + 挂在卡片上的（游离的、已经归了锚点的）
pub(crate) fn card_sentences(conn: &Connection, card_id: &str, inline: bool) -> Result<Vec<CardSentence>, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let mut out: Vec<CardSentence> = Vec::new();
    let block_of = |anchor_id: &str, sentence_id: &str| -> Result<Option<(String, String, String)>, String> {
        conn.query_row(
            "SELECT b.text, b.props, p.title FROM note_blocks b JOIN note_pages p ON p.id = b.page_id
             WHERE b.page_id = ? AND b.id = ? AND b.type = 'anchorSentence' AND p.deleted_at IS NULL",
            params![anchor_id, sentence_id],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
        ).optional().map_err(err)
    };
    let category_of = |props: &str| -> String {
        serde_json::from_str::<serde_json::Value>(props).ok()
            .and_then(|p| p.get("category").and_then(|c| c.as_str()).map(str::to_string))
            .unwrap_or_default()
    };

    let sql = if inline {
        "SELECT DISTINCT anchor_id, sentence_id FROM note_refs WHERE thought_id = ? AND sentence_id <> ''"
    } else {
        "SELECT DISTINCT anchor_id, sentence_id FROM note_refs WHERE page_id = ? AND sentence_id <> ''"
    };
    let mut pairs: Vec<(String, String)> = conn.prepare(sql).map_err(err)?
        .query_map(params![card_id], |row| Ok((row.get(0)?, row.get(1)?))).map_err(err)?
        .filter_map(|r| r.ok()).collect();
    if inline {
        // 批注旁边的原文里标的锚点句也算这张卡的：它所在的那一块、它涂过的那几块。
        //   迁过来的批注都是这样——锚点句标在旁边的原文上，不在批注自己的话里（主人 2026-12-09：「这种应该有锚点句的吧？」）。
        //   同一块里别的批注自己的话里标的不算。
        for (anchor_id, sentence_id) in nearby_sentence_refs(conn, card_id)? {
            if !pairs.iter().any(|(a, s)| *a == anchor_id && *s == sentence_id) {
                pairs.push((anchor_id, sentence_id));
            }
        }
    }
    for (anchor_id, sentence_id) in pairs {
        if let Some((text, props, title)) = block_of(&anchor_id, &sentence_id)? {
            if text.trim().is_empty() {
                continue;
            }
            out.push(CardSentence { id: sentence_id, category: category_of(&props), text, anchor_id: Some(anchor_id), anchor_title: title });
        }
    }

    let rows: Vec<(String, String, String, Option<String>)> = conn.prepare(
        "SELECT id, category, text, anchor_id FROM note_loose_sentences WHERE card_id = ? AND deleted_at IS NULL ORDER BY created_at ASC, rowid ASC",
    ).map_err(err)?
        .query_map(params![card_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))).map_err(err)?
        .filter_map(|r| r.ok()).collect();
    for (id, category, text, anchor_id) in rows {
        if out.iter().any(|s| s.id == id) {
            continue;
        }
        match anchor_id {
            // 归了锚点的：字以锚点里现在的那一句为准；那一句不在了就不显示
            Some(anchor) => {
                if let Some((now_text, props, title)) = block_of(&anchor, &id)? {
                    out.push(CardSentence { id, category: category_of(&props), text: now_text, anchor_id: Some(anchor), anchor_title: title });
                }
            }
            None => out.push(CardSentence { id, category, text, anchor_id: None, anchor_title: String::new() }),
        }
    }
    Ok(out)
}

/// 一条批注所在的那一块、涂过的那几块原文里标着锚点句的地方（批注自己的话里的除外，那些上面已经算过）
fn nearby_sentence_refs(conn: &Connection, thought_id: &str) -> Result<Vec<(String, String)>, String> {
    let err = |e: rusqlite::Error| e.to_string();
    let Some((page_id, block_id, quote_blocks)) = conn.query_row(
        "SELECT page_id, block_id, quote_blocks FROM note_thoughts WHERE id = ? AND deleted_at IS NULL",
        params![thought_id],
        |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?)),
    ).optional().map_err(err)? else {
        return Ok(Vec::new());
    };
    let mut blocks = vec![block_id];
    for b in serde_json::from_str::<Vec<String>>(&quote_blocks).unwrap_or_default() {
        if !blocks.contains(&b) {
            blocks.push(b);
        }
    }
    let mut stmt = conn.prepare(
        "SELECT DISTINCT anchor_id, sentence_id FROM note_refs
         WHERE page_id = ? AND block_id = ? AND sentence_id <> '' AND thought_id = ''",
    ).map_err(err)?;
    let mut out: Vec<(String, String)> = Vec::new();
    for block in &blocks {
        let rows = stmt.query_map(params![page_id, block], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
            .map_err(err)?;
        for pair in rows.filter_map(|r| r.ok()) {
            if !out.contains(&pair) {
                out.push(pair);
            }
        }
    }
    Ok(out)
}

const QUOTE_BLOCK: &str = "quote";
/// 引用最多留多少字
const QUOTE_MAX_CHARS: usize = 600;

/// 一块里的纯文字（行内内容里的字连起来）
fn block_plain_text(block: &serde_json::Value) -> String {
    block.get("content").and_then(|c| c.as_array()).map(|items| {
        items.iter().filter_map(|i| i.get("text").and_then(|t| t.as_str())).collect::<String>()
    }).unwrap_or_default()
}

/// 想法卡片的正文：有引用就先放引用块（多行就多块），再是自己的话
fn thought_body(quote: &str, text: &str) -> (serde_json::Value, String) {
    let mut blocks: Vec<serde_json::Value> = quote.lines().map(str::trim).filter(|l| !l.is_empty()).map(|line| serde_json::json!({
        "id": Uuid::new_v4().to_string(),
        "type": QUOTE_BLOCK,
        "props": {},
        "content": [{ "type": "text", "text": line, "styles": {} }],
        "children": [],
    })).collect();
    if let serde_json::Value::Array(rest) = text_to_blocks(text) {
        blocks.extend(rest);
    }
    let plain = if quote.trim().is_empty() { text.trim().to_string() } else { format!("{}\n{}", quote.trim(), text.trim()) };
    (serde_json::Value::Array(blocks), plain)
}

/// 旧入口用的一张笔记想法卡片
pub struct LegacyThought {
    pub id: String,
    pub text: String,
    pub source_id: Option<String>,
    pub created_at: String,
}

impl Database {
    pub async fn notes_is_thought_page(&self, id: &str) -> bool {
        let conn = self.conn.lock().await;
        conn.query_row("SELECT 1 FROM note_pages WHERE id = ? AND kind = 'thought'", params![id], |_| Ok(()))
            .optional().ok().flatten().is_some()
    }

    /// Fairy 记一张想法卡片。source_bvid 是它源于哪个视频（那个视频有语境页就关联上）；
    /// quote 是它是听哪段原文想到的（放成最上面的引用块）。刚刚记过一张说同一件事的，就返回那一张，不另建。
    pub async fn notes_fairy_thought(&self, text: &str, source_bvid: Option<&str>, quote: Option<&str>) -> Result<String, String> {
        let text = text.trim();
        if text.is_empty() {
            return Err("想法是空的".to_string());
        }
        let quote: String = quote.map(str::trim).unwrap_or("").chars().take(QUOTE_MAX_CHARS).collect();
        let conn = self.conn.lock().await;
        let since = (chrono::Local::now() - chrono::Duration::seconds(DUPLICATE_WINDOW_SECS))
            .format("%Y-%m-%d %H:%M:%S").to_string();
        let recent: Vec<(String, String)> = conn.prepare(
            "SELECT id, content_text FROM note_pages WHERE kind = 'thought' AND deleted_at IS NULL AND created_at >= ?",
        ).map_err(|e| e.to_string())?
            .query_map(params![since], |row| Ok((row.get(0)?, row.get(1)?))).map_err(|e| e.to_string())?
            .filter_map(|r| r.ok()).collect();
        if let Some((id, _)) = recent.into_iter().find(|(_, body)| similarity(body, text) >= DUPLICATE_SIMILARITY) {
            return Ok(id);
        }
        let (content, content_text) = thought_body(&quote, text);
        let meta = insert_page(&conn, None, "thought", "", None, content, &content_text, None)?;
        if let Some(bvid) = source_bvid.map(str::trim).filter(|b| !b.is_empty()) {
            let context: Option<String> = conn.query_row(
                "SELECT id FROM note_pages WHERE kind = 'context' AND source_kind = 'bili' AND source_id = ? AND deleted_at IS NULL LIMIT 1",
                params![bvid],
                |row| row.get(0),
            ).optional().map_err(|e| e.to_string())?;
            if let Some(context) = context {
                conn.execute("UPDATE note_pages SET context_page_id = ? WHERE id = ?", params![context, &meta.id])
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(meta.id)
    }

    /// 往一张想法卡片上挂几句游离的句子（同一张卡上字一样的、或说的是同一件事的不重复挂）。返回这次传来的每一句最后对应的那一行
    pub async fn notes_add_loose_sentences(&self, card_id: &str, sentences: &[(String, String)]) -> Result<Vec<CardSentence>, String> {
        let conn = self.conn.lock().await;
        let err = |e: rusqlite::Error| e.to_string();
        let mut existing: Vec<CardSentence> = conn.prepare(
            "SELECT id, category, text, anchor_id FROM note_loose_sentences WHERE card_id = ? AND deleted_at IS NULL",
        ).map_err(err)?
            .query_map(params![card_id], |row| Ok(CardSentence {
                id: row.get(0)?, category: row.get(1)?, text: row.get(2)?, anchor_id: row.get(3)?, anchor_title: String::new(),
            })).map_err(err)?
            .filter_map(|r| r.ok()).collect();
        let now = now_string();
        let mut out = Vec::new();
        for (text, category) in sentences {
            let text: String = text.trim().chars().take(SENTENCE_MAX_CHARS).collect();
            if text.is_empty() {
                continue;
            }
            let category = if CATEGORIES.contains(&category.as_str()) { category.clone() } else { String::new() };
            if let Some(same) = existing.iter().find(|s| s.text == text || similarity(&s.text, &text) >= DUPLICATE_SIMILARITY) {
                out.push(same.clone());
                continue;
            }
            if existing.len() >= MAX_PER_CARD {
                break;
            }
            let row = CardSentence { id: Uuid::new_v4().to_string(), category, text, anchor_id: None, anchor_title: String::new() };
            conn.execute(
                "INSERT INTO note_loose_sentences (id, card_id, category, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
                params![&row.id, card_id, &row.category, &row.text, &now, &now],
            ).map_err(err)?;
            existing.push(row.clone());
            out.push(row);
        }
        Ok(out)
    }

    /// 换掉一张单独写的想法卡片的话：最上面的引用块留着，下面的换成 text。返回新的正文和纯文字（调用方拿去存）
    pub async fn notes_thought_rewrite(&self, id: &str, text: &str) -> Result<(serde_json::Value, String), String> {
        let conn = self.conn.lock().await;
        let content: String = conn.query_row(
            "SELECT content FROM note_pages WHERE id = ? AND kind = 'thought' AND deleted_at IS NULL",
            params![id],
            |row| row.get(0),
        ).optional().map_err(|e| e.to_string())?.ok_or_else(|| "这张想法卡片不在了".to_string())?;
        let blocks: Vec<serde_json::Value> = serde_json::from_str(&content).unwrap_or_default();
        let quote = blocks.iter()
            .take_while(|b| b.get("type").and_then(|t| t.as_str()) == Some(QUOTE_BLOCK))
            .map(block_plain_text)
            .collect::<Vec<_>>()
            .join("\n");
        Ok(thought_body(&quote, text))
    }

    pub async fn notes_card_sentences(&self, card_id: &str) -> Result<Vec<CardSentence>, String> {
        let conn = self.conn.lock().await;
        card_sentences(&conn, card_id, false)
    }

    /// 改一句游离的句子的字或类别；传 delete = 不要这一句了
    pub async fn notes_update_loose_sentence(&self, id: &str, text: Option<&str>, category: Option<&str>, delete: bool) -> Result<(), String> {
        let conn = self.conn.lock().await;
        let now = now_string();
        let n = if delete {
            conn.execute("UPDATE note_loose_sentences SET deleted_at = ? WHERE id = ? AND anchor_id IS NULL", params![&now, id])
        } else {
            let text = text.map(|t| t.trim().chars().take(SENTENCE_MAX_CHARS).collect::<String>());
            if text.as_deref() == Some("") {
                return Err("句子不能是空的".to_string());
            }
            if let Some(c) = category {
                if !c.is_empty() && !CATEGORIES.contains(&c) {
                    return Err("不认识的类别".to_string());
                }
            }
            conn.execute(
                "UPDATE note_loose_sentences SET text = COALESCE(?, text), category = COALESCE(?, category), updated_at = ?
                 WHERE id = ? AND anchor_id IS NULL AND deleted_at IS NULL",
                params![text, category, &now, id],
            )
        }.map_err(|e| e.to_string())?;
        if n == 0 {
            return Err("这一句不在了，或者已经归到锚点底下（去锚点里改）".to_string());
        }
        Ok(())
    }

    /// 旧入口读卡用：只在笔记里、旧表里没有的想法卡片
    pub async fn notes_thoughts_for_legacy_feed(&self) -> Result<Vec<LegacyThought>, String> {
        let conn = self.conn.lock().await;
        let mut stmt = conn.prepare(
            "SELECT p.id, p.content_text, c.source_id, p.created_at FROM note_pages p
             LEFT JOIN note_pages c ON c.id = p.context_page_id AND c.deleted_at IS NULL AND c.source_kind = 'bili'
             WHERE p.kind = 'thought' AND p.deleted_at IS NULL AND p.id NOT IN (SELECT id FROM context_cards)
             ORDER BY p.created_at DESC",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |row| Ok(LegacyThought {
            id: row.get(0)?, text: row.get(1)?, source_id: row.get(2)?, created_at: row.get(3)?,
        })).map_err(|e| e.to_string())?;
        Ok(rows.filter_map(|r| r.ok()).collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thought_body_keeps_quote_on_top() {
        let (blocks, plain) = thought_body("原来是这么回事", "我想试试");
        let kinds: Vec<&str> = blocks.as_array().unwrap().iter().map(|b| b["type"].as_str().unwrap()).collect();
        assert_eq!(kinds, vec!["quote", "paragraph"]);
        assert_eq!(block_plain_text(&blocks[0]), "原来是这么回事");
        assert_eq!(plain, "原来是这么回事\n我想试试");
        let (only, plain) = thought_body("", "只有自己的话");
        assert_eq!(only.as_array().unwrap().len(), 1);
        assert_eq!(plain, "只有自己的话");
    }

    #[test]
    fn similar_sayings_count_as_one() {
        let a = "原来图书馆的旧书每年都会清出来卖，一本只要两块钱，这是我之前不知道的事";
        let b = "图书馆每年会把旧书清出来卖，一本两块钱，这个我之前真不知道";
        assert!(similarity(a, b) >= DUPLICATE_SIMILARITY);
        assert!(similarity(a, "今天记录了三个里程碑，焦虑少了一大半") < DUPLICATE_SIMILARITY);
    }

    /// 批注卡片带上它旁边原文里标的锚点句；同一块里别的批注自己话里标的不算
    #[test]
    fn annotation_card_takes_sentences_marked_beside_it() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE note_pages (id TEXT PRIMARY KEY, title TEXT NOT NULL, deleted_at TEXT);
             CREATE TABLE note_blocks (page_id TEXT, id TEXT, type TEXT, text TEXT, props TEXT);
             CREATE TABLE note_thoughts (id TEXT PRIMARY KEY, page_id TEXT, block_id TEXT, text TEXT, quote TEXT,
               quote_blocks TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT);
             CREATE TABLE note_refs (page_id TEXT, block_id TEXT, anchor_id TEXT, sentence_id TEXT, thought_id TEXT,
               count INTEGER, created_at TEXT);
             INSERT INTO note_pages VALUES ('anc', '慢慢来', NULL);
             INSERT INTO note_blocks VALUES ('anc', 's1', 'anchorSentence', '每天只推进一小步', '{\"category\":\"practice\"}');
             INSERT INTO note_blocks VALUES ('anc', 's2', 'anchorSentence', '别人批注里的句子', '{}');
             INSERT INTO note_blocks VALUES ('anc', 's3', 'anchorSentence', '涂过的另一块里的句子', '{}');
             INSERT INTO note_thoughts VALUES ('t1', 'ctx', 'b1', '我的话', '', '[\"b2\"]', '', '', NULL);
             INSERT INTO note_refs VALUES ('ctx', 'b1', 'anc', 's1', '', 1, '');
             INSERT INTO note_refs VALUES ('ctx', 'b1', 'anc', 's2', 't-other', 1, '');
             INSERT INTO note_refs VALUES ('ctx', 'b2', 'anc', 's3', '', 1, '');
             INSERT INTO note_refs VALUES ('ctx', 'b9', 'anc', 's2', '', 1, '');",
        ).unwrap();
        init_tables(&conn).unwrap();
        let got: Vec<String> = card_sentences(&conn, "t1", true).unwrap().into_iter().map(|s| s.text).collect();
        assert_eq!(got, vec!["每天只推进一小步".to_string(), "涂过的另一块里的句子".to_string()]);
    }
}
