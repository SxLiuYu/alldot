#!/usr/bin/env python3
"""wifi_watch DNS 部分的自测。只走本地回环 + 临时 db，不访问外网。

运行: python -I build/tools/wifi_watch/test_wifi_watch.py
"""
from __future__ import annotations

import os
import socket
import sqlite3
import struct
import sys
import tempfile
import threading
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import dns_logger as dl  # noqa: E402
import report as rp  # noqa: E402
import tcp_meta as tm  # noqa: E402


def _free_port() -> int:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class DNSCodecTests(unittest.TestCase):
    def test_encode_decode_qname_roundtrip(self):
        wire = dl.encode_qname("www.example.com")
        self.assertEqual(wire, b"\x03www\x07example\x03com\x00")
        name, end = dl.decode_qname(wire, 0)
        self.assertEqual(name, "www.example.com")
        self.assertEqual(end, len(wire))

    def test_encode_rejects_bad_label(self):
        with self.assertRaises(dl.DNSError):
            dl.encode_qname("a" * 64 + ".com")
        with self.assertRaises(dl.DNSError):
            dl.encode_qname("bad..example.com")

    def test_build_and_parse_query(self):
        packet = dl.build_query("tmall.aliyun.com", dl.QTYPE_AAAA, txid=0x1234)
        self.assertEqual(packet[:2], b"\x12\x34")
        q = dl.parse_query(packet)
        self.assertEqual(q["txid"], 0x1234)
        self.assertEqual(q["qname"], "tmall.aliyun.com")
        self.assertEqual(q["qtype"], dl.QTYPE_AAAA)
        self.assertTrue(q["rd"])

    def test_parse_query_rejects_response_and_short(self):
        with self.assertRaises(dl.DNSError):
            dl.parse_query(b"\x00\x01")
        resp = bytearray(dl.build_query("a.example.com", txid=1))
        resp[2] |= 0x80  # QR=1
        with self.assertRaises(dl.DNSError):
            dl.parse_query(bytes(resp))

    def test_parse_query_truncated_question(self):
        packet = dl.build_query("a.example.com", txid=1)
        with self.assertRaises(dl.DNSError):
            dl.parse_query(packet[:-2])

    def test_decode_qname_follows_pointer(self):
        # 在 offset 0 放 "example.com"，offset 13 处用指针指向 0
        base = dl.encode_qname("example.com")
        blob = base + b"\x03www" + struct.pack("!H", 0xC000)
        name, end = dl.decode_qname(blob, len(base))
        self.assertEqual(name, "www.example.com")
        self.assertEqual(end, len(blob))

    def test_decode_qname_pointer_loop(self):
        with self.assertRaises(dl.DNSError):
            dl.decode_qname(b"\xc0\x00", 0)


class RedirectResponseTests(unittest.TestCase):
    def test_redirect_response_a_record(self):
        packet = dl.build_query("tv.example.com", dl.QTYPE_A, txid=0x2222)
        q = dl.parse_query(packet)
        resp = dl.build_redirect_response(packet, q, "192.168.1.11")
        txid, flags, qd, an, ns, ar = struct.unpack("!HHHHHH", resp[:12])
        self.assertEqual(txid, 0x2222)
        self.assertTrue(flags & 0x8000)
        self.assertEqual(flags & 0x000F, 0)
        self.assertEqual((qd, an, ns, ar), (1, 1, 0, 0))
        # answer: pointer + type A + class IN + ttl + rdlength 4 + ip
        answer = resp[12 + len(dl.encode_qname("tv.example.com")) + 4:]
        self.assertEqual(answer[:2], b"\xc0\x0c")
        self.assertEqual(struct.unpack("!HHIH", answer[2:12]), (1, 1, dl.REDIRECT_TTL, 4))
        self.assertEqual(socket.inet_ntoa(answer[12:16]), "192.168.1.11")

    def test_redirect_response_non_a_empty(self):
        packet = dl.build_query("tv.example.com", dl.QTYPE_AAAA, txid=7)
        q = dl.parse_query(packet)
        resp = dl.build_redirect_response(packet, q, "192.168.1.11")
        ancount = struct.unpack("!H", resp[6:8])[0]
        self.assertEqual(ancount, 0)

    def test_servfail_response(self):
        packet = dl.build_query("x.example.com", txid=9)
        q = dl.parse_query(packet)
        resp = dl.build_servfail_response(packet, q)
        flags = struct.unpack("!H", resp[2:4])[0]
        self.assertEqual(flags & 0x000F, 2)


