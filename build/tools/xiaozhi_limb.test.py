#!/usr/bin/env python3
"""xiaozhi_limb 最小自测：TTS 配置优先级 + WS 握手设备头提取 + hello 覆盖。

跑法：python -I -m unittest build/tools/xiaozhi_limb.test.py
（不连外部 ws、不发大脑请求、不碰状态文件；用 importlib 按路径加载，避免 build/tools/email.py 遮蔽 stdlib email。）
"""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("xiaozhi_limb_under_test", HERE / "xiaozhi_limb.py")
assert SPEC is not None and SPEC.loader is not None
limb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(limb)


class TtsConfigTest(unittest.TestCase):
    def _write(self, root: Path, content: object) -> Path:
        p = root / "config.json"
        if isinstance(content, str):
            p.write_text(content, encoding="utf-8")
        else:
            p.write_text(json.dumps(content, ensure_ascii=False), encoding="utf-8")
        return p

    def test_config_used_when_env_unset(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({}, cfg), ("zh-CN-XiaoyiNeural", "+10%"))

    def test_env_overrides_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            env = {"XIAOZHI_TTS_VOICE": "zh-CN-YunxiNeural", "XIAOZHI_TTS_RATE": "-5%"}
            self.assertEqual(limb.resolve_tts_voice_rate(env, cfg), ("zh-CN-YunxiNeural", "-5%"))

    def test_env_empty_rate_means_edge_default(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({"XIAOZHI_TTS_RATE": ""}, cfg),
                             ("zh-CN-XiaoyiNeural", ""))

    def test_alldot_voice_env_still_wins_over_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({"ALLDOT_TTS_VOICE": "zh-CN-YunxiNeural"}, cfg),
                             ("zh-CN-YunxiNeural", "+10%"))

    def test_config_rate_empty_means_edge_default(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": ""}})
            self.assertEqual(limb.resolve_tts_voice_rate({}, cfg), ("zh-CN-XiaoyiNeural", ""))

    def test_missing_config_falls_back_to_defaults(self) -> None:
        cfg = Path(tempfile.gettempdir()) / "xiaozhi-limb-no-such-config.json"
        self.assertEqual(limb.resolve_tts_voice_rate({}, cfg),
                         (limb.DEFAULT_TTS_VOICE, limb.DEFAULT_TTS_RATE))
        self.assertEqual(limb.DEFAULT_TTS_VOICE, "zh-CN-XiaoxiaoNeural")
        self.assertEqual(limb.DEFAULT_TTS_RATE, "+35%")

    def test_invalid_config_falls_back(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for bad in ("{not json", [], {"voice": "nope"}, {"voice": {"voice": "", "rate": ""}},
                        {"voice": {"voice": "bad voice!!", "rate": "fast"}},
                        {"voice": {"voice": 123, "rate": 10}}):
                cfg = self._write(root, bad)
                # 空串 rate 是合法「edge 默认」；voice 空串/非法回退晓晓
                expected_rate = "" if isinstance(bad, dict) and isinstance(bad.get("voice"), dict) \
                    and bad["voice"].get("rate") == "" else limb.DEFAULT_TTS_RATE
                self.assertEqual(limb.resolve_tts_voice_rate({}, cfg),
                                 (limb.DEFAULT_TTS_VOICE, expected_rate), msg=str(bad))

    def test_dot_config_file_env_override(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            env = {"DOT_CONFIG_FILE": str(cfg)}
            self.assertEqual(limb.resolve_dot_config_file(env), cfg)
            self.assertEqual(limb.resolve_tts_voice_rate(env), ("zh-CN-XiaoyiNeural", "+10%"))
        self.assertEqual(limb.resolve_dot_config_file({}).parts[-3:], (".allbot", "dot", "config.json"))


class DeviceIdentityTest(unittest.TestCase):
    def test_new_style_request_headers(self) -> None:
        from websockets.datastructures import Headers
        from websockets.http11 import Request
        req = Request("/ws/xiaozhi?token=t", Headers([("Device-Id", "AA:BB:CC:DD:EE:FF")]))
        ws = SimpleNamespace(request=req)
        self.assertEqual(limb.extract_ws_device_key(ws), "AABBCCDDEEFF")
        self.assertEqual(limb._ws_path(ws), "/ws/xiaozhi?token=t")

    def test_client_id_header_fallback(self) -> None:
        from websockets.datastructures import Headers
        ws = SimpleNamespace(request=SimpleNamespace(path="/ws", headers=Headers([("Client-Id", "cli-123")])))
        self.assertEqual(limb.extract_ws_device_key(ws), "cli-123")

    def test_old_style_request_headers_and_path(self) -> None:
        ws = SimpleNamespace(request_headers={"device-id": "AA:BB:CC"}, path="/ws/xiaozhi?token=t")
        self.assertEqual(limb.extract_ws_device_key(ws), "AABBCC")
        self.assertEqual(limb._ws_path(ws), "/ws/xiaozhi?token=t")

    def test_list_headers_and_missing_safe(self) -> None:
        ws = SimpleNamespace(request_headers=[("Device-Id", "dev-9")])
        self.assertEqual(limb.extract_ws_device_key(ws), "dev-9")
        self.assertEqual(limb.extract_ws_device_key(SimpleNamespace()), "")
        self.assertEqual(limb.extract_ws_device_key(SimpleNamespace(request=None, request_headers=None)), "")
        self.assertEqual(limb._ws_path(SimpleNamespace()), "")

    def test_sanitize_truncate_and_unknown(self) -> None:
        self.assertEqual(limb.sanitize_device_key("unknown"), "")
        self.assertEqual(limb.sanitize_device_key("UNKNOWN"), "")
        self.assertEqual(limb.sanitize_device_key("a" * 40), "a" * 32)
        self.assertEqual(limb.sanitize_device_key("  "), "")

    def test_hello_overrides_only_with_valid_device(self) -> None:
        self.assertEqual(limb.hello_device_key({"client_id": "cli-1"}), "cli-1")
        self.assertEqual(limb.hello_device_key({"device": {"mac": "AA:BB:CC"}}), "AABBCC")
        self.assertEqual(limb.hello_device_key({"device_id": "unknown"}), "")
        self.assertEqual(limb.hello_device_key({"hello": 1}), "")
        self.assertEqual(limb.hello_device_key({"device": {}}), "")


class HandlerIntegrationTest(unittest.IsolatedAsyncioTestCase):
    async def _run_handler(self, hello: dict) -> tuple[dict, list[dict]]:
        from websockets.datastructures import Headers
        from types import SimpleNamespace as NS
        with tempfile.TemporaryDirectory() as d:
            old_state, old_token = limb.STATE_FILE, limb.XZ_TOKEN_FILE
            limb.STATE_FILE = Path(d) / "state.json"
            limb.XZ_TOKEN_FILE = Path(d) / "no-token"
            sent: list[dict] = []
            try:
                class FakeWs:
                    request = NS(path="/ws/xiaozhi", headers=Headers([("Device-Id", "AA:BB:CC")]))
                    close_code = None
                    close_reason = ""

                    def __init__(self) -> None:
                        self.msgs = [json.dumps(hello)]

                    def __aiter__(self):
                        return self

                    async def __anext__(self):
                        if not self.msgs:
                            raise StopAsyncIteration
                        return self.msgs.pop(0)

                    async def send(self, data):
                        sent.append(json.loads(data))

                    async def close(self, **kwargs):
                        pass

                await limb.handler(FakeWs())
                state = json.loads(limb.STATE_FILE.read_text(encoding="utf-8"))
                return state, sent
            finally:
                limb.STATE_FILE, limb.XZ_TOKEN_FILE = old_state, old_token

    async def test_header_device_reaches_state_before_and_without_hello_device(self) -> None:
        state, sent = await self._run_handler({"type": "hello"})
        self.assertEqual(state["device_key"], "AABBCC")
        self.assertTrue(any(m.get("type") == "hello" for m in sent))

    async def test_valid_hello_device_overrides_header(self) -> None:
        state, _ = await self._run_handler({"type": "hello", "client_id": "cli-9"})
        self.assertEqual(state["device_key"], "cli-9")

    async def test_invalid_hello_device_keeps_header(self) -> None:
        state, _ = await self._run_handler({"type": "hello", "device_id": "unknown"})
        self.assertEqual(state["device_key"], "AABBCC")


if __name__ == "__main__":
    unittest.main()