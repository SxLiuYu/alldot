#!/usr/bin/env python3
"""apk_server 的 unittest：回环地址 + 临时目录。

  python -I build/tools/xiaoyu_sideload/test_apk_server.py
"""

from __future__ import annotations

import hashlib
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import apk_server  # noqa: E402


def make_apk(path: Path, payload: bytes) -> None:
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("AndroidManifest.xml", b"<manifest/>")
        zf.writestr("classes.dex", payload)


class ApkServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls._tmp = tempfile.TemporaryDirectory()
        cls.dir = Path(cls._tmp.name)
        cls.payload = b"hello-apk-payload" * 1000
        make_apk(cls.dir / "demo.apk", cls.payload)
        cls.big = cls.dir / "big.apk"
        make_apk(cls.big, b"x" * (300 * 1024))
        # 目录外放一个文件，用于穿越测试
        cls.outside = cls.dir.parent / "outside_secret.txt"
        cls.outside.write_text("secret", encoding="utf-8")

        cls.server = apk_server.build_server("127.0.0.1", 0, cls.dir)
        cls.port = cls.server.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        # 回环请求不走系统代理（本机 env 里 HTTP_PROXY 会拦走 127.0.0.1）
        cls.opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)
        try:
            cls.outside.unlink()
        except OSError:
            pass
        cls._tmp.cleanup()

    def _get(self, path: str):
        return self.opener.open(self.base + path, timeout=10)

    def test_index_lists_apks(self) -> None:
        with self._get("/") as resp:
            body = resp.read().decode("utf-8")
            self.assertEqual(resp.status, 200)
        self.assertIn("demo.apk", body)
        self.assertIn("big.apk", body)
        expected_sha = hashlib.sha256((self.dir / "demo.apk").read_bytes()).hexdigest()[:8]
        self.assertIn(expected_sha, body)

    def test_download_matches(self) -> None:
        with self._get("/demo.apk") as resp:
            self.assertEqual(resp.status, 200)
            got = resp.read()
        self.assertEqual(got, (self.dir / "demo.apk").read_bytes())

    def test_download_big(self) -> None:
        with self._get("/big.apk") as resp:
            got = resp.read()
        self.assertEqual(len(got), self.big.stat().st_size)

    def test_404(self) -> None:
        with self.assertRaises(urllib.error.HTTPError) as cm:
            self._get("/missing.apk")
        self.assertEqual(cm.exception.code, 404)

    def test_health(self) -> None:
        with self._get("/health") as resp:
            self.assertEqual(resp.status, 200)
            data = resp.read().decode("utf-8")
        self.assertIn('"status": "ok"', data)

    def test_path_traversal_rejected(self) -> None:
        attempts = [
            "/../outside_secret.txt",
            "/%2e%2e/outside_secret.txt",
            "/..%2foutside_secret.txt",
            "/%2e%2e%2foutside_secret.txt",
            "/sub/../demo.apk",
            "/..\\outside_secret.txt",
            "/%2e%2e%5coutside_secret.txt",
        ]
        for path in attempts:
            with self.subTest(path=path):
                try:
                    with self._get(path) as resp:
                        self.assertEqual(resp.status, 404)
                except urllib.error.HTTPError as exc:
                    self.assertEqual(exc.code, 404)

    def test_resolve_inside(self) -> None:
        self.assertIsNone(apk_server.resolve_inside(self.dir, ".."))
        self.assertIsNone(apk_server.resolve_inside(self.dir, "../outside_secret.txt"))
        self.assertIsNone(apk_server.resolve_inside(self.dir, "a/b"))
        self.assertIsNone(apk_server.resolve_inside(self.dir, ""))
        self.assertEqual(
            apk_server.resolve_inside(self.dir, "demo.apk"),
            (self.dir / "demo.apk").resolve(),
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
