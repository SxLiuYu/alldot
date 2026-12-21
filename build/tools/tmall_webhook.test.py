#!/usr/bin/env python3
"""tmall_webhook 自测：认证文件、健康检查、意图路由、鉴权、响应格式、桥端点/token/失败日志。

跑法：python -I build/tools/tmall_webhook.test.py
（不真打 PC2/大脑：全部用注入的假 transport / 假 opener；服务只绑本机临时端口。）
"""

from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import io
import json
import logging
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
if str(HERE) not in __import__("sys").path:
    __import__("sys").path.append(str(HERE))
import bridge_client
SPEC = importlib.util.spec_from_file_location("tmall_webhook_under_test", HERE / "tmall_webhook.py")
assert SPEC is not None and SPEC.loader is not None
webhook = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(webhook)


def make_cfg(**overrides) -> dict:
    cfg = {
        "configPath": "",
        "host": "127.0.0.1",
        "port": 0,
        "skillId": "skill-123",
        "authFile": "",
        "authContent": "auth-content-xyz",
        "sharedSecret": "",
        "tvBase": "http://pc2:18901",
        "tvTimeoutS": 2.0,
        "brainBase": "http://brain:18789",
        "brainPath": "/bridge/messages",
        "brainChannel": "tmall",
        "brainTimeoutS": 2.0,
        "bridgeApi": "v2",
        "allbotJson": "",
        "bridgeTokenFile": "",
        "bridgeToken": "test-bridge-token",
        "gatewayToken": "test-gateway-token",
        "stateFile": "",
    }
    cfg.update(overrides)
    return cfg


class FakeTransport:
    def __init__(self, tv_status=200, tv_text='{"ok": true}', brain_status=200, brain_text='{"text": "答案"}'):
        self.calls: list[tuple[str, str, bytes | None, dict]] = []
        self.tv_status = tv_status
        self.tv_text = tv_text
        self.brain_status = brain_status
        self.brain_text = brain_text

    def __call__(self, method, url, body, headers, timeout):
        self.calls.append((method, url, body, headers))
        if "18901" in url or "pc2" in url:
            return self.tv_status, self.tv_text
        return self.brain_status, self.brain_text


