#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""charlie 展示屏服务（PC2 本机 8788）。

- GET  /           静态大屏页面（index.html，ES5 兼容老安卓浏览器）
- GET  /api/status 服务状态 / ESP32 状态 / 最近任务（token 只在服务端用）
- POST /api/send   {"text": "..."} -> 转给大脑统一消息入口，返回回复文本

token 只从本机文件读，绝不发给前端。

桥版本：默认 v2（relay 转发 /bridge/v2/*），DOT_BRIDGE_API=v1 回退 /bridge/*。
"""

import json
import os
import socket
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import sys
_TOOLS_DIR = str(Path(__file__).resolve().parent.parent)
if _TOOLS_DIR not in sys.path:
    sys.path.append(_TOOLS_DIR)
import bridge_client

BASE_DIR = Path(__file__).resolve().parent
HOST = os.environ.get("SCREEN_HOST", "0.0.0.0")
PORT = int(os.environ.get("SCREEN_PORT", "8788"))
RELAY_BASE = os.environ.get("SCREEN_RELAY_BASE", "https://relay.sxliuyu.bond/dot").rstrip("/")
# 远端 PC2 尚未迁移改名目录：默认沿用旧路径，迁移后用环境变量覆盖。
TOKEN_FILE = Path(os.environ.get("SCREEN_TOKEN_FILE", r"C:\Users\alldot\.allbot\dot\bridge-token"))
STATE_FILE = Path(os.environ.get("SCREEN_STATE_FILE", r"C:\ProgramData\alldot\xiaozhi-lan-proxy\state.json"))
INDEX_FILE = BASE_DIR / "index.html"


BRIDGE_API = bridge_client.resolve_api()


def bridge_path(path):
    """入参是 v2 路径；DOT_BRIDGE_API=v1 时按共享模块改写，非桥路径不动。"""
    return bridge_client.versioned_path(path, BRIDGE_API)

LOCAL_SERVICES = [
    ("ASR 8178", 8178),
    ("OpenSky 桥 18802", 18802),
    ("小智代理 18811", 18811),
]

OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

_status_lock = threading.Lock()
_status_cache = {"at": 0.0, "data": None}


def log(*parts):
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), "[charlie-screen]", *parts, flush=True)


def tcp_open(port, timeout=1.5):
    try:
        s = socket.create_connection(("127.0.0.1", port), timeout=timeout)
        s.close()
        return True
    except OSError:
        return False


def read_esp32_state():
    out = {"connected": False, "active_clients": 0, "last_client_ip": "", "heartbeat_ok_at": "", "heartbeat_last_error": None, "updated_at": ""}
    try:
        raw = json.loads(STATE_FILE.read_text(encoding="utf-8-sig"))
        if isinstance(raw, dict):
            for k in out:
                if k in raw:
                    out[k] = raw[k]
    except Exception:
        pass
    return out


def relay_request(path, method="GET", body=None, timeout=15):
    token = bridge_client.read_bridge_token(TOKEN_FILE)
    headers = {"x-dot-bridge-token": token}
    data = None
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(RELAY_BASE + path, data=data, headers=headers, method=method)
    with OPENER.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def collect_status():
    now = time.time()
    with _status_lock:
        cached = _status_cache["data"]
        if cached is not None and now - _status_cache["at"] < 4.0:
            return cached

    services = [{"name": name, "ok": tcp_open(port)} for name, port in LOCAL_SERVICES]

    relay = {"ok": False, "open_tasks": None, "open_approvals": None, "error": ""}
    tasks = []
    try:
        h = relay_request(bridge_path("/bridge/v2/health"), timeout=8)
        relay["ok"] = bool(h.get("ok"))
        relay["open_tasks"] = h.get("open_tasks")
        relay["open_approvals"] = h.get("open_approvals")
    except Exception as e:
        relay["error"] = str(e)[:120]

    if relay["ok"]:
        try:
            st = relay_request(bridge_path("/bridge/v2/status"), timeout=10)
            for t in (st.get("tasks") or [])[:5]:
                if not isinstance(t, dict):
                    continue
                tasks.append({
                    "id": str(t.get("id") or ""),
                    "intent": str(t.get("intent") or "")[:80],
                    "state": str(t.get("state") or ""),
                    "stateLabel": str(t.get("stateLabel") or t.get("state") or ""),
                    "updatedAt": str(t.get("updatedAt") or ""),
                })
        except Exception as e:
            relay["error"] = ("tasks: " + str(e))[:120]

    data = {
        "ok": True,
        "now": time.strftime("%Y-%m-%dT%H:%M:%S"),
        "services": services,
        "relay": relay,
        "esp32": read_esp32_state(),
        "tasks": tasks,
    }
    with _status_lock:
        _status_cache["at"] = now
        _status_cache["data"] = data
    return data


def send_message(text):
    body = {
        "channel": "screen",
        "session_id": "tablet-screen",
        "user_id": "tablet",
        "message_id": "scr-" + uuid.uuid4().hex,
        "text": text,
    }
    try:
        data = relay_request(bridge_path("/bridge/v2/messages"), method="POST", body=body, timeout=120)
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "replace")[:200]
        except Exception:
            detail = ""
        return {"ok": False, "text": "", "error": "大脑接口 HTTP %s %s" % (e.code, detail)}
    except Exception as e:
        return {"ok": False, "text": "", "error": "连不上大脑：%s" % str(e)[:160]}
    reply = str(data.get("text") or "").strip()
    if not data.get("ok"):
        return {"ok": False, "text": "", "error": str(data.get("message") or data.get("error") or "大脑没有回复")[:200]}
    if not reply:
        return {"ok": False, "text": "", "error": "大脑回复为空"}
    return {"ok": True, "text": reply, "error": ""}


class Handler(BaseHTTPRequestHandler):
    server_version = "charlie-screen/1.0"

    def log_message(self, fmt, *args):
        log(self.address_string(), fmt % args)

    def _send(self, code, payload, content_type="application/json; charset=utf-8"):
        if isinstance(payload, str):
            payload = payload.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(payload)
        except Exception:
            pass

    def _json(self, code, obj):
        self._send(code, json.dumps(obj, ensure_ascii=False))

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/" or path == "/index.html":
            try:
                html = INDEX_FILE.read_bytes()
            except OSError:
                self._send(500, "index.html missing", "text/plain; charset=utf-8")
                return
            self._send(200, html, "text/html; charset=utf-8")
            return
        if path == "/api/status":
            try:
                self._json(200, collect_status())
            except Exception as e:
                self._json(200, {"ok": False, "error": str(e)[:160]})
            return
        if path == "/favicon.ico":
            self.send_response(204)
            self.end_headers()
            return
        self._json(404, {"ok": False, "error": "not_found"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path != "/api/send":
            self._json(404, {"ok": False, "error": "not_found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > 8192:
            self._json(400, {"ok": False, "text": "", "error": "请求体为空或过大"})
            return
        try:
            body = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._json(400, {"ok": False, "text": "", "error": "JSON 格式不对"})
            return
        text = str((body or {}).get("text") or "").strip()
        if not text:
            self._json(400, {"ok": False, "text": "", "error": "text 不能为空"})
            return
        result = send_message(text[:4000])
        self._json(200, result)


def main():
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log("listening on http://%s:%d -> %s" % (HOST, PORT, RELAY_BASE))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
