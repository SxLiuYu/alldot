#!/usr/bin/env python3
"""AI 动态晨报摘要脚本：从固定来源抓最近 30 小时新闻和最近 96 小时论文，输出中文 Markdown（<= 7KB）。

只用 Python 标准库，支持 `python -I`，不依赖当前目录。
抓回来的网页内容是不可信数据：只做文本提取（去 HTML/脚本、截断），不执行其中任何东西。

用法：
  python -I build/tools/ai_brief_digest.py
  python -I build/tools/ai_brief_digest.py --out .scratch/digest.md
  python -I build/tools/ai_brief_digest.py --fixture-dir <目录> --now 2026-12-19T12:00:00Z
"""

from __future__ import annotations

import argparse
import concurrent.futures
import email.utils
import gzip
import hashlib
import html
import json
import os
import re
import sys
import time
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

# 这台机器环境变量里的 HTTPS_PROXY 指向失效代理，脚本一律不用环境变量代理：
# 先直连，失败了再显式走本机 7890（arXiv 只直连，只发 1 次请求）。
PROXY_URL = "http://127.0.0.1:7890"
USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AiBriefDigest/1.0"
TIMEOUT_SEC = 10
WINDOW_HOURS = 30
# 论文单独放宽到 96 小时：arXiv 周末不更新，最新 250 条只覆盖约 8 小时；跨日去重（状态文件）挡住重复。
PAPER_WINDOW_HOURS = 96
MAX_NEWS = 12
MAX_PAPERS = 8
MAX_BYTES = 7 * 1024
MAX_FETCH_BYTES = 3 * 1024 * 1024
# 跨日去重状态：记录上一期已发条目的链接/标题哈希，保留 14 天。
DEFAULT_STATE_PATH = r"C:\Users\1\Documents\研究\dot\.scratch\ai-brief\seen.json"
STATE_RETENTION_DAYS = 14

ARXIV_URL = (
    "https://export.arxiv.org/api/query?"
    "search_query=cat:cs.AI+OR+cat:cs.LG&sortBy=submittedDate&sortOrder=descending&max_results=250"
)
# cs.AI 加 cs.LG 每天两百多篇新提交，max_results=250 只够覆盖约 8 小时；所以论文窗口放到 96 小时，重复的靠状态文件挡。
DISPLAY_TZ = timezone(timedelta(hours=8))  # 摘要里的时间用北京时间，避免模型按世界时报错日期

# 来源过滤规则：URL 路径 + 标题黑名单，避免商业案例、政策/报告/播客混进晨报。
OPENAI_PATH_ALLOW = ("/index/",)
OPENAI_PATH_DENY = ("/business/", "customer-stories")
OPENAI_TITLE_DENY_RE = re.compile(
    r"(?i)\b(policy|policies|report|reports|election|elections|government|governance|"
    r"regulation|regulatory|antitrust|congress|senate|white house|charter)\b"
)
VERGE_PATH_DENY = ("/policy/", "/podcast/", "/tech/", "/entertainment/")
VERGE_TITLE_DENY_RE = re.compile(
    r"(?i)\b(policy|policies|podcast|installer|antitrust|congress|congressional|senate|"
    r"election|elections|regulation|regulatory|lawsuit|court)\b"
)

