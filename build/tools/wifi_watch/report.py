#!/usr/bin/env python3
"""读取 dns_logger / tcp_meta 的 SQLite，按客户端 IP 汇总最近 N 小时的域名访问或 TCP 连接。

用法:
    python -I report.py --db wifi_watch.db --hours 24
    python -I report.py --db wifi_watch.db --device 192.168.1.2 --top 15
    python -I report.py --db wifi_watch.db --conns --hours 24
"""
from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import time

DEFAULT_DB = "wifi_watch.db"
MAX_LINES = 60
MAX_QNAME_LEN = 48


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone()
    return row is not None


def _clip(text: str, width: int) -> str:
    if len(text) <= width:
        return text
    return text[: width - 1] + "~"


def summarize(conn: sqlite3.Connection, hours: float, device: str | None = None,
              top: int = 10, now: float | None = None) -> list[dict]:
    """返回每个客户端的汇总：{client_ip, total, unique, top: [(qname, count, last_ts)]}。"""
    if now is None:
        now = time.time()
    if not _table_exists(conn, "dns_queries"):
        return []
    since = now - hours * 3600.0
    where = ["ts >= ?"]
    params: list = [since]
    if device:
        where.append("client_ip = ?")
        params.append(device)
    where_sql = " AND ".join(where)

    clients: dict[str, dict] = {}
    for client_ip, total, unique, last_ts in conn.execute(
        "SELECT client_ip, COUNT(*), COUNT(DISTINCT qname), MAX(ts) FROM dns_queries"
        " WHERE " + where_sql + " GROUP BY client_ip ORDER BY COUNT(*) DESC",
        params,
    ):
        clients[client_ip] = {
            "client_ip": client_ip,
            "total": total,
            "unique": unique,
            "last_ts": last_ts,
            "top": [],
        }
    for client_ip, qname, count, last_ts in conn.execute(
        "SELECT client_ip, qname, COUNT(*) AS c, MAX(ts) FROM dns_queries"
        " WHERE " + where_sql + " GROUP BY client_ip, qname ORDER BY c DESC, qname ASC",
        params,
    ):
        bucket = clients.get(client_ip)
        if bucket is None or len(bucket["top"]) >= top:
            continue
        bucket["top"].append((qname, count, last_ts))
    return list(clients.values())


def render(summary: list[dict], hours: float, device: str | None, max_lines: int = MAX_LINES) -> str:
    lines = []
    lines.append("DNS report: last %gh%s" % (hours, (" device=%s" % device) if device else ""))
    if not summary:
        lines.append("(no records)")
        return "\n".join(lines)
    total_all = sum(item["total"] for item in summary)
    lines.append("clients=%d queries=%d" % (len(summary), total_all))
    for item in summary:
        last = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(item["last_ts"]))
        lines.append("")
        lines.append("client %s  queries=%d unique=%d last=%s" % (
            item["client_ip"], item["total"], item["unique"], last))
        lines.append("  %-6s %s" % ("count", "qname"))
        for qname, count, last_ts in item["top"]:
            if len(lines) >= max_lines - 1:
                lines.append("  ... (truncated, use --top/--hours to narrow)")
                return "\n".join(lines[:max_lines])
            lines.append("  %-6d %s" % (count, _clip(qname, MAX_QNAME_LEN)))
    if len(lines) > max_lines:
        lines = lines[: max_lines - 1] + ["... (truncated)"]
    return "\n".join(lines)


