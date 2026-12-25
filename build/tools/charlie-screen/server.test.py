#!/usr/bin/env python3
"""charlie-screen 的桥版本验收：默认 v2、DOT_BRIDGE_API=v1 回退、请求体契约。

跑法：python -I build/tools/charlie-screen/server.test.py
不打真实服务：假 opener 捕获 relay 请求，本地端口/ESP32 状态也替换掉。
"""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE.parent) not in __import__("sys").path:
    __import__("sys").path.append(str(HERE.parent))
import bridge_client
SPEC = importlib.util.spec_from_file_location("charlie_screen_under_test", HERE / "server.py")
assert SPEC is not None and SPEC.loader is not None
screen = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(screen)


class _Resp:
    def __init__(self, payload):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self) -> bytes:
        return json.dumps(self.payload, ensure_ascii=False).encode("utf-8")


class _Opener:
    def __init__(self, calls):
        self.calls = calls

    def open(self, req, timeout=None):
        self.calls.append({
            "url": req.full_url,
            "headers": {k.lower(): v for k, v in req.header_items()},
            "body": json.loads(req.data.decode("utf-8")) if req.data else None,
            "method": req.get_method(),
        })
        if req.full_url.endswith("/health"):
            return _Resp({"ok": True, "open_tasks": 2, "open_approvals": 1})
        if req.full_url.endswith("/status"):
            return _Resp({"tasks": [{"id": "t1", "intent": "测试", "state": "running"}]})
        return _Resp({"ok": True, "text": "收到"})


class BridgeApiTest(unittest.TestCase):
    def _run(self, version: str):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            token = Path(d) / "bridge-token"
            token.write_text("bridge-token\n", encoding="utf-8")
            saved = (screen.BRIDGE_API, screen.RELAY_BASE, screen.TOKEN_FILE,
                     screen.OPENER, screen.tcp_open, screen.read_esp32_state,
                     screen._status_cache["at"], screen._status_cache["data"])
            try:
                screen.BRIDGE_API = version
                screen.RELAY_BASE = "https://relay.test/dot"
                screen.TOKEN_FILE = token
                screen.OPENER = _Opener(calls)
                screen.tcp_open = lambda port, timeout=1.5: False
                screen.read_esp32_state = lambda: {}
                screen._status_cache["at"] = 0.0
                screen._status_cache["data"] = None
                status = screen.collect_status()
                result = screen.send_message("现在几点")
            finally:
                (screen.BRIDGE_API, screen.RELAY_BASE, screen.TOKEN_FILE,
                 screen.OPENER, screen.tcp_open, screen.read_esp32_state,
                 screen._status_cache["at"], screen._status_cache["data"]) = saved
        self.assertEqual(status["relay"]["ok"], True)
        self.assertEqual(status["relay"]["open_tasks"], 2)
        self.assertEqual([t["id"] for t in status["tasks"]], ["t1"])
        self.assertEqual(result, {"ok": True, "text": "收到", "error": ""})
        self.assertEqual(len(calls), 3)
        return calls

    def test_switch_defaults_to_v2_and_only_explicit_v1_falls_back(self) -> None:
        self.assertEqual(bridge_client.resolve_api({}), "v2")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": ""}), "v2")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "v1"}), "v1")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "V1"}), "v1")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "typo"}), "v2")

    def test_default_v2_uses_v2_paths_with_contract_body(self) -> None:
        calls = self._run(bridge_client.resolve_api({}))
        self.assertEqual([c["url"] for c in calls], [
            "https://relay.test/dot/bridge/v2/health",
            "https://relay.test/dot/bridge/v2/status",
            "https://relay.test/dot/bridge/v2/messages",
        ])
        self.assertEqual([c["method"] for c in calls], ["GET", "GET", "POST"])
        for c in calls:
            self.assertEqual(c["headers"].get("x-dot-bridge-token"), "bridge-token")
        body = calls[2]["body"]
        self.assertEqual(set(body), {"channel", "session_id", "user_id", "message_id", "text"})
        self.assertEqual(body["channel"], "screen")
        self.assertEqual(body["session_id"], "tablet-screen")
        self.assertEqual(body["user_id"], "tablet")
        self.assertTrue(body["message_id"].startswith("scr-"))
        self.assertEqual(body["text"], "现在几点")

    def test_v1_fallback_uses_old_paths_with_same_body(self) -> None:
        calls = self._run("v1")
        self.assertEqual([c["url"] for c in calls], [
            "https://relay.test/dot/bridge/health",
            "https://relay.test/dot/bridge/status",
            "https://relay.test/dot/bridge/messages",
        ])
        body = calls[2]["body"]
        self.assertEqual(set(body), {"channel", "session_id", "user_id", "message_id", "text"})
        self.assertEqual(body["text"], "现在几点")


if __name__ == "__main__":
    unittest.main()
