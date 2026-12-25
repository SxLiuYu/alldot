#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""tv_ext.py 单测（不连 PC2、不碰真实电视/TTS，全用假 Backend + 本地回环）。

跑法：python -I build/tools/charlie-devices/test_tv_ext.py
（目录名带连字符，`-m unittest` 按模块路径找不到，直接跑文件。）
"""

from __future__ import annotations

import importlib.util
import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("tv_ext_under_test", HERE / "tv_ext.py")
assert SPEC is not None and SPEC.loader is not None
tv_ext = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(tv_ext)


class FakeBackend(tv_ext.Backend):
    def __init__(self, tmp: Path, render_error: str | None = None, player: str = "fake-player"):
        super().__init__(media_dir=tmp, tts_base="http://127.0.0.1:1", tv_base="http://127.0.0.1:2")
        self.played: list[str] = []
        self.rendered: list[str] = []
        self.local: list[Path] = []
        self.render_error = render_error
        self.player = player

    def tts(self, text: str) -> bytes:
        return b"ID3" + text.encode("utf-8")

    def tv_play_name(self, name: str) -> dict:
        self.played.append(name)
        return {"ok": True, "name": name}

    def play_local(self, path: Path) -> str:
        self.local.append(path)
        return self.player


class HandlerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="tv-ext-test-"))
        self.backend = FakeBackend(self.tmp)
        self.server = tv_ext.make_server("127.0.0.1", 0, self.backend)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def _req(self, path: str, payload: dict | None = None) -> tuple[int, dict]:
        url = f"http://127.0.0.1:{self.port}{path}"
        data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers = {} if payload is None else {"Content-Type": "application/json; charset=utf-8"}
        req = urllib.request.Request(url, data=data, headers=headers, method="GET" if payload is None else "POST")
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=5) as r:
                return r.status, json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read().decode("utf-8"))

    def test_root_lists_endpoints(self) -> None:
        code, body = self._req("/")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])
        self.assertIn("POST /api/render", body["endpoints"])
        self.assertIn("POST /api/say", body["endpoints"])

    def test_say_tv_writes_mp3_and_plays_on_tv(self) -> None:
        code, body = self._req("/api/say", {"text": "水开了", "target": "tv"})
        self.assertEqual(code, 200, body)
        self.assertTrue(body["ok"])
        self.assertEqual(body["target"], "tv")
        self.assertTrue(body["name"].endswith(".mp3"))
        self.assertTrue((self.tmp / body["name"]).is_file())
        self.assertEqual(self.backend.played, [body["name"]])
        self.assertEqual(self.backend.local, [])

    def test_say_genie_plays_locally(self) -> None:
        code, body = self._req("/api/say", {"text": "吃饭了", "target": "genie"})
        self.assertEqual(code, 200, body)
        self.assertEqual(body["target"], "genie")
        self.assertEqual(body["player"], "fake-player")
        self.assertEqual(len(self.backend.local), 1)
        self.assertEqual(self.backend.played, [])

    def test_say_validation(self) -> None:
        code, body = self._req("/api/say", {"text": "", "target": "tv"})
        self.assertEqual(code, 400)
        self.assertIn("text", body["error"])
        code, body = self._req("/api/say", {"text": "hi", "target": "phone"})
        self.assertEqual(code, 400)
        self.assertIn("target", body["error"])
        code, body = self._req("/api/say", {"text": "x" * 301, "target": "tv"})
        self.assertEqual(code, 400)

    def test_say_tts_failure_is_explicit(self) -> None:
        with mock.patch.object(self.backend, "tts", side_effect=tv_ext.ExtError(502, "PC2 TTS 合成失败")):
            code, body = self._req("/api/say", {"text": "hi", "target": "tv"})
        self.assertEqual(code, 502)
        self.assertFalse(body["ok"])
        self.assertIn("TTS", body["error"])

    def test_say_genie_without_player_fails_503(self) -> None:
        with mock.patch.object(self.backend, "play_local", side_effect=tv_ext.ExtError(503, "没有可用本机播放器")):
            code, body = self._req("/api/say", {"text": "hi", "target": "genie"})
        self.assertEqual(code, 503)
        self.assertIn("播放器", body["error"])

    def test_render_missing_pillow_returns_503(self) -> None:
        with mock.patch.dict("sys.modules", {"PIL": None}):
            code, body = self._req("/api/render", {"text": "你好"})
        self.assertEqual(code, 503, body)
        self.assertIn("Pillow", body["error"])

    def test_render_ok_with_fake_pil(self) -> None:
        class FakeImage:
            def __init__(self) -> None:
                self.saved = False

            def save(self, path: Path, format: str = "PNG") -> None:  # noqa: A002
                Path(path).write_bytes(b"\x89PNG fake")
                self.saved = True

        class FakeDraw:
            def textbbox(self, *_a: object, **_k: object) -> tuple[int, int, int, int]:
                return (0, 0, 10, 10)

            def text(self, *_a: object, **_k: object) -> None:
                return None

        fake_image_mod = mock.MagicMock()
        fake_image_mod.new.return_value = FakeImage()
        fake_image_mod.Draw.return_value = FakeDraw()
        fake_font_mod = mock.MagicMock()
        fake_font_mod.truetype.return_value = object()
        fake_pil = mock.MagicMock()
        fake_pil.Image = fake_image_mod
        fake_pil.ImageDraw = fake_image_mod
        fake_pil.ImageFont = fake_font_mod
        with mock.patch.dict("sys.modules", {"PIL": fake_pil}):
            with mock.patch.object(tv_ext, "find_font", return_value="C:/fake/msyh.ttc"):
                code, body = self._req("/api/render", {"text": "你好世界"})
        self.assertEqual(code, 200, body)
        self.assertTrue(body["ok"])
        self.assertTrue(body["name"].endswith(".png"))
        self.assertEqual(self.backend.played, [body["name"]])

    def test_render_validation(self) -> None:
        code, body = self._req("/api/render", {"text": ""})
        self.assertEqual(code, 400)
        self.assertIn("text", body["error"])
        code, body = self._req("/api/render", {"text": "x" * 201})
        self.assertEqual(code, 400)

    def test_unknown_route_404(self) -> None:
        code, body = self._req("/api/nope")
        self.assertEqual(code, 404)
        self.assertFalse(body["ok"])

    def test_device_status_shape(self) -> None:
        with mock.patch.object(tv_ext, "_http_json", side_effect=[(200, {"status": "ok"}), (200, {"volume": {"volume": 20}})]):
            code, body = self._req("/api/device_status")
        self.assertEqual(code, 200, body)
        self.assertTrue(body["ok"])
        self.assertTrue(body["tts"]["reachable"])
        self.assertTrue(body["tv"]["reachable"])
        self.assertIn("render", body)
        self.assertIn("player", body)


class PureTest(unittest.TestCase):
    def test_wrap_text(self) -> None:
        self.assertEqual(tv_ext.wrap_text("abcdef", 3), ["abc", "def"])
        self.assertEqual(tv_ext.wrap_text("a\n\nb", 5), ["a", "", "b"])
        self.assertEqual(tv_ext.wrap_text("   ", 5), [""])

    def test_render_png_real_pillow_if_available(self) -> None:
        try:
            import PIL  # noqa: F401
        except Exception:
            self.skipTest("Pillow 未安装")
        tmp = Path(tempfile.mkdtemp(prefix="tv-ext-png-")) / "out.png"
        font = tv_ext.find_font()
        tv_ext.render_png("你好，客厅", tmp, font)
        self.assertTrue(tmp.is_file())
        self.assertEqual(tmp.read_bytes()[:8], b"\x89PNG\r\n\x1a\n")


if __name__ == "__main__":
    unittest.main()