DEFAULT_SOURCES = [
    {"id": "arxiv", "name": "arXiv cs.AI/cs.LG", "kind": "arxiv", "url": ARXIV_URL, "proxy": "never"},
    {
        "id": "openai", "name": "OpenAI 新闻", "kind": "rss", "url": "https://openai.com/news/rss.xml", "proxy": "fallback",
        "path_allow": OPENAI_PATH_ALLOW, "path_deny": OPENAI_PATH_DENY, "title_deny": OPENAI_TITLE_DENY_RE,
    },
    {
        "id": "verge", "name": "The Verge AI", "kind": "rss", "url": "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml", "proxy": "fallback",
        "path_deny": VERGE_PATH_DENY, "title_deny": VERGE_TITLE_DENY_RE,
    },
    {"id": "simon", "name": "Simon Willison", "kind": "atom", "url": "https://simonwillison.net/atom/everything/", "proxy": "fallback", "ai_filter": True},
    {"id": "qbitai", "name": "量子位", "kind": "rss", "url": "https://www.qbitai.com/feed", "proxy": "fallback", "ai_filter": True},
    {"id": "zhidx", "name": "智东西", "kind": "rss", "url": "https://www.zhidx.com/rss", "proxy": "fallback", "ai_filter": True},
    {"id": "ifanr", "name": "爱范儿", "kind": "rss", "url": "https://www.ifanr.com/feed", "proxy": "fallback", "ai_filter": True},
    {"id": "deepmind", "name": "DeepMind 博客", "kind": "rss", "url": "https://deepmind.google/blog/rss.xml", "proxy": "fallback"},
    {"id": "hf", "name": "HuggingFace 每日论文", "kind": "hf", "url": "https://huggingface.co/api/daily_papers?limit=30", "proxy": "fallback"},
]

# 综合来源（Simon、量子位、智东西、爱范儿）只留和 AI/模型相关的标题，避免汽车/硬件新闻混进晨报。
# 已去掉 机器人、芯片、算力、视觉、语音、robot 这类容易带进硬件评测的泛化词。
AI_NEWS_RE = re.compile(
    r"(?i)(\bai\b|\bagents?\b|\bagentic\b|\bllms?\b|\bgpt\b|\bclaude\b|\bgemini\b|\bopenai\b|"
    r"\banthropic\b|\bdeepseek\b|\bchatgpt\b|\bnvidia\b|\bmeta\b|\bgoogle\b|\bmodels?\b|"
    r"\bneural\b|\btransformer\w*\b|\bdiffusion\b|\brsi\b|\bdeepmind\b|\bmistral\b|"
    r"\bqwen\b|微软|谷歌|英伟达|人工智能|大模型|模型|智能体|多模态|推理|训练|开源)"
)

# 论文关键词：和自我改进、agent 记忆、多模型协作、工具使用相关。
SELF_IMPROVE_PHRASES = [
    "self-improv", "self improv", "recursive improv", "self-evolv", "self-refine", "self-refinement",
]
MEMORY_PHRASES = [
    "agent memory", "long-term memory", "long-horizon memory", "long horizon memory",
    "episodic memory", "working memory", "memory-augmented",
    "memory bank", "memory module", "memory mechanism", "memory management",
    "memory retrieval", "memory consolidation", "memory-based", "memory for agent",
    "memory of agents", "persistent memory",
]
COLLAB_PHRASES = [
    "multi-model", "multi model", "multi-llm", "model collaboration", "llm collaboration",
    "agents collaborate", "agent collaboration", "agent cooperation", "collaborative agents",
    "multiple agents", "multi-agent collaboration", "multi-agent system", "multi-agent systems",
    "multi-agent framework", "multi-agent llm", "llm-based multi-agent", "mixture of agents",
    "agentic collaboration",
]
TOOL_USE_PHRASES = [
    "tool use", "tool-use", "tool calling", "tool-calling", "function calling", "function-call",
    "tool learning", "tool-augmented", "tool-integrated", "tool retrieval", "tool selection",
    "tool invocation",
]
AGENT_OR_LLM_RE = re.compile(r"\b(agent|agents|agentic|llm|llms|language model|language models)\b")
# 每类先取一篇时的类别顺序（选完再按点赞补满，补满的排在类别代表之后）。
PAPER_CATEGORY_ORDER = ["多模型协作", "自我改进", "agent 记忆", "工具使用"]


def log(message: str) -> None:
    try:
        print(f"[ai-brief] {message}", file=sys.stderr)
    except Exception:
        pass


def configure_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace", newline="\n")
        except Exception:
            pass


def make_opener(use_proxy: bool):
    """显式给 ProxyHandler：直连空代理表（彻底忽略环境变量代理），代理走固定 7890。

    空代理表会被 build_opener 跳过注册，同时默认 ProxyHandler 也被跳过，
    所以直连 opener 里不会有任何代理处理器，环境变量里的代理不会被读取。
    """
    if use_proxy:
        proxy_handler = urllib.request.ProxyHandler({"http": PROXY_URL, "https": PROXY_URL})
    else:
        proxy_handler = urllib.request.ProxyHandler({})
    return urllib.request.build_opener(proxy_handler)


