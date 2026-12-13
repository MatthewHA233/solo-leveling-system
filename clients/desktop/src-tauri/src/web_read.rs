// ══════════════════════════════════════════════
// 读一个网页：开一个看不见的浏览器窗口把页面真正打开（脚本照跑），
// 等它画完，读出标题、正文、页面上的图（带名字）和链接。
//   为什么不直接下 HTML：很多网站（角色一览之类）的内容是脚本画出来的，HTML 里只有模板。
//   怎么把结果拿回来：页面里注入的脚本读完后跳到一个不存在的地址（solevup-read.invalid），
//   跳转在 on_navigation 里拦下、不放行，结果就在那个地址的参数里。
//   不取本机和内网地址（中途跳过去也拦），不开新窗口，读完就把窗口销毁。
// ══════════════════════════════════════════════

use std::time::Duration;

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const SENTINEL_HOST: &str = "solevup-read.invalid";
const READ_TIMEOUT: Duration = Duration::from_secs(40);

/// 注入页面的脚本：等页面载完、内容不再变（最多十来秒），读出东西跳到哨兵地址。
/// __TOKEN__ 换成这一次的随机串，别的页面伪造不了结果
const EXTRACT_JS: &str = r#"
(() => {
  if (window.top !== window) return;
  const TOKEN = "__TOKEN__";
  const MAX_TEXT = 20000, MAX_IMG = 400, MAX_LINK = 300;
  let started = false, sent = false;
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  const abs = (u) => { try { return new URL(u, location.href).href } catch (e) { return '' } };
  const web = (u) => /^https?:\/\//i.test(u);
  const labelOf = (el) => {
    const own = clean(el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('aria-label'));
    if (own) return own.slice(0, 80);
    const fig = el.closest('figure');
    const cap = fig && fig.querySelector('figcaption');
    if (cap && clean(cap.textContent)) return clean(cap.textContent).slice(0, 80);
    let p = el.parentElement;
    for (let i = 0; p && i < 4; i++, p = p.parentElement) {
      const t = clean(p.innerText || p.textContent);
      if (t) return t.slice(0, 80);
    }
    return '';
  };
  const collect = () => {
    const images = new Map();
    const addImage = (raw, el, w, h) => {
      if (!raw || images.size >= MAX_IMG) return;
      const src = abs(raw);
      if (!web(src) || images.has(src)) return;
      const a = el.closest('a');
      images.set(src, { src, label: labelOf(el), w: w || 0, h: h || 0, link: a && web(a.href) ? a.href : '' });
    };
    // 尺寸只报图片本身的（加载完了才知道）：页面上画成多大不算数，头像缩成 28 像素的也是头像
    for (const img of Array.from(document.images)) {
      const raw = img.getAttribute('data-src') || img.getAttribute('data-original') || img.currentSrc || img.src;
      const loaded = img.complete && img.naturalWidth > 0;
      addImage(raw, img, loaded ? img.naturalWidth : 0, loaded ? img.naturalHeight : 0);
    }
    for (const el of Array.from(document.querySelectorAll('[style*="background"]'))) {
      const m = /url\(\s*["']?([^"')]+)["']?\s*\)/.exec(el.style.backgroundImage || '');
      if (m) addImage(m[1], el, 0, 0);
    }
    const links = new Map();
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      if (links.size >= MAX_LINK) break;
      const href = a.href.split('#')[0];
      const text = clean(a.innerText || a.textContent || a.getAttribute('title') || a.getAttribute('aria-label')).slice(0, 80);
      if (!web(href) || !text || links.has(href)) continue;
      links.set(href, { href, text });
    }
    const body = document.body ? clean(document.body.innerText).slice(0, MAX_TEXT) : '';
    return { url: location.href, title: clean(document.title), text: body, images: Array.from(images.values()), links: Array.from(links.values()) };
  };
  const send = () => {
    if (sent) return;
    sent = true;
    let data;
    try { data = collect() } catch (e) { data = { error: String((e && e.message) || e) } }
    location.href = 'https://' + "__HOST__" + '/?t=' + TOKEN + '&d=' + encodeURIComponent(JSON.stringify(data));
  };
  let last = '', stable = 0, ticks = 0;
  const tick = () => {
    if (sent) return;
    const sig = document.images.length + ':' + (document.body ? document.body.innerText.length : 0);
    stable = sig === last ? stable + 1 : 0;
    last = sig;
    ticks += 1;
    if ((stable >= 2 && ticks >= 3) || ticks >= 14) send();
    else setTimeout(tick, 700);
  };
  const start = () => { if (!started) { started = true; setTimeout(tick, 600) } };
  if (document.readyState === 'complete') start();
  else {
    addEventListener('load', start, { once: true });
    // 有的资源一直挂着、load 迟迟不来：DOM 好了 5 秒后照样开始
    addEventListener('DOMContentLoaded', () => setTimeout(start, 5000), { once: true });
  }
})();
"#;

