#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PC2 客厅设备扩展服务（默认 0.0.0.0:18902）——配合 tv_service.py（18901）与 TTS（18803）。

给 charlie 的 devices 手（build/dot-core/src/hands/devices.ts）用：
  POST /api/render   {"text": "..."}          中文文本 -> PIL 渲染 PNG 写入媒体目录 -> 电视显示
  POST /api/say      {"text": "...", "target": "tv"|"genie"}
                                               text -> 本机 18803 /tts 生成 mp3 -> 写入媒体目录
                                               tv    : 调 18901 /api/play?name= 让电视播
                                               genie : 在 PC2 本机播放（默认输出是方糖R 蓝牙音箱）
  GET  /api/device_status                      TTS / 电视服务 / 本机播放器 / 媒体目录 可达性

依赖：
  - 标准库（http.server / urllib / subprocess）
  - 中文渲染需要 Pillow + 系统中文字体（Windows 的 msyh.ttc / simhei.ttf 等）；
    没装 Pillow 时 /api/render 返回 503 和明确 error，不假装渲染成功。
  - genie 本机播放按顺序试：环境变量 TV_EXT_PLAYER_CMD（含 {path} 占位）> ffplay >
    PowerShell WMPlayer.OCX；都没有就返回失败并说明缺播放器。

环境变量：
  TV_EXT_HOST       默认 0.0.0.0
  TV_EXT_PORT       默认 18902
  TV_MEDIA_DIR      默认 C:\\ProgramData\\alldot-tv\\media（PC2 尚未迁移目录时沿用旧路径）
  TV_SERVICE_BASE   默认 http://127.0.0.1:18901
  TTS_BASE          默认 http://127.0.0.1:18803
  TV_EXT_FONT       指定中文字体路径（可选）
  TV_EXT_PLAYER_CMD 本机播放命令模板，例如 "ffplay -nodisp -autoexit -loglevel quiet {path}"
  TV_EXT_PLAY_TIMEOUT 本机播放阻塞秒数上限，默认 60
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = os.environ.get("TV_EXT_HOST", "0.0.0.0")
PORT = int(os.environ.get("TV_EXT_PORT", "18902"))
# 远端 PC2 仍部署在改名前的 alldot-tv 目录；迁移后用 TV_MEDIA_DIR 覆盖。
MEDIA_DIR = Path(os.environ.get("TV_MEDIA_DIR", r"C:\ProgramData\alldot-tv\media"))
TV_SERVICE_BASE = os.environ.get("TV_SERVICE_BASE", "http://127.0.0.1:18901").rstrip("/")
TTS_BASE = os.environ.get("TTS_BASE", "http://127.0.0.1:18803").rstrip("/")
FONT_ENV = os.environ.get("TV_EXT_FONT", "")
PLAYER_CMD_ENV = os.environ.get("TV_EXT_PLAYER_CMD", "")
PLAY_TIMEOUT = float(os.environ.get("TV_EXT_PLAY_TIMEOUT", "60"))

TEXT_MAX = 200
SAY_TEXT_MAX = 300
FONT_CANDIDATES = [
    r"C:\Windows\Fonts\msyh.ttc",
    r"C:\Windows\Fonts\msyhbd.ttc",
    r"C:\Windows\Fonts\simhei.ttf",
    r"C:\Windows\Fonts\simsun.ttc",
    r"C:\Windows\Fonts\msjh.ttc",
]

_LOCK = threading.Lock()


class ExtError(Exception):
    """带 HTTP 状态码与明确文案的失败。"""

    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def log(*parts: object) -> None:
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), "[tv-ext]", *parts, flush=True)


def find_font() -> str:
    if FONT_ENV and Path(FONT_ENV).is_file():
        return FONT_ENV
    for cand in FONT_CANDIDATES:
        if Path(cand).is_file():
            return cand
    raise ExtError(503, "没有找到中文字体（可设 TV_EXT_FONT 指向一个 .ttf/.ttc）")