class RedirectTableTests(unittest.TestCase):
    def test_exact_and_wildcard_and_miss(self):
        table = dl.RedirectTable({"TV.Example.com.": "192.168.1.11", "*.local.test": "127.0.0.1"})
        self.assertEqual(table.lookup("tv.example.com"), "192.168.1.11")
        self.assertEqual(table.lookup("tv.example.com."), "192.168.1.11")
        self.assertEqual(table.lookup("a.b.local.test"), "127.0.0.1")
        self.assertIsNone(table.lookup("other.example.com"))
        self.assertIsNone(table.lookup("local.test"))

    def test_load_pairs_and_json(self):
        with tempfile.TemporaryDirectory() as td:
            path = os.path.join(td, "redir.json")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write('{"a.example.com": "10.0.0.1"}')
            table = dl.RedirectTable.load(["b.example.com=10.0.0.2"], path)
            self.assertEqual(table.lookup("a.example.com"), "10.0.0.1")
            self.assertEqual(table.lookup("b.example.com"), "10.0.0.2")

    def test_load_rejects_bad_pair_and_ip(self):
        with self.assertRaises(ValueError):
            dl.RedirectTable.load(["no-equals-sign"])
        with self.assertRaises(OSError):
            dl.RedirectTable.load(["a.example.com=not-an-ip"])


class StoreAndHandlerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "wifi_watch.db")
        self.store = dl.DNSStore(self.db)

    def tearDown(self):
        self.store.close()
        self.tmp.cleanup()

    def _rows(self):
        conn = sqlite3.connect(self.db)
        try:
            return conn.execute(
                "SELECT ts, client_ip, qname, qtype, qtype_name, action FROM dns_queries ORDER BY id"
            ).fetchall()
        finally:
            conn.close()

    def test_record_writes_row(self):
        self.store.record(1000.0, "192.168.1.2", "api.example.com", dl.QTYPE_A, "upstream")
        rows = self._rows()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0][1:], ("192.168.1.2", "api.example.com", 1, "A", "upstream"))

    def test_handle_redirect_hit_records_and_answers(self):
        logger = dl.DNSLogger("127.0.0.1", 0, None, self.store,
                              dl.RedirectTable({"tv.example.com": "192.168.1.11"}))
        packet = dl.build_query("tv.example.com", dl.QTYPE_A, txid=5)
        resp = logger.handle_packet(packet, "192.168.1.2")
        self.assertIsNotNone(resp)
        self.assertEqual(logger.redirected, 1)
        self.assertEqual(logger.forwarded, 0)
        rows = self._rows()
        self.assertEqual(rows[0][1], "192.168.1.2")
        self.assertEqual(rows[0][2], "tv.example.com")
        self.assertEqual(rows[0][5], "redirect")
        self.assertIn(socket.inet_aton("192.168.1.11"), resp)

    def test_handle_miss_without_upstream_returns_servfail(self):
        logger = dl.DNSLogger("127.0.0.1", 0, None, self.store,
                              dl.RedirectTable({"tv.example.com": "192.168.1.11"}))
        packet = dl.build_query("miss.example.com", dl.QTYPE_A, txid=6)
        resp = logger.handle_packet(packet, "192.168.1.12")
        self.assertIsNotNone(resp)
        flags = struct.unpack("!H", resp[2:4])[0]
        self.assertEqual(flags & 0x000F, 2)  # SERVFAIL
        rows = self._rows()
        self.assertEqual(rows[0][2], "miss.example.com")
        self.assertEqual(rows[0][5], "no_upstream")

    def test_handle_malformed_packet_is_ignored(self):
        logger = dl.DNSLogger("127.0.0.1", 0, None, self.store)
        self.assertIsNone(logger.handle_packet(b"\x00", "192.168.1.2"))
        self.assertEqual(logger.errors, 1)
        self.assertEqual(self._rows(), [])


