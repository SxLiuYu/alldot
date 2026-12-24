#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""build/tools/wechat_read.py —— 只读微信历史 helper。

只依赖 wxdb.py（list_conversations / read_conversation），不 unlock、不读进程
内存、不写源文件；所有失败都 exit 0 + 单条 JSON，不抛栈。
消息正文会通过 JSON 传给调用方，本文件不打印任何正文摘要到 stderr。

输出 ensure_ascii=False（JSON 单条，UTF-8），Windows 下 stdout 可能被 GBK
编码拖垮，因此显式 reconfigure(encoding="utf-8")。
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
from typing import Any, Sequence

DEFAULT_DBDECRYPT = "D:/项目/wechat-mcp/dbdecrypt"


class JsonArgumentParser(argparse.ArgumentParser):
    """参数错误也回 JSON，保持与其它 helper 一致的失败契约。"""

    def error(self, message: str) -> None:
        emit({"ok": False, "error": "bad_arguments", "message": message})
        raise SystemExit(0)


def emit(out: dict[str, Any]) -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    except (AttributeError, ValueError):
        pass
    print(json.dumps(out, ensure_ascii=False))


def clamp(value: int, low: int, high: int) -> int:
    return max(low, min(high, value))


def parse_day(text: str) -> datetime.date | None:
    try:
        return datetime.datetime.strptime(text, "%Y-%m-%d").date()
    except (TypeError, ValueError):
        return None


def epoch_of(day: datetime.date) -> int:
    return int(datetime.datetime.combine(day, datetime.time.min).timestamp())


def error_item(name: str, error: str, message: str, count: int = 0) -> dict[str, Any]:
    return {"name": name, "wxid": "", "count": count, "truncated": False,
            "error": error, "message": message, "messages": []}


def resolve_dbdecrypt(explicit: str) -> str:
    if explicit and explicit.strip():
        return explicit.strip()
    env = os.environ.get("WECHAT_DECRYPT_DIR", "")
    if env.strip():
        return env.strip()
    return DEFAULT_DBDECRYPT


def load_wxdb(directory: str) -> tuple[Any | None, str, str]:
    if not os.path.isdir(directory) or not os.path.isfile(os.path.join(directory, "wxdb.py")):
        return None, "wxdb_missing", "找不到 wxdb.py（可用 --dbdecrypt 或 WECHAT_DECRYPT_DIR 指定目录）"
    if directory not in sys.path:
        sys.path.insert(0, directory)
    try:
        import wxdb  # type: ignore[import-not-found]
    except Exception as exc:
        return None, "wxdb_import_failed", "导入 wxdb 失败（%s）" % type(exc).__name__
    return wxdb, "", ""


def read_one(wxdb: Any, name: str, limit: int, start_ts: int, end_ts: int) -> tuple[list[dict[str, Any]], bool]:
    # 多取一条用于探测窗口内是否被 limit 截断；wxdb 内部是在过滤后取最新 N 条。
    rows = wxdb.read_conversation(name, limit=limit + 1, start_ts=start_ts, end_ts=end_ts)
    truncated = len(rows or []) > limit
    out = []
    for row in rows or []:
        try:
            ts = int(row["ts"])
        except (KeyError, TypeError, ValueError):
            continue
        sender = str(row.get("sender") or "")
        text = str(row.get("text") or "")
        out.append({
            "ts": ts,
            "time": datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S"),
            "sender": sender,
            "sender_name": str(row.get("sender_name") or sender),
            "text": text,
            "is_me": bool(row.get("is_me")),
        })
    if truncated:
        out = out[-limit:]
    return out, truncated


