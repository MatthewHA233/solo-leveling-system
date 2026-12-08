#!/usr/bin/env python3
"""把和 AI 一问一答攒下来的梳理文档灌进笔记（桌面端应用要开着，走本地接口 39733）。

做两件事，都可以重复跑，不会建出两份（第三件默认不做）：
  1. docs/ 下每篇文档（除了 SKIP_PARTS 里的）→ 一页语境（语境库·AI 生成笔记，source_kind = ai-doc，source_id = 文档在仓库里的路径）。
     文档改过再跑：页面上没留过东西就换成新的正文；留过批注、或者有词标成了锚点的不动，只报出来。
  2. 领域「Solevup 开发」和它底下的锚点（只建还没有的）。
  3. （要加 --thoughts 才做。2026-12-08 做过一次，主人看了说不要，已经删掉：想法卡片只留他自己写的。）
     文档里主人的原话（引用块、「你的回答：」）→ 单独的想法卡片，关联到那一篇语境，
     里面出现的词标成对应的锚点。只收够长的（--min-chars），太短的是应答，不成一张卡。

用法：
  python scripts/import_ai_docs.py --dry-run     只看会做什么
  python scripts/import_ai_docs.py               真的写
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import urllib.error
import urllib.request
import uuid
from dataclasses import dataclass, field
from pathlib import Path

API = "http://localhost:39733"
REPO = Path(__file__).resolve().parent.parent
DOCS_ROOT = "docs"
# 不收的：别人的文档（人升 wiki 和它转出来的那份）、机器写的审查报告、附件
SKIP_PARTS = ("参考软件设计——人升", "自动化监控报告", "附件")
SOURCE_KIND = "ai-doc"
DOC_ICON = "📄"
NS = uuid.UUID("6f1d1c52-9a57-4a0e-8d0b-2f6f5b6f3a11")

DOMAIN = "Solevup 开发"
# 领域底下的锚点：名字 → 原话里这些说法都算它（长的先对，「锚点句」不会被「锚点」抢走）
ANCHOR_TREE: dict[str, dict[str, tuple[str, ...]]] = {
    "协议志": {
        "协议": ("协议",),
        "条文": ("条文",),
        "监督规则": ("监督规则", "监控规则"),
        "预设": ("预设",),
        "白名单与黑名单": ("白名单", "黑名单"),
        "愿景": ("愿景",),
        "磨合期": ("磨合期",),
        "开小道": ("开小道",),
        "应用分类": ("应用分类",),
        "浮岛": ("浮岛",),
        "计划": ("计划",),
    },
    "洪流域": {
        "笔记": ("笔记",),
        "锚点句": ("锚点句",),
        "锚点": ("锚点",),
        "想法卡片": ("想法卡片", "想法卡"),
        "语境库": ("语境库", "语境卡", "语境页"),
        "批注": ("批注",),
        "双向链接": ("双向链接",),
        "领域": ("领域",),
    },
    "Fairy": {
        "主动干预": ("主动干预", "主动式"),
        "Jev": ("Jev", "jev"),
    },
}

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def call(method: str, path: str, body: object | None = None) -> object:
    data = json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None
    req = urllib.request.Request(API + path, data=data, method=method, headers={"Content-Type": "application/json"})
    try:
        payload = json.loads(opener.open(req, timeout=60).read())
    except urllib.error.URLError as e:
        raise SystemExit(f"连不上本地服务（应用没开？）：{e}")
    if not payload.get("success"):
        raise RuntimeError(f"{method} {path}: {payload.get('error')}")
    return payload.get("data")


# ── Markdown → 笔记的块 ──

INLINE = re.compile(r"\*\*(.+?)\*\*|`([^`]+)`")
LIST_ITEM = re.compile(r"^(\s*)([-*]|\d+\.)\s+(.*)$")
HEADING = re.compile(r"^(#{1,6})\s+(.*)$")
TABLE_RULE = re.compile(r"^\|?[\s:|-]+\|?$")
DATE = re.compile(r"20\d\d-\d\d-\d\d")


def inline(text: str) -> list[dict]:
    out: list[dict] = []
    pos = 0
    for m in INLINE.finditer(text):
        if m.start() > pos:
            out.append({"type": "text", "text": text[pos:m.start()], "styles": {}})
        if m.group(1) is not None:
            out.append({"type": "text", "text": m.group(1), "styles": {"bold": True}})
        else:
            out.append({"type": "text", "text": m.group(2), "styles": {"code": True}})
        pos = m.end()
    if pos < len(text):
        out.append({"type": "text", "text": text[pos:], "styles": {}})
    return out


@dataclass
class Builder:
    """块的 id 由「文档路径 + 第几块」算出来，重复跑是同一批 id"""
    key: str
    count: int = 0
    plain: list[str] = field(default_factory=list)

    def block(self, kind: str, content: list[dict], props: dict | None = None) -> dict:
        self.count += 1
        self.plain.append("".join(c["text"] for c in content))
        return {
            "id": str(uuid.uuid5(NS, f"{self.key}#{self.count}")),
            "type": kind,
            "props": props or {},
            "content": content,
            "children": [],
        }


def table_cells(line: str) -> list[str]:
    return [c.strip() for c in line.strip().strip("|").split("|")]


def md_to_blocks(key: str, lines: list[str]) -> tuple[list[dict], str]:
    b = Builder(key)
    blocks: list[dict] = []
    # 列表嵌套：栈里是（缩进, 那一项）
    stack: list[tuple[int, dict]] = []
    i = 0
    while i < len(lines):
        line = lines[i].rstrip()
        if not line.strip():
            stack = []
            i += 1
            continue
        if line.startswith("```"):
            lang = line[3:].strip() or "text"
            body: list[str] = []
            i += 1
            while i < len(lines) and not lines[i].startswith("```"):
                body.append(lines[i].rstrip("\n"))
                i += 1
            i += 1
            stack = []
            blocks.append(b.block("codeBlock", [{"type": "text", "text": "\n".join(body), "styles": {}}], {"language": lang}))
            continue
        if line.startswith(">"):
            quote: list[str] = []
            while i < len(lines) and lines[i].startswith(">"):
                quote.append(lines[i][1:].strip())
                i += 1
            stack = []
            text = "\n".join(q for q in quote if q)
            if text:
                blocks.append(b.block("quote", inline(text)))
            continue
        m = HEADING.match(line)
        if m:
            stack = []
            blocks.append(b.block("heading", inline(m.group(2)), {"level": min(max(len(m.group(1)), 1), 3)}))
            i += 1
            continue
        if line.lstrip().startswith("|"):
            stack = []
            if not TABLE_RULE.match(line.strip()):
                cells = [c for c in table_cells(line) if c]
                if cells:
                    content = [{"type": "text", "text": cells[0], "styles": {"bold": True}}]
                    if len(cells) > 1:
                        content += inline(" ｜ " + " ｜ ".join(cells[1:]))
                    blocks.append(b.block("paragraph", content))
            i += 1
            continue
        m = LIST_ITEM.match(line)
        if m:
            indent = len(m.group(1).replace("\t", "  "))
            kind = "numberedListItem" if m.group(2)[0].isdigit() else "bulletListItem"
            item = b.block(kind, inline(m.group(3)))
            while stack and stack[-1][0] >= indent:
                stack.pop()
            (stack[-1][1]["children"] if stack else blocks).append(item)
            stack.append((indent, item))
            i += 1
            continue
        if stack and line.startswith(" "):
            # 列表项里接着写的一行：挂在这一项下面
            stack[-1][1]["children"].append(b.block("paragraph", inline(line.strip())))
            i += 1
            continue
        stack = []
        if line.strip() not in ("---", "***"):
            blocks.append(b.block("paragraph", inline(line.strip())))
        i += 1
    return blocks, "\n".join(p for p in b.plain if p)


@dataclass
class Doc:
    rel: str
    title: str
    lines: list[str]


def read_docs() -> list[Doc]:
    docs: list[Doc] = []
    for path in sorted((REPO / DOCS_ROOT).rglob("*.md")):
        rel = path.relative_to(REPO).as_posix()
        if any(part in rel for part in SKIP_PARTS):
            continue
        if True:
            lines = path.read_text(encoding="utf-8").splitlines()
            title = path.stem
            for n, line in enumerate(lines):
                if line.startswith("# "):
                    title = line[2:].strip()
                    lines = lines[:n] + lines[n + 1:]
                    break
            docs.append(Doc(path.relative_to(REPO).as_posix(), title, lines))
    return docs


# ── 主人的原话 ──

ANSWER = re.compile(r"^你的回答(?:（[^）]*）)?[：:]\s*(.*)$")
EMBED = re.compile(r"!\[\[[^\]]*\]\]")


@dataclass
class Saying:
    doc: str
    index: int
    text: str
    date: str


def first_commit_day(rel: str) -> str:
    try:
        out = subprocess.run(["git", "log", "--diff-filter=A", "--format=%ad", "--date=short", "--", rel],
                             cwd=REPO, capture_output=True, text=True, timeout=20).stdout.split()
        return out[-1] if out else ""
    except (OSError, subprocess.SubprocessError):
        return ""


def sayings_of(doc: Doc) -> list[Saying]:
    out: list[Saying] = []
    lines = doc.lines
    # 还没读到日期的那几句：用这篇里出现的第一个日期，一个都没有就用文件进仓库那天
    date = next((d for line in lines for d in DATE.findall(line)), "") or first_commit_day(doc.rel)
    i = 0

    def push(text: str) -> None:
        text = EMBED.sub("", text).strip()
        if text:
            out.append(Saying(doc.rel, len(out), text, date))

    while i < len(lines):
        line = lines[i]
        found = DATE.findall(line)
        if found and not line.startswith(">"):
            date = found[-1]
        if line.startswith(">"):
            group: list[str] = []
            while i < len(lines) and lines[i].startswith(">"):
                group.append(lines[i][1:].strip())
                i += 1
            push("\n".join(g for g in group if g))
            continue
        m = ANSWER.match(line)
        if m and m.group(1).strip():
            group = [m.group(1).strip()]
            i += 1
            while i < len(lines) and lines[i].strip() and not HEADING.match(lines[i]) and not lines[i].startswith(("**", "- ", ">")):
                group.append(lines[i].strip())
                i += 1
            push("\n".join(group))
            continue
        i += 1
    return out


def mark_anchors(text: str, words: list[tuple[str, str]]) -> tuple[list[dict], int]:
    """每个锚点只标它在这段话里第一次出现的地方。words = [(说法, 锚点 id)]，长的在前"""
    spans: list[tuple[int, int, str]] = []
    used: set[str] = set()
    for word, anchor_id in words:
        if anchor_id in used:
            continue
        start = 0
        while True:
            at = text.find(word, start)
            if at < 0:
                break
            end = at + len(word)
            if all(end <= s or at >= e for s, e, _ in spans):
                spans.append((at, end, anchor_id))
                used.add(anchor_id)
                break
            start = at + 1
    spans.sort()
    content: list[dict] = []
    pos = 0
    for s, e, anchor_id in spans:
        if s > pos:
            content.append({"type": "text", "text": text[pos:s], "styles": {}})
        content.append({"type": "text", "text": text[s:e], "styles": {"anchorHl": anchor_id}})
        pos = e
    if pos < len(text):
        content.append({"type": "text", "text": text[pos:], "styles": {}})
    return content, len(spans)


# ── 三步 ──

def ensure_anchors(pages: list[dict], dry: bool) -> list[tuple[str, str]]:
    def find(title: str, parent: str | None) -> str | None:
        for p in pages:
            if p["kind"] == "anchor" and p["title"] == title and p.get("parent_id") == parent and not p.get("deleted_at"):
                return p["id"]
        return None

    made = 0

    def under(page_id: str, root_id: str) -> bool:
        by_id = {p["id"]: p for p in pages}
        seen: set[str] = set()
        at = by_id.get(page_id)
        while at and at["id"] not in seen:
            if at["id"] == root_id:
                return True
            seen.add(at["id"])
            at = by_id.get(at.get("parent_id") or "")
        return False

    def ensure(title: str, parent: str | None) -> str:
        nonlocal made
        got = find(title, parent)
        if got:
            return got
        # 主人把它挪到领域里别的地方了：就用挪过去的那个，不在原处再建一个
        if parent is not None and not parent.startswith("(新)"):
            for p in pages:
                if p["kind"] == "anchor" and p["title"] == title and not p.get("deleted_at") and under(p["id"], root):
                    return p["id"]
        made += 1
        if dry:
            return f"(新) {title}"
        page = call("POST", "/api/notes/pages", {"kind": "anchor", "title": title, "parent_id": parent})
        pages.append({**page, "parent_id": parent, "kind": "anchor", "title": title})
        return page["id"]

    root = ""
    root = ensure(DOMAIN, None)
    words: list[tuple[str, str]] = []
    for area, children in ANCHOR_TREE.items():
        area_id = ensure(area, root)
        for name, aliases in children.items():
            anchor_id = ensure(name, area_id)
            words += [(a, anchor_id) for a in aliases]
            # 别的说法：全文里找「提到它的地方」时一起找。只在它还一个都没有时填，主人自己改过的不动
            extra = [a for a in aliases if a != name]
            if extra and not dry and not anchor_id.startswith("(新)"):
                if not call("GET", f"/api/notes/pages/{anchor_id}").get("aliases"):
                    call("PATCH", f"/api/notes/pages/{anchor_id}", {"aliases": extra})
    print(f"锚点：领域「{DOMAIN}」，新建 {made} 个")
    return sorted(words, key=lambda w: -len(w[0]))


def import_docs(docs: list[Doc], dry: bool) -> dict[str, str]:
    existing = {c["source_id"]: c for c in call("GET", "/api/notes/contexts") if c["source_kind"] == SOURCE_KIND}
    page_of: dict[str, str] = {}
    created = updated = kept = 0
    for doc in docs:
        blocks, text = md_to_blocks(doc.rel, doc.lines)
        have = existing.get(doc.rel)
        if have is None:
            created += 1
            if dry:
                page_of[doc.rel] = f"(新) {doc.rel}"
                continue
            page = call("POST", "/api/notes/contexts/ensure", {
                "source_kind": SOURCE_KIND, "source_id": doc.rel, "title": doc.title,
                "icon": DOC_ICON, "content": blocks, "content_text": text,
            })
            page_of[doc.rel] = page["id"]
            continue
        page_of[doc.rel] = have["id"]
        current = call("GET", f"/api/notes/pages/{have['id']}")
        if current.get("content") == blocks and current.get("title") == doc.title:
            continue
        # 主人在这一页上留过东西（批注，或者把词标成了锚点 / 引到了锚点句）：换正文会把它们冲掉，不动
        marked = '"anchorHl"' in json.dumps(current.get("content"), ensure_ascii=False)
        if have["thoughts"] > 0 or marked:
            kept += 1
            why = f"有 {have['thoughts']} 条批注" if have["thoughts"] > 0 else "有标成锚点的词"
            print(f"  没动（上面{why}，换正文会丢）：{doc.rel}")
            continue
        updated += 1
        if not dry:
            call("PATCH", f"/api/notes/pages/{have['id']}", {"title": doc.title, "content": blocks, "content_text": text})
    print(f"文档：{len(docs)} 篇，新建 {created}，更新 {updated}，有批注没动 {kept}")
    return page_of


def import_thoughts(docs: list[Doc], page_of: dict[str, str], words: list[tuple[str, str]], min_chars: int, dry: bool) -> None:
    pages = []
    marks = 0
    clock: dict[str, int] = {}
    for doc in docs:
        for s in sayings_of(doc):
            if len(s.text) < min_chars:
                continue
            content, n = mark_anchors(s.text, words)
            marks += n
            card_id = str(uuid.uuid5(NS, f"thought:{s.doc}#{s.index}"))
            day = s.date or "2026-12-08"
            # 同一天的卡按文档里的先后排：从中午起一张隔一分钟
            order = clock.get(day, 0)
            clock[day] = order + 1
            stamp = f"{day} {12 + order // 60:02d}:{order % 60:02d}:00"
            pages.append({
                "id": card_id, "parent_id": None, "kind": "thought", "title": "",
                "content": [{"id": str(uuid.uuid5(NS, f"thought-block:{s.doc}#{s.index}")), "type": "paragraph",
                             "props": {}, "content": content, "children": []}],
                "content_text": s.text, "created_at": stamp, "context_page_id": page_of.get(s.doc),
            })
    if dry:
        print(f"想法卡片：会放 {len(pages)} 张（已经有的会跳过），标 {marks} 处锚点")
        for p in pages[:8]:
            print("   ·", p["created_at"][:10], p["content_text"][:60].replace("\n", " "))
        return
    report = {"pages_created": 0, "pages_skipped": 0}
    for at in range(0, len(pages), 40):
        r = call("POST", "/api/notes/import-legacy", {"pages": pages[at:at + 40]})
        report["pages_created"] += r["pages_created"]
        report["pages_skipped"] += r["pages_skipped"]
    print(f"想法卡片：新放 {report['pages_created']} 张，已经有的 {report['pages_skipped']} 张，标了 {marks} 处锚点")


def main() -> None:
    # 2026-12-08 起文档不再靠这个脚本灌：应用自己扫「本地笔记」的文件夹（后端 notes_vault.rs），
    # 页面的正文是照 md 文件逐块解析出来的。这个脚本的转法不一样（表格拆成段落、去掉标题块、块 id 另算），
    # 再跑会把那些页面改回旧样子、把块 id 全换掉，原来标的锚点会对不上。所以灌文档这一段停用；
    # 只留「建领域 Solevup 开发底下的锚点」这件事（--anchors-only）。
    if "--anchors-only" not in sys.argv:
        raise SystemExit("这个脚本灌文档的功能已经停用：文档现在由应用自己从「本地笔记」的文件夹读。只想补锚点请加 --anchors-only。")
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--anchors-only", action="store_true", help="只建领域「Solevup 开发」底下的锚点（灌文档已停用）")
    ap.add_argument("--thoughts", action="store_true", help="把文档里主人的原话也放成想法卡片（默认不做）")
    ap.add_argument("--min-chars", type=int, default=60, help="原话至少多少字才成一张想法卡片")
    args = ap.parse_args()
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")

    docs = read_docs()
    pages = call("GET", "/api/notes/pages")
    page_of: dict[str, str] = {}
    words = ensure_anchors(pages, args.dry_run)
    if args.thoughts:
        import_thoughts(docs, page_of, words, args.min_chars, args.dry_run)


if __name__ == "__main__":
    main()