class RouteTest(unittest.TestCase):
    def test_parse_header_payload_shape(self) -> None:
        body = {
            "header": {"namespace": "DefaultIntentHandler", "name": "Default"},
            "payload": {
                "intentName": "问大脑",
                "slots": {"question": "今天几号"},
                "deviceId": "dev-1",
                "openId": "open-1",
                "unionId": "union-1",
            },
            "sessionId": "s-1",
        }
        parsed = webhook.parse_aligenie_request(body)
        self.assertEqual(parsed["intent"], "问大脑")
        self.assertEqual(parsed["slots"], {"question": "今天几号"})
        self.assertEqual(parsed["openId"], "open-1")
        self.assertEqual(parsed["unionId"], "union-1")
        self.assertEqual(parsed["deviceId"], "dev-1")
        self.assertEqual(parsed["sessionId"], "s-1")

    def test_parse_flat_shape_with_slot_entities(self) -> None:
        body = {
            "intentName": "看视频",
            "utterance": "给我看一下初一的数学视频",
            "requestData": {"userOpenId": "u-1", "deviceOpenId": "d-1"},
            "slotEntities": [
                {"intentParameterName": "grade", "originalValue": "初一", "standardValue": "初一"},
                {"intentParameterName": "subject", "originalValue": "数学"},
            ],
            "sessionId": "s-2",
        }
        parsed = webhook.parse_aligenie_request(body)
        self.assertEqual(parsed["intent"], "看视频")
        self.assertEqual(parsed["slots"], {"grade": "初一", "subject": "数学"})
        self.assertEqual(parsed["openId"], "u-1")
        self.assertEqual(parsed["deviceId"], "d-1")

    def test_tv_routes(self) -> None:
        cases = [
            ("下一集", "/api/next"),
            ("上一集", "/api/prev"),
            ("暂停", "/api/pause"),
            ("继续播放", "/api/resume"),
            ("静音", "/api/key?k=mute"),
            ("音量加大", "/api/vol?step=1"),
            ("音量减小", "/api/vol?step=-1"),
            ("换台", "/api/key?k=channelup"),
            ("打开电视", "/api/key?k=power"),
        ]
        for intent, path in cases:
            route = webhook.route_request({"intent": intent, "utterance": "", "slots": {}})
            self.assertEqual(route["kind"], "tv", intent)
            self.assertEqual(route["path"], path, intent)

    def test_brain_route_uses_question_slot(self) -> None:
        route = webhook.route_request({"intent": "问大脑", "slots": {"question": "明天天气"}, "utterance": "问大脑明天天气"})
        self.assertEqual(route["kind"], "brain")
        self.assertEqual(route["text"], "明天天气")

    def test_unknown_intent_returns_generic_reply(self) -> None:
        route = webhook.route_request({"intent": "点外卖", "utterance": "帮我点个外卖", "slots": {}})
        self.assertEqual(route["kind"], "unknown")
        self.assertIn("电视", route["reply"])

    def test_tv_down_returns_clear_failure(self) -> None:
        transport = FakeTransport(tv_status=502, tv_text="bad gateway")
        resp = webhook.handle_callback({"intentName": "暂停"}, make_cfg(), transport)
        self.assertEqual(resp["returnCode"], "0")
        self.assertEqual(resp["returnValue"]["executeCode"], "EXECUTE_ERROR")
        self.assertIn("PC2", resp["returnValue"]["reply"])
        self.assertEqual(transport.calls[0][1], "http://pc2:18901/api/pause")

    def test_tv_transport_exception_is_caught(self) -> None:
        def boom(*_a, **_k):
            raise OSError("connection refused")

        resp = webhook.handle_callback({"intentName": "暂停"}, make_cfg(), boom)
        self.assertIn("PC2", resp["returnValue"]["reply"])

    def test_brain_route_calls_bridge_with_channel(self) -> None:
        transport = FakeTransport(brain_text=json.dumps({"text": "今天是 12 月 20 日"}, ensure_ascii=False))
        resp = webhook.handle_callback(
            {"payload": {"intentName": "问大脑", "slots": {"question": "今天几号"}, "openId": "o-1"}, "sessionId": "s-9"},
            make_cfg(),
            transport,
        )
        self.assertEqual(resp["returnValue"]["reply"], "今天是 12 月 20 日")
        self.assertEqual(resp["returnValue"]["executeCode"], "SUCCESS")
        method, url, body, headers = transport.calls[0]
        self.assertEqual(method, "POST")
        self.assertEqual(url, "http://brain:18789/bridge/messages")
        payload = json.loads(body.decode("utf-8"))
        self.assertEqual(payload["channel"], "tmall")
        self.assertEqual(payload["text"], "今天几号")
        self.assertEqual(payload["session_id"], "s-9")
        self.assertTrue(payload["message_id"].startswith("tmall-"))
        self.assertIn("application/json", headers["Content-Type"])

    def test_brain_down_returns_clear_failure(self) -> None:
        transport = FakeTransport(brain_status=500, brain_text="")
        resp = webhook.handle_callback({"intentName": "问大脑", "utterance": "你好"}, make_cfg(), transport)
        self.assertEqual(resp["returnValue"]["executeCode"], "EXECUTE_ERROR")
        self.assertIn("大脑", resp["returnValue"]["reply"])

    def test_response_shape(self) -> None:
        resp = webhook.build_aligenie_reply("你好")
        self.assertEqual(set(resp.keys()), {"returnCode", "returnMessage", "returnValue"})
        self.assertEqual(resp["returnCode"], "0")
        value = resp["returnValue"]
        self.assertEqual(value["reply"], "你好")
        self.assertEqual(value["resultType"], "RESULT")
        self.assertEqual(value["executeCode"], "SUCCESS")
        self.assertIsInstance(value["properties"], dict)

    def test_bad_body_returns_error_reply(self) -> None:
        resp = webhook.handle_callback(["not", "a", "dict"], make_cfg(), FakeTransport())
        self.assertEqual(resp["returnValue"]["executeCode"], "EXECUTE_ERROR")


