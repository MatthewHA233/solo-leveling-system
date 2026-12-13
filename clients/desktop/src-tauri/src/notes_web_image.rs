//! 从网上取一张图存成笔记附件（POST /api/notes/assets/from-url）。
//!   给的是图片地址就直接下；给的是网页（wiki 的角色页之类）就取它的主图：
//!   og:image → twitter:image → <link rel="image_src"> → 正文里第一张像样的大图，第一个能下到图片的算数。
//!   页面图标（图标选择器里贴网址、Fairy 的 SetPageIcon）和正文的上传面板共用。
//!   先走「网络代理」的端口（外网的 wiki 直连多半连不上），代理连不上再直连试一次（国内站点直连就行）。
//!   只收 http(s)，拒绝 localhost / 内网地址（跳转过去的也拒绝）；只收 png / jpeg / gif / webp。

use std::io::Cursor;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::db::Database;
use crate::notes::NoteAsset;

const PAGE_MAX_BYTES: usize = 3 * 1024 * 1024;
const IMAGE_MAX_BYTES: usize = 15 * 1024 * 1024;
const FETCH_TIMEOUT: Duration = Duration::from_secs(25);
const MAX_REDIRECTS: usize = 8;
/// 一个网页里最多试几张候选图
const MAX_CANDIDATES: usize = 4;
const TITLE_MAX_CHARS: usize = 120;
/// 照实报自己是个取图的程序（不装浏览器）：维基媒体之类要求写明是谁；不让程序取的站点会回 403，就换一个来源
const USER_AGENT: &str = "SolevupNotes/0.2 (personal notes app; fetches one image per request)";

#[derive(Debug, Deserialize)]
pub struct FromUrlRequest {
    pub url: String,
    pub page_id: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct WebImage {
    #[serde(flatten)]
    pub asset: NoteAsset,
    /// 图片本身的地址
    pub image_url: String,
    /// 给的是网页时：网页的地址（跟过跳转之后）、标题、图是按哪条规则找到的
    pub page_url: Option<String>,
    pub page_title: Option<String>,
    pub found_by: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
}

// ── 地址检查 ──

pub(crate) fn check_target(url: &Url) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("只收 http / https 的地址".to_string());
    }
    let local = match url.host() {
        None => return Err("地址里没有域名".to_string()),
        Some(Host::Domain(d)) => {
            let d = d.to_ascii_lowercase();
            d == "localhost" || d.ends_with(".localhost") || d.ends_with(".local")
        }
        Some(Host::Ipv4(ip)) => ip.is_loopback() || ip.is_private() || ip.is_link_local() || ip.is_unspecified(),
        Some(Host::Ipv6(ip)) => ip.is_loopback() || ip.is_unspecified() || (ip.segments()[0] & 0xfe00) == 0xfc00,
    };
    if local {
        return Err("不取本机和内网地址的图".to_string());
    }
    Ok(())
}

// ── 下载 ──

struct Fetched {
    final_url: Url,
    content_type: String,
    bytes: Vec<u8>,
}

enum Failure {
    /// 连不上（代理没开、端口不对）：换直连再试
    Connect(String),
    Other(String),
}

fn client(proxy_port: Option<u16>) -> Result<reqwest::Client, String> {
    let policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error("跳转太多次")
        } else if check_target(attempt.url()).is_err() {
            attempt.stop()
        } else {
            attempt.follow()
        }
    });
    let builder = reqwest::Client::builder()
        .redirect(policy)
        .timeout(FETCH_TIMEOUT)
        .user_agent(USER_AGENT);
    let builder = match proxy_port {
        Some(port) => builder.proxy(
            reqwest::Proxy::all(format!("http://127.0.0.1:{port}")).map_err(|e| format!("代理地址不对：{e}"))?,
        ),
        None => builder.no_proxy(),
    };
    builder.build().map_err(|e| format!("建立网络客户端失败：{e}"))
}