def summarize_conns(conn: sqlite3.Connection, hours: float, device: str | None = None,
                    top: int = 10, now: float | None = None) -> list[dict]:
    """返回每个客户端的 TCP 连接汇总。

    每项: {client_ip, total, bytes_up, bytes_down, avg_duration_ms,
           targets: [(sni, upstream, count, bytes_up, bytes_down, avg_duration_ms)]}
    """
    if now is None:
        now = time.time()
    if not _table_exists(conn, "tcp_conns"):
        return []
    since = now - hours * 3600.0
    where = ["ts >= ?"]
    params: list = [since]
    if device:
        where.append("client_ip = ?")
        params.append(device)
    where_sql = " AND ".join(where)

    clients: dict[str, dict] = {}
    for client_ip, total, up, down, avg_ms in conn.execute(
        "SELECT client_ip, COUNT(*), COALESCE(SUM(bytes_up), 0), COALESCE(SUM(bytes_down), 0),"
        " COALESCE(AVG(duration_ms), 0) FROM tcp_conns"
        " WHERE " + where_sql + " GROUP BY client_ip ORDER BY COUNT(*) DESC, client_ip ASC",
        params,
    ):
        clients[client_ip] = {
            "client_ip": client_ip,
            "total": total,
            "bytes_up": up,
            "bytes_down": down,
            "avg_duration_ms": avg_ms,
            "targets": [],
        }
    for client_ip, sni, upstream, count, up, down, avg_ms in conn.execute(
        "SELECT client_ip, COALESCE(sni, ''), upstream, COUNT(*), COALESCE(SUM(bytes_up), 0),"
        " COALESCE(SUM(bytes_down), 0), COALESCE(AVG(duration_ms), 0) FROM tcp_conns"
        " WHERE " + where_sql + " GROUP BY client_ip, COALESCE(sni, ''), upstream"
        " ORDER BY COUNT(*) DESC, COALESCE(sni, '') ASC, upstream ASC",
        params,
    ):
        bucket = clients.get(client_ip)
        if bucket is None or len(bucket["targets"]) >= top:
            continue
        bucket["targets"].append((sni, upstream, count, up, down, avg_ms))
    return list(clients.values())


def render_conns(summary: list[dict], hours: float, device: str | None,
                 max_lines: int = MAX_LINES) -> str:
    lines = []
    lines.append("TCP report: last %gh%s" % (hours, (" device=%s" % device) if device else ""))
    if not summary:
        lines.append("(no records)")
        return "\n".join(lines)
    total_all = sum(item["total"] for item in summary)
    up_all = sum(item["bytes_up"] for item in summary)
    down_all = sum(item["bytes_down"] for item in summary)
    lines.append("clients=%d conns=%d bytes_up=%d bytes_down=%d" % (
        len(summary), total_all, up_all, down_all))
    for item in summary:
        lines.append("")
        lines.append("client %s  conns=%d bytes_up=%d bytes_down=%d avg_ms=%.0f" % (
            item["client_ip"], item["total"], item["bytes_up"], item["bytes_down"],
            item["avg_duration_ms"]))
        lines.append("  %-5s %-14s %-6s %-8s %-8s %s" % (
            "count", "avg_ms", "up", "down", "sni", "upstream"))
        for sni, upstream, count, up, down, avg_ms in item["targets"]:
            if len(lines) >= max_lines - 1:
                lines.append("  ... (truncated, use --top/--hours to narrow)")
                return "\n".join(lines[:max_lines])
            lines.append("  %-5d %-14.0f %-6d %-8d %-8s %s" % (
                count, avg_ms, up, down,
                _clip(sni, MAX_QNAME_LEN) if sni else "-", upstream))
    if len(lines) > max_lines:
        lines = lines[: max_lines - 1] + ["... (truncated)"]
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="DNS / TCP 观测报告")
    parser.add_argument("--db", default=os.environ.get("WIFI_DNS_DB", DEFAULT_DB))
    parser.add_argument("--hours", type=float, default=24.0)
    parser.add_argument("--device", default=None, help="只看某个客户端 IP，如 192.168.1.2")
    parser.add_argument("--top", type=int, default=10)
    parser.add_argument("--conns", action="store_true", help="查看 TCP 连接元数据（tcp_conns 表）")
    args = parser.parse_args(argv)

    if not os.path.exists(args.db):
        sys.stderr.write("db not found: %s\n" % args.db)
        return 1
    conn = sqlite3.connect(args.db)
    try:
        if args.conns:
            summary = summarize_conns(conn, args.hours, args.device, args.top)
            text = render_conns(summary, args.hours, args.device)
        else:
            summary = summarize(conn, args.hours, args.device, args.top)
            text = render(summary, args.hours, args.device)
    finally:
        conn.close()
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
