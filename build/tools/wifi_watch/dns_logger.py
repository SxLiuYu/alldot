#!/usr/bin/env python3
"""WiFi 层观测：本地 DNS 记录器。

只读 DNS 查询的 header + question，记录 qname/qtype 到 SQLite，再转发到上游。
支持重定向表（domain=ip）用于把指定域名指向本地测试服务。不做 TLS 解密。

用法:
    python -I dns_logger.py                       # 监听 127.0.0.1:5353 -> 192.168.1.1:53
    python -I dns_logger.py --once --no-upstream  # 处理一个包后退出（测试）
    python -I dns_logger.py --duration 30         # 跑 30 秒
    python -I dns_logger.py --redirect tv.example.com=192.168.1.11
"""
from __future__ import annotations

import argparse
import json
import os
import selectors
import socket
import sqlite3
import struct
import sys
import threading
import time

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 5353
DEFAULT_UPSTREAM = "192.168.1.1:53"
DEFAULT_DB = "wifi_watch.db"

QTYPE_A = 1
QTYPE_AAAA = 28
QTYPE_NAMES = {
    1: "A", 2: "NS", 5: "CNAME", 6: "SOA", 12: "PTR", 15: "MX", 16: "TXT",
    28: "AAAA", 33: "SRV", 65: "HTTPS", 255: "ANY",
}
REDIRECT_TTL = 60


class DNSError(ValueError):
    pass


def encode_qname(name: str) -> bytes:
    name = name.strip().rstrip(".")
    out = bytearray()
    for label in name.split("."):
        raw = label.encode("ascii")
        if not raw or len(raw) > 63:
            raise DNSError("invalid label: %r" % label)
        out.append(len(raw))
        out += raw
    out.append(0)
    return bytes(out)


def decode_qname(data: bytes, offset: int) -> tuple[str, int]:
    """从 offset 解析 QNAME，返回 (name, next_offset)。不跟随压缩指针的循环。"""
    labels = []
    pos = offset
    jumped = False
    end = offset
    seen = set()
    while True:
        if pos >= len(data):
            raise DNSError("truncated qname")
        length = data[pos]
        if length == 0:
            if not jumped:
                end = pos + 1
            break
        if length & 0xC0 == 0xC0:
            if pos + 1 >= len(data):
                raise DNSError("truncated pointer")
            ptr = ((length & 0x3F) << 8) | data[pos + 1]
            if ptr in seen:
                raise DNSError("compression loop")
            seen.add(ptr)
            if not jumped:
                end = pos + 2
                jumped = True
            pos = ptr
            continue
        if length & 0xC0:
            raise DNSError("bad label length")
        pos += 1
        if pos + length > len(data):
            raise DNSError("truncated label")
        labels.append(data[pos:pos + length].decode("ascii", "replace"))
        pos += length
    return ".".join(labels), end


def build_query(qname: str, qtype: int = QTYPE_A, txid: int | None = None, rd: bool = True) -> bytes:
    """构造一个标准递归查询报文。"""
    if txid is None:
        txid = int.from_bytes(os.urandom(2), "big")
    flags = 0x0100 if rd else 0x0000
    header = struct.pack("!HHHHHH", txid & 0xFFFF, flags, 1, 0, 0, 0)
    question = encode_qname(qname) + struct.pack("!HH", qtype, 1)
    return header + question


def parse_query(data: bytes) -> dict:
    """解析查询报文，只读 header 和 question。"""
    if len(data) < 12:
        raise DNSError("packet too short")
    txid, flags, qdcount, ancount, nscount, arcount = struct.unpack("!HHHHHH", data[:12])
    if flags & 0x8000:
        raise DNSError("not a query (QR=1)")
    if qdcount < 1:
        raise DNSError("no question")
    qname, offset = decode_qname(data, 12)
    if offset + 4 > len(data):
        raise DNSError("truncated question")
    qtype, qclass = struct.unpack("!HH", data[offset:offset + 4])
    return {
        "txid": txid,
        "flags": flags,
        "rd": bool(flags & 0x0100),
        "qname": qname,
        "qtype": qtype,
        "qclass": qclass,
        "question_end": offset + 4,
    }


def _build_response(data: bytes, q: dict, answers: list[bytes], rcode: int, aa: bool = False) -> bytes:
    flags = 0x8000 | (0x0400 if aa else 0) | (0x0100 if q["rd"] else 0) | 0x0080 | (rcode & 0x0F)
    header = struct.pack("!HHHHHH", q["txid"], flags, 1, len(answers), 0, 0)
    question = data[12:q["question_end"]]
    return header + question + b"".join(answers)


