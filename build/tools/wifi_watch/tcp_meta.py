#!/usr/bin/env python3
"""WiFi 层观测：TCP 连接元数据记录器。

监听本地 TCP，转发到上游，只读解析首包 TLS ClientHello 里的 SNI（不握手、不解密），
把每条连接的元数据写入 SQLite 表 tcp_conns。

用法:
    python -I tcp_meta.py --upstream 192.168.1.2:80            # 监听 127.0.0.1:8088
    python -I tcp_meta.py --upstream 192.168.1.2:443 --duration 30
    python -I tcp_meta.py --upstream 127.0.0.1:9000 --once     # 处理一条连接后退出
"""
from __future__ import annotations

import argparse
import os
import socket
import sqlite3
import struct
import sys
import threading
import time

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 8088
DEFAULT_DB = "wifi_watch.db"

MAX_SNIFF_BYTES = 16384
SNIFF_TIMEOUT = 1.0
CONNECT_TIMEOUT = 3.0
PUMP_CHUNK = 65536

TLS_RECORD_HANDSHAKE = 0x16
HANDSHAKE_CLIENT_HELLO = 0x01
EXT_SERVER_NAME = 0x0000


class TLSError(ValueError):
    pass


def build_client_hello(sni: str | None = "example.com") -> bytes:
    """构造一个带（或不带）SNI 扩展的最小 TLS ClientHello 记录，用于测试。"""
    body = bytearray()
    body += b"\x03\x03"            # legacy version TLS 1.2
    body += b"\x00" * 32           # random
    body += b"\x00"                # session id length
    body += struct.pack("!HH", 2, 0x1301)  # cipher suites: TLS_AES_128_GCM_SHA256
    body += b"\x01\x00"            # compression methods: null
    if sni:
        raw = sni.encode("ascii")
        entry = b"\x00" + struct.pack("!H", len(raw)) + raw  # host_name type
        ext_data = struct.pack("!H", len(entry)) + entry
        body += struct.pack("!H", 4 + len(ext_data))
        body += struct.pack("!HH", EXT_SERVER_NAME, len(ext_data)) + ext_data
    else:
        body += struct.pack("!H", 0)  # no extensions
    handshake = struct.pack("!B", HANDSHAKE_CLIENT_HELLO) + len(body).to_bytes(3, "big") + bytes(body)
    return struct.pack("!BHH", TLS_RECORD_HANDSHAKE, 0x0301, len(handshake)) + handshake


def _parse_sni_extension(data: bytes) -> str | None:
    if len(data) < 2:
        raise TLSError("truncated sni extension")
    list_len = struct.unpack("!H", data[:2])[0]
    pos = 2
    end = min(len(data), 2 + list_len)
    while pos + 3 <= end:
        name_type = data[pos]
        name_len = struct.unpack("!H", data[pos + 1:pos + 3])[0]
        pos += 3
        if pos + name_len > end:
            raise TLSError("truncated sni name")
        name = data[pos:pos + name_len]
        pos += name_len
        if name_type == 0:
            text = name.decode("ascii", "replace").strip().rstrip(".").lower()
            return text or None
    return None


def _parse_handshake_sni(hs: bytes) -> str | None:
    if len(hs) < 4:
        raise TLSError("truncated handshake")
    if hs[0] != HANDSHAKE_CLIENT_HELLO:
        raise TLSError("not a ClientHello")
    hs_len = int.from_bytes(hs[1:4], "big")
    if len(hs) < 4 + hs_len:
        raise TLSError("truncated ClientHello")
    body = hs[4:4 + hs_len]
    off = 2 + 32  # version + random
    if off >= len(body):
        raise TLSError("truncated ClientHello body")
    sid_len = body[off]
    off += 1 + sid_len
    if off + 2 > len(body):
        raise TLSError("truncated cipher suites")
    cs_len = struct.unpack("!H", body[off:off + 2])[0]
    off += 2 + cs_len
    if off >= len(body):
        return None
    comp_len = body[off]
    off += 1 + comp_len
    if off + 2 > len(body):
        return None
    ext_total = struct.unpack("!H", body[off:off + 2])[0]
    off += 2
    ext_end = min(len(body), off + ext_total)
    while off + 4 <= ext_end:
        etype, elen = struct.unpack("!HH", body[off:off + 4])
        off += 4
        if off + elen > ext_end:
            break
        ext_data = body[off:off + elen]
        off += elen
        if etype == EXT_SERVER_NAME:
            return _parse_sni_extension(ext_data)
    return None


