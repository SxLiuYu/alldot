#!/usr/bin/env python3
"""OpenSky（桌面语音前端）→ charlie 大脑 的本地 OpenAI 兼容桥。

OpenSky 的 CustomGateway 会 POST {baseUrl}/chat/completions（带截图与 tools），
本进程只取最后一条 user 文本转给 charlie 统一入口 POST /bridge/messages
（channel=opensky，endpoint_id 默认按机器名 opensky-<hostname>，conversation_id 默认 voice-main），
把大脑返回的 text 包成 OpenAI chat.completion 回给 OpenSky。所有业务判断仍在大脑。

启动：python -I -u -X utf8 build/tools/opensky_brain_bridge.py
环境变量：
  OPENSKY_BRIDGE_HOST/PORT  监听（默认 127.0.0.1:18802）
  OPENSKY_ENDPOINT_ID       端点标识（默认 opensky-<本机名>；OPENSKY_SESSION_ID 作为兼容别名）
  OPENSKY_CONVERSATION_ID   对话线程（默认 voice-main）
  OPENSKY_VOICE_DELIVERY    任务结果投递：inbox 或 feishu（默认 feishu）
  DOT_BRIDGE_BASE           dot-bridge 地址（默认 http://127.0.0.1:8799）
  DOT_BRIDGE_TOKEN_FILE     桥 token 文件（默认 ~/.allbot/dot/bridge-token）
  DOT_BRIDGE_API            桥版本：v2（默认，经 8799 转发 /bridge/v2/messages）/
                            v1（回退 /bridge/messages）；空值或写错按 v2
"""

from __future__ import annotations

import json
import os
import socket
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import sys
_TOOLS_DIR = str(Path(__file__).resolve().parent)
if _TOOLS_DIR not in sys.path:
    sys.path.append(_TOOLS_DIR)
import bridge_client

HOME = Path.home()
HOST = os.environ.get("OPENSKY_BRIDGE_HOST", "127.0.0.1")
PORT = int(os.environ.get("OPENSKY_BRIDGE_PORT", "18802"))
BRIDGE_BASE = os.environ.get("DOT_BRIDGE_BASE", "http://127.0.0.1:8799").rstrip("/")
TOKEN_FILE = Path(os.environ.get("DOT_BRIDGE_TOKEN_FILE", HOME / ".allbot/dot/bridge-token"))


BRIDGE_API = bridge_client.resolve_api()


def bridge_messages_path() -> str:
    """默认 v2（经 8799 转发）；v1 回退路径由共享模块推导。"""
    return bridge_client.versioned_path("/bridge/v2/messages", BRIDGE_API)


def default_endpoint_id(env: dict[str, str] | None = None) -> str:
    """本机 / PC2 各用一个端点标识，避免两台机器的对话历史串在一起；环境变量可显式覆盖。"""
    source = os.environ if env is None else env
    explicit = str(source.get("OPENSKY_ENDPOINT_ID") or source.get("OPENSKY_SESSION_ID") or "").strip()
    if explicit:
        return explicit
    host = "".join(ch for ch in socket.gethostname().lower() if ch.isalnum() or ch == "-").strip("-")
    return f"opensky-{host}" if host else "opensky-desktop"


def resolve_conversation_id(env: dict[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    explicit = str(source.get("OPENSKY_CONVERSATION_ID") or "").strip()
    return explicit or "voice-main"


def resolve_voice_delivery(env: dict[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    value = str(source.get("OPENSKY_VOICE_DELIVERY") or "").strip().lower()
    return value if value in ("inbox", "feishu") else "feishu"


ENDPOINT_ID = default_endpoint_id()
# 旧变量名保留给外部脚本/旧测试；大脑侧隔离只认 endpoint_id（session_id 仅作兼容字段）。
SESSION_ID = ENDPOINT_ID
CONVERSATION_ID = resolve_conversation_id()
VOICE_DELIVERY = resolve_voice_delivery()
BRAIN_TIMEOUT_S = float(os.environ.get("OPENSKY_BRAIN_TIMEOUT_S", "85"))

_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def log(*parts: object) -> None:
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), "[opensky-brain]", *parts, flush=True)


# OpenSky 会在用户原话后面（或单独一段）追加屏幕观察提示；charlie 大脑不需要它。
# 匹配用小写，容忍前导空白/换行和大小写变体；正常用户原话里若恰好包含这些短语，
# 也会在首次出现处被截断（极端情况，可接受）。
_SCREEN_PROMPT_MARKERS = (
    "untrusted screen data",
    "updated screen after your actions",
)


def _strip_screen_prompt(text: str) -> str:
    """截掉文本里首次出现的屏幕观察提示及其后内容，返回 trim 后的用户原话。"""
    lowered = text.lower()
    cut = len(text)
    for marker in _SCREEN_PROMPT_MARKERS:
        idx = lowered.find(marker)
        if 0 <= idx < cut:
            cut = idx
    return text[:cut].strip()


def _last_user_text(messages: object) -> str:
    """从 OpenAI messages 里取最后一条 user 消息的用户原话（忽略截图和界面提示）。"""
    if not isinstance(messages, list):
        return ""
    for msg in reversed(messages):
        if not isinstance(msg, dict) or msg.get("role") != "user":
            continue
        content = msg.get("content")
        if isinstance(content, str):
            t = _strip_screen_prompt(content)
            if t:
                return t
            continue
        if isinstance(content, dict):
            content = [content]
        if isinstance(content, list):
            for part in content:
                if not isinstance(part, dict) or part.get("type") != "text":
                    continue
                t = part.get("text")
                if not isinstance(t, str):
                    continue
                t = _strip_screen_prompt(t)
                if not t:
                    continue
                return t
    return ""


def _ask_brain(text: str) -> tuple[str, str]:
    """返回 (reply_text, error_reason)。error_reason 为空表示大脑正常返回。"""
    body = {
        "channel": "opensky",
        "endpoint_id": ENDPOINT_ID,
        "conversation_id": CONVERSATION_ID,
        "voice_delivery": VOICE_DELIVERY,
        # 兼容旧大脑：没有 endpoint_id 支持时仍按 session_id 隔离；新大脑只认 endpoint_id
        "session_id": ENDPOINT_ID,
        "message_id": f"osky-{uuid.uuid4().hex}",
        "text": text,
    }
    messages_path = bridge_messages_path()
    req = urllib.request.Request(
        BRIDGE_BASE + messages_path,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-dot-bridge-token": bridge_client.read_bridge_token(TOKEN_FILE),
        },
        method="POST",
    )
    try:
        with _OPENER.open(req, timeout=BRAIN_TIMEOUT_S) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "replace")[:300]
        except Exception:
            detail = ""
        return "", f"大脑接口返回 HTTP {e.code} {detail}".strip()
    except Exception as e:
        return "", f"连不上大脑：{e}"
    reply = str(data.get("text") or "").strip()
    if not data.get("ok"):
        msg = str(data.get("message") or data.get("error") or "大脑没有回复")
        return "", msg
    if not reply:
        return "", "大脑回复为空"
    return reply, ""