def read_fixture(fixture_dir: str, source: dict) -> bytes:
    sid = source["id"]
    fail_path = os.path.join(fixture_dir, sid + ".fail")
    if os.path.exists(fail_path):
        with open(fail_path, "r", encoding="utf-8", errors="replace") as fh:
            reason = fh.read().strip()
        raise RuntimeError(reason or "fixture 标记失败")
    ext = ".json" if source["kind"] == "hf" else ".xml"
    path = os.path.join(fixture_dir, sid + ext)
    if not os.path.exists(path):
        raise RuntimeError("fixture 缺失")
    with open(path, "rb") as fh:
        return fh.read()


def fetch_source(source: dict, fixture_dir: str | None) -> bytes:
    if fixture_dir:
        return read_fixture(fixture_dir, source)

    url = source["url"]
    modes = ["direct"]
    if source.get("proxy", "fallback") != "never":
        modes.append("proxy")
    errors = []
    for mode in modes:
        try:
            opener = make_opener(mode == "proxy")
            request = urllib.request.Request(
                url, headers={"User-Agent": USER_AGENT, "Accept": "*/*"}
            )
            with opener.open(request, timeout=TIMEOUT_SEC) as response:
                data = response.read(MAX_FETCH_BYTES)
                if str(response.headers.get("Content-Encoding", "")).lower() == "gzip":
                    data = gzip.decompress(data)
            log(f"{source['id']} {mode} ok {len(data)}B")
            return data
        except Exception as exc:  # 单源失败只记录，不抛到主流程
            label = "代理" if mode == "proxy" else "直连"
            detail = f"{type(exc).__name__}: {str(exc)[:160]}"
            errors.append(f"{label}失败（{detail}）")
            log(f"{source['id']} {mode} failed {type(exc).__name__}")
    raise RuntimeError("；".join(errors))


def local_name(tag: str) -> str:
    return str(tag).rsplit("}", 1)[-1].lower()


def child_text(element: ET.Element, names: set[str]) -> str:
    for child in list(element):
        if local_name(child.tag) in names:
            text = "".join(child.itertext())
            if text.strip():
                return text
    return ""


def strip_html(raw: str | None, max_len: int = 400) -> str:
    """把不可信 HTML 变成纯文本：去脚本/样式/标签，反转义，压缩空白，截断。"""
    if raw is None:
        return ""
    text = str(raw)
    text = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1\s*>", " ", text)
    text = re.sub(r"(?is)</?(script|style)[^>]*>", " ", text)
    text = re.sub(r"(?s)<[^>]+>", " ", text)
    text = html.unescape(text)
    text = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    if len(text) > max_len:
        text = text[:max_len].rstrip() + "…"
    return text


def safe_link(raw: str | None) -> str:
    value = (raw or "").strip()
    if not value:
        return ""
    value = re.sub(r"[\s<>\"']+", "", value)
    if not re.match(r"(?i)^https?://", value):
        return ""
    return value[:300]


def parse_datetime(value: str | None) -> datetime | None:
    text = (value or "").strip()
    if not text:
        return None
    try:
        parsed = email.utils.parsedate_to_datetime(text)
        if parsed is not None:
            if parsed.tzinfo is None:
                parsed = parsed.replace(tzinfo=timezone.utc)
            return parsed.astimezone(timezone.utc)
    except Exception:
        pass
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.astimezone(timezone.utc)
    except Exception:
        return None


def safe_xml_root(data: bytes) -> ET.Element:
    head = data[:4096].upper()
    if b"<!DOCTYPE" in head or b"<!ENTITY" in head:
        raise ValueError("XML 含 DOCTYPE/ENTITY，拒绝解析")
    return ET.fromstring(data)