async fn get_limited(client: &reqwest::Client, url: &Url, limit: usize) -> Result<Fetched, Failure> {
    let mut res = client.get(url.clone()).send().await.map_err(|e| {
        if e.is_connect() {
            Failure::Connect(format!("连不上：{e}"))
        } else if e.is_timeout() {
            Failure::Other("对方太久没响应".to_string())
        } else {
            Failure::Other(format!("请求失败：{e}"))
        }
    })?;
    let status = res.status();
    if !status.is_success() {
        return Err(Failure::Other(match status.as_u16() {
            401 | 403 => format!("对方拒绝了（{status}），这个网站可能不让程序取图：换一个来源，或者直接给图片地址"),
            404 | 410 => format!("这个地址没有东西（{status}）"),
            429 => "对方说请求太多了（429），过一会儿再试".to_string(),
            _ => format!("对方回了 {status}"),
        }));
    }
    let final_url = res.url().clone();
    let content_type = res
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mut bytes = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|e| Failure::Other(format!("读内容失败：{e}")))? {
        if bytes.len() + chunk.len() > limit {
            return Err(Failure::Other(format!("内容太大（上限 {} MB）", limit / 1024 / 1024)));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(Fetched { final_url, content_type, bytes })
}

/// 先走代理，代理连不上再直连
async fn fetch(proxy_port: u16, url: &Url, limit: usize) -> Result<Fetched, String> {
    match get_limited(&client(Some(proxy_port))?, url, limit).await {
        Ok(f) => Ok(f),
        Err(Failure::Other(e)) => Err(e),
        Err(Failure::Connect(via_proxy)) => match get_limited(&client(None)?, url, limit).await {
            Ok(f) => Ok(f),
            Err(Failure::Connect(e)) | Err(Failure::Other(e)) => {
                Err(format!("代理 127.0.0.1:{proxy_port} 连不上（{via_proxy}），直连也没成：{e}"))
            }
        },
    }
}

// ── 认图 ──

/// 按文件头认：png / jpeg / gif / webp 给出 MIME 和扩展名，别的（svg、html、报错页）都不算图
fn image_kind(bytes: &[u8]) -> Option<(&'static str, &'static str)> {
    match image::guess_format(bytes).ok()? {
        image::ImageFormat::Png => Some(("image/png", "png")),
        image::ImageFormat::Jpeg => Some(("image/jpeg", "jpg")),
        image::ImageFormat::Gif => Some(("image/gif", "gif")),
        image::ImageFormat::WebP => Some(("image/webp", "webp")),
        _ => None,
    }
}

fn dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    image::io::Reader::new(Cursor::new(bytes)).with_guessed_format().ok()?.into_dimensions().ok()
}

fn looks_like_html(f: &Fetched) -> bool {
    if f.content_type.contains("html") || f.content_type.contains("xml") {
        return true;
    }
    let head = String::from_utf8_lossy(&f.bytes[..f.bytes.len().min(512)]).trim_start().to_ascii_lowercase();
    head.starts_with("<!doctype html") || head.starts_with("<html") || head.starts_with('<')
}

// ── 读网页 ──

fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&nbsp;", " ")
}

/// html 里所有 <name …> 标签的原文（不分大小写）
fn tags<'a>(html: &'a str, name: &str) -> Vec<&'a str> {
    let lower = html.to_ascii_lowercase();
    let open = format!("<{name}");
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = lower[from..].find(&open) {
        let start = from + i;
        let after = start + open.len();
        // <metadata> 之类不算
        let boundary = lower[after..].chars().next().is_some_and(|c| c.is_whitespace() || c == '/' || c == '>');
        let Some(end) = lower[after..].find('>').map(|j| after + j) else { break };
        if boundary {
            out.push(&html[start..=end]);
        }
        from = end + 1;
    }
    out
}

/// 一个标签里的属性（名字小写）
fn attrs(tag: &str) -> Vec<(String, String)> {
    let inner = tag.trim_start_matches('<').trim_end_matches('>');
    let mut chars = inner.char_indices().peekable();
    // 跳过标签名
    while let Some(&(_, c)) = chars.peek() {
        if c.is_whitespace() {
            break;
        }
        chars.next();
    }
    let mut out = Vec::new();
    loop {
        while chars.peek().is_some_and(|&(_, c)| c.is_whitespace() || c == '/') {
            chars.next();
        }
        let Some(&(name_start, _)) = chars.peek() else { break };
        let mut name_end = inner.len();
        while let Some(&(i, c)) = chars.peek() {
            if c.is_whitespace() || c == '=' || c == '/' {
                name_end = i;
                break;
            }
            chars.next();
        }
        let name = inner[name_start..name_end.min(inner.len())].to_ascii_lowercase();
        while chars.peek().is_some_and(|&(_, c)| c.is_whitespace()) {
            chars.next();
        }
        let mut value = String::new();
        if chars.peek().is_some_and(|&(_, c)| c == '=') {
            chars.next();
            while chars.peek().is_some_and(|&(_, c)| c.is_whitespace()) {
                chars.next();
            }
            match chars.peek().map(|&(_, c)| c) {
                Some(q @ ('"' | '\'')) => {
                    chars.next();
                    for (_, c) in chars.by_ref() {
                        if c == q {
                            break;
                        }
                        value.push(c);
                    }
                }
                _ => {
                    while let Some(&(_, c)) = chars.peek() {
                        if c.is_whitespace() {
                            break;
                        }
                        value.push(c);
                        chars.next();
                    }
                }
            }
        }
        if !name.is_empty() {
            out.push((name, decode_entities(value.trim())));
        }
    }
    out
}

