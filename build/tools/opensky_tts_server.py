#!/usr/bin/env python3
"""PC2 本地 TTS HTTP 服务（sherpa-onnx VITS 中文模型 theresa，纯 CPU，完全离线）。

给局域网内性能足够但需要语音的终端用（PC2 自己 OpenSky 桥、ESP32/弱终端等）。
不依赖公网、不依赖主电脑 relay；主电脑 edge-tts 只做 PC2 桥侧的兜底。

2026-12-20 PC2（Ryzen 7 4700U，无 GPU）实测：
  - Kokoro-82M int8：首音 2.0-2.9s（6-10 字），太慢
  - vits-zh-hf-theresa：首音 0.5-0.9s（6-10 字），选中
  - theresa 804 个说话人，sid=0 为默认中文女声

端点：
  GET  /health                  {"status":"ok","engine":"theresa-vits",...}
  POST /tts                     JSON {"text":"...","sid":0,"speed":1.0} -> audio/mpeg
  POST /api/voice/speech        同上（兼容 charlie 桥的路径）
  POST /v1/audio/speech         同上（OpenAI 风格，body 用 "input" 或 "text"）

环境变量：
  OPENSKY_TTS_HOST        默认 0.0.0.0（局域网可访问）
  OPENSKY_TTS_PORT        默认 18803
  OPENSKY_TTS_MODEL_DIR   默认 C:\\ProgramData\\opensky-voice\\tts\\theresa
  OPENSKY_TTS_THREADS     默认 2（theresa 实测 2 线程比 4 快）
  OPENSKY_TTS_SID         默认 0（theresa 说话人索引 0..803）
  OPENSKY_TTS_SPEED       默认 1.0
  OPENSKY_TTS_MAX_CHARS   默认 600（超长文本按句切分后拼接）
"""

from __future__ import annotations

import io
import json
import os
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HOST = os.environ.get("OPENSKY_TTS_HOST", "0.0.0.0")
PORT = int(os.environ.get("OPENSKY_TTS_PORT", "18803"))
MODEL_DIR = os.environ.get("OPENSKY_TTS_MODEL_DIR", r"C:\ProgramData\opensky-voice\tts\theresa")
THREADS = int(os.environ.get("OPENSKY_TTS_THREADS", "2"))
DEFAULT_SID = int(os.environ.get("OPENSKY_TTS_SID", "0"))
DEFAULT_SPEED = float(os.environ.get("OPENSKY_TTS_SPEED", "1.0"))
MAX_CHARS = int(os.environ.get("OPENSKY_TTS_MAX_CHARS", "600"))
ENGINE = "theresa-vits"

import numpy as np  # noqa: E402
import av  # noqa: E402
import sherpa_onnx  # noqa: E402

_tts = None
_sample_rate = 22050
_synth_lock = threading.Lock()


def log(*parts: object) -> None:
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), "[opensky-tts]", *parts, flush=True)


def _load_tts():
    global _tts, _sample_rate
    if _tts is not None:
        return _tts
    t0 = time.monotonic()
    vits_cfg = sherpa_onnx.OfflineTtsVitsModelConfig(
        model=os.path.join(MODEL_DIR, "theresa.onnx"),
        lexicon=os.path.join(MODEL_DIR, "lexicon.txt"),
        tokens=os.path.join(MODEL_DIR, "tokens.txt"),
        dict_dir="",
    )
    rule_fsts = [os.path.join(MODEL_DIR, f) for f in ("date.fst", "number.fst", "phone.fst", "new_heteronym.fst")
                 if os.path.exists(os.path.join(MODEL_DIR, f))]
    model_cfg = sherpa_onnx.OfflineTtsModelConfig(
        vits=vits_cfg, num_threads=THREADS, provider="cpu", debug=False,
    )
    cfg = sherpa_onnx.OfflineTtsConfig(
        model=model_cfg, rule_fsts=",".join(rule_fsts), max_num_sentences=1,
    )
    if not cfg.validate():
        raise RuntimeError(f"invalid OfflineTtsConfig ({MODEL_DIR})")
    tts = sherpa_onnx.OfflineTts(cfg)
    _sample_rate = int(tts.sample_rate)
    _tts = tts
    log(f"model ready dir={MODEL_DIR} engine={ENGINE} load={(time.monotonic() - t0) * 1000:.0f}ms "
        f"threads={THREADS} sr={_sample_rate} speakers={tts.num_speakers}")
    return _tts


