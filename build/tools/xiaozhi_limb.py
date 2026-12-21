#!/usr/bin/env python3
"""ESP32 语音肢体（xiaozhi v2.1.0 固件协议）——Opus 音频 ↔ alldot 大脑。

架构：
  ESP32（charlie-esp32 固件）─wss─> Caddy /dot/* ─隧道─> dot-bridge 8799
    ─upgrade 透传─> 本进程 127.0.0.1:18801
  本进程负责：收 Opus 帧、VAD 断句、拼 WAV 调 /api/voice/transcript（本机 ASR）、
  把识别文本发大脑统一入口（默认 POST /dot/bridge/v2/messages，
  DOT_BRIDGE_API=v1 回退到经 8799 的 POST /bridge/messages），
  用 edge-tts 在本进程内流式合成语音（失败才回落 /api/voice/speech），转 Opus 帧回给设备。
  所有业务判断都在大脑，本进程只是手和嘴的执行层。

启动：python -I -u -X utf8 build/tools/xiaozhi_limb.py
环境变量：
  XIAOZHI_LIMB_HOST/PORT  监听（默认 127.0.0.1:18801）
  DOT_BRIDGE_BASE         本机桥地址（默认 http://127.0.0.1:8799；v1 回退时用）
  DOT_BRIDGE_API          桥版本：v2（默认，直连网关）/ v1（经 8799 转发）
  DOT_GATEWAY_BASE        网关地址（默认 http://127.0.0.1:18789；v2 直连用）
  DOT_ALLBOT_JSON         v2 取网关 token 的配置（默认 ~/.allbot/allbot.json）
  DOT_XZ_TOKEN_FILE       WS token 文件（默认 ~/.allbot/dot/xiaozhi-token）
  DOT_BRIDGE_TOKEN_FILE   桥 token 文件（默认 ~/.allbot/dot/bridge-token）
  DOT_FFMPEG              ffmpeg 可执行文件（默认 PATH 里的 ffmpeg）
  XIAOZHI_IDLE_GOODBYE_S  回复后静默多久发 goodbye 让设备回唤醒态（默认 0 = 不断开，保持长连接，下次唤醒立即进入聆听）
  XIAOZHI_TTS_VOICE       音色（优先级：XIAOZHI_TTS_VOICE > ALLDOT_TTS_VOICE > config.json voice.voice > zh-CN-XiaoxiaoNeural）
  XIAOZHI_TTS_RATE        语速（优先级：XIAOZHI_TTS_RATE > config.json voice.rate > +35%；显式设空串为 edge 默认语速）
  XIAOZHI_TTS_VOLUME      音量（优先级：XIAOZHI_TTS_VOLUME > config.json voice.volume > 空 = edge 默认；如 "+50%"）
  XIAOZHI_OPUS_BITRATE    下行 Opus 码率（默认 64000；AUDIO 模式 24k 单声道，实测 SNR 比 VOIP 默认高 13dB）
  DOT_CONFIG_FILE         dot 配置路径（默认 ~/.allbot/dot/config.json；读 voice.voice/voice.rate/voice.volume）
  DOT_SENSE_VOICE_DIR     本地 SenseVoice 模型目录（默认 ~/.allbot/dot/models/sense-voice）
  XIAOZHI_ASR_THREADS     SenseVoice 推理线程数（默认 4）
  XIAOZHI_TTS_MAX_CHUNK_CHARS  单段最长字数（默认 60，短回复整句一次合成，长回复按句拆段并发预取）
  XIAOZHI_TTS_PREFETCH_CHUNKS  并行预取段数（默认 3）
  XIAOZHI_TTS_BACKEND      TTS 后端：edge（默认，仅 edge-tts）/ kokoro（本地 Kokoro，失败回落 edge）/ auto（edge 失败才用 Kokoro）；全失败再回落桥 TTS
  XIAOZHI_KOKORO_MODEL_DIR 本地 Kokoro 模型目录（默认 ~/.allbot/dot/models/kokoro-int8-multi-lang-v1_1，兼容内部再套一层同名目录）
  XIAOZHI_KOKORO_SID       Kokoro 音色索引（默认 0，0..102）
  XIAOZHI_KOKORO_SPEED     Kokoro 语速（默认 1.15）
  XIAOZHI_KOKORO_THREADS   Kokoro ONNX 线程数（默认 2）
  XIAOZHI_STATE_FILE      只读状态文件（默认 ~/.allbot/dot/state/xiaozhi.json；供 query_esp32 查，不存语音原文）
  XIAOZHI_SILENCE_FRAMES   句尾收尾静音帧数（默认 10，60ms/帧≈0.6s；原 6=0.36s 会把句中停顿切碎）
  XIAOZHI_MAX_UTTERANCE_FRAMES  单句最长帧数（默认 160，≈9.6s）
  XIAOZHI_NOISE_FLOOR_MAX  底噪估计硬上限（默认 300，防止回声/环境噪声把起始阈值抬高挡住正常说话）
  （预转写：静音第 4 帧（约 0.24s）起提前发 ASR，commit 时复用结果，日志 stt 行尾带 "pre"；
   XIAOZHI_PRETRANSCRIBE_SILENCE_FRAMES 设 0 可关闭）
  XIAOZHI_INTERRUPT_FRAMES / XIAOZHI_INTERRUPT_RMS_MIN / XIAOZHI_INTERRUPT_RMS_RATIO
                           播放中打断的连续帧数（默认 4）与 RMS 阈值（默认 max(起始阈值×4, 1200)）
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request
import uuid
import wave
from collections import deque
from pathlib import Path

import numpy as np
import opuslib
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

HOME = Path.home()
BRIDGE_BASE = os.environ.get("DOT_BRIDGE_BASE", "http://127.0.0.1:8799").rstrip("/")
GATEWAY_BASE = os.environ.get("DOT_GATEWAY_BASE", "http://127.0.0.1:18789").rstrip("/")
ALLBOT_JSON = Path(os.environ.get("DOT_ALLBOT_JSON", HOME / ".allbot/allbot.json"))


def resolve_bridge_api(env=None) -> str:
    """桥版本：显式 v1 才回退，空/写错都按 v2。"""
    source = os.environ if env is None else env
    raw = str(source.get("DOT_BRIDGE_API") or "").strip().lower()
    return raw if raw in ("v1", "v2") else "v2"


BRIDGE_API = resolve_bridge_api()
XZ_TOKEN_FILE = Path(os.environ.get("DOT_XZ_TOKEN_FILE", HOME / ".allbot/dot/xiaozhi-token"))
BRIDGE_TOKEN_FILE = Path(os.environ.get("DOT_BRIDGE_TOKEN_FILE", HOME / ".allbot/dot/bridge-token"))
FFMPEG = os.environ.get("DOT_FFMPEG") or shutil.which("ffmpeg") or "ffmpeg"
SENSE_VOICE_DIR = Path(os.environ.get("DOT_SENSE_VOICE_DIR", HOME / ".allbot/dot/models/sense-voice"))
def _asr_threads_from_env(default: int = 4) -> int:
    # 空串/空白/非数字回落默认 4，不能因为环境变量手滑导致导入崩溃。
    raw = (os.environ.get("XIAOZHI_ASR_THREADS") or str(default)).strip()
    try:
        return max(1, int(raw))
    except ValueError:
        return default


def _opus_bitrate_from_env(default: int = 64000) -> int:
    raw = (os.environ.get("XIAOZHI_OPUS_BITRATE") or str(default)).strip()
    try:
        return max(6000, int(raw))
    except ValueError:
        return default


ASR_THREADS = _asr_threads_from_env()
OPUS_BITRATE = _opus_bitrate_from_env()


def _env_int(name: str, default: int, minimum: int | None = None) -> int:
    """读整数环境变量：空/非法回落 default，低于 minimum 时夹到 minimum。"""
    raw = (os.environ.get(name) or "").strip()
    try:
        value = int(raw) if raw else default
    except ValueError:
        value = default
    if minimum is not None and value < minimum:
        value = minimum
    return value


def _env_float(name: str, default: float, minimum: float | None = None) -> float:
    raw = (os.environ.get(name) or "").strip()
    try:
        value = float(raw) if raw else default
    except ValueError:
        value = default
    if minimum is not None and value < minimum:
        value = minimum
    return value
_sense_lock = threading.Lock()
_sense_decode_lock = threading.Lock()  # SenseVoice 解码串行（取消的预转写线程仍在跑，不能并发抢模型）
_sense_recognizer = None

UPLINK_RATE = 16000
DOWNLINK_RATE = 24000
FRAME_MS = 60
UPLINK_SAMPLES = UPLINK_RATE * FRAME_MS // 1000  # 960
DOWNLINK_SAMPLES = DOWNLINK_RATE * FRAME_MS // 1000  # 1440
DOWNLINK_FRAME_BYTES = DOWNLINK_SAMPLES * 2

# 端点的能量 VAD（对齐 Charlie xiaozhi_ws 的 RMS 参数；Silero 模型不在本机也不强求）
HEAD_START_FRAMES = 4
MIN_SPEECH_FRAMES = 5      # 约 0.30s 有效语音就收（“你好”这类短句实测只有 7 帧过阈值）
SILENCE_FRAMES = _env_int("XIAOZHI_SILENCE_FRAMES", 10, minimum=1)  # 约 0.6s 静音收尾（原 6=0.36s，句中停顿会被切碎）
MAX_UTTERANCE_FRAMES = max(
    SILENCE_FRAMES, int(os.environ.get("XIAOZHI_MAX_UTTERANCE_FRAMES", "160"))
)  # 约 9.6s 硬上限（原 400=24s，避免长句拖尾）
BARGE_IN_FRAMES = 3
NOISE_DROP_FRAMES = 40  # 过起始阈值但有效语音不足 MIN_SPEECH_FRAMES：约 2.4s 就丢弃（原 100=6s）
# 预转写（waihu 经验）：静音第 PRETRANSCRIBE_SILENCE_FRAMES 帧起就提前发 ASR，commit 时转写已就绪，
# 把 ASR 耗时藏进等收尾静音的窗口；语音恢复则作废重来。必须早于 SILENCE_FRAMES；0 = 关闭。
PRETRANSCRIBE_SILENCE_FRAMES = _env_int("XIAOZHI_PRETRANSCRIBE_SILENCE_FRAMES", 4, minimum=0)  # 原 1=60ms 会反复触发
# 底噪估计硬上限：回声/环境噪声可能把 noise_floor 抬到 1000+，起始阈值（floor×SIG_RATIO）随之过高挡住正常说话。
NOISE_FLOOR_MAX = _env_float("XIAOZHI_NOISE_FLOOR_MAX", 300.0, minimum=1.0)
# 播放中打断：连续 INTERRUPT_FRAMES 帧 RMS ≥ max(普通语音起始阈值 × INTERRUPT_RMS_RATIO, INTERRUPT_RMS_MIN) 才打断。
# 阈值要高于自家 TTS 回声基线（回声一般远低于正常说话）；真机按实际回声调 XIAOZHI_INTERRUPT_RMS_MIN / XIAOZHI_INTERRUPT_RMS_RATIO / XIAOZHI_INTERRUPT_FRAMES。
INTERRUPT_RMS_RATIO = float(os.environ.get("XIAOZHI_INTERRUPT_RMS_RATIO", "4"))
INTERRUPT_RMS_MIN = float(os.environ.get("XIAOZHI_INTERRUPT_RMS_MIN", "1200"))
INTERRUPT_FRAMES = max(1, int(os.environ.get("XIAOZHI_INTERRUPT_FRAMES", "4")))  # 约 0.24s 连续大声才打断
SILENCE_RMS_DEFAULT = 150
SIG_RATIO = 2.5
IDLE_GOODBYE_S = float(os.environ.get("XIAOZHI_IDLE_GOODBYE_S", "0"))
DEFAULT_TTS_VOICE = "zh-CN-XiaoxiaoNeural"
DEFAULT_TTS_RATE = "+35%"
DEFAULT_TTS_VOLUME = ""
_VOICE_RE = re.compile(r"^[0-9A-Za-z_.\-]+$")
_RATE_RE = re.compile(r"^[+-]\d+%$")
_VOLUME_RE = re.compile(r"^[+-]\d+%$")


def resolve_dot_config_file(env=None) -> Path:
    """config.json 路径：DOT_CONFIG_FILE 优先，默认 ~/.allbot/dot/config.json。"""
    source = os.environ if env is None else env
    raw = str(source.get("DOT_CONFIG_FILE") or "").strip()
    if raw:
        return Path(raw).expanduser()
    home = Path(str(source.get("HOME") or HOME))
    return home / ".allbot" / "dot" / "config.json"


def _read_voice_config(config_file: Path) -> tuple[str | None, str | None]:
    """从 config.json 读 voice.voice / voice.rate；缺失/非法为 None，rate 空串保留 ""（edge 默认）。"""
    try:
        data = json.loads(config_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, None
    if not isinstance(data, dict):
        return None, None
    section = data.get("voice")
    if not isinstance(section, dict):
        return None, None
    voice: str | None = None
    raw_voice = section.get("voice")
    if isinstance(raw_voice, str):
        cand = raw_voice.strip()
        if cand and _VOICE_RE.match(cand):
            voice = cand
    rate: str | None = None
    raw_rate = section.get("rate")
    if isinstance(raw_rate, str):
        cand_rate = raw_rate.strip()
        if cand_rate == "":
            rate = ""
        elif _RATE_RE.match(cand_rate):
            rate = cand_rate
    return voice, rate


def resolve_tts_voice_rate(env=None, config_file: Path | None = None) -> tuple[str, str]:
    """音色/语速：环境变量显式设置 > config.json voice 段 > 默认（晓晓 / +35%）。"""
    source = os.environ if env is None else env
    path = config_file if config_file is not None else resolve_dot_config_file(source)
    cfg_voice, cfg_rate = _read_voice_config(path)
    env_voice = str(source.get("XIAOZHI_TTS_VOICE") or "").strip() or str(source.get("ALLDOT_TTS_VOICE") or "").strip()
    voice = env_voice or cfg_voice or DEFAULT_TTS_VOICE
    if "XIAOZHI_TTS_RATE" in source:
        rate = str(source.get("XIAOZHI_TTS_RATE") or "").strip()
    elif cfg_rate is not None:
        rate = cfg_rate
    else:
        rate = DEFAULT_TTS_RATE
    return voice, rate


def resolve_tts_volume(env=None, config_file: Path | None = None) -> str:
    """edge-tts 音量（如 "+50%"）：XIAOZHI_TTS_VOLUME > config.json voice.volume > ""（edge 默认）。"""
    source = os.environ if env is None else env
    raw_env = str(source.get("XIAOZHI_TTS_VOLUME") or "").strip()
    if raw_env:
        return raw_env if _VOLUME_RE.match(raw_env) else ""
    path = config_file if config_file is not None else resolve_dot_config_file(source)
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    section = data.get("voice") if isinstance(data, dict) else None
    raw = section.get("volume") if isinstance(section, dict) else None
    if isinstance(raw, str):
        cand = raw.strip()
        if _VOLUME_RE.match(cand):
            return cand
    return ""


TTS_CONFIG_FILE = resolve_dot_config_file()
TTS_VOICE, TTS_RATE = resolve_tts_voice_rate(os.environ, TTS_CONFIG_FILE)
TTS_VOLUME = resolve_tts_volume(os.environ, TTS_CONFIG_FILE)
TTS_MAX_CHUNK_CHARS = int(os.environ.get("XIAOZHI_TTS_MAX_CHUNK_CHARS", "60"))
TTS_PREFETCH_CHUNKS = max(1, int(os.environ.get("XIAOZHI_TTS_PREFETCH_CHUNKS", "3")))
TTS_BACKEND_RAW = (os.environ.get("XIAOZHI_TTS_BACKEND") or "edge").strip().lower()
TTS_BACKEND = TTS_BACKEND_RAW if TTS_BACKEND_RAW in ("edge", "kokoro", "auto") else "edge"
KOKORO_MODEL_DIR = Path(
    os.environ.get("XIAOZHI_KOKORO_MODEL_DIR") or HOME / ".allbot/dot/models/kokoro-int8-multi-lang-v1_1"
)
KOKORO_SID = int(os.environ.get("XIAOZHI_KOKORO_SID", "0"))
KOKORO_SPEED = float(os.environ.get("XIAOZHI_KOKORO_SPEED", "1.15"))
KOKORO_THREADS = max(1, int(os.environ.get("XIAOZHI_KOKORO_THREADS", "2")))
STATE_FILE = Path(os.environ.get("XIAOZHI_STATE_FILE", HOME / ".allbot/dot/state/xiaozhi.json"))
STATE_HEARTBEAT_S = 15.0
_state_lock = threading.Lock()
_active_sessions: dict[str, str] = {}
_state: dict[str, object] = {
    "service": "xiaozhi-limb",
    "pid": os.getpid(),
    "connected": False,
    "session_id": None,
    "device_key": None,
    "connected_at": None,
    "disconnected_at": None,
    "last_stt_chars": None,
    "last_stt_at": None,
    "last_reply_chars": None,
    "last_turn_ms": None,
    "last_error": None,
    "heartbeat_at": None,
}
_edge_tts_mod = None
_edge_tts_tried = False
_kokoro_tts = None
_kokoro_tried = False
_kokoro_lock = threading.Lock()
_kokoro_synth_lock = threading.Lock()
_EMOJI_RE = re.compile(
    "[\U0001F000-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF\uFE0F\u200D\u20E3]+"
)

_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def log(*parts: object) -> None:
    print(time.strftime("%Y-%m-%dT%H:%M:%S"), "[xiaozhi-limb]", *parts, flush=True)


def _iso_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _state_redact(text: object) -> str:
    return re.sub(r"[A-Za-z0-9_-]{32,}", "[已脱敏]", str(text))[:160]


def _write_state_locked() -> None:
    """原子写状态文件（先写同目录临时文件再 os.replace）；失败只记日志，不影响语音流程。"""
    path = STATE_FILE
    tmp = path.with_name(f"{path.name}.tmp.{os.getpid()}.{uuid.uuid4().hex[:8]}")
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp.write_text(json.dumps(_state, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, path)
    except OSError as exc:
        try:
            tmp.unlink()
        except OSError:
            pass
        log(f"state write failed: {type(exc).__name__}: {exc}")


def update_state(**fields: object) -> None:
    """更新状态文件字段并刷新心跳时间。只存状态/长度/耗时/错误摘要，绝不存语音原文。"""
    with _state_lock:
        _state.update(fields)
        _state["heartbeat_at"] = _iso_now()
        _write_state_locked()


def state_session_connected(session_id: str, device_key: str | None = None) -> None:
    with _state_lock:
        _active_sessions[session_id] = device_key or "unknown"
        _state["connected"] = True
        _state["session_id"] = session_id
        _state["device_key"] = _active_sessions[session_id]
        _state["connected_at"] = _iso_now()
        _state["last_error"] = None
        _state["heartbeat_at"] = _iso_now()
        _write_state_locked()


def state_session_device(session_id: str, device_key: str) -> None:
    with _state_lock:
        if session_id in _active_sessions:
            _active_sessions[session_id] = device_key
        _state["device_key"] = device_key
        _state["session_id"] = session_id
        _state["heartbeat_at"] = _iso_now()
        _write_state_locked()


def state_session_disconnected(session_id: str) -> None:
    with _state_lock:
        _active_sessions.pop(session_id, None)
        _state["disconnected_at"] = _iso_now()
        if _active_sessions:
            latest = next(reversed(_active_sessions))
            _state["connected"] = True
            _state["session_id"] = latest
            _state["device_key"] = _active_sessions[latest]
        else:
            _state["connected"] = False
            _state["session_id"] = session_id
        _state["heartbeat_at"] = _iso_now()
        _write_state_locked()


def _read_token(path: Path) -> str:
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _bridge_post(path: str, body: bytes, headers: dict[str, str], timeout: float) -> bytes:
    token = _read_token(BRIDGE_TOKEN_FILE)
    req_headers = {"x-dot-bridge-token": token, **headers}
    req = urllib.request.Request(BRIDGE_BASE + path, data=body, headers=req_headers, method="POST")
    with _OPENER.open(req, timeout=timeout) as resp:
        return resp.read()


def _post_json(path: str, obj: dict, timeout: float) -> dict:
    raw = _bridge_post(
        path,
        json.dumps(obj, ensure_ascii=False).encode("utf-8"),
        {"Content-Type": "application/json"},
        timeout,
    )
    return json.loads(raw.decode("utf-8"))


def _gateway_token() -> str:
    """v2 直连网关要带 Bearer token（v1 经 8799 转发时由桥补这个头）。"""
    try:
        data = json.loads(ALLBOT_JSON.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return ""
    if not isinstance(data, dict):
        return ""
    gateway = data.get("gateway")
    auth = gateway.get("auth") if isinstance(gateway, dict) else None
    token = auth.get("token") if isinstance(auth, dict) else None
    return str(token) if token else ""


def _bridge_api_post(path: str, obj: dict, timeout: float) -> dict:
    """v2：直连网关 /dot/bridge/v2/*，两个 token 都要带。"""
    body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "authorization": f"Bearer {_gateway_token()}",
        "x-dot-bridge-token": _read_token(BRIDGE_TOKEN_FILE),
    }
    req = urllib.request.Request(GATEWAY_BASE + "/dot/bridge/v2" + path, data=body, headers=headers, method="POST")
    with _OPENER.open(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _pcm_rms(pcm: bytes) -> int:
    if len(pcm) < 2:
        return 0
    arr = np.frombuffer(pcm[: (len(pcm) // 2) * 2], dtype="<i2").astype(np.float32)
    if arr.size == 0:
        return 0
    return int(float(np.sqrt(np.mean(arr * arr))))


def _pcm_to_wav(pcm: bytes, rate: int = UPLINK_RATE) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(pcm)
    return buf.getvalue()


def _new_opus_encoder() -> opuslib.Encoder:
    """下行 Opus 编码器：TTS 是宽带语音，用 AUDIO 模式 + 显式码率。
    VOIP 模式默认参数会把 24k 语音压到 ~25kbps（实测 SNR 7dB）；AUDIO 64k 实测 ~58kbps、SNR 20dB。"""
    enc = opuslib.Encoder(DOWNLINK_RATE, 1, opuslib.APPLICATION_AUDIO)
    try:
        enc.bitrate = OPUS_BITRATE
    except Exception:
        pass
    return enc


def _encode_pcm_frames(enc: opuslib.Encoder, pcm: bytes) -> list[bytes]:
    """把 24k 单声道 s16le PCM 编成 60ms Opus 帧；最后一帧不足 60ms 补零，不能丢句尾。"""
    packets: list[bytes] = []
    for off in range(0, len(pcm), DOWNLINK_FRAME_BYTES):
        chunk = pcm[off: off + DOWNLINK_FRAME_BYTES]
        if len(chunk) < DOWNLINK_FRAME_BYTES:
            chunk = chunk + b"\x00" * (DOWNLINK_FRAME_BYTES - len(chunk))
        packets.append(enc.encode(chunk, DOWNLINK_SAMPLES))
    return packets


def _mp3_to_opus(mp3: bytes) -> list[bytes]:
    if len(mp3) < 10:
        return []
    cmd = [
        FFMPEG, "-hide_banner", "-loglevel", "error",
        "-probesize", "32", "-analyzeduration", "0",
        "-i", "pipe:0", "-ar", str(DOWNLINK_RATE), "-ac", "1", "-f", "s16le", "pipe:1",
    ]
    proc = subprocess.run(cmd, input=mp3, capture_output=True, timeout=30)
    if proc.returncode != 0 or not proc.stdout:
        err = proc.stderr.decode("utf-8", "replace")[-200:]
        raise RuntimeError(f"ffmpeg mp3->pcm 失败 rc={proc.returncode}: {err}")
    return _encode_pcm_frames(_new_opus_encoder(), proc.stdout)


def _decode_frames_to_pcm(frames: list[bytes]) -> bytes:
    dec = opuslib.Decoder(UPLINK_RATE, 1)
    pcm_parts: list[bytes] = []
    for pkt in frames:
        try:
            pcm_parts.append(dec.decode(pkt, frame_size=UPLINK_SAMPLES))
        except Exception:
            continue
    return b"".join(pcm_parts)


def _get_sense_recognizer():
    """本地 SenseVoice（sherpa-onnx）单例；模型不在就返回 None 让调用方回落。"""
    global _sense_recognizer
    if _sense_recognizer is not None:
        return _sense_recognizer
    with _sense_lock:
        if _sense_recognizer is not None:
            return _sense_recognizer
        model = SENSE_VOICE_DIR / "model.int8.onnx"
        tokens = SENSE_VOICE_DIR / "tokens.txt"
        if not model.is_file() or not tokens.is_file():
            log(f"SenseVoice model missing in {SENSE_VOICE_DIR}")
            return None
        try:
            import sherpa_onnx
            t0 = time.monotonic()
            _sense_recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(model), tokens=str(tokens), use_itn=True, num_threads=ASR_THREADS, debug=False,
            )
            log(f"SenseVoice local ASR ready (load {(time.monotonic() - t0) * 1000:.0f}ms threads={ASR_THREADS})")
            # 预热：加载后先空解码 0.2s 静音，避免首次真实 stt 叠上首次推理初始化开销；失败不影响就绪
            tw = time.monotonic()
            try:
                stream = _sense_recognizer.create_stream()
                stream.accept_waveform(UPLINK_RATE, np.zeros(UPLINK_RATE // 5, dtype=np.float32))
                _sense_recognizer.decode_stream(stream)
                log(f"SenseVoice warmup {(time.monotonic() - tw) * 1000:.0f}ms")
            except Exception as exc:
                log(f"SenseVoice warmup failed ({type(exc).__name__}: {exc}), continuing")
        except Exception as exc:
            log(f"SenseVoice load failed: {type(exc).__name__}: {exc}")
            _sense_recognizer = None
        return _sense_recognizer


def _asr_sense_pcm(pcm: bytes, cancel_evt: threading.Event | None = None) -> str:
    rec = _get_sense_recognizer()
    if rec is None:
        raise RuntimeError("SenseVoice 不可用")
    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
    with _sense_decode_lock:
        # 预转写任务在等锁期间可能已作废：拿到锁后再查一次，作废就直接返回不占模型。
        if cancel_evt is not None and cancel_evt.is_set():
            return ""
        stream = rec.create_stream()
        stream.accept_waveform(UPLINK_RATE, samples)
        rec.decode_stream(stream)
    # 识别为空（噪声/静音误触发）是正常结果，不是模型故障：返回空串让上层安静结束，
    # 不能抛异常触发远端 ASR 回落（一次 5s+）。
    return stream.result.text.strip()


_ORIGINAL_ASR_SENSE_PCM = _asr_sense_pcm  # 单测桩掉 _asr_sense_pcm 时按旧签名（单参数）调用


def _asr_remote_wav(wav: bytes) -> str:
    raw = _bridge_post(
        "/api/voice/transcript",
        wav,
        {"Content-Type": "audio/wav", "x-voice-filename": "xiaozhi-16k.wav"},
        120,
    )
    data = json.loads(raw.decode("utf-8"))
    if not data.get("ok"):
        raise RuntimeError(str(data.get("message") or data.get("error") or "ASR 失败"))
    return str(data.get("text") or "").strip()


def _brain_reply(text: str, device_key: str) -> str:
    body = {
        "channel": "xiaozhi",
        "session_id": f"xiaozhi-{device_key}",
        "user_id": "esp32",
        "message_id": f"xz-{uuid.uuid4().hex}",
        "text": text,
    }
    # 两版请求体一样；只有地址/鉴权不同，回退开关只影响这一个客户端。
    if BRIDGE_API == "v1":
        data = _post_json("/bridge/messages", body, 160)
    else:
        data = _bridge_api_post("/messages", body, 160)
    reply = str(data.get("text") or "").strip()
    if not data.get("ok"):
        raise RuntimeError(str(data.get("message") or data.get("error") or "大脑没有回复"))
    return reply


def _get_edge_tts():
    global _edge_tts_mod, _edge_tts_tried
    if not _edge_tts_tried:
        _edge_tts_tried = True
        # 本机环境里可能有失效代理（1081/1080）；edge-tts 直连更稳也更快，只在本进程内清掉。
        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            os.environ.pop(key, None)
        try:
            import edge_tts as mod
            _edge_tts_mod = mod
        except Exception as exc:
            log(f"edge_tts unavailable ({type(exc).__name__}: {exc}), fallback to bridge TTS")
            _edge_tts_mod = None
    return _edge_tts_mod


def _resolve_kokoro_dir() -> Path | None:
    """解析 Kokoro 模型目录：允许直接指向 model.int8.onnx（或其所在目录），也兼容内部再套一层同名目录。"""
    base = KOKORO_MODEL_DIR
    if base.is_file():
        base = base.parent
    for cand in (base, base / base.name, base / "kokoro-int8-multi-lang-v1_1"):
        if (cand / "model.int8.onnx").is_file() and (cand / "voices.bin").is_file() and (cand / "tokens.txt").is_file():
            return cand
    return None


def _get_kokoro_tts():
    """本地 Kokoro（sherpa-onnx）单例；校验失败/异常只 log 一次并返回 None 让调用方回落。"""
    global _kokoro_tts, _kokoro_tried
    if _kokoro_tried:
        return _kokoro_tts
    with _kokoro_lock:
        if _kokoro_tried:
            return _kokoro_tts
        _kokoro_tried = True
        model_dir = _resolve_kokoro_dir()
        if model_dir is None:
            log(f"Kokoro model missing in {KOKORO_MODEL_DIR}, fallback to edge/bridge TTS")
            _kokoro_tts = None
            return None
        try:
            import sherpa_onnx
            t0 = time.monotonic()
            lexicons = [str(model_dir / f) for f in ("lexicon-us-en.txt", "lexicon-zh.txt") if (model_dir / f).is_file()]
            rule_fsts = [str(model_dir / f) for f in ("date-zh.fst", "number-zh.fst", "phone-zh.fst") if (model_dir / f).is_file()]
            kokoro_cfg = sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=str(model_dir / "model.int8.onnx"),
                voices=str(model_dir / "voices.bin"),
                tokens=str(model_dir / "tokens.txt"),
                lexicon=",".join(lexicons),
            )
            model_cfg = sherpa_onnx.OfflineTtsModelConfig(
                kokoro=kokoro_cfg, num_threads=KOKORO_THREADS, provider="cpu", debug=False,
            )
            cfg = sherpa_onnx.OfflineTtsConfig(
                model=model_cfg, rule_fsts=",".join(rule_fsts), max_num_sentences=1,
            )
            if not cfg.validate():
                raise RuntimeError(f"invalid OfflineTtsConfig ({model_dir})")
            tts = sherpa_onnx.OfflineTts(cfg)
            _kokoro_tts = tts
            log(f"Kokoro local TTS ready (dir={model_dir} load={(time.monotonic() - t0) * 1000:.0f}ms "
                f"threads={KOKORO_THREADS} sid={KOKORO_SID} speed={KOKORO_SPEED} sr={int(tts.sample_rate)})")
        except Exception as exc:
            log(f"Kokoro load failed ({type(exc).__name__}: {exc}), fallback to edge/bridge TTS")
            _kokoro_tts = None
        return _kokoro_tts


def _kokoro_synth_pcm(text: str) -> bytes:
    """同步合成一段文字为 24k 单声道 int16 PCM；generate() 不可中断，用锁串行避免预取并发把 CPU 打爆。"""
    tts = _get_kokoro_tts()
    if tts is None:
        raise RuntimeError("Kokoro 不可用")
    with _kokoro_synth_lock:
        audio = tts.generate(text, sid=KOKORO_SID, speed=KOKORO_SPEED)
    samples = np.asarray(audio.samples, dtype=np.float32)
    if samples.size == 0:
        raise RuntimeError("Kokoro 没有音频输出")
    pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
    return pcm


def _tts_mp3_http(text: str) -> bytes:
    token = _read_token(BRIDGE_TOKEN_FILE)
    body = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        BRIDGE_BASE + "/api/voice/speech",
        data=body,
        headers={"Content-Type": "application/json", "x-dot-bridge-token": token},
        method="POST",
    )
    with _OPENER.open(req, timeout=60) as resp:
        return resp.read()


def _clean_for_tts(text: str) -> str:
    t = text.strip()
    t = re.sub(r"```[\s\S]*?```", " ", t)
    t = re.sub(r"`([^`\n]+)`", r"\1", t)
    t = t.replace("**", "").replace("__", "")
    t = re.sub(r"(?m)^\s*#{1,6}\s*", "", t)
    t = re.sub(r"(?m)^\s*[-*+]\s+", "", t)
    t = _EMOJI_RE.sub("", t)
    t = re.sub(r"\s+", " ", t)
    return t.strip()


def _split_reply(text: str, max_chars: int = TTS_MAX_CHUNK_CHARS) -> list[str]:
    """按句拆段（短句各自成段，第一段更早出声）；超长句再按逗号拆到 ≤ max_chars。"""
    text = _clean_for_tts(text)
    if text == "":
        return []
    sentences = [p.strip() for p in re.split(r"(?<=[。！？!?；;])", text) if p.strip()]
    chunks: list[str] = []
    for sentence in sentences:
        if len(sentence) <= max_chars:
            chunks.append(sentence)
            continue
        cur = ""
        for clause in re.split(r"(?<=[，,、：:])", sentence):
            clause = clause.strip()
            if not clause:
                continue
            while len(clause) > max_chars:
                if cur:
                    chunks.append(cur)
                    cur = ""
                chunks.append(clause[:max_chars])
                clause = clause[max_chars:]
            if cur and len(cur) + len(clause) > max_chars:
                chunks.append(cur)
                cur = clause
            else:
                cur += clause
        if cur:
            chunks.append(cur)
    return chunks


class _TtsChunkStream:
    """一段文字的流式 TTS：按 XIAOZHI_TTS_BACKEND 依次尝试 edge-tts / Kokoro，出 Opus 帧放进队列。"""

    def __init__(self, text: str) -> None:
        self.text = text
        self.queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.task: asyncio.Task[None] | None = None
        self.error: Exception | None = None
        self.backend: str | None = None
        self.frames_queued = 0
        self._started = False
        self._proc: asyncio.subprocess.Process | None = None

    def start(self) -> None:
        if self._started:
            return
        self._started = True
        self.task = asyncio.create_task(self._produce())

    @staticmethod
    def _backend_order() -> list[str]:
        if TTS_BACKEND == "kokoro":
            return ["kokoro", "edge"]
        if TTS_BACKEND == "auto":
            return ["edge", "kokoro"]
        return ["edge"]

    async def _produce(self) -> None:
        try:
            for name in self._backend_order():
                self.error = None
                if name == "edge":
                    await self._produce_edge()
                else:
                    await self._produce_kokoro()
                if self.frames_queued > 0:
                    return
                log(f"tts backend={name} produced no audio ({self.error}), try next backend")
            if self.error is None:
                self.error = RuntimeError("没有可用的 TTS 后端")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.error = exc
        finally:
            try:
                self.queue.put_nowait(None)
            except Exception:
                pass

    async def _produce_edge(self) -> None:
        proc: asyncio.subprocess.Process | None = None
        feeder: asyncio.Task[None] | None = None
        feed_error: list[Exception] = []
        try:
            edge = _get_edge_tts()
            if edge is None:
                raise RuntimeError("edge_tts 不可用")
            kwargs = {"rate": TTS_RATE} if TTS_RATE else {}
            if TTS_VOLUME:
                kwargs["volume"] = TTS_VOLUME
            comm = edge.Communicate(self.text, TTS_VOICE, **kwargs)
            cmd = [
                FFMPEG, "-hide_banner", "-loglevel", "error",
                "-probesize", "32", "-analyzeduration", "0",
                "-i", "pipe:0", "-ar", str(DOWNLINK_RATE), "-ac", "1", "-f", "s16le", "pipe:1",
            ]
            proc = await asyncio.create_subprocess_exec(
                *cmd,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            self._proc = proc

            async def feed() -> None:
                sent = 0
                try:
                    async for chunk in comm.stream():
                        if chunk.get("type") != "audio":
                            continue
                        data = chunk.get("data") or b""
                        if not data:
                            continue
                        sent += len(data)
                        proc.stdin.write(data)
                        await proc.stdin.drain()
                    if sent == 0:
                        raise RuntimeError("edge-tts 没有音频输出")
                except Exception as exc:
                    feed_error.append(exc)
                finally:
                    try:
                        proc.stdin.close()
                    except Exception:
                        pass

            feeder = asyncio.create_task(feed())
            enc = _new_opus_encoder()
            buf = bytearray()
            while True:
                data = await proc.stdout.read(4096)
                if not data:
                    break
                buf.extend(data)
                while len(buf) >= DOWNLINK_FRAME_BYTES:
                    pcm = bytes(buf[:DOWNLINK_FRAME_BYTES])
                    del buf[:DOWNLINK_FRAME_BYTES]
                    if self.backend is None:
                        self.backend = "edge"
                    self.frames_queued += 1
                    await self.queue.put(enc.encode(pcm, DOWNLINK_SAMPLES))
            if buf:
                # 段尾不足 60ms 的尾音补零编成一帧，不能丢最后半帧
                if self.backend is None:
                    self.backend = "edge"
                self.frames_queued += 1
                await self.queue.put(enc.encode(bytes(buf) + b"\x00" * (DOWNLINK_FRAME_BYTES - len(buf)), DOWNLINK_SAMPLES))
            await feeder
            rc = await proc.wait()
            if feed_error:
                raise feed_error[0]
            if rc != 0:
                err = (await proc.stderr.read()).decode("utf-8", "replace")[-200:]
                raise RuntimeError(f"ffmpeg mp3->pcm 失败 rc={rc}: {err}")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.error = exc
        finally:
            if feeder is not None and not feeder.done():
                feeder.cancel()
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                except Exception:
                    pass

    async def _produce_kokoro(self) -> None:
        try:
            pcm = await asyncio.to_thread(_kokoro_synth_pcm, self.text)
            if not pcm:
                raise RuntimeError("Kokoro 没有音频输出")
            enc = _new_opus_encoder()
            frames = 0
            for off in range(0, len(pcm), DOWNLINK_FRAME_BYTES):
                chunk = pcm[off: off + DOWNLINK_FRAME_BYTES]
                if len(chunk) < DOWNLINK_FRAME_BYTES:
                    chunk = chunk + b"\x00" * (DOWNLINK_FRAME_BYTES - len(chunk))
                if self.backend is None:
                    self.backend = "kokoro"
                frames += 1
                self.frames_queued += 1
                await self.queue.put(enc.encode(chunk, DOWNLINK_SAMPLES))
            if frames == 0:
                raise RuntimeError("Kokoro 音频不足一帧")
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self.error = exc

    async def close(self) -> None:
        if self.task is not None and not self.task.done():
            self.task.cancel()
            try:
                await self.task
            except (asyncio.CancelledError, Exception):
                pass
        proc = self._proc
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass


def _clean_asr(text: str) -> str:
    t = text.strip()
    # 去掉设备可能带上的唤醒词前缀与首尾空白
    t = re.sub(r"^(你好)?(小智|查理|夏莉|查利|(?i:charlie))[，,。.!！\s]*", "", t).strip()
    return t


_VOICE_EXIT_RE = re.compile(
    r"^(退出程序|关闭程序|退出软件|关闭软件|退出应用|关闭应用|退出|关闭|退出对话|关闭对话|"
    r"退出语音|关闭语音|退出收听|停止收听|停止|停下|停|别说了|不用说了|结束|结束对话|"
    r"不聊了|退出吧|拜拜|再见|退下|你可以走了|好了)$"
)


def _is_voice_exit(text: str) -> bool:
    t = re.sub(r"[\s\u3000，。！？、,.!?~～…\"'“”‘’]+", "", text or "").lower()
    return bool(t and _VOICE_EXIT_RE.match(t))


# 纯语气词（“嗯/啊/呵/哦”等）单字或连说，几乎都是环境噪声误触发，不值得走一次 LLM。
_FILLER_CHARS = "嗯啊呵哦呃唉哎喔噢呜唔哼"
_FILLER_MAX_LEN = 3


def _is_filler_noise(text: str) -> bool:
    t = re.sub(r"[\s\u3000，。！？、,.!?~～…\"'“”‘’]+", "", text or "")
    return bool(t) and len(t) <= _FILLER_MAX_LEN and all(ch in _FILLER_CHARS for ch in t)


def _ws_path(ws) -> str:
    req = getattr(ws, "request", None)
    path = getattr(req, "path", None) if req is not None else None
    if isinstance(path, str) and path:
        return path
    path = getattr(ws, "path", "") or ""
    return path if isinstance(path, str) else ""


def _ws_headers(ws):
    """兼容 websockets 新版 ws.request.headers 与旧版 ws.request_headers。"""
    req = getattr(ws, "request", None)
    headers = getattr(req, "headers", None) if req is not None else None
    if headers is None:
        headers = getattr(ws, "request_headers", None)
    if headers is None:
        headers = getattr(ws, "headers", None)
    return headers


def _header_value(headers, name: str) -> str:
    if headers is None:
        return ""
    lower = name.lower()
    get = getattr(headers, "get", None)
    if callable(get):
        val = None
        for key in (name, lower):
            try:
                val = get(key)
            except Exception:
                val = None
            if val is not None:
                break
        if isinstance(val, bytes):
            val = val.decode("utf-8", "ignore")
        if isinstance(val, str) and val.strip():
            return val.strip()
        items = getattr(headers, "items", None)
        if callable(items):
            try:
                for k, v in items():
                    if str(k).lower() == lower and v:
                        s = v.decode("utf-8", "ignore") if isinstance(v, bytes) else str(v)
                        if s.strip():
                            return s.strip()
            except Exception:
                pass
    if isinstance(headers, (list, tuple)):
        for item in headers:
            if not isinstance(item, (list, tuple)) or len(item) < 2:
                continue
            if str(item[0]).lower() != lower:
                continue
            v = item[1]
            s = v.decode("utf-8", "ignore") if isinstance(v, bytes) else str(v)
            if s.strip():
                return s.strip()
    return ""


def sanitize_device_key(value: object) -> str:
    key = re.sub(r"[^0-9A-Za-z_-]", "", str(value or ""))[:32]
    return "" if key.lower() == "unknown" else key


def extract_ws_device_key(ws) -> str:
    """从 WS 握手请求头 Device-Id / Client-Id 取设备标识（固件握手时就有，早于 hello）。"""
    headers = _ws_headers(ws)
    for name in ("Device-Id", "Client-Id"):
        key = sanitize_device_key(_header_value(headers, name))
        if key:
            return key
    return ""


def hello_device_key(data: dict) -> str:
    """hello JSON 里的有效设备字段（无效/unknown/缺失返回 ""，不覆盖握手头结果）。"""
    for key in ("client_id", "device_id", "device"):
        cand = data.get(key)
        if isinstance(cand, dict):
            cand = cand.get("device_id") or cand.get("mac") or cand.get("client_id")
        clean = sanitize_device_key(cand)
        if clean:
            return clean
    return ""


class LimbSession:
    def __init__(self, ws) -> None:
        self.ws = ws
        self.send_lock = asyncio.Lock()
        self.session_id = uuid.uuid4().hex[:16]
        self.device_key = "unknown"
        self.decoder = opuslib.Decoder(UPLINK_RATE, 1)
        self.reply_task: asyncio.Task | None = None
        self.idle_task: asyncio.Task | None = None
        self.closing = False
        self._reset_utterance()
        self.pre_task: asyncio.Task | None = None
        self.pre_frames: list[bytes] | None = None

    def _reset_utterance(self, cancel_pre: bool = True) -> None:
        if cancel_pre:
            self._cancel_pre()
        self.tail: deque[bytes] = deque(maxlen=HEAD_START_FRAMES)
        self.frames: list[bytes] = []
        self.speech_count = 0
        self.silence_count = 0
        self.active = False
        self.hot = 0
        self.noise_floor = 0.0
        self.interrupt_hot = 0
        self.rms_sum = 0.0
        self.rms_n = 0

    def _cancel_pre(self) -> None:
        task = getattr(self, "pre_task", None)
        evt = getattr(self, "pre_cancel", None)
        if evt is not None:
            evt.set()
        if task is not None and not task.done():
            task.cancel()
        self.pre_task = None
        self.pre_frames = None
        self.pre_cancel = None

    def _start_pre(self) -> None:
        """当前语音快照提前送 ASR；结果只对同一段音频有效，音频变了就作废。"""
        if self.pre_task is not None:
            return
        frames = list(self.frames)
        evt = threading.Event()

        def worker() -> tuple[str, Exception | None]:
            pcm = _decode_frames_to_pcm(frames)
            if evt.is_set():
                return "", None  # 已作废：别去抢 ASR 锁拖慢新的预转写
            try:
                if _asr_sense_pcm is _ORIGINAL_ASR_SENSE_PCM:
                    return _asr_sense_pcm(pcm, evt), None  # 拿锁后再查作废
                return _asr_sense_pcm(pcm), None  # 单测桩函数：保持单参数签名
            except Exception as exc:
                return "", exc

        self.pre_frames = frames
        self.pre_cancel = evt
        self.pre_task = asyncio.create_task(asyncio.to_thread(worker))

    @staticmethod
    def _pre_matches(pre_frames: list[bytes] | None, frames: list[bytes]) -> bool:
        """预转写快照是 commit 音频的前缀即命中（多出来的只是尾部静音帧）。"""
        if not pre_frames or len(pre_frames) > len(frames):
            return False
        return frames[: len(pre_frames)] == pre_frames

    def _take_pre(self) -> tuple[asyncio.Task | None, list[bytes] | None]:
        task, frames = self.pre_task, self.pre_frames
        self.pre_task = None
        self.pre_frames = None
        self.pre_cancel = None
        return task, frames

    async def send_json(self, obj: dict) -> None:
        if self.closing:
            return
        try:
            async with self.send_lock:
                await self.ws.send(json.dumps(obj, ensure_ascii=False))
        except (ConnectionClosed, RuntimeError):
            self.closing = True

    async def send_bytes(self, data: bytes) -> None:
        if self.closing:
            return
        try:
            async with self.send_lock:
                await self.ws.send(data)
        except (ConnectionClosed, RuntimeError):
            self.closing = True

    def _speech_threshold(self) -> float:
        if self.noise_floor <= 0:
            return float(SILENCE_RMS_DEFAULT)
        # 底噪估计再高也不能超过硬上限，否则回声把阈值抬高后正常说话都进不来。
        return max(SILENCE_RMS_DEFAULT * 0.5, min(self.noise_floor, NOISE_FLOOR_MAX) * SIG_RATIO)

    def _is_speaking(self) -> bool:
        return self.reply_task is not None and not self.reply_task.done()

    def _interrupt_threshold(self) -> float:
        return max(self._speech_threshold() * INTERRUPT_RMS_RATIO, INTERRUPT_RMS_MIN)

    def _cancel_idle(self) -> None:
        if self.idle_task is not None and not self.idle_task.done():
            self.idle_task.cancel()
        self.idle_task = None

    def _arm_idle(self) -> None:
        self._cancel_idle()
        if IDLE_GOODBYE_S <= 0 or self.closing:
            return

        async def watch() -> None:
            try:
                await asyncio.sleep(IDLE_GOODBYE_S)
                if self.closing or self._is_speaking() or self.active:
                    return
                log(f"idle {IDLE_GOODBYE_S:.0f}s, sending goodbye session={self.session_id}")
                await self.send_json({"type": "goodbye"})
                self.closing = True
                await self.ws.close()
            except asyncio.CancelledError:
                return
            except Exception:
                return

        self.idle_task = asyncio.create_task(watch())

    async def cancel_reply(self) -> None:
        task = self.reply_task
        if task is not None and not task.done():
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        self.reply_task = None
        # 播放刚结束/被打断：播放期间可能有回声混进来，底噪估计复位重新学
        self.noise_floor = 0.0
        await self.send_json({"type": "tts", "state": "stop"})

    async def handle_frame(self, pkt: bytes) -> None:
        try:
            pcm = self.decoder.decode(pkt, frame_size=UPLINK_SAMPLES)
            rms = _pcm_rms(pcm)
        except Exception:
            return
        if not pcm:
            return
        if self._is_speaking():
            # 播放中允许打断：平时忽略麦克风残余帧（避免自家 TTS 回声打环），
            # 只有连续多帧明显高于回声基线的 RMS 才当作新一句的开头，取消当前播报。
            if rms >= self._interrupt_threshold():
                self.interrupt_hot += 1
                if self.interrupt_hot >= INTERRUPT_FRAMES:
                    log(f"barge-in during playback rms={rms} frames={self.interrupt_hot} session={self.session_id}")
                    self.interrupt_hot = 0
                    await self.cancel_reply()
                    self._reset_utterance()
                    # 触发打断的这一帧作为新一句的起点
                    self.tail.append(pkt)
                    self.hot = 1
            else:
                self.interrupt_hot = 0
            return
        self._cancel_idle()
        thr = self._speech_threshold()

        if not self.active:
            self.tail.append(pkt)
            if rms < thr * 0.8:
                if self.noise_floor <= 0:
                    self.noise_floor = float(rms)
                else:
                    self.noise_floor = 0.92 * self.noise_floor + 0.08 * rms
                # 硬上限：回声/环境噪声不能把底噪估计抬到挡住正常说话
                self.noise_floor = min(self.noise_floor, NOISE_FLOOR_MAX)
            if rms >= thr:
                self.hot += 1
                if self.hot >= BARGE_IN_FRAMES:
                    self.active = True
                    self.frames = list(self.tail)
                    self.speech_count = 1
                    self.silence_count = 0
                    self.hot = 0
                    self.rms_sum = 0.0
                    self.rms_n = 0
            else:
                self.hot = 0
            return

        self.frames.append(pkt)
        self.rms_sum += float(rms)
        self.rms_n += 1
        if rms >= thr:
            self.speech_count += 1
            self.silence_count = 0
            self._cancel_pre()  # 又开口了：旧预转写对应的音频已不是本句
        else:
            self.silence_count += 1
            if PRETRANSCRIBE_SILENCE_FRAMES > 0 and self.silence_count == PRETRANSCRIBE_SILENCE_FRAMES:
                self._start_pre()
        maxed = len(self.frames) >= MAX_UTTERANCE_FRAMES
        noise_drop = len(self.frames) >= NOISE_DROP_FRAMES and self.speech_count < MIN_SPEECH_FRAMES
        ended = (
            (self.speech_count >= MIN_SPEECH_FRAMES and self.silence_count >= SILENCE_FRAMES)
            or maxed
            or noise_drop
        )
        if not ended:
            return
        had_speech = self.speech_count >= MIN_SPEECH_FRAMES
        frames = list(self.frames)
        if not had_speech:
            # 静默丢弃也要留痕，便于以后量化 VAD 漏检了多少真实说话
            if noise_drop:
                mean_rms = self.rms_sum / self.rms_n if self.rms_n else 0.0
                log(f"noise drop frames={len(frames)} speech={self.speech_count} "
                    f"rms={mean_rms:.0f} session={self.session_id}")
            self._reset_utterance()
            return
        pre_task, pre_frames = self._take_pre()
        self._reset_utterance(cancel_pre=False)
        await self.start_reply(frames, pre_task, pre_frames)

    async def handle_listen_stop(self) -> None:
        if self.active and self.speech_count >= MIN_SPEECH_FRAMES:
            frames = list(self.frames)
            pre_task, pre_frames = self._take_pre()
            self._reset_utterance(cancel_pre=False)
            await self.start_reply(frames, pre_task, pre_frames)
        else:
            self._reset_utterance()

    async def start_reply(
        self, frames: list[bytes], pre_task: asyncio.Task | None = None, pre_frames: list[bytes] | None = None
    ) -> None:
        if self._is_speaking():
            if pre_task is not None and not pre_task.done():
                pre_task.cancel()
            return
        self._cancel_idle()

        async def runner() -> None:
            try:
                await self.process_utterance(frames, pre_task, pre_frames)
            except asyncio.CancelledError:
                pass
            finally:
                if pre_task is not None and not pre_task.done():
                    pre_task.cancel()
                self._reset_utterance()
                if not self.closing:
                    self._arm_idle()

        self.reply_task = asyncio.create_task(runner())

    async def play_chunk(self, stream: _TtsChunkStream, on_first=None) -> int:
        sent = 0
        # 按绝对截止时间节拍发帧：Windows 上 asyncio.sleep(0.06) 实际 62–64ms，
        # 逐帧 sleep 会累积 ~6% 漂移（40 帧漂 150ms），设备端 decode 队列（仅 2 个播放任务）见底就断音。
        next_send = time.perf_counter()
        while True:
            pkt = await stream.queue.get()
            if pkt is None:
                break
            if self.closing:
                break
            await self.send_bytes(pkt)
            sent += 1
            if sent == 1 and on_first is not None:
                on_first()
            next_send += FRAME_MS / 1000.0
            now = time.perf_counter()
            if next_send < now - 0.2:  # 卡住太久（合成慢/网络慢）重新对齐，别补发一串
                next_send = now
            delay = next_send - now
            if delay > 0:
                await asyncio.sleep(delay)
        if sent == 0 and stream.error is not None and not self.closing:
            log(f"streaming tts failed ({type(stream.error).__name__}: {stream.error}), fallback to bridge TTS")
            try:
                mp3 = await asyncio.to_thread(_tts_mp3_http, stream.text)
                packets = await asyncio.to_thread(_mp3_to_opus, mp3)
            except Exception as exc:
                log(f"tts chunk failed: {exc}")
                return 0
            next_send = time.perf_counter()
            for pkt in packets:
                if self.closing:
                    break
                if stream.backend is None:
                    stream.backend = "bridge"
                await self.send_bytes(pkt)
                sent += 1
                if sent == 1 and on_first is not None:
                    on_first()
                next_send += FRAME_MS / 1000.0
                now = time.perf_counter()
                if next_send < now - 0.2:
                    next_send = now
                delay = next_send - now
                if delay > 0:
                    await asyncio.sleep(delay)
        return sent

    async def process_utterance(
        self, frames: list[bytes], pre_task: asyncio.Task | None = None, pre_frames: list[bytes] | None = None
    ) -> None:
        t0 = time.monotonic()
        try:
            pcm = await asyncio.to_thread(_decode_frames_to_pcm, frames)
            if len(pcm) < 200:
                return
            t_asr = time.monotonic()
            engine = "sensevoice"
            text: str | None = None
            pre_hit = False
            if pre_task is not None and pre_frames is not None and self._pre_matches(pre_frames, frames):
                # 预转写命中：commit 时转写已就绪（耗时已藏进等静音窗口）
                try:
                    pre_text, pre_err = await pre_task
                except asyncio.CancelledError:
                    pre_text, pre_err = "", None
                if pre_err is None:
                    text = _clean_asr(pre_text)
                    pre_hit = True
                elif isinstance(pre_err, Exception):
                    log(f"SenseVoice unavailable ({type(pre_err).__name__}: {pre_err}), fallback to bridge ASR")
                    engine = "local-voice"
                    text = _clean_asr(await asyncio.to_thread(_asr_remote_wav, _pcm_to_wav(pcm)))
            elif pre_task is not None and not pre_task.done():
                pre_task.cancel()
            if text is None:
                try:
                    text = _clean_asr(await asyncio.to_thread(_asr_sense_pcm, pcm))
                except Exception as exc:
                    engine = "local-voice"
                    log(f"SenseVoice unavailable ({type(exc).__name__}: {exc}), fallback to bridge ASR")
                    text = _clean_asr(await asyncio.to_thread(_asr_remote_wav, _pcm_to_wav(pcm)))
            asr_ms = (time.monotonic() - t_asr) * 1000
            if not text:
                await self.send_json({"type": "stt", "text": ""})
                return
            log(f"stt {len(frames)} frames -> {text!r} ({engine} {asr_ms:.0f}ms"
                + (" pre" if pre_hit else "") + ")")
            update_state(last_stt_chars=len(text), last_stt_at=_iso_now())
            await self.send_json({"type": "stt", "text": text})
            if _is_filler_noise(text):
                log(f"filler noise ignored: {text!r}")
                return
            exit_after = _is_voice_exit(text)
            if exit_after:
                log(f"voice exit: {text!r}")
                reply = "好，先这样。"
                brain_ms = 0.0
            else:
                t_brain = time.monotonic()
                reply = await asyncio.to_thread(_brain_reply, text, self.device_key)
                brain_ms = (time.monotonic() - t_brain) * 1000
                reply = reply.strip()
                if not reply:
                    return
                log(f"reply {len(reply)} chars ({brain_ms:.0f}ms): {reply[:60]!r}")
            update_state(last_reply_chars=len(reply))
            t_tts = time.monotonic()
            chunks = _split_reply(reply)
            if not chunks:
                await self.send_json({"type": "tts", "state": "stop"})
                return
            streams = [_TtsChunkStream(chunk) for chunk in chunks]
            first_logged = False

            def note_first_audio(stream: _TtsChunkStream | None = None) -> None:
                nonlocal first_logged
                if first_logged:
                    return
                first_logged = True
                used = (stream.backend if stream is not None else None) or next(
                    (s.backend for s in streams if s.backend), "unknown"
                )
                log(f"tts first audio in {(time.monotonic() - t_tts) * 1000:.0f}ms "
                    f"(backend={used} voice={TTS_VOICE} rate={TTS_RATE or 'default'} chunks={len(chunks)})")

            try:
                await self.send_json({"type": "tts", "state": "start"})
                for i, stream in enumerate(streams):
                    if self.closing:
                        break
                    # 边播边预取：当前段和后面几段一起合成（段内流式，第一帧音频到就发）。
                    for j in range(i, min(len(streams), i + TTS_PREFETCH_CHUNKS)):
                        streams[j].start()
                    await self.send_json({"type": "tts", "state": "sentence_start", "text": stream.text})
                    await self.play_chunk(stream, lambda s=stream: note_first_audio(s))
                await self.send_json({"type": "tts", "state": "stop"})
                log(f"turn done in {time.monotonic() - t0:.2f}s")
                update_state(last_turn_ms=int((time.monotonic() - t0) * 1000))
                if exit_after:
                    await self.send_json({"type": "goodbye"})
                    self.closing = True
                    try:
                        await self.ws.close()
                    except Exception:
                        pass
            finally:
                for stream in streams:
                    await stream.close()
        except Exception as exc:
            log(f"turn failed: {type(exc).__name__}: {exc}")
            update_state(last_error=_state_redact(f"{type(exc).__name__}: {exc}"))
            await self.send_json({"type": "tts", "state": "stop"})


async def handler(ws) -> None:
    token_expected = _read_token(XZ_TOKEN_FILE)
    path = _ws_path(ws)
    q = urllib.parse.urlparse(path).query
    token_got = urllib.parse.parse_qs(q).get("token", [""])[0]
    if token_expected and token_got != token_expected:
        log("reject: bad token")
        await ws.close(code=1008, reason="bad token")
        return
    sess = LimbSession(ws)
    header_device = extract_ws_device_key(ws)
    if header_device:
        sess.device_key = header_device
    log(f"connected session={sess.session_id} device={sess.device_key}")
    state_session_connected(sess.session_id, sess.device_key)
    try:
        async for msg in ws:
            if isinstance(msg, (bytes, bytearray)):
                await sess.handle_frame(bytes(msg))
                continue
            try:
                data = json.loads(msg)
            except Exception:
                continue
            mtype = str(data.get("type") or "")
            state = str(data.get("state") or "")
            if mtype == "hello":
                cand_device = hello_device_key(data)
                if cand_device:
                    sess.device_key = cand_device
                await sess.send_json({
                    "type": "hello",
                    "id": sess.session_id,
                    "session_id": sess.session_id,
                    "transport": "websocket",
                    "protocol_version": "1",
                    "audio_params": {
                        "format": "opus",
                        "sample_rate": DOWNLINK_RATE,
                        "channels": 1,
                        "frame_duration": FRAME_MS,
                    },
                })
                sess._arm_idle()
                sess.noise_floor = 0.0  # 新会话/重新握手：底噪重新学，别沿用上一轮的估计
                state_session_device(sess.session_id, sess.device_key)
                log(f"hello session={sess.session_id} device={sess.device_key}")
            elif mtype == "listen":
                if state in ("start", "detect"):
                    sess._cancel_idle()
                    if state == "start":
                        sess._reset_utterance()
                elif state == "stop":
                    await sess.handle_listen_stop()
            elif mtype == "abort":
                await sess.cancel_reply()
                sess._reset_utterance()
            elif mtype == "ping":
                await sess.send_json({"type": "pong"})
    except ConnectionClosed:
        pass
    except Exception as exc:
        log(f"connection error: {type(exc).__name__}: {exc}")
        update_state(last_error=_state_redact(f"{type(exc).__name__}: {exc}"))
    finally:
        sess.closing = True
        sess._cancel_idle()
        if sess.reply_task is not None and not sess.reply_task.done():
            sess.reply_task.cancel()
        state_session_disconnected(sess.session_id)
        close_code = getattr(ws, "close_code", None)
        close_reason = getattr(ws, "close_reason", "") or ""
        log(f"disconnected session={sess.session_id} close={close_code}"
            + (f" reason={close_reason}" if close_reason else ""))


async def _heartbeat_loop() -> None:
    while True:
        await asyncio.sleep(STATE_HEARTBEAT_S)
        try:
            update_state()
        except Exception:
            pass


async def main() -> None:
    host = os.environ.get("XIAOZHI_LIMB_HOST", "127.0.0.1")
    port = int(os.environ.get("XIAOZHI_LIMB_PORT", "18801"))
    # 预热本地中文 ASR（SenseVoice）与 edge-tts 模块：首次识别/首句合成不再临时加载模型和 import
    await asyncio.to_thread(_get_sense_recognizer)
    await asyncio.to_thread(_get_edge_tts)
    if TTS_BACKEND == "kokoro":
        # 只有显式选 Kokoro 才预热（加载 3–9s、内存 +300MB）；edge/auto 保持懒加载不拖慢默认启动
        await asyncio.to_thread(_get_kokoro_tts)
    update_state()
    log(f"tts config voice={TTS_VOICE} rate={TTS_RATE or 'default'} backend={TTS_BACKEND} config={TTS_CONFIG_FILE}")
    heartbeat_task = asyncio.create_task(_heartbeat_loop())
    try:
        async with serve(handler, host, port, max_size=4 * 1024 * 1024, ping_interval=30, ping_timeout=90):
            log(f"listening on ws://{host}:{port}/ws/xiaozhi")
            await asyncio.Future()
    finally:
        heartbeat_task.cancel()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        sys.exit(0)