class AuthAndConfigTest(unittest.TestCase):
    def test_auth_path_md5(self) -> None:
        expected = "/aligenie/%s.txt" % hashlib.md5(b"skill-123").hexdigest()
        self.assertEqual(webhook.auth_path_for("skill-123"), expected)
        self.assertEqual(webhook.auth_path_for(""), "")

    def test_read_auth_file_prefers_content_then_file(self) -> None:
        cfg = make_cfg()
        self.assertEqual(webhook.read_auth_file(cfg), "auth-content-xyz\n")
        self.assertIsNone(webhook.read_auth_file(make_cfg(authContent="", authFile="")))
        self.assertIsNone(webhook.read_auth_file(make_cfg(authContent="", authFile="no-such-file-xyz")))

    def test_load_config_env_overrides_file(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "tmall.json"
            path.write_text(json.dumps({"skillId": "from-file", "tvBase": "http://file:1", "sharedSecret": "s"}), encoding="utf-8")
            cfg = webhook.load_config(env={"TMALL_CONFIG": str(path), "TMALL_SKILL_ID": "from-env"}, config_path=str(path))
            self.assertEqual(cfg["skillId"], "from-env")
            self.assertEqual(cfg["tvBase"], "http://file:1")
            self.assertEqual(cfg["port"], 18903)
            self.assertEqual(cfg["host"], "127.0.0.1")
            self.assertEqual(cfg["sharedSecret"], "s")

    def test_record_identity_writes_state_file(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as d:
            state = str(Path(d) / "state.json")
            webhook.record_identity(state, {"openId": "o-1", "unionId": "u-1", "deviceId": "d-1"})
            webhook.record_identity(state, {"openId": "o-1"})
            data = json.loads(Path(state).read_text(encoding="utf-8"))
            self.assertEqual(data["openIds"], ["o-1"])
            self.assertEqual(data["unionIds"], ["u-1"])
            self.assertEqual(data["devices"], ["d-1"])
            self.assertIn("updatedAt", data)


class HttpServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.transport = FakeTransport()
        cls.cfg = make_cfg()
        cls.server = webhook.create_server(cls.cfg, transport=cls.transport, host="127.0.0.1", port=0)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def url(self, path: str) -> str:
        return "http://127.0.0.1:%d%s" % (self.port, path)

    def get(self, path: str):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(self.url(path), timeout=5) as resp:
                return resp.status, resp.read().decode("utf-8"), resp.headers.get("Content-Type", "")
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode("utf-8"), exc.headers.get("Content-Type", "")

    def post(self, path: str, body, headers=None):
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(self.url(path), data=data, method="POST")
        req.add_header("Content-Type", "application/json")
        for k, v in (headers or {}).items():
            req.add_header(k, v)
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            with opener.open(req, timeout=5) as resp:
                return resp.status, json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raw = exc.read().decode("utf-8") or "{}"
            try:
                return exc.code, json.loads(raw)
            except ValueError:
                return exc.code, {"raw": raw}

    def test_health(self) -> None:
        status, text, _ctype = self.get("/health")
        self.assertEqual(status, 200)
        data = json.loads(text)
        self.assertTrue(data["ok"])
        self.assertEqual(data["service"], "tmall-webhook")
        self.assertTrue(data["skill_configured"])

    def test_auth_file_served_at_md5_path(self) -> None:
        status, text, ctype = self.get(webhook.auth_path_for("skill-123"))
        self.assertEqual(status, 200)
        self.assertEqual(text.strip(), "auth-content-xyz")
        self.assertIn("text/plain", ctype)

    def test_auth_file_wrong_path_404(self) -> None:
        status, _text, _ = self.get("/aligenie/deadbeef.txt")
        self.assertEqual(status, 404)

    def test_auth_file_missing_when_not_configured(self) -> None:
        cfg = make_cfg(skillId="", authContent="")
        server = webhook.create_server(cfg, transport=FakeTransport(), host="127.0.0.1", port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            url = "http://127.0.0.1:%d/aligenie/anything.txt" % server.server_address[1]
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                opener.open(url, timeout=5)
            self.assertEqual(ctx.exception.code, 404)
            with self.assertRaises(urllib.error.HTTPError) as ctx2:
                opener.open("http://127.0.0.1:%d/aligenie/%s" % (server.server_address[1], hashlib.md5(b"x").hexdigest() + ".txt"), timeout=5)
            self.assertEqual(ctx2.exception.code, 404)
        finally:
            server.shutdown()
            server.server_close()

    def test_post_unknown_path_404(self) -> None:
        status, _ = self.post("/other", {"intentName": "暂停"})
        self.assertEqual(status, 404)

    def test_post_callback_returns_aligenie_json(self) -> None:
        status, resp = self.post("/", {"intentName": "暂停"})
        self.assertEqual(status, 200)
        self.assertEqual(resp["returnCode"], "0")
        self.assertEqual(resp["returnValue"]["reply"], "好，暂停了。")

    def test_post_invalid_json_400(self) -> None:
        status, resp = self.post("/", b"not-json")
        self.assertEqual(status, 400)
        self.assertFalse(resp["ok"])

    def test_shared_secret_required_when_configured(self) -> None:
        cfg = make_cfg(sharedSecret="top-secret")
        server = webhook.create_server(cfg, transport=FakeTransport(), host="127.0.0.1", port=0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        try:
            body = json.dumps({"intentName": "暂停"}).encode("utf-8")
            req = urllib.request.Request("http://127.0.0.1:%d/" % port, data=body, method="POST")
            req.add_header("Content-Type", "application/json")
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                opener.open(req, timeout=5)
            self.assertEqual(ctx.exception.code, 403)

            req2 = urllib.request.Request("http://127.0.0.1:%d/" % port, data=body, method="POST")
            req2.add_header("Content-Type", "application/json")
            req2.add_header("x-tmall-token", "top-secret")
            with opener.open(req2, timeout=5) as resp:
                self.assertEqual(resp.status, 200)
                data = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(data["returnValue"]["reply"], "好，暂停了。")
        finally:
            server.shutdown()
            server.server_close()


class _FakeResponse:
    def __init__(self, body: bytes, status: int) -> None:
        self._body = body
        self.status = status
        self.code = status
        self.msg = "OK"

    def read(self) -> bytes:
        return self._body

    def info(self) -> dict:
        return {}

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False


class _RecordingHandler(urllib.request.BaseHandler):
    """假 opener 的 http handler：不碰网络，按需返回 200 / 404 / 连接被拒。"""

    handler_order = 100  # 抢在默认 HTTPHandler 之前，绝不落到真实网络

    def __init__(self, mode: str = "ok", body: str = '{"ok": true, "text": "v2 答案"}') -> None:
        self.mode = mode
        self.body = body
        self.requests = []

    def http_open(self, req):
        self.requests.append(req)
        if self.mode == "refused":
            raise urllib.error.URLError(ConnectionRefusedError("connection refused"))
        if self.mode == "404":
            raise urllib.error.HTTPError(req.full_url, 404, "Not Found", {}, io.BytesIO(b"not found"))
        return _FakeResponse(self.body.encode("utf-8"), 200)


class _LogCapture(logging.Handler):
    def __init__(self) -> None:
        super().__init__()
        self.messages: list[str] = []

    def emit(self, record: logging.LogRecord) -> None:
        self.messages.append(record.getMessage())


class BridgeEndpointTest(unittest.TestCase):
    @staticmethod
    def _headers(req) -> dict:
        return {k.lower(): v for k, v in req.header_items()}

    @staticmethod
    @contextlib.contextmanager
    def _captured_logs():
        cap = _LogCapture()
        webhook.log.addHandler(cap)
        webhook.log.setLevel(logging.WARNING)
        try:
            yield cap
        finally:
            webhook.log.removeHandler(cap)

    def _cfg_with_token_files(self, env_extra=None) -> dict:
        import tempfile

        d = tempfile.TemporaryDirectory()
        self.addCleanup(d.cleanup)
        root = Path(d.name)
        allbot = root / "allbot.json"
        allbot.write_text(json.dumps({"gateway": {"auth": {"token": "gw-token-xyz"}}}), encoding="utf-8")
        bridge = root / "bridge-token"
        bridge.write_text("bridge-token-xyz\n", encoding="utf-8")
        env = {
            "TMALL_CONFIG": str(root / "no-such-config.json"),
            "DOT_ALLBOT_JSON": str(allbot),
            "DOT_BRIDGE_TOKEN_FILE": str(bridge),
        }
        env.update(env_extra or {})
        return webhook.load_config(env=env)

    @staticmethod
    def _fake_transport(handler):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), handler)

        def transport(method, url, body, headers, timeout):
            return webhook.default_transport(method, url, body, headers, timeout, opener=opener)

        return transport

    def test_default_endpoint_is_v2_direct(self) -> None:
        cfg = webhook.load_config(env={"TMALL_CONFIG": "C:/no-such-tmall-config.json"})
        self.assertEqual(cfg["brainBase"], "http://127.0.0.1:18789")
        self.assertEqual(cfg["brainPath"], "/dot/bridge/v2/messages")
        self.assertEqual(cfg["bridgeApi"], "v2")

    def test_env_override_beats_defaults(self) -> None:
        cfg = webhook.load_config(env={
            "TMALL_CONFIG": "C:/no-such-tmall-config.json",
            "TMALL_BRAIN_BASE": "http://brain-custom:17777/",
            "TMALL_BRAIN_PATH": "/custom/messages",
        })
        self.assertEqual(cfg["brainBase"], "http://brain-custom:17777")
        self.assertEqual(cfg["brainPath"], "/custom/messages")

    def test_v1_fallback_endpoint_and_override(self) -> None:
        cfg = webhook.load_config(env={
            "TMALL_CONFIG": "C:/no-such-tmall-config.json",
            "DOT_BRIDGE_API": "v1",
        })
        self.assertEqual(cfg["brainBase"], "http://127.0.0.1:8799")
        self.assertEqual(cfg["brainPath"], "/bridge/messages")
        self.assertEqual(cfg["bridgeApi"], "v1")
        cfg2 = webhook.load_config(env={
            "TMALL_CONFIG": "C:/no-such-tmall-config.json",
            "DOT_BRIDGE_API": "v1",
            "TMALL_BRAIN_BASE": "http://x:1",
            "TMALL_BRAIN_PATH": "/x",
        })
        self.assertEqual(cfg2["brainBase"], "http://x:1")
        self.assertEqual(cfg2["brainPath"], "/x")

    def test_gateway_base_override(self) -> None:
        cfg = webhook.load_config(env={
            "TMALL_CONFIG": "C:/no-such-tmall-config.json",
            "DOT_GATEWAY_BASE": "http://gw:9999/",
        })
        self.assertEqual(cfg["brainBase"], "http://gw:9999")
        self.assertEqual(cfg["brainPath"], "/dot/bridge/v2/messages")

    def test_default_v2_sends_both_tokens(self) -> None:
        cfg = self._cfg_with_token_files()
        handler = _RecordingHandler(body='{"ok": true, "text": "v2 答案"}')
        ok, text = webhook.call_brain(cfg, "今天几号", self._fake_transport(handler))
        self.assertTrue(ok)
        self.assertEqual(text, "v2 答案")
        self.assertEqual(len(handler.requests), 1)
        req = handler.requests[0]
        self.assertEqual(req.full_url, "http://127.0.0.1:18789/dot/bridge/v2/messages")
        headers = self._headers(req)
        self.assertEqual(headers["authorization"], "Bearer gw-token-xyz")
        self.assertEqual(headers["x-dot-bridge-token"], "bridge-token-xyz")

    def test_v1_sends_only_bridge_token(self) -> None:
        cfg = self._cfg_with_token_files({"DOT_BRIDGE_API": "v1"})
        handler = _RecordingHandler(body='{"ok": true, "text": "v1 答案"}')
        ok, text = webhook.call_brain(cfg, "今天几号", self._fake_transport(handler))
        self.assertTrue(ok)
        self.assertEqual(text, "v1 答案")
        req = handler.requests[0]
        self.assertEqual(req.full_url, "http://127.0.0.1:8799/bridge/messages")
        headers = self._headers(req)
        self.assertEqual(headers["x-dot-bridge-token"], "bridge-token-xyz")
        self.assertNotIn("authorization", headers)

    def test_bridge_token_missing_log(self) -> None:
        cfg = self._cfg_with_token_files()
        cfg["bridgeTokenFile"] = str(Path(cfg["bridgeTokenFile"]).parent / "missing-bridge-token")
        with self._captured_logs() as cap:
            ok, _ = webhook.call_brain(cfg, "今天几号", lambda *_a: self.fail("token 缺失时不应发请求"))
        self.assertFalse(ok)
        self.assertTrue(any("token 读不到" in m and "桥 token" in m for m in cap.messages), cap.messages)

    def test_gateway_token_missing_log(self) -> None:
        cfg = self._cfg_with_token_files()
        cfg["allbotJson"] = str(Path(cfg["allbotJson"]).parent / "missing-allbot.json")
        with self._captured_logs() as cap:
            ok, _ = webhook.call_brain(cfg, "今天几号", lambda *_a: self.fail("token 缺失时不应发请求"))
        self.assertFalse(ok)
        self.assertTrue(any("token 读不到" in m and "网关" in m for m in cap.messages), cap.messages)

    def test_connection_refused_log(self) -> None:
        cfg = self._cfg_with_token_files()
        with self._captured_logs() as cap:
            ok, _ = webhook.call_brain(cfg, "今天几号", self._fake_transport(_RecordingHandler(mode="refused")))
        self.assertFalse(ok)
        self.assertTrue(any("网关没起（连接被拒）" in m for m in cap.messages), cap.messages)

    def test_path_404_log(self) -> None:
        cfg = self._cfg_with_token_files()
        with self._captured_logs() as cap:
            ok, _ = webhook.call_brain(cfg, "今天几号", self._fake_transport(_RecordingHandler(mode="404")))
        self.assertFalse(ok)
        self.assertTrue(any("路径 404" in m for m in cap.messages), cap.messages)


if __name__ == "__main__":
    unittest.main()