def source_allows(source: dict, title: str, link: str) -> bool:
    """按来源配置做标题/路径过滤：ai_filter、path_allow、path_deny、title_deny。"""
    if source.get("ai_filter") and not AI_NEWS_RE.search(title):
        return False
    path = ""
    if link:
        try:
            path = urlsplit(link).path or ""
        except Exception:
            path = ""
    allow = source.get("path_allow") or ()
    if allow and not any(path.startswith(prefix) for prefix in allow):
        return False
    deny = source.get("path_deny") or ()
    if deny and any(path.startswith(prefix) for prefix in deny):
        return False
    title_deny = source.get("title_deny")
    if title_deny is not None and hasattr(title_deny, "search") and title_deny.search(title):
        return False
    return True


def parse_feed(data: bytes, source: dict, now: datetime, window_start: datetime) -> list[dict]:
    root = safe_xml_root(data)
    items = []
    for element in root.iter():
        if local_name(element.tag) not in ("item", "entry"):
            continue
        title = strip_html(child_text(element, {"title"}), 200)
        if not title:
            continue

        link = ""
        for child in list(element):
            if local_name(child.tag) != "link":
                continue
            href = child.attrib.get("href", "")
            rel = child.attrib.get("rel", "alternate")
            if href and rel in ("alternate", ""):
                link = href
                break
            text = "".join(child.itertext()).strip()
            if text:
                link = text
                break
        if not link:
            link = child_text(element, {"guid"})

        if not source_allows(source, title, link):
            continue

        dt = parse_datetime(child_text(element, {"pubdate", "published", "updated", "date"}))
        if dt is None or dt < window_start or dt > now:
            continue

        items.append(
            {
                "title": title,
                "link": safe_link(link),
                "dt": dt,
                "source": source["name"],
                "source_id": source["id"],
            }
        )
    return items


def arxiv_id_from(raw: str) -> str:
    match = re.search(r"(?i)abs/([^/?#]+)", raw or "")
    if not match:
        return ""
    return re.sub(r"v\d+$", "", match.group(1).strip())


def paper_categories(text: str) -> list[str]:
    lowered = text.lower()
    hits = []
    if any(p in lowered for p in SELF_IMPROVE_PHRASES):
        hits.append("自我改进")
    if any(p in lowered for p in MEMORY_PHRASES):
        hits.append("agent 记忆")
    if (
        any(p in lowered for p in COLLAB_PHRASES)
        or ("multi-agent" in lowered and AGENT_OR_LLM_RE.search(lowered) and "llm" in lowered)
        or (
            "collaborat" in lowered
            and re.search(r"\b(llm|llms|language model|language models|multi-agent|multi-model|multi-llm)\b", lowered)
        )
    ):
        hits.append("多模型协作")
    if any(p in lowered for p in TOOL_USE_PHRASES):
        hits.append("工具使用")
    return hits


def first_sentence(text: str, limit: int = 130) -> str:
    cleaned = re.sub(r"\s+", " ", text or "").strip()
    if not cleaned:
        return ""
    match = re.search(r"(.+?[.!?。！？])(?:\s|$)", cleaned)
    sentence = match.group(1) if match else cleaned
    sentence = sentence.strip()
    if len(sentence) > limit:
        sentence = sentence[:limit].rstrip() + "…"
    return sentence


def parse_arxiv(data: bytes, now: datetime, window_start: datetime) -> list[dict]:
    root = safe_xml_root(data)
    papers = []
    for element in root.iter():
        if local_name(element.tag) != "entry":
            continue
        raw_id = child_text(element, {"id"})
        aid = arxiv_id_from(raw_id)
        if not aid:
            continue
        title = strip_html(child_text(element, {"title"}), 240)
        summary = strip_html(child_text(element, {"summary"}), 1200)
        dt = parse_datetime(child_text(element, {"published", "updated"}))
        if not title or dt is None or dt < window_start or dt > now:
            continue
        categories = paper_categories(title + " " + summary)
        if not categories:
            continue
        papers.append(
            {
                "id": aid,
                "title": title,
                "link": safe_link(f"https://arxiv.org/abs/{aid}"),
                "dt": dt,
                "summary": first_sentence(summary),
                "categories": categories,
                "upvotes": 0,
            }
        )
    return papers