fn extract_script(token: &str) -> String {
    EXTRACT_JS.replace("__TOKEN__", token).replace("__HOST__", SENTINEL_HOST)
}

/// 哨兵地址：是这一次的就取出结果；不是哨兵给 None
fn sentinel_payload(url: &Url, token: &str) -> Option<Option<String>> {
    if url.host_str() != Some(SENTINEL_HOST) {
        return None;
    }
    let mut ok = false;
    let mut data = None;
    for (k, v) in url.query_pairs() {
        match k.as_ref() {
            "t" => ok = v == token,
            "d" => data = Some(v.into_owned()),
            _ => {}
        }
    }
    Some(if ok { data } else { None })
}

fn refuse_message(url: &Url) -> Option<String> {
    crate::notes_web_image::check_target(url).err().map(|_| format!("不读本机和内网地址：{}", url))
}

#[tauri::command]
pub async fn read_web_page(app: AppHandle, url: String) -> Result<serde_json::Value, String> {
    let target = Url::parse(url.trim()).map_err(|_| format!("这不是一个网页地址：{}", url.trim()))?;
    if let Some(message) = refuse_message(&target) {
        return Err(message);
    }

    let token = uuid::Uuid::new_v4().simple().to_string();
    let label = format!("web-read-{}", &token[..12]);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Result<String, String>>();

    let nav_token = token.clone();
    let built = crate::with_dev_browser_args(WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(target.clone())))
        .title("Solevup 读网页")
        .inner_size(1280.0, 900.0)
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .initialization_script(extract_script(&token))
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_navigation(move |u| {
            if let Some(payload) = sentinel_payload(u, &nav_token) {
                if let Some(data) = payload {
                    let _ = tx.send(Ok(data));
                }
                return false;
            }
            if !matches!(u.scheme(), "http" | "https") {
                return false;
            }
            if let Some(message) = refuse_message(u) {
                let _ = tx.send(Err(message));
                return false;
            }
            true
        })
        .build()
        .map_err(|e| format!("开不了读网页的窗口：{e}"))?;

    let outcome = tokio::time::timeout(READ_TIMEOUT, rx.recv()).await;
    let _ = built.destroy();
    let raw = match outcome {
        Ok(Some(result)) => result?,
        Ok(None) => return Err("读网页的窗口没了".to_string()),
        Err(_) => return Err(format!("{} 秒还没读完（页面太慢或一直在跳转）：{}", READ_TIMEOUT.as_secs(), target)),
    };
    let value: serde_json::Value = serde_json::from_str(&raw).map_err(|e| format!("读回来的内容坏了：{e}"))?;
    if let Some(error) = value.get("error").and_then(|v| v.as_str()) {
        return Err(format!("页面里读不出来：{error}"));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sentinel_needs_the_right_token() {
        let good = Url::parse("https://solevup-read.invalid/?t=abc&d=%7B%22a%22%3A1%7D").unwrap();
        assert_eq!(sentinel_payload(&good, "abc"), Some(Some("{\"a\":1}".to_string())));
        assert_eq!(sentinel_payload(&good, "xyz"), Some(None));
        let other = Url::parse("https://example.com/?t=abc&d=1").unwrap();
        assert_eq!(sentinel_payload(&other, "abc"), None);
    }

    #[test]
    fn script_carries_token_and_host() {
        let js = extract_script("tok123");
        assert!(js.contains("\"tok123\""));
        assert!(js.contains(SENTINEL_HOST));
        assert!(!js.contains("__TOKEN__") && !js.contains("__HOST__"));
    }

    #[test]
    fn local_addresses_are_refused() {
        assert!(refuse_message(&Url::parse("http://127.0.0.1:39733/api").unwrap()).is_some());
        assert!(refuse_message(&Url::parse("http://192.168.1.2/").unwrap()).is_some());
        assert!(refuse_message(&Url::parse("https://example.com/").unwrap()).is_none());
    }
}