def render_png(text: str, out_path: Path, font_path: str | None = None) -> None:
    """把文本渲染成 1280x720 深底白字 PNG。缺 Pillow 抛 503。"""
    try:
        from PIL import Image, ImageDraw, ImageFont  # type: ignore
    except Exception as exc:  # noqa: BLE001
        raise ExtError(503, f"PC2 没装 Pillow，不能渲染中文图片：{exc}") from exc
    font_path = font_path or find_font()
    width, height = 1280, 720
    img = Image.new("RGB", (width, height), (16, 18, 24))
    draw = ImageDraw.Draw(img)
    lines = wrap_text(text, 14)
    size = 72 if len(lines) <= 4 else max(36, 72 - (len(lines) - 4) * 10)
    try:
        font = ImageFont.truetype(font_path, size)
    except Exception as exc:  # noqa: BLE001
        raise ExtError(503, f"字体加载失败（{font_path}）：{exc}") from exc
    line_h = int(size * 1.4)
    total_h = line_h * len(lines)
    y = max(20, (height - total_h) // 2)
    for line in lines:
        box = draw.textbbox((0, 0), line, font=font)
        w = box[2] - box[0]
        draw.text(((width - w) // 2, y), line, fill=(245, 245, 245), font=font)
        y += line_h
    tmp = out_path.with_suffix(".tmp")
    img.save(tmp, format="PNG")
    tmp.replace(out_path)


def wrap_text(text: str, per_line: int) -> list[str]:
    text = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    out: list[str] = []
    for para in text.split("\n"):
        para = para.strip()
        if para == "":
            out.append("")
            continue
        for i in range(0, len(para), per_line):
            out.append(para[i : i + per_line])
    return out or [""]


_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _http_json(url: str, payload: dict | None = None, timeout: float = 15.0) -> tuple[int, dict]:
    data = None
    headers = {}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method="POST" if payload is not None else "GET")
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as r:
            body = r.read().decode("utf-8", "ignore")
            try:
                return r.status, json.loads(body)
            except Exception:  # noqa: BLE001
                return r.status, {"raw": body[:200]}
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", "ignore")
        try:
            return exc.code, json.loads(body)
        except Exception:  # noqa: BLE001
            return exc.code, {"error": body[:200]}
    except Exception as exc:  # noqa: BLE001
        return 0, {"error": str(exc)[:160]}


def _http_bytes(url: str, payload: dict, timeout: float = 30.0) -> tuple[int, bytes, str]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        url, data=data, headers={"Content-Type": "application/json; charset=utf-8"}, method="POST"
    )
    try:
        with _NO_PROXY_OPENER.open(req, timeout=timeout) as r:
            return r.status, r.read(), ""
    except urllib.error.HTTPError as exc:
        return exc.code, b"", exc.read().decode("utf-8", "ignore")[:160]
    except Exception as exc:  # noqa: BLE001
        return 0, b"", str(exc)[:160]


class Backend:
    """对外的三个能力；测试里可整类替换。"""

    def __init__(self, media_dir: Path | None = None, tts_base: str | None = None, tv_base: str | None = None) -> None:
        self.media_dir = media_dir or MEDIA_DIR
        self.tts_base = (tts_base or TTS_BASE).rstrip("/")
        self.tv_base = (tv_base or TV_SERVICE_BASE).rstrip("/")

    def tts(self, text: str) -> bytes:
        status, data, err = _http_bytes(f"{self.tts_base}/tts", {"text": text})
        if status != 200 or not data:
            raise ExtError(502, f"PC2 TTS（{self.tts_base}）合成失败：HTTP {status} {err}".strip())
        return data

    def tv_play_name(self, name: str) -> dict:
        status, body = _http_json(f"{self.tv_base}/api/play?name={urllib.parse.quote(name)}")
        if status != 200 or not isinstance(body, dict) or body.get("ok") is False:
            raise ExtError(502, f"电视服务（{self.tv_base}）播放 {name} 失败：HTTP {status} {body.get('error', '')}".strip())
        return body

    def play_local(self, path: Path) -> str:
        """在 PC2 本机播放音频（当前蓝牙默认输出是方糖R）。返回所用播放器描述。"""
        p = str(path)
        if PLAYER_CMD_ENV:
            cmd = PLAYER_CMD_ENV.replace("{path}", p)
            return self._run_cmd(cmd, "TV_EXT_PLAYER_CMD")
        ffplay = shutil.which("ffplay")
        if ffplay:
            return self._run_cmd(f'"{ffplay}" -nodisp -autoexit -loglevel quiet "{p}"', "ffplay")
        if os.name == "nt":
            ps = shutil.which("powershell") or r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
            if Path(ps).is_file() or shutil.which("powershell"):
                script = (
                    "$w = New-Object -ComObject WMPlayer.OCX; "
                    f"$w.URL = '{p.replace(chr(39), chr(39) * 2)}'; "
                    "$w.controls.play(); Start-Sleep -Milliseconds 300; "
                    "while ($w.playState -eq 3) { Start-Sleep -Milliseconds 200 }; "
                    "$w.close()"
                )
                return self._run_cmd(
                    f'"{ps}" -NoProfile -Command "{script}"', "powershell-wmplayer"
                )
        raise ExtError(503, "PC2 没有可用本机播放器（装 ffplay 或设 TV_EXT_PLAYER_CMD）")

    def _run_cmd(self, cmd: str, label: str) -> str:
        try:
            subprocess.run(cmd, shell=True, timeout=PLAY_TIMEOUT, check=False)
        except subprocess.TimeoutExpired as exc:
            raise ExtError(504, f"本机播放超时（{label}，>{PLAY_TIMEOUT:.0f}s）") from exc
        except Exception as exc:  # noqa: BLE001
            raise ExtError(503, f"本机播放起不来（{label}）：{exc}") from exc
        return label


def _stamp() -> str:
    return datetime.now().strftime("%Y%m%d_%H%M%S_%f")


def handle_render(backend: Backend, text: str) -> dict:
    text = (text or "").strip()
    if text == "":
        raise ExtError(400, "缺 text")
    if len(text) > TEXT_MAX:
        raise ExtError(400, f"text 太长（最多 {TEXT_MAX} 字）")
    backend.media_dir.mkdir(parents=True, exist_ok=True)
    name = f"tv_show_{_stamp()}.png"
    out = backend.media_dir / name
    with _LOCK:
        render_png(text, out)
    backend.tv_play_name(name)
    return {"ok": True, "name": name, "text": text}


def handle_say(backend: Backend, text: str, target: str) -> dict:
    text = (text or "").strip()
    target = (target or "genie").strip().lower()
    if text == "":
        raise ExtError(400, "缺 text")
    if len(text) > SAY_TEXT_MAX:
        raise ExtError(400, f"text 太长（最多 {SAY_TEXT_MAX} 字）")
    if target not in ("tv", "genie"):
        raise ExtError(400, "target 只能是 tv 或 genie")
    audio = backend.tts(text)
    backend.media_dir.mkdir(parents=True, exist_ok=True)
    name = f"tv_say_{_stamp()}.mp3"
    path = backend.media_dir / name
    path.write_bytes(audio)
    if target == "tv":
        backend.tv_play_name(name)
        return {"ok": True, "target": target, "name": name, "bytes": len(audio)}
    player = backend.play_local(path)
    return {"ok": True, "target": target, "name": name, "bytes": len(audio), "player": player}


def handle_status(backend: Backend) -> dict:
    tts_status, tts_body = _http_json(f"{backend.tts_base}/health", timeout=4)
    tv_status, tv_body = _http_json(f"{backend.tv_base}/api/status", timeout=6)
    try:
        import PIL  # type: ignore

        pil = getattr(PIL, "__version__", "ok")
    except Exception:  # noqa: BLE001
        pil = None
    font_ok = bool(FONT_ENV and Path(FONT_ENV).is_file()) or any(Path(c).is_file() for c in FONT_CANDIDATES)
    player = "TV_EXT_PLAYER_CMD" if PLAYER_CMD_ENV else ("ffplay" if shutil.which("ffplay") else "powershell-wmplayer")
    return {
        "ok": True,
        "media_dir": str(backend.media_dir),
        "tts": {"base": backend.tts_base, "reachable": tts_status == 200, "status": tts_status},
        "tv": {"base": backend.tv_base, "reachable": tv_status == 200, "status": tv_status,
               "volume": (tv_body or {}).get("volume") if isinstance(tv_body, dict) else None},
        "render": {"pillow": pil, "font": font_ok, "available": pil is not None and font_ok},
        "player": player,
    }


def make_handler(backend: Backend) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _json(self, obj: dict, code: int = 200) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            try:
                self.wfile.write(body)
            except Exception:  # noqa: BLE001
                pass

        def _read_json(self) -> dict:
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = 0
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                parsed = json.loads(raw.decode("utf-8", "ignore") or "{}")
            except Exception:  # noqa: BLE001
                raise ExtError(400, "请求体不是合法 JSON")
            if not isinstance(parsed, dict):
                raise ExtError(400, "请求体要是 JSON 对象")
            return parsed

        def do_GET(self) -> None:  # noqa: N802
            p = urllib.parse.urlparse(self.path)
            try:
                if p.path in ("/", "/api"):
                    self._json({"ok": True, "service": "charlie-devices-ext",
                                "endpoints": ["POST /api/render", "POST /api/say", "GET /api/device_status"]})
                    return
                if p.path == "/api/device_status":
                    self._json(handle_status(backend))
                    return
                self._json({"ok": False, "error": "not found"}, 404)
            except ExtError as exc:
                self._json({"ok": False, "error": exc.message}, exc.status)
            except Exception as exc:  # noqa: BLE001
                log("GET err", p.path, exc)
                self._json({"ok": False, "error": str(exc)[:160]}, 500)

        def do_POST(self) -> None:  # noqa: N802
            p = urllib.parse.urlparse(self.path)
            try:
                body = self._read_json()
                if p.path == "/api/render":
                    self._json(handle_render(backend, str(body.get("text", ""))))
                    return
                if p.path == "/api/say":
                    self._json(handle_say(backend, str(body.get("text", "")), str(body.get("target", "genie"))))
                    return
                self._json({"ok": False, "error": "not found"}, 404)
            except ExtError as exc:
                self._json({"ok": False, "error": exc.message}, exc.status)
            except Exception as exc:  # noqa: BLE001
                log("POST err", p.path, exc)
                self._json({"ok": False, "error": str(exc)[:160]}, 500)

        def log_message(self, *a: object) -> None:
            pass

    return Handler


def make_server(host: str = HOST, port: int = PORT, backend: Backend | None = None) -> ThreadingHTTPServer:
    return ThreadingHTTPServer((host, port), make_handler(backend or Backend()))


if __name__ == "__main__":
    MEDIA_DIR.mkdir(parents=True, exist_ok=True)
    log(f"starting on {HOST}:{PORT}, media={MEDIA_DIR}, tv={TV_SERVICE_BASE}, tts={TTS_BASE}")
    make_server().serve_forever()