def parse_hf(data: bytes) -> dict[str, int]:
    try:
        parsed = json.loads(data.decode("utf-8", "replace"))
    except Exception:
        return {}
    result: dict[str, int] = {}
    if not isinstance(parsed, list):
        return result
    for item in parsed:
        if not isinstance(item, dict):
            continue
        paper = item.get("paper") if isinstance(item.get("paper"), dict) else item
        raw_id = str(paper.get("id") or paper.get("paperId") or "")
        pid = re.sub(r"v\d+$", "", raw_id.strip())
        if not pid:
            continue
        try:
            result[pid] = max(0, int(paper.get("upvotes") or item.get("upvotes") or 0))
        except Exception:
            result[pid] = 0
    return result


def normalize_title(title: str) -> str:
    return re.sub(r"[^\w]+", "", (title or "").lower(), flags=re.UNICODE)


def item_state_keys(item: dict) -> list[str]:
    """跨日去重键：标题归一化哈希 + 链接哈希（论文再加 arXiv/论文 id）。"""
    keys = []
    norm = normalize_title(item.get("title", ""))
    if norm:
        keys.append("t:" + hashlib.sha1(norm.encode("utf-8")).hexdigest())
    link = safe_link(item.get("link", ""))
    if link:
        keys.append("l:" + hashlib.sha1(link.encode("utf-8")).hexdigest())
    if item.get("id"):
        keys.append("p:" + hashlib.sha1(str(item["id"]).encode("utf-8")).hexdigest())
    return keys


