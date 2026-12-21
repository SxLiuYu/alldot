#!/usr/bin/env python3
"""bridge_client 共享模块验收：版本选择、基地址、v1/v2 路径推导、token 与请求头。

跑法：python -I build/tools/bridge_client.test.py
不读真实 ~/.allbot 配置：token 用临时文件注入。
"""

from __future__ import annotations

import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("bridge_client_under_test", HERE / "bridge_client.py")
assert SPEC is not None and SPEC.loader is not None
bc = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(bc)


class ResolveApiTest(unittest.TestCase):
    def test_default_v2_and_only_explicit_v1_falls_back(self) -> None:
        self.assertEqual(bc.resolve_api({}), "v2")
        self.assertEqual(bc.resolve_api({"DOT_BRIDGE_API": ""}), "v2")
        self.assertEqual(bc.resolve_api({"DOT_BRIDGE_API": "v1"}), "v1")
        self.assertEqual(bc.resolve_api({"DOT_BRIDGE_API": " V1 "}), "v1")
        self.assertEqual(bc.resolve_api({"DOT_BRIDGE_API": "typo"}), "v2")

    def test_bases_keep_defaults_and_env_override(self) -> None:
        self.assertEqual(bc.gateway_base({}), "http://127.0.0.1:18789")
        self.assertEqual(bc.bridge_base({}), "http://127.0.0.1:8799")
        self.assertEqual(
            bc.gateway_base({"DOT_GATEWAY_BASE": " http://gw.test/ "}),
            "http://gw.test",
        )
        self.assertEqual(
            bc.bridge_base({"DOT_BRIDGE_BASE": "http://bridge.test:8799/"}),
            "http://bridge.test:8799",
        )


class VersionedPathTest(unittest.TestCase):
    # (v2 入参, 预期 v2, 预期 v1)：/dot/bridge/v2 与 /bridge/v2 两种形态都钉住。
    TABLE = [
        ("/dot/bridge/v2/messages", "/dot/bridge/v2/messages", "/dot/bridge/v1/messages"),
        ("/dot/bridge/v2/tasks", "/dot/bridge/v2/tasks", "/dot/bridge/v1/tasks"),
        ("/bridge/v2/messages", "/bridge/v2/messages", "/bridge/messages"),
        ("/bridge/v2/health", "/bridge/v2/health", "/bridge/health"),
        ("/bridge/v2/messages?a=1", "/bridge/v2/messages?a=1", "/bridge/messages?a=1"),
        ("/api/status", "/api/status", "/api/status"),
    ]

    def test_table_driven_v1_rewrite(self) -> None:
        for path_v2, want_v2, want_v1 in self.TABLE:
            with self.subTest(path=path_v2):
                self.assertEqual(bc.versioned_path(path_v2, "v2"), want_v2)
                self.assertEqual(bc.versioned_path(path_v2, "v1"), want_v1)
                self.assertEqual(bc.versioned_path(path_v2, bc.resolve_api({})), want_v2)
                env = {"DOT_BRIDGE_API": "v1"}
                self.assertEqual(bc.versioned_path(path_v2, bc.resolve_api(env)), want_v1)


class TokenHeadersTest(unittest.TestCase):
    def test_read_tokens_and_headers(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            token_file = root / "bridge-token"
            token_file.write_text("bridge-token-xyz\n", encoding="utf-8")
            allbot = root / "allbot.json"
            allbot.write_text(
                json.dumps({"gateway": {"auth": {"token": "gw-token-xyz"}}}),
                encoding="utf-8",
            )
            self.assertEqual(bc.read_bridge_token(token_file), "bridge-token-xyz")
            self.assertEqual(bc.read_gateway_token(allbot), "gw-token-xyz")
            self.assertEqual(bc.read_bridge_token(root / "missing"), "")
            self.assertEqual(bc.read_gateway_token(root / "missing.json"), "")

            self.assertEqual(
                bc.headers_for("v1", bridge_token="bridge-token-xyz"),
                {"x-dot-bridge-token": "bridge-token-xyz"},
            )
            self.assertEqual(
                bc.headers_for("v2", bridge_token="bridge-token-xyz", gateway_token="gw-token-xyz"),
                {"x-dot-bridge-token": "bridge-token-xyz", "authorization": "Bearer gw-token-xyz"},
            )
            self.assertEqual(
                bc.headers_for("v2", bridge_token="bridge-token-xyz"),
                {"x-dot-bridge-token": "bridge-token-xyz"},
            )


if __name__ == "__main__":
    unittest.main()