fn attr<'a>(list: &'a [(String, String)], name: &str) -> Option<&'a str> {
    list.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str()).filter(|v| !v.is_empty())
}

/// 网页里可能是主图的地址，按可信程度排好：(地址, 怎么找到的)
pub(crate) fn page_image_candidates(html: &str, base: &Url) -> Vec<(Url, &'static str)> {
    let mut ranked: Vec<(u8, String, &'static str)> = Vec::new();
    for tag in tags(html, "meta") {
        let a = attrs(tag);
        let key = attr(&a, "property").or_else(|| attr(&a, "name")).or_else(|| attr(&a, "itemprop")).unwrap_or("").to_ascii_lowercase();
        let Some(content) = attr(&a, "content") else { continue };
        let rank = match key.as_str() {
            "og:image:secure_url" => (0, "og:image"),
            "og:image" | "og:image:url" => (1, "og:image"),
            "twitter:image" | "twitter:image:src" => (2, "twitter:image"),
            "image" | "thumbnailurl" => (4, "itemprop image"),
            _ => continue,
        };
        ranked.push((rank.0, content.to_string(), rank.1));
    }
    for tag in tags(html, "link") {
        let a = attrs(tag);
        if attr(&a, "rel").is_some_and(|r| r.to_ascii_lowercase().split_whitespace().any(|x| x == "image_src")) {
            if let Some(href) = attr(&a, "href") {
                ranked.push((3, href.to_string(), "image_src"));
            }
        }
    }
    // 兜底：正文里第一张像样的大图（不是 svg、图标、logo、小于 100 像素的）
    for tag in tags(html, "img") {
        let a = attrs(tag);
        let Some(src) = attr(&a, "src").or_else(|| attr(&a, "data-src")) else { continue };
        let lower = src.to_ascii_lowercase();
        if lower.starts_with("data:") || lower.contains(".svg") || ["logo", "icon", "sprite", "avatar-default", "blank"].iter().any(|w| lower.contains(w)) {
            continue;
        }
        let small = |k: &str| attr(&a, k).and_then(|v| v.trim_end_matches("px").parse::<u32>().ok()).is_some_and(|n| n < 100);
        if small("width") || small("height") {
            continue;
        }
        ranked.push((5, src.to_string(), "正文里第一张大图"));
        break;
    }
    ranked.sort_by_key(|(r, _, _)| *r);
    let mut out: Vec<(Url, &'static str)> = Vec::new();
    for (_, raw, by) in ranked {
        if let Ok(u) = base.join(raw.trim()) {
            if !out.iter().any(|(x, _)| x == &u) {
                out.push((u, by));
            }
        }
    }
    out
}

pub(crate) fn page_title(html: &str) -> Option<String> {
    let og = tags(html, "meta").into_iter().find_map(|t| {
        let a = attrs(t);
        let key = attr(&a, "property").or_else(|| attr(&a, "name"))?.to_ascii_lowercase();
        (key == "og:title").then(|| attr(&a, "content").map(str::to_string)).flatten()
    });
    let title = og.or_else(|| {
        let lower = html.to_ascii_lowercase();
        let open = tags(html, "title").into_iter().next()?;
        let start = lower.find(&open.to_ascii_lowercase())? + open.len();
        let end = start + lower[start..].find("</title")?;
        Some(decode_entities(&html[start..end]))
    })?;
    let t: String = title.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(TITLE_MAX_CHARS).collect();
    (!t.is_empty()).then_some(t)
}

// ── 存 ──

async fn save(
    db: &Database,
    page_id: Option<String>,
    image: Fetched,
    page: Option<(&Url, Option<String>, &'static str)>,
) -> Result<WebImage, String> {
    let (mime, ext) = image_kind(&image.bytes).ok_or("下到的不是图片（png / jpeg / gif / webp）")?;
    let size = dimensions(&image.bytes);
    let asset = db.notes_save_asset(page_id, &format!("web.{ext}"), mime, &image.bytes).await?;
    let (page_url, page_title, found_by) = match page {
        Some((u, t, by)) => (Some(u.to_string()), t, Some(by.to_string())),
        None => (None, None, None),
    };
    Ok(WebImage {
        asset,
        image_url: image.final_url.to_string(),
        page_url,
        page_title,
        found_by,
        width: size.map(|s| s.0),
        height: size.map(|s| s.1),
    })
}

pub async fn fetch_web_image(db: &Database, raw_url: &str, page_id: Option<String>) -> Result<WebImage, String> {
    let url = Url::parse(raw_url.trim()).map_err(|_| "地址不对，要 http(s):// 开头的完整地址".to_string())?;
    check_target(&url)?;
    let port = db.network_settings().await?.proxy_port;
    let first = fetch(port, &url, IMAGE_MAX_BYTES).await?;
    if image_kind(&first.bytes).is_some() {
        return save(db, page_id, first, None).await;
    }
    if !looks_like_html(&first) {
        return Err("这个地址给的既不是图片也不是网页".to_string());
    }
    let html = String::from_utf8_lossy(&first.bytes[..first.bytes.len().min(PAGE_MAX_BYTES)]).into_owned();
    let page_url = first.final_url.clone();
    let title = page_title(&html);
    let candidates = page_image_candidates(&html, &page_url);
    if candidates.is_empty() {
        return Err("这个网页里没找到主图（没有 og:image 之类的标记）。换一个网页，或者直接给图片地址".to_string());
    }
    let mut last_error = String::new();
    for (candidate, by) in candidates.into_iter().take(MAX_CANDIDATES) {
        if check_target(&candidate).is_err() {
            continue;
        }
        match fetch(port, &candidate, IMAGE_MAX_BYTES).await {
            Ok(f) if image_kind(&f.bytes).is_some() => {
                return save(db, page_id, f, Some((&page_url, title.clone(), by))).await;
            }
            Ok(_) => last_error = format!("{candidate} 不是图片"),
            Err(e) => last_error = e,
        }
    }
    Err(format!("网页里找到的图都没下下来：{last_error}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Url {
        Url::parse("https://wiki.example.org/wiki/Cai").unwrap()
    }

    #[test]
    fn og_image_wins_and_relative_urls_resolve() {
        let html = r#"<html><head>
            <title>Cai - Wiki</title>
            <meta name="twitter:image" content="/images/tw.png">
            <META PROPERTY="og:image" CONTENT="https://img.example.org/cai.png?a=1&amp;b=2">
            <link rel="image_src" href="//cdn.example.org/src.jpg">
            </head><body><img src="/logo.png"><img src="/images/big.jpg" width="300"></body></html>"#;
        let found = page_image_candidates(html, &base());
        let urls: Vec<String> = found.iter().map(|(u, _)| u.to_string()).collect();
        assert_eq!(urls[0], "https://img.example.org/cai.png?a=1&b=2");
        assert_eq!(found[0].1, "og:image");
        assert_eq!(urls[1], "https://wiki.example.org/images/tw.png");
        assert_eq!(urls[2], "https://cdn.example.org/src.jpg");
        assert_eq!(urls[3], "https://wiki.example.org/images/big.jpg");
        assert_eq!(urls.len(), 4);
    }

    #[test]
    fn falls_back_to_first_big_body_image() {
        let html = r#"<body><img src="icon.png"><img src='/a/tiny.png' width="40"><img data-src="/a/portrait.webp"></body>"#;
        let found = page_image_candidates(html, &base());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0.as_str(), "https://wiki.example.org/a/portrait.webp");
    }

    #[test]
    fn metadata_tag_is_not_meta() {
        assert!(tags("<metadata content='x'>", "meta").is_empty());
    }

    #[test]
    fn title_prefers_og_title() {
        assert_eq!(page_title("<title>  A  &amp; B </title>").as_deref(), Some("A & B"));
        assert_eq!(page_title(r#"<meta property="og:title" content="凯伊"><title>x</title>"#).as_deref(), Some("凯伊"));
        assert_eq!(page_title("<p>none</p>"), None);
    }

    #[test]
    fn local_targets_are_refused() {
        for bad in ["http://localhost:39733/api", "http://127.0.0.1/x.png", "http://192.168.1.5/a", "file:///C:/x.png", "http://[::1]/"] {
            assert!(check_target(&Url::parse(bad).unwrap()).is_err(), "{bad}");
        }
        assert!(check_target(&Url::parse("https://fireemblem.fandom.com/wiki/Cai").unwrap()).is_ok());
    }

    #[test]
    fn image_kind_reads_magic_bytes() {
        assert_eq!(image_kind(b"\x89PNG\r\n\x1a\n0000").map(|k| k.1), Some("png"));
        assert_eq!(image_kind(b"\xff\xd8\xff\xe0").map(|k| k.1), Some("jpg"));
        assert_eq!(image_kind(b"<svg xmlns='x'></svg>"), None);
        assert_eq!(image_kind(b"<html></html>"), None);
    }
}