def run(directory: str, since: str, until: str, chats: Sequence[str], max_chats: int, limit: int) -> dict[str, Any]:
    window = {"since": since, "until": until}
    wxdb, code, message = load_wxdb(directory)
    if wxdb is None:
        return {"ok": False, "error": code, "message": message, "action": "read", "window": window, "chats": [],
                "totals": {"chats": 0, "messages": 0, "senders": 0, "truncatedChats": 0}}

    start_ts, end_ts = epoch_of(parse_day(since)), epoch_of(parse_day(until))
    try:
        conversations = wxdb.list_conversations()
    except Exception as exc:
        return {"ok": False, "error": "list_failed", "message": "读取会话列表失败（%s）" % type(exc).__name__,
                "action": "read", "window": window, "chats": [],
                "totals": {"chats": 0, "messages": 0, "senders": 0, "truncatedChats": 0}}
    if not isinstance(conversations, dict):
        conversations = {}

    by_name: dict[str, dict[str, Any]] = {}
    for info in conversations.values():
        if not isinstance(info, dict):
            continue
        name = str(info.get("name") or info.get("wxid") or "")
        if name:
            by_name.setdefault(name, info)

    requested = [c.strip() for c in chats if str(c).strip()]
    if requested:
        targets = []
        for name in dict.fromkeys(requested):
            info = by_name.get(name)
            if info is None:
                targets.append((name, None))
            else:
                targets.append((name, info))
    else:
        candidates = []
        for name, info in by_name.items():
            try:
                count = int(info.get("count") or 0)
            except (TypeError, ValueError):
                count = 0
            if count <= 0:
                continue
            try:
                last_ts = int(info.get("last_ts") or 0)
            except (TypeError, ValueError):
                last_ts = 0
            candidates.append((info, count, last_ts))
        # 优先只看窗口内仍活跃的会话（last_ts >= 起点）；按最后活跃时间、
        # 再按历史总条数倒序。若一条都没有（旧库缺 last_ts），回退全量排序。
        fresh = [item for item in candidates if item[2] >= start_ts]
        if fresh:
            fresh.sort(key=lambda item: (item[2], item[1]), reverse=True)
            ranked = fresh
        else:
            candidates.sort(key=lambda item: (item[1], item[2]), reverse=True)
            ranked = candidates
        targets = [(str(item[0].get("name") or item[0].get("wxid") or ""), item[0]) for item in ranked[:max_chats]]

    chats_out: list[dict[str, Any]] = []
    for name, info in targets:
        if info is None:
            chats_out.append(error_item(name, "chat_not_found", "找不到会话"))
            continue
        try:
            count = int(info.get("count") or 0)
        except (TypeError, ValueError):
            count = 0
        wxid = str(info.get("wxid") or "")
        try:
            messages, truncated = read_one(wxdb, name, limit, start_ts, end_ts)
            chats_out.append({"name": name, "wxid": wxid, "count": count,
                              "truncated": truncated, "messages": messages})
        except Exception as exc:
            chats_out.append(error_item(name, type(exc).__name__, "读取会话失败（%s）" % type(exc).__name__, count))

    senders: set[str] = set()
    message_count = 0
    truncated_chats = 0
    for chat in chats_out:
        if chat.get("truncated"):
            truncated_chats += 1
        for message in chat["messages"]:
            message_count += 1
            senders.add(message["sender"] or message["sender_name"])
    ok_chats = [chat for chat in chats_out if "error" not in chat]
    return {
        "ok": len(ok_chats) > 0,
        "action": "read",
        "window": window,
        "chats": chats_out,
        "totals": {"chats": len(ok_chats), "messages": message_count,
                   "senders": len(senders), "truncatedChats": truncated_chats},
    }


def main(argv: Sequence[str] | None = None) -> None:
    parser = JsonArgumentParser(description="charlie read-only WeChat history helper")
    parser.add_argument("--since", default="", help="起始日期 YYYY-MM-DD（含）")
    parser.add_argument("--until", default="", help="结束日期 YYYY-MM-DD（不含）")
    parser.add_argument("--chat", action="append", default=[], help="会话名，可重复；不写表示全部")
    parser.add_argument("--max-chats", type=int, default=10)
    parser.add_argument("--limit", type=int, default=200)
    parser.add_argument("--dbdecrypt", default="", help="wxdb.py 所在目录")
    args = parser.parse_args(argv)

    today = datetime.date.today()
    since = args.since.strip() if args.since else str(today - datetime.timedelta(days=1))
    until = args.until.strip() if args.until else str(today)
    if parse_day(since) is None or parse_day(until) is None:
        emit({"ok": False, "error": "bad_arguments", "message": "日期格式须为 YYYY-MM-DD"})
        return
    directory = resolve_dbdecrypt(args.dbdecrypt)
    out = run(directory, since, until, args.chat, clamp(args.max_chats, 1, 50), clamp(args.limit, 1, 1000))
    emit(out)


if __name__ == "__main__":
    main()