def _a_answer(ip: str, ttl: int = REDIRECT_TTL) -> bytes:
    packed = socket.inet_aton(ip)
    # 名字用压缩指针指向 question 里的 qname（offset 12）
    return struct.pack("!HHHIH", 0xC00C, QTYPE_A, 1, ttl, 4) + packed


def build_redirect_response(data: bytes, q: dict, ip: str) -> bytes:
    """命中重定向时返回 A 记录（非 A 查询返回空 NOERROR）。"""
    answers = []
    if q["qtype"] in (QTYPE_A, 255):
        answers.append(_a_answer(ip))
    return _build_response(data, q, answers, rcode=0, aa=True)


def build_servfail_response(data: bytes, q: dict) -> bytes:
    return _build_response(data, q, [], rcode=2)


def _norm_domain(name: str) -> str:
    return name.strip().rstrip(".").lower()


class RedirectTable:
    """domain -> ip 重定向表，支持精确域名和 *.suffix 通配。"""

    def __init__(self, mapping: dict[str, str] | None = None):
        self.exact: dict[str, str] = {}
        self.wildcards: list[tuple[str, str]] = []
        for domain, ip in (mapping or {}).items():
            self.add(domain, ip)

    def add(self, domain: str, ip: str) -> None:
        socket.inet_aton(ip)  # 校验 IPv4
        domain = _norm_domain(domain)
        if domain.startswith("*."):
            self.wildcards.append((domain[1:], ip))  # ".example.com"
        else:
            self.exact[domain] = ip

    def lookup(self, qname: str) -> str | None:
        name = _norm_domain(qname)
        if name in self.exact:
            return self.exact[name]
        for suffix, ip in self.wildcards:
            if name.endswith(suffix) and len(name) > len(suffix):
                return ip
        return None

    @classmethod
    def load(cls, pairs: list[str] | None = None, json_path: str | None = None) -> "RedirectTable":
        table = cls()
        if json_path:
            with open(json_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if not isinstance(data, dict):
                raise ValueError("redirect file must be a JSON object {domain: ip}")
            for domain, ip in data.items():
                table.add(domain, ip)
        for pair in pairs or []:
            if "=" not in pair:
                raise ValueError("--redirect expects domain=ip, got %r" % pair)
            domain, ip = pair.split("=", 1)
            table.add(domain, ip)
        return table


class DNSStore:
    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        parent = os.path.dirname(os.path.abspath(path))
        if parent and not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS dns_queries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                client_ip TEXT NOT NULL,
                qname TEXT NOT NULL,
                qtype INTEGER NOT NULL,
                qtype_name TEXT NOT NULL,
                action TEXT NOT NULL
            )
            """
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_dns_ts ON dns_queries(ts)"
        )
        self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_dns_client ON dns_queries(client_ip, ts)"
        )
        self._conn.commit()

    def record(self, ts: float, client_ip: str, qname: str, qtype: int, action: str) -> None:
        qtype_name = QTYPE_NAMES.get(qtype, str(qtype))
        with self._lock:
            self._conn.execute(
                "INSERT INTO dns_queries(ts, client_ip, qname, qtype, qtype_name, action)"
                " VALUES (?, ?, ?, ?, ?, ?)",
                (ts, client_ip, qname, qtype, qtype_name, action),
            )
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()


def _parse_upstream(spec: str) -> tuple[str, int]:
    if ":" in spec:
        host, port = spec.rsplit(":", 1)
        return host, int(port)
    return spec, 53


class DNSLogger:
    def __init__(self, host: str, port: int, upstream: str | None, store: DNSStore,
                 redirects: RedirectTable | None = None, verbose: bool = False,
                 upstream_timeout: float = 2.0):
        self.host = host
        self.port = port
        self.upstream = _parse_upstream(upstream) if upstream else None
        self.store = store
        self.redirects = redirects or RedirectTable()
        self.verbose = verbose
        self.upstream_timeout = upstream_timeout
        self.processed = 0
        self.redirected = 0
        self.forwarded = 0
        self.errors = 0
        self._sock: socket.socket | None = None
        self._stop = threading.Event()

    def handle_packet(self, data: bytes, client_ip: str) -> bytes | None:
        """处理一个查询包，记录并返回响应字节（None 表示不回复）。"""
        try:
            q = parse_query(data)
        except DNSError:
            self.errors += 1
            return None
        now = time.time()
        ip = self.redirects.lookup(q["qname"])
        if ip is not None:
            action = "redirect"
            resp = build_redirect_response(data, q, ip)
            self.redirected += 1
        elif self.upstream is None:
            action = "no_upstream"
            resp = build_servfail_response(data, q)
        else:
            action = "upstream"
            resp = self._forward(data)
            if resp is None:
                action = "upstream_error"
                self.errors += 1
                resp = build_servfail_response(data, q)
            else:
                self.forwarded += 1
        self.store.record(now, client_ip, q["qname"], q["qtype"], action)
        self.processed += 1
        if self.verbose:
            sys.stderr.write("dns %s %s %s -> %s\n" % (
                client_ip, q["qname"], QTYPE_NAMES.get(q["qtype"], q["qtype"]), action))
        return resp

    def _forward(self, data: bytes) -> bytes | None:
        assert self.upstream is not None
        host, port = self.upstream
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.settimeout(self.upstream_timeout)
            sock.sendto(data, (host, port))
            resp, _ = sock.recvfrom(4096)
            return resp
        except OSError:
            return None
        finally:
            sock.close()

    def serve(self, once: bool = False, duration: float | None = None) -> int:
        """监听并处理查询。返回处理的包数。"""
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((self.host, self.port))
        self.port = sock.getsockname()[1]
        sock.setblocking(False)
        self._sock = sock
        sel = selectors.DefaultSelector()
        sel.register(sock, selectors.EVENT_READ)
        deadline = (time.monotonic() + duration) if duration else None
        try:
            while not self._stop.is_set():
                wait = 0.5
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    wait = min(wait, remaining)
                for _key, _mask in sel.select(wait):
                    try:
                        data, addr = sock.recvfrom(4096)
                    except OSError:
                        continue
                    resp = self.handle_packet(data, addr[0])
                    if resp is not None:
                        try:
                            sock.sendto(resp, addr)
                        except OSError:
                            self.errors += 1
                    if once:
                        return self.processed
        finally:
            sel.close()
            sock.close()
            self._sock = None
        return self.processed

    def stop(self) -> None:
        self._stop.set()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="WiFi 层观测：本地 DNS 记录器（只记录查询域名，不解密流量）")
    parser.add_argument("--host", default=os.environ.get("WIFI_DNS_HOST", DEFAULT_HOST))
    parser.add_argument("--port", type=int, default=int(os.environ.get("WIFI_DNS_PORT", DEFAULT_PORT)))
    parser.add_argument("--upstream", default=os.environ.get("WIFI_DNS_UPSTREAM", DEFAULT_UPSTREAM),
                        help="上游 DNS host:port，传空字符串表示不转发")
    parser.add_argument("--db", default=os.environ.get("WIFI_DNS_DB", DEFAULT_DB))
    parser.add_argument("--redirect", action="append", default=[], metavar="DOMAIN=IP",
                        help="把域名直接解析到指定 IP（可重复）")
    parser.add_argument("--redirect-file", default=None, help="JSON 文件 {domain: ip}")
    parser.add_argument("--once", action="store_true", help="处理一个查询后退出")
    parser.add_argument("--duration", type=float, default=None, help="运行 N 秒后退出")
    parser.add_argument("--verbose", action="store_true", help="在 stderr 打印每条查询")
    args = parser.parse_args(argv)

    redirects = RedirectTable.load(args.redirect, args.redirect_file)
    store = DNSStore(args.db)
    logger = DNSLogger(
        host=args.host,
        port=args.port,
        upstream=args.upstream or None,
        store=store,
        redirects=redirects,
        verbose=args.verbose,
    )
    sys.stderr.write("dns_logger listening on %s:%d upstream=%s db=%s redirects=%d\n" % (
        args.host, args.port, args.upstream or "(none)", args.db, len(redirects.exact) + len(redirects.wildcards)))
    sys.stderr.flush()
    try:
        logger.serve(once=args.once, duration=args.duration)
    except KeyboardInterrupt:
        pass
    finally:
        store.close()
    sys.stderr.write("dns_logger stopped: processed=%d redirected=%d forwarded=%d errors=%d\n" % (
        logger.processed, logger.redirected, logger.forwarded, logger.errors))
    return 0


if __name__ == "__main__":
    sys.exit(main())