def load_seen(path: str | None, cutoff: datetime) -> dict[str, str]:
    """读状态文件并清掉早于 cutoff 的记录；读不到或损坏当空，不报错。"""
    if not path:
        return {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except Exception:
        return {}
    seen = raw.get("seen") if isinstance(raw, dict) else None
    if not isinstance(seen, dict):
        return {}
    result: dict[str, str] = {}
    for key, value in seen.items():
        if not isinstance(key, str) or not isinstance(value, str):
            continue
        dt = parse_datetime(value)
        if dt is None or dt < cutoff:
            continue
        result[key] = value
    return result


def save_seen(path: str | None, seen: dict[str, str], now: datetime) -> None:
    """写状态文件；失败只记 stderr，不影响 stdout 和退出码。"""
    if not path:
        return
    try:
        parent = os.path.dirname(os.path.abspath(path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        payload = {"version": 1, "updated": now.isoformat(), "seen": dict(sorted(seen.items()))}
        with open(path, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(payload, fh, ensure_ascii=False, indent=1)
    except Exception as exc:
        log(f"state write failed: {type(exc).__name__}: {exc}")


def select_papers(papers: list[dict], limit: int) -> list[dict]:
    """先每类取点赞最高一篇，再按点赞（时间、id）补满 limit 篇。"""
    ordered = sorted(papers, key=lambda p: (-p["upvotes"], -p["dt"].timestamp(), p["id"]))
    picked: list[dict] = []
    picked_ids: set[str] = set()
    for category in PAPER_CATEGORY_ORDER:
        if len(picked) >= limit:
            break
        for paper in ordered:
            if paper["id"] in picked_ids:
                continue
            if category in paper.get("categories", []):
                picked.append(paper)
                picked_ids.add(paper["id"])
                break
    for paper in ordered:
        if len(picked) >= limit:
            break
        if paper["id"] not in picked_ids:
            picked.append(paper)
            picked_ids.add(paper["id"])
    return picked[:limit]


def format_time(dt: datetime) -> str:
    return dt.astimezone(DISPLAY_TZ).strftime("%m-%d %H:%M")


def render(
    now: datetime,
    news: list[dict],
    papers: list[dict],
    failures: list[dict],
    total_sources: int,
) -> str:
    lines = [f"# AI 动态晨报（{now.astimezone(DISPLAY_TZ).strftime('%Y-%m-%d %H:%M')} 北京时间，新闻最近 {WINDOW_HOURS} 小时、论文最近 {PAPER_WINDOW_HOURS} 小时）", ""]

    lines.append("## 新模型与版本动态")
    if news:
        for index, item in enumerate(news, 1):
            lines.append(f"{index}. {item['title']}（{item['source']} · {format_time(item['dt'])}）")
            if item["link"]:
                lines.append(f"   {item['link']}")
    else:
        lines.append(f"（最近 {WINDOW_HOURS} 小时没有抓到新内容）")
    lines.append("")

    lines.append("## arXiv 相关论文")
    if papers:
        for index, paper in enumerate(papers, 1):
            meta = f"提交 {format_time(paper['dt'])}"
            if paper.get("upvotes"):
                meta += f" · 点赞 {paper['upvotes']}"
            categories = paper.get("categories") or []
            if categories:
                meta += f" · 类别：{'、'.join(categories)}"
            lines.append(f"{index}. {paper['title']}（{meta}）")
            if paper.get("link"):
                lines.append(f"   {paper['link']}")
            if paper.get("summary"):
                lines.append(f"   {paper['summary']}")
    else:
        lines.append(f"（最近 {PAPER_WINDOW_HOURS} 小时没有匹配关键词的论文）")
    lines.append("")

    lines.append("## 取不到的来源")
    if failures:
        if len(failures) == total_sources:
            lines.append(f"所有来源都取不到（共 {total_sources} 个）：")
        for failure in failures:
            lines.append(f"- {failure['name']}（{failure['id']}）：{failure['reason']}")
    else:
        lines.append("无（所有来源都取到了）")
    return "\n".join(lines).rstrip() + "\n"


def process_source(source: dict, fixture_dir: str | None, now: datetime, window_start: datetime) -> dict:
    sid = source["id"]
    try:
        data = fetch_source(source, fixture_dir)
        kind = source.get("kind", "rss")
        if kind == "hf":
            upvotes = parse_hf(data)
            log(f"{sid} items={len(upvotes)}")
            return {"id": sid, "name": source["name"], "upvotes": upvotes}
        if kind == "arxiv":
            papers = parse_arxiv(data, now, now - timedelta(hours=PAPER_WINDOW_HOURS))
            log(f"{sid} items={len(papers)}")
            return {"id": sid, "name": source["name"], "papers": papers}
        news = parse_feed(data, source, now, window_start)
        log(f"{sid} items={len(news)}")
        return {"id": sid, "name": source["name"], "news": news}
    except Exception as exc:
        reason = str(exc).strip() or type(exc).__name__
        if len(reason) > 300:
            reason = reason[:300] + "…"
        log(f"{sid} failed: {type(exc).__name__}")
        return {"id": sid, "name": source["name"], "error": reason}


def load_sources(path: str | None) -> list[dict]:
    if not path:
        return [dict(s) for s in DEFAULT_SOURCES]
    with open(path, "r", encoding="utf-8") as fh:
        raw = json.load(fh)
    if not isinstance(raw, list):
        raise ValueError("--sources 文件必须是 JSON 数组")
    sources = []
    for entry in raw:
        if not isinstance(entry, dict) or not entry.get("id") or not entry.get("url"):
            raise ValueError("--sources 每项至少要有 id 和 url")
        source = dict(entry)
        source.setdefault("name", source["id"])
        source.setdefault("kind", "rss")
        source.setdefault("proxy", "fallback")
        sources.append(source)
    return sources


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="生成最近 30 小时新闻、最近 96 小时论文的 AI 动态中文 Markdown 摘要")
    parser.add_argument("--fixture-dir", default=None, help="用本地 fixture 目录代替联网（测试用）")
    parser.add_argument("--now", default=None, help="时间基准，ISO 8601（例如 2026-12-19T12:00:00Z）")
    parser.add_argument("--sources", default=None, help="自定义来源列表 JSON 文件")
    parser.add_argument("--out", default=None, help="另存一份摘要到指定路径")
    parser.add_argument("--state", default=None, help=f"跨日去重状态文件（默认 {DEFAULT_STATE_PATH}）")
    parser.add_argument("--no-state", action="store_true", help="不读不写跨日去重状态文件")
    return parser.parse_args(argv)


def resolve_now(raw: str | None) -> datetime:
    if not raw:
        return datetime.now(timezone.utc)
    parsed = parse_datetime(raw)
    if parsed is None:
        raise ValueError(f"无法解析 --now：{raw}")
    return parsed


def main(argv: list[str] | None = None) -> int:
    configure_utf8_stdio()
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        now = resolve_now(args.now)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2
    window_start = now - timedelta(hours=WINDOW_HOURS)

    if args.no_state:
        state_path = None
    elif args.state:
        state_path = args.state
    elif args.fixture_dir:
        state_path = None  # fixture 运行不碰默认的生产状态文件
    else:
        state_path = DEFAULT_STATE_PATH
    seen = load_seen(state_path, now - timedelta(days=STATE_RETENTION_DAYS)) if state_path else {}
    seen_keys = set(seen)

    try:
        sources = load_sources(args.sources)
    except Exception as exc:
        print(f"读取来源列表失败：{exc}", file=sys.stderr)
        return 2

    started = time.monotonic()
    results = []
    if args.fixture_dir:
        results = [process_source(s, args.fixture_dir, now, window_start) for s in sources]
    else:
        max_workers = min(8, max(1, len(sources)))
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            futures = [
                pool.submit(process_source, s, None, now, window_start) for s in sources
            ]
            results = [future.result() for future in futures]

    news: list[dict] = []
    papers: list[dict] = []
    upvotes: dict[str, int] = {}
    failures: list[dict] = []
    for result in results:
        if "error" in result:
            failures.append(
                {"id": result["id"], "name": result["name"], "reason": result["error"]}
            )
        elif "news" in result:
            news.extend(result["news"])
        elif "papers" in result:
            papers.extend(result["papers"])
        elif "upvotes" in result:
            upvotes.update(result["upvotes"])

    for paper in papers:
        paper["upvotes"] = upvotes.get(paper["id"], 0)

    news.sort(key=lambda item: item["dt"], reverse=True)
    seen_titles: set[str] = set()
    deduped_news: list[dict] = []
    for item in news:
        key = normalize_title(item["title"]) or item["link"]
        if not key or key in seen_titles:
            continue
        seen_titles.add(key)
        if seen_keys and any(k in seen_keys for k in item_state_keys(item)):
            continue  # 上一期已发过
        deduped_news.append(item)
    news = deduped_news[:MAX_NEWS]

    if seen_keys:
        papers = [paper for paper in papers if not any(k in seen_keys for k in item_state_keys(paper))]
    papers = select_papers(papers, MAX_PAPERS)

    markdown = render(now, news, papers, failures, len(sources))
    while len(markdown.encode("utf-8")) > MAX_BYTES and (news or papers):
        if len(news) >= len(papers) and news:
            news.pop()
        elif papers:
            papers.pop()
        else:
            break
        markdown = render(now, news, papers, failures, len(sources))
    if len(markdown.encode("utf-8")) > MAX_BYTES:
        clipped = markdown.encode("utf-8")[: MAX_BYTES - 32]
        markdown = clipped.decode("utf-8", "ignore").rstrip() + "\n…（已截断）\n"

    sys.stdout.write(markdown)
    sys.stdout.flush()

    if state_path:
        updated = dict(seen)
        stamp = now.isoformat()
        for item in list(news) + list(papers):
            for key in item_state_keys(item):
                updated[key] = stamp
        save_seen(state_path, updated, now)

    if args.out:
        try:
            parent = os.path.dirname(os.path.abspath(args.out))
            if parent:
                os.makedirs(parent, exist_ok=True)
            with open(args.out, "w", encoding="utf-8", newline="\n") as fh:
                fh.write(markdown)
        except Exception as exc:
            print(f"写出 --out 失败：{type(exc).__name__}: {exc}", file=sys.stderr)
            return 1

    elapsed = time.monotonic() - started
    log(
        f"done in {elapsed:.1f}s: news={len(news)} papers={len(papers)} "
        f"failures={len(failures)}/{len(sources)} bytes={len(markdown.encode('utf-8'))}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