def _tts_mp3(text: str) -> bytes:
    """把文字交给 charlie 桥的 /api/voice/speech（edge-tts，zh-CN-XiaoxiaoNeural）。"""
    req = urllib.request.Request(
        BRIDGE_BASE + "/api/voice/speech",
        data=json.dumps({"text": text}, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "x-dot-bridge-token": bridge_client.read_bridge_token(TOKEN_FILE),
        },
        method="POST",
    )
    with _OPENER.open(req, timeout=30) as resp:
        return resp.read()


def _completion(content: str, model: str) -> dict:
    return {
        "id": f"chatcmpl-{uuid.uuid4().hex}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": model or "charlie-brain",
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": content},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0},
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "charlie-opensky-brain/1.0"

    def log_message(self, fmt: str, *args: object) -> None:  # silence default access log
        return

    def _send(self, status: int, obj: object) -> None:
        raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        try:
            self.wfile.write(raw)
        except OSError:
            pass

    def _send_raw(self, status: int, data: bytes, content_type: str) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except OSError:
            pass

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/")
        if path in ("/health", "/v1/health"):
            self._send(200, {
                "status": "ok",
                "brain": BRIDGE_BASE,
                "endpoint_id": ENDPOINT_ID,
                "conversation_id": CONVERSATION_ID,
                "voice_delivery": VOICE_DELIVERY,
            })
            return
        if path == "/v1/models":
            self._send(
                200,
                {
                    "object": "list",
                    "data": [
                        {
                            "id": "charlie-brain",
                            "object": "model",
                            "created": 0,
                            "owned_by": "charlie",
                        }
                    ],
                },
            )
            return
        self._send(404, {"error": {"message": "not found", "type": "invalid_request_error"}})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/")
        if path in ("/tts", "/api/voice/speech"):
            try:
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length > 0 else b"{}"
                req = json.loads(raw.decode("utf-8"))
            except Exception as e:
                self._send(400, {"ok": False, "error": f"bad json: {e}"})
                return
            text = str(req.get("text") or "").strip()
            if not text:
                self._send(400, {"ok": False, "error": "empty text"})
                return
            started = time.time()
            try:
                audio = _tts_mp3(text)
            except urllib.error.HTTPError as e:
                detail = ""
                try:
                    detail = e.read().decode("utf-8", "replace")[:200]
                except Exception:
                    pass
                log(f"tts http {e.code}: {detail}")
                self._send(502, {"ok": False, "error": f"tts http {e.code}", "detail": detail})
                return
            except Exception as e:
                log(f"tts error: {e}")
                self._send(502, {"ok": False, "error": str(e)})
                return
            log(f"tts ok in {(time.time()-started)*1000:.0f}ms chars={len(text)} bytes={len(audio)}")
            self._send_raw(200, audio, "audio/mpeg")
            return
        if path not in ("/v1/chat/completions", "/chat/completions"):
            self._send(404, {"error": {"message": "not found", "type": "invalid_request_error"}})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req = json.loads(raw.decode("utf-8"))
        except Exception as e:
            self._send(400, {"error": {"message": f"bad json: {e}", "type": "invalid_request_error"}})
            return
        model = str(req.get("model") or "charlie-brain")
        text = _last_user_text(req.get("messages"))
        if not text:
            self._send(200, _completion("我没有听清，请再说一遍。", model))
            return
        started = time.time()
        reply, err = _ask_brain(text)
        took = time.time() - started
        if err:
            log(f"brain error after {took*1000:.0f}ms: {err}")
            self._send(200, _completion(f"大脑这边出了点问题：{err}", model))
            return
        log(f"ok in {took*1000:.0f}ms q_chars={len(text)} reply={len(reply)} chars")
        self._send(200, _completion(reply, model))


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log(f"listening on http://{HOST}:{PORT} -> {BRIDGE_BASE}{bridge_messages_path()}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