def _split_text(text: str, limit: int) -> list[str]:
    """按句末标点切成不超过 limit 字的段，避免一次 generate 太长。"""
    text = text.strip()
    if len(text) <= limit:
        return [text]
    parts: list[str] = []
    buf = ""
    for ch in text:
        buf += ch
        if ch in "。！？!?\n" or len(buf) >= limit:
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
    if buf.strip():
        parts.append(buf.strip())
    return parts


def _synth(text: str, sid: int, speed: float) -> np.ndarray:
    tts = _load_tts()
    chunks: list[np.ndarray] = []
    for part in _split_text(text, 60):
        with _synth_lock:
            audio = tts.generate(part, sid=sid, speed=speed)
        arr = np.asarray(audio.samples, dtype=np.float32)
        if arr.size:
            chunks.append(arr)
    if not chunks:
        raise RuntimeError("TTS 没有音频输出")
    return np.concatenate(chunks)


def _encode_mp3(samples: np.ndarray, rate: int) -> bytes:
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2")
    frame = av.AudioFrame.from_ndarray(pcm.reshape(1, -1), format="s16", layout="mono")
    frame.sample_rate = rate
    frame.pts = 0
    out = io.BytesIO()
    container = av.open(out, "w", format="mp3")
    try:
        stream = container.add_stream("libmp3lame", rate=rate)
        stream.layout = "mono"
        for packet in stream.encode(frame):
            container.mux(packet)
        for packet in stream.encode(None):
            container.mux(packet)
    finally:
        container.close()
    return out.getvalue()


class Handler(BaseHTTPRequestHandler):
    server_version = "opensky-tts/1.0"

    def log_message(self, fmt: str, *args: object) -> None:  # 访问日志自己打，默认的不要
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

    def _send_audio(self, data: bytes, took_ms: int) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("X-TTS-Engine", ENGINE)
        self.send_header("X-TTS-Ms", str(took_ms))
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
                "engine": ENGINE,
                "model_dir": MODEL_DIR,
                "sample_rate": _sample_rate,
                "loaded": _tts is not None,
            })
            return
        self._send(404, {"error": "not found"})

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0].rstrip("/")
        if path not in ("/tts", "/api/voice/speech", "/v1/audio/speech"):
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            req = json.loads(raw.decode("utf-8"))
        except Exception as e:
            self._send(400, {"ok": False, "error": f"bad json: {e}"})
            return
        text = str(req.get("text") or req.get("input") or "").strip()
        if not text:
            self._send(400, {"ok": False, "error": "empty text"})
            return
        text = text[:MAX_CHARS]
        sid = int(req.get("sid", DEFAULT_SID))
        speed = float(req.get("speed", DEFAULT_SPEED))
        started = time.monotonic()
        try:
            samples = _synth(text, sid, speed)
            mp3 = _encode_mp3(samples, _sample_rate)
        except Exception as e:
            log(f"synth error: {type(e).__name__}: {e}")
            self._send(503, {"ok": False, "error": f"{type(e).__name__}: {e}"})
            return
        took_ms = int((time.monotonic() - started) * 1000)
        log(f"ok in {took_ms}ms chars={len(text)} bytes={len(mp3)} dur={len(samples) / _sample_rate:.2f}s")
        self._send_audio(mp3, took_ms)


def main() -> None:
    log(f"loading model from {MODEL_DIR} ...")
    try:
        _load_tts()
    except Exception as e:
        log(f"model load failed: {type(e).__name__}: {e}")
        sys.exit(1)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    log(f"listening on http://{HOST}:{PORT} (LAN: http://192.168.1.11:{PORT}/tts)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