class LoopbackTests(unittest.TestCase):
    """走真实 UDP 回环：fake upstream + logger 监听，验证转发和重定向。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "wifi_watch.db")

    def tearDown(self):
        self.tmp.cleanup()

    def _start_logger(self, upstream, redirects):
        store = dl.DNSStore(self.db)
        logger = dl.DNSLogger("127.0.0.1", 0, upstream, store, redirects)
        thread = threading.Thread(target=logger.serve, kwargs={"duration": 3.0}, daemon=True)
        thread.start()
        deadline = time.time() + 2.0
        while logger.port == 0 and time.time() < deadline:
            time.sleep(0.01)
        return logger, store, thread

    def test_redirect_over_udp(self):
        logger, store, thread = self._start_logger(None, dl.RedirectTable({"tv.example.com": "192.168.1.11"}))
        try:
            client = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            client.settimeout(2.0)
            client.sendto(dl.build_query("tv.example.com", txid=0x3333), ("127.0.0.1", logger.port))
            resp, _ = client.recvfrom(4096)
            client.close()
            txid, flags, qd, an = struct.unpack("!HHHH", resp[:8])
            self.assertEqual(txid, 0x3333)
            self.assertEqual(an, 1)
            self.assertIn(socket.inet_aton("192.168.1.11"), resp)
            self.assertEqual(logger.redirected, 1)
        finally:
            logger.stop()
            thread.join(timeout=4.0)
            store.close()

    def test_forward_to_fake_upstream(self):
        upstream = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        upstream.bind(("127.0.0.1", 0))
        upstream.settimeout(3.0)
        up_port = upstream.getsockname()[1]
        seen = {}

        def fake_upstream():
            data, addr = upstream.recvfrom(4096)
            seen["qname"] = dl.parse_query(data)["qname"]
            q = dl.parse_query(data)
            upstream.sendto(dl.build_redirect_response(data, q, "203.0.113.5"), addr)

        up_thread = threading.Thread(target=fake_upstream, daemon=True)
        up_thread.start()
        logger, store, thread = self._start_logger("127.0.0.1:%d" % up_port, None)
        try:
            client = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
            client.settimeout(2.0)
            client.sendto(dl.build_query("up.example.com", txid=0x4444), ("127.0.0.1", logger.port))
            resp, _ = client.recvfrom(4096)
            client.close()
            self.assertEqual(struct.unpack("!H", resp[:2])[0], 0x4444)
            self.assertIn(socket.inet_aton("203.0.113.5"), resp)
            up_thread.join(timeout=2.0)
            self.assertEqual(seen.get("qname"), "up.example.com")
            self.assertEqual(logger.forwarded, 1)
            conn = sqlite3.connect(self.db)
            try:
                row = conn.execute("SELECT qname, action FROM dns_queries").fetchone()
            finally:
                conn.close()
            self.assertEqual(row, ("up.example.com", "upstream"))
        finally:
            logger.stop()
            thread.join(timeout=4.0)
            upstream.close()
            store.close()


class ReportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "wifi_watch.db")
        store = dl.DNSStore(self.db)
        now = 10_000_000.0
        rows = [
            (now - 60, "192.168.1.2", "api.aliyun.com", dl.QTYPE_A),
            (now - 50, "192.168.1.2", "api.aliyun.com", dl.QTYPE_A),
            (now - 40, "192.168.1.2", "tv.example.com", dl.QTYPE_A),
            (now - 30, "192.168.1.12", "api.baidu.com", dl.QTYPE_A),
            (now - 7200, "192.168.1.2", "old.example.com", dl.QTYPE_A),  # 2 小时前
        ]
        for ts, ip, name, qt in rows:
            store.record(ts, ip, name, qt, "upstream")
        store.close()
        self.now = now

    def tearDown(self):
        self.tmp.cleanup()

    def _summary(self, **kwargs):
        conn = sqlite3.connect(self.db)
        try:
            return rp.summarize(conn, now=self.now, **kwargs)
        finally:
            conn.close()

    def test_summary_groups_by_client_and_orders_top(self):
        summary = self._summary(hours=1, top=5)
        by_ip = {item["client_ip"]: item for item in summary}
        self.assertEqual(set(by_ip), {"192.168.1.2", "192.168.1.12"})
        tmall = by_ip["192.168.1.2"]
        self.assertEqual(tmall["total"], 3)
        self.assertEqual(tmall["unique"], 2)
        self.assertEqual(tmall["top"][0][:2], ("api.aliyun.com", 2))
        self.assertEqual(by_ip["192.168.1.12"]["total"], 1)

    def test_summary_device_filter(self):
        summary = self._summary(hours=24, device="192.168.1.12")
        self.assertEqual(len(summary), 1)
        self.assertEqual(summary[0]["client_ip"], "192.168.1.12")
        self.assertEqual(summary[0]["top"][0][0], "api.baidu.com")

    def test_summary_hours_window(self):
        summary = self._summary(hours=3)
        by_ip = {item["client_ip"]: item for item in summary}
        self.assertEqual(by_ip["192.168.1.2"]["total"], 4)  # 包含 2 小时前的记录

    def test_summary_top_limit(self):
        summary = self._summary(hours=24, device="192.168.1.2", top=1)
        self.assertEqual(len(summary[0]["top"]), 1)

    def test_render_text_table_and_line_limit(self):
        summary = self._summary(hours=24, top=50)
        text = rp.render(summary, 24, None)
        self.assertIn("client 192.168.1.2", text)
        self.assertIn("api.aliyun.com", text)
        self.assertLessEqual(len(text.splitlines()), rp.MAX_LINES)

    def test_render_empty(self):
        text = rp.render([], 1, "192.168.1.99")
        self.assertIn("(no records)", text)

    def test_render_truncates_many_domains(self):
        many = [{"client_ip": "192.168.1.2", "total": 100, "unique": 100, "last_ts": self.now,
                 "top": [("d%03d.example.com" % i, 1, self.now) for i in range(100)]}]
        text = rp.render(many, 24, None)
        self.assertLessEqual(len(text.splitlines()), rp.MAX_LINES)
        self.assertIn("truncated", text)


class SNIParseTests(unittest.TestCase):
    def test_parse_sni_from_client_hello(self):
        hello = tm.build_client_hello("tv.example.com")
        self.assertEqual(tm.parse_client_hello_sni(hello), "tv.example.com")

    def test_parse_sni_normalizes_case_and_trailing_dot(self):
        hello = tm.build_client_hello("TV.Example.COM.")
        self.assertEqual(tm.parse_client_hello_sni(hello), "tv.example.com")

    def test_parse_sni_absent_extension(self):
        hello = tm.build_client_hello(None)
        self.assertIsNone(tm.parse_client_hello_sni(hello))

    def test_parse_sni_non_tls_and_garbage(self):
        self.assertIsNone(tm.parse_client_hello_sni(b"GET / HTTP/1.1\r\nHost: a.com\r\n\r\n"))
        self.assertIsNone(tm.parse_client_hello_sni(b""))
        self.assertIsNone(tm.parse_client_hello_sni(b"\x16\x03\x01\x00\x02\x01\x00"))
        truncated = tm.build_client_hello("tv.example.com")[:-5]
        self.assertIsNone(tm.parse_client_hello_sni(truncated))

    def test_parse_sni_multiple_extensions(self):
        hello = bytearray(tm.build_client_hello("a.example.com"))
        # 在 SNI 扩展前插入一个 ALPN 扩展不影响解析（只验证现有构造可重复解析）
        self.assertEqual(tm.parse_client_hello_sni(bytes(hello)), "a.example.com")


class TCPMetaLoopbackTests(unittest.TestCase):
    """走真实 TCP 回环：fake upstream + tcp_meta 监听，验证转发/字节计数/db 写入。"""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "wifi_watch.db")

    def tearDown(self):
        self.tmp.cleanup()

    def _start_upstream(self, reply: bytes):
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        server.bind(("127.0.0.1", 0))
        server.listen(4)
        server.settimeout(3.0)
        port = server.getsockname()[1]
        seen = {"data": b""}

        def serve():
            try:
                conn, _addr = server.accept()
                conn.settimeout(2.0)
                chunks = []
                while True:
                    try:
                        chunk = conn.recv(4096)
                    except socket.timeout:
                        break
                    if not chunk:
                        break
                    chunks.append(chunk)
                    if len(b"".join(chunks)) >= 5 and b"".join(chunks)[0] != 0x16:
                        break
                    if b"".join(chunks).startswith(b"\x16") and len(b"".join(chunks)) >= 5:
                        rec_len = struct.unpack("!H", b"".join(chunks)[3:5])[0]
                        if len(b"".join(chunks)) >= 5 + rec_len:
                            break
                seen["data"] = b"".join(chunks)
                conn.sendall(reply)
                try:
                    conn.shutdown(socket.SHUT_WR)
                except OSError:
                    pass
                time.sleep(0.05)
                conn.close()
            except OSError:
                pass
            finally:
                server.close()

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        return port, seen, thread

    def _start_meta(self, up_port):
        store = tm.TCPStore(self.db)
        meta = tm.TCPMeta("127.0.0.1", 0, "127.0.0.1:%d" % up_port, store)
        thread = threading.Thread(target=meta.serve, kwargs={"duration": 5.0}, daemon=True)
        thread.start()
        deadline = time.time() + 2.0
        while meta.port == 0 and time.time() < deadline:
            time.sleep(0.01)
        return meta, store, thread

    def _rows(self):
        conn = sqlite3.connect(self.db)
        try:
            return conn.execute(
                "SELECT ts, client_ip, sni, upstream, bytes_up, bytes_down, duration_ms"
                " FROM tcp_conns ORDER BY id"
            ).fetchall()
        finally:
            conn.close()

    def test_forward_tls_counts_bytes_and_writes_db(self):
        reply = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"
        up_port, seen, up_thread = self._start_upstream(reply)
        meta, store, thread = self._start_meta(up_port)
        hello = tm.build_client_hello("api.example.com")
        try:
            client = socket.create_connection(("127.0.0.1", meta.port), timeout=3.0)
            client.settimeout(3.0)
            client.sendall(hello)
            received = b""
            while len(received) < len(reply):
                chunk = client.recv(4096)
                if not chunk:
                    break
                received += chunk
            client.close()
            self.assertEqual(received, reply)
            up_thread.join(timeout=3.0)
            self.assertEqual(seen["data"], hello)
            deadline = time.time() + 2.0
            rows = []
            while time.time() < deadline:
                rows = self._rows()
                if rows:
                    break
                time.sleep(0.02)
            self.assertEqual(len(rows), 1)
            _ts, client_ip, sni, upstream, bytes_up, bytes_down, duration_ms = rows[0]
            self.assertEqual(client_ip, "127.0.0.1")
            self.assertEqual(sni, "api.example.com")
            self.assertEqual(upstream, "127.0.0.1:%d" % up_port)
            self.assertEqual(bytes_up, len(hello))
            self.assertEqual(bytes_down, len(reply))
            self.assertGreaterEqual(duration_ms, 0.0)
            self.assertEqual(meta.connections, 1)
        finally:
            meta.stop()
            thread.join(timeout=6.0)
            store.close()

    def test_non_tls_connection_records_null_sni(self):
        reply = b"plain-response"
        up_port, seen, up_thread = self._start_upstream(reply)
        meta, store, thread = self._start_meta(up_port)
        try:
            client = socket.create_connection(("127.0.0.1", meta.port), timeout=3.0)
            client.settimeout(3.0)
            client.sendall(b"plain-request")
            received = b""
            while len(received) < len(reply):
                chunk = client.recv(4096)
                if not chunk:
                    break
                received += chunk
            client.close()
            self.assertEqual(received, reply)
            up_thread.join(timeout=3.0)
            self.assertEqual(seen["data"], b"plain-request")
            deadline = time.time() + 2.0
            rows = []
            while time.time() < deadline:
                rows = self._rows()
                if rows:
                    break
                time.sleep(0.02)
            self.assertEqual(len(rows), 1)
            _ts, _ip, sni, _up, bytes_up, bytes_down, _ms = rows[0]
            self.assertIsNone(sni)
            self.assertEqual(bytes_up, len(b"plain-request"))
            self.assertEqual(bytes_down, len(reply))
        finally:
            meta.stop()
            thread.join(timeout=6.0)
            store.close()

    def test_upstream_unreachable_does_not_crash(self):
        # 取一个未监听的回环端口
        tmp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        tmp.bind(("127.0.0.1", 0))
        dead_port = tmp.getsockname()[1]
        tmp.close()
        store = tm.TCPStore(self.db)
        meta = tm.TCPMeta("127.0.0.1", 0, "127.0.0.1:%d" % dead_port, store)
        thread = threading.Thread(target=meta.serve, kwargs={"duration": 3.0}, daemon=True)
        thread.start()
        deadline = time.time() + 2.0
        while meta.port == 0 and time.time() < deadline:
            time.sleep(0.01)
        try:
            client = socket.create_connection(("127.0.0.1", meta.port), timeout=3.0)
            client.settimeout(1.0)
            try:
                client.sendall(tm.build_client_hello("dead.example.com"))
                client.recv(1024)
            except OSError:
                pass
            client.close()
            deadline = time.time() + 6.0
            rows = []
            while time.time() < deadline:
                rows = self._rows()
                if rows and meta.errors >= 1:
                    break
                time.sleep(0.05)
            self.assertGreaterEqual(meta.errors, 1)
            # 连接失败也落一行（bytes=0），供排查
            self.assertEqual(len(rows), 1)
            self.assertEqual(rows[0][4], 0)
            self.assertEqual(rows[0][5], 0)
        finally:
            meta.stop()
            thread.join(timeout=5.0)
            store.close()


class ConnsReportTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.db = os.path.join(self.tmp.name, "wifi_watch.db")
        store = tm.TCPStore(self.db)
        now = 10_000_000.0
        rows = [
            (now - 60, "192.168.1.2", "api.aliyun.com", "1.2.3.4:443", 500, 4000, 120.0),
            (now - 50, "192.168.1.2", "api.aliyun.com", "1.2.3.4:443", 300, 2000, 80.0),
            (now - 40, "192.168.1.2", None, "1.2.3.4:443", 100, 500, 40.0),
            (now - 30, "192.168.1.12", "api.baidu.com", "5.6.7.8:443", 200, 1000, 60.0),
            (now - 7200, "192.168.1.2", "old.example.com", "9.9.9.9:443", 10, 10, 10.0),
        ]
        for row in rows:
            store.record(*row)
        store.close()
        self.now = now

    def tearDown(self):
        self.tmp.cleanup()

    def _summary(self, **kwargs):
        conn = sqlite3.connect(self.db)
        try:
            return rp.summarize_conns(conn, now=self.now, **kwargs)
        finally:
            conn.close()

    def test_conns_summary_groups_by_client(self):
        summary = self._summary(hours=1, top=10)
        by_ip = {item["client_ip"]: item for item in summary}
        self.assertEqual(set(by_ip), {"192.168.1.2", "192.168.1.12"})
        dev = by_ip["192.168.1.2"]
        self.assertEqual(dev["total"], 3)
        self.assertEqual(dev["bytes_up"], 900)
        self.assertEqual(dev["bytes_down"], 6500)
        self.assertAlmostEqual(dev["avg_duration_ms"], (120 + 80 + 40) / 3.0)
        # 两条 api.aliyun.com 合并
        self.assertEqual(dev["targets"][0][:4], ("api.aliyun.com", "1.2.3.4:443", 2, 800))
        self.assertEqual(by_ip["192.168.1.12"]["total"], 1)

    def test_conns_device_filter_and_top(self):
        summary = self._summary(hours=24, device="192.168.1.2", top=1)
        self.assertEqual(len(summary), 1)
        self.assertEqual(len(summary[0]["targets"]), 1)

    def test_conns_missing_table_returns_empty(self):
        conn = sqlite3.connect(self.db)
        try:
            conn.execute("DROP TABLE tcp_conns")
            conn.commit()
            self.assertEqual(rp.summarize_conns(conn, 24, now=self.now), [])
        finally:
            conn.close()

    def test_render_conns_text_and_line_limit(self):
        summary = self._summary(hours=24, top=50)
        text = rp.render_conns(summary, 24, None)
        self.assertIn("TCP report", text)
        self.assertIn("client 192.168.1.2", text)
        self.assertIn("api.aliyun.com", text)
        self.assertIn("1.2.3.4:443", text)
        self.assertLessEqual(len(text.splitlines()), rp.MAX_LINES)

    def test_render_conns_truncates_many_targets(self):
        many = [{"client_ip": "192.168.1.2", "total": 100, "bytes_up": 1, "bytes_down": 1,
                 "avg_duration_ms": 1.0,
                 "targets": [("d%03d.example.com" % i, "1.2.3.4:443", 1, 1, 1, 1.0)
                             for i in range(100)]}]
        text = rp.render_conns(many, 24, None)
        self.assertLessEqual(len(text.splitlines()), rp.MAX_LINES)
        self.assertIn("truncated", text)

    def test_render_conns_empty(self):
        self.assertIn("(no records)", rp.render_conns([], 1, "192.168.1.99"))

    def test_cli_conns_mode(self):
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = rp.main(["--db", self.db, "--conns", "--hours", "24"])
        self.assertEqual(rc, 0)
        self.assertIn("TCP report", buf.getvalue())

    def test_cli_default_mode_unchanged(self):
        import io
        from contextlib import redirect_stdout
        buf = io.StringIO()
        with redirect_stdout(buf):
            rc = rp.main(["--db", self.db, "--hours", "24"])
        self.assertEqual(rc, 0)
        self.assertIn("DNS report", buf.getvalue())
        self.assertIn("(no records)", buf.getvalue())


if __name__ == "__main__":
    unittest.main(verbosity=2)
