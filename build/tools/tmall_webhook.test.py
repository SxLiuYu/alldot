#!/usr/bin/env python3
"""tmall_webhook 自测：认证文件、健康检查、意图路由、鉴权、响应格式。

跑法：python -I -m unittest build/tools/tmall_webhook.test.py
（不真打 PC2/大脑：全部用注入的假 transport；服务只绑本机临时端口。）
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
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


if __name__ == "__main__":
    unittest.main()
