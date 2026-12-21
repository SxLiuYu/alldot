#!/usr/bin/env python3
"""opensky_brain_bridge 的桥版本验收：默认 v2、DOT_BRIDGE_API=v1 回退、请求体契约。

跑法：python -I build/tools/opensky_brain_bridge.test.py
不打真实服务：用假 opener 捕获 urllib 请求，token 从临时文件读。
"""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in __import__("sys").path:
    __import__("sys").path.append(str(HERE))
import bridge_client
SPEC = importlib.util.spec_from_file_location("opensky_bridge_under_test", HERE / "opensky_brain_bridge.py")
assert SPEC is not None and SPEC.loader is not None
bridge = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bridge)


class _Resp:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self) -> bytes:
        return json.dumps({"ok": True, "text": "收到"}, ensure_ascii=False).encode("utf-8")


class _Opener:
    def __init__(self, calls):
        self.calls = calls

    def open(self, req, timeout=None):
        self.calls.append({
            "url": req.full_url,
            "headers": {k.lower(): v for k, v in req.header_items()},
            "body": json.loads(req.data.decode("utf-8")),
            "timeout": timeout,
        })
        return _Resp()


class BridgeApiTest(unittest.TestCase):
    def _run(self, version: str):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            token = Path(d) / "bridge-token"
            token.write_text("bridge-token\n", encoding="utf-8")
            saved = (bridge.BRIDGE_API, bridge.BRIDGE_BASE, bridge.TOKEN_FILE, bridge._OPENER)
            try:
                bridge.BRIDGE_API = version
                bridge.BRIDGE_BASE = "http://bridge.test:8799"
                bridge.TOKEN_FILE = token
                bridge._OPENER = _Opener(calls)
                reply, err = bridge._ask_brain("现在几点")
            finally:
                (bridge.BRIDGE_API, bridge.BRIDGE_BASE, bridge.TOKEN_FILE, bridge._OPENER) = saved
        self.assertEqual((reply, err), ("收到", ""))
        self.assertEqual(len(calls), 1)
        return calls[0]

    def test_switch_defaults_to_v2_and_only_explicit_v1_falls_back(self) -> None:
        self.assertEqual(bridge_client.resolve_api({}), "v2")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": ""}), "v2")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "v1"}), "v1")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "V1"}), "v1")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "typo"}), "v2")

    def test_default_v2_posts_to_8799_v2_path_with_contract_body(self) -> None:
        call = self._run(bridge_client.resolve_api({}))
        self.assertEqual(call["url"], "http://bridge.test:8799/bridge/v2/messages")
        self.assertEqual(call["headers"].get("x-dot-bridge-token"), "bridge-token")
        self.assertNotIn("authorization", call["headers"])
        self.assertEqual(set(call["body"]), {"channel", "session_id", "user_id", "message_id", "text"})
        self.assertEqual(call["body"]["channel"], "opensky")
        self.assertEqual(call["body"]["session_id"], "opensky-desktop")
        self.assertEqual(call["body"]["user_id"], "desktop")
        self.assertTrue(call["body"]["message_id"].startswith("osky-"))
        self.assertEqual(call["body"]["text"], "现在几点")

    def test_v1_fallback_posts_to_old_path_with_same_body(self) -> None:
        call = self._run("v1")
        self.assertEqual(call["url"], "http://bridge.test:8799/bridge/messages")
        self.assertEqual(call["headers"].get("x-dot-bridge-token"), "bridge-token")
        self.assertEqual(set(call["body"]), {"channel", "session_id", "user_id", "message_id", "text"})
        self.assertEqual(call["body"]["text"], "现在几点")


if __name__ == "__main__":
    unittest.main()