def parse_client_hello_sni(data: bytes) -> str | None:
    """从 TCP 首包字节里只读解析 TLS ClientHello 的 SNI，解析不出返回 None。"""
    if len(data) < 5 or data[0] != TLS_RECORD_HANDSHAKE:
        return None
    rec_len = struct.unpack("!H", data[3:5])[0]
    if rec_len == 0 or len(data) < 5 + rec_len:
        return None
    try:
        return _parse_handshake_sni(data[5:5 + rec_len])
    except TLSError:
        return None


def _sniff_client_hello(sock: socket.socket) -> tuple[bytes, str | None]:
    """读取并缓冲首段字节直到首个 TLS 记录完整（或超时/非 TLS），返回 (bytes, sni)。"""
    data = bytearray()
    try:
        sock.settimeout(SNIFF_TIMEOUT)
        while len(data) < MAX_SNIFF_BYTES:
            chunk = sock.recv(4096)
            if not chunk:
                break
            data += chunk
            if data[0] != TLS_RECORD_HANDSHAKE:
                break
            if len(data) >= 5:
                rec_len = struct.unpack("!H", bytes(data[3:5]))[0]
                if rec_len == 0 or len(data) >= 5 + rec_len:
                    break
    except (socket.timeout, OSError):
        pass
    finally:
        try:
            sock.settimeout(None)
        except OSError:
            pass
    raw = bytes(data)
    return raw, parse_client_hello_sni(raw)


def _parse_upstream(spec: str) -> tuple[str, int]:
    if not spec or ":" not in spec:
        raise ValueError("--upstream expects host:port, got %r" % spec)
    host, port = spec.rsplit(":", 1)
    if not host:
        raise ValueError("invalid upstream host: %r" % spec)
    return host, int(port)


class TCPStore:
    def __init__(self, path: str):
        self.path = path
        self._lock = threading.Lock()
        parent = os.path.dirname(os.path.abspath(path))
        if parent and not os.path.isdir(parent):
            os.makedirs(parent, exist_ok=True)
        self._conn = sqlite3.connect(path, check_same_thread=False)
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tcp_conns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts REAL NOT NULL,
                client_ip TEXT NOT NULL,
                sni TEXT,
                upstream TEXT NOT NULL,
                bytes_up INTEGER NOT NULL,
                bytes_down INTEGER NOT NULL,
                duration_ms REAL NOT NULL
            )
            """
        )
        self._conn.execute("CREATE INDEX IF NOT EXISTS idx_tcp_ts ON tcp_conns(ts)")
        self._conn.execute("CREATE INDEX IF NOT EXISTS idx_tcp_client ON tcp_conns(client_ip, ts)")
        self._conn.commit()

    def record(self, ts: float, client_ip: str, sni: str | None, upstream: str,
               bytes_up: int, bytes_down: int, duration_ms: float) -> None:
        with self._lock:
            self._conn.execute(
                "INSERT INTO tcp_conns(ts, client_ip, sni, upstream, bytes_up, bytes_down, duration_ms)"
                " VALUES (?, ?, ?, ?, ?, ?, ?)",
                (ts, client_ip, sni, upstream, bytes_up, bytes_down, duration_ms),
            )
            self._conn.commit()

    def close(self) -> None:
        with self._lock:
            self._conn.close()


class TCPMeta:
    """监听本地 TCP，嗅探 SNI 后透明转发，连接关闭时记录元数据。"""

    def __init__(self, host: str, port: int, upstream: str, store: TCPStore,
                 verbose: bool = False, connect_timeout: float = CONNECT_TIMEOUT):
        self.host = host
        self.port = port
        self.upstream = _parse_upstream(upstream)
        self.upstream_str = "%s:%d" % self.upstream
        self.store = store
        self.verbose = verbose
        self.connect_timeout = connect_timeout
        self.connections = 0
        self.errors = 0
        self._stop = threading.Event()

    def handle_connection(self, client_sock: socket.socket, addr: tuple) -> None:
        start = time.monotonic()
        ts = time.time()
        client_ip = addr[0]
        sni: str | None = None
        up_sock: socket.socket | None = None
        counters = {"up": 0, "down": 0}
        lock = threading.Lock()
        try:
            first, sni = _sniff_client_hello(client_sock)
            try:
                up_sock = socket.create_connection(self.upstream, timeout=self.connect_timeout)
                up_sock.settimeout(None)
            except OSError:
                self.errors += 1
                return
            if first:
                try:
                    up_sock.sendall(first)
                except OSError:
                    self.errors += 1
                    return
                counters["up"] = len(first)

            def pump(src: socket.socket, dst: socket.socket, key: str) -> None:
                try:
                    while True:
                        chunk = src.recv(PUMP_CHUNK)
                        if not chunk:
                            break
                        dst.sendall(chunk)
                        with lock:
                            counters[key] += len(chunk)
                except OSError:
                    pass
                finally:
                    try:
                        dst.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass

            up_thread = threading.Thread(target=pump, args=(client_sock, up_sock, "up"), daemon=True)
            down_thread = threading.Thread(target=pump, args=(up_sock, client_sock, "down"), daemon=True)
            up_thread.start()
            down_thread.start()
            up_thread.join()
            down_thread.join()
            self.connections += 1
        except Exception:
            self.errors += 1
        finally:
            duration_ms = (time.monotonic() - start) * 1000.0
            for sock in (client_sock, up_sock):
                if sock is not None:
                    try:
                        sock.close()
                    except OSError:
                        pass
            try:
                self.store.record(ts, client_ip, sni, self.upstream_str,
                                  counters["up"], counters["down"], duration_ms)
            except Exception:
                self.errors += 1
            if self.verbose:
                sys.stderr.write("tcp %s sni=%s upstream=%s up=%d down=%d ms=%.0f\n" % (
                    client_ip, sni or "-", self.upstream_str,
                    counters["up"], counters["down"], duration_ms))

    def serve(self, once: bool = False, duration: float | None = None) -> int:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((self.host, self.port))
        self.port = sock.getsockname()[1]
        sock.listen(64)
        sock.settimeout(0.2)
        deadline = (time.monotonic() + duration) if duration else None
        threads: list[threading.Thread] = []
        try:
            while not self._stop.is_set():
                if deadline is not None and time.monotonic() >= deadline:
                    break
                try:
                    client_sock, addr = sock.accept()
                except socket.timeout:
                    continue
                except OSError:
                    continue
                if once:
                    self.handle_connection(client_sock, addr)
                    break
                thread = threading.Thread(
                    target=self.handle_connection, args=(client_sock, addr), daemon=True)
                thread.start()
                threads = [t for t in threads if t.is_alive()]
                threads.append(thread)
        except Exception:
            self.errors += 1
        finally:
            try:
                sock.close()
            except OSError:
                pass
            for thread in threads:
                thread.join(timeout=2.0)
        return self.connections

    def stop(self) -> None:
        self._stop.set()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="WiFi 层观测：TCP 连接元数据记录器（只读 SNI，不解密流量）")
    parser.add_argument("--host", default=os.environ.get("WIFI_TCP_HOST", DEFAULT_HOST))
    parser.add_argument("--port", type=int, default=int(os.environ.get("WIFI_TCP_PORT", DEFAULT_PORT)))
    parser.add_argument("--upstream", required=True, help="上游 host:port（必填）")
    parser.add_argument("--db", default=os.environ.get("WIFI_TCP_DB", DEFAULT_DB))
    parser.add_argument("--once", action="store_true", help="处理一条连接后退出")
    parser.add_argument("--duration", type=float, default=None, help="运行 N 秒后退出")
    parser.add_argument("--verbose", action="store_true", help="在 stderr 打印每条连接元数据")
    args = parser.parse_args(argv)

    try:
        _parse_upstream(args.upstream)
    except ValueError as exc:
        parser.error(str(exc))
    store = TCPStore(args.db)
    meta = TCPMeta(args.host, args.port, args.upstream, store, verbose=args.verbose)
    sys.stderr.write("tcp_meta listening on %s:%d upstream=%s db=%s\n" % (
        args.host, args.port, args.upstream, args.db))
    sys.stderr.flush()
    try:
        meta.serve(once=args.once, duration=args.duration)
    except KeyboardInterrupt:
        pass
    finally:
        store.close()
    sys.stderr.write("tcp_meta stopped: connections=%d errors=%d\n" % (meta.connections, meta.errors))
    return 0


if __name__ == "__main__":
    sys.exit(main())
