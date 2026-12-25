#!/usr/bin/env python3
"""离线唤醒监听 helper（ZAI-6）：本机 16kHz 单声道采音 + VAD 切段 + 本地 faster-whisper 离线转写。

不联网下载模型（HF_HUB_OFFLINE=1 + local_files_only=True）；sounddevice / faster_whisper
都在真正运行的函数里才 import，所以 import 本模块或调用纯函数不需要声卡和模型。

用法（由 dot-core 的 bridge/wake-controller.ts 以子进程调用）：
  python -I wake-listener.py                 常驻监听，stdout 逐行输出 JSON：
                                             {"type":"ready"} / {"type":"transcript","text":"...","at":<ms>}
                                             / {"type":"heartbeat","at":<ms>} / {"type":"error","error":"..."}
                                             从 stdin 收 {"cmd":"stop"} 或 EOF 时干净退出（退出码 0）。
  python -I wake-listener.py --transcribe-wav <wav路径>
                                             不采麦，离线转写给定 wav，输出一行 {"text":"..."}。
  python -I wake-listener.py --help          显示帮助。

注意：本 helper 只负责「听音转文字」；唤醒词/打断词判断统一在 TS（bridge/wake-session.ts）里做。
"""

import json
import os
import sys
import time

import numpy as np

_PROXY_KEYS = ("ALL_PROXY", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")

DEFAULT_WAKE_KEYWORDS = ("你好查理", "嗨查理", "查理", "charlie", "小查")
DEFAULT_BARGEIN_KEYWORDS = ("停一下", "别说了", "停止播放", "停止朗读", "打断", "安静", "别念了", "别讲了")

USAGE = (
    "用法: python -I wake-listener.py [--transcribe-wav <wav>] [--help]\n"
    "\n"
    "默认                   启动本机离线唤醒监听（16kHz 单声道），stdout 逐行输出 JSON：\n"
    '                       {"type":"ready"} / {"type":"transcript","text":"...","at":<ms>}\n'
    '                       / {"type":"heartbeat","at":<ms>} / {"type":"error","error":"..."}\n'
    '                       从 stdin 收 {"cmd":"stop"} 或 EOF 时退出。\n'
    "--transcribe-wav <wav> 离线转写给定 wav 文件，stdout 输出一行 {\"text\":\"...\"}。\n"
    "--help                 显示本帮助。\n"
)


def _reconfigure_stdio():
    for stream in (sys.stdout, sys.stderr, sys.stdin):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


_reconfigure_stdio()


def _env(name, default=None):
    val = os.environ.get(name)
    if val is not None and str(val).strip() != "":
        return str(val).strip()
    return default


def clear_proxy_env(env=None):
    """清掉本机残留的失效代理（1081/1080），防 huggingface_hub/httpx 导入或联网时连错地方。"""
    target = os.environ if env is None else env
    for k in _PROXY_KEYS:
        target.pop(k, None)


def out(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


def _now_ms():
    return int(time.time() * 1000)


def normalize_text(text):
    """去空白标点转小写，只留字母/数字/汉字，用于子串匹配。"""
    return "".join(ch for ch in str(text or "").lower() if ch.isalnum())


def _match_any(text, keywords, defaults):
    norm = normalize_text(text)
    if not norm:
        return False
    kws = defaults if keywords is None else keywords
    for kw in kws:
        k = normalize_text(kw)
        if k and k in norm:
            return True
    return False


def is_wake_phrase(text, keywords=None):
    """文本是否包含唤醒词（默认 你好查理/嗨查理/查理/charlie/小查）。"""
    return _match_any(text, keywords, DEFAULT_WAKE_KEYWORDS)


def is_bargein_phrase(text, keywords=None):
    """文本是否包含打断词（停一下/别说了/停止播放/停止朗读/打断/安静/别念了/别讲了）。"""
    return _match_any(text, keywords, DEFAULT_BARGEIN_KEYWORDS)


class SpeechSegmenter:
    """能量阈值 VAD 切段：累计静音达 silence_ms 且语音时长 >= min_speech_ms 才产出。

    feed(samples) 接受任意长度一维 float32 或 int16 数组，返回本次新切出的语音段列表
    （numpy float32 一维数组）；过短噪声段丢弃；单段语音超过 max_segment_ms 强制切出；
    flush() 结束收尾，把还在缓冲里的有效语音段产出。
    """

    def __init__(
        self,
        sample_rate=16000,
        silence_ms=600,
        min_speech_ms=250,
        max_segment_ms=5000,
        threshold=0.015,
    ):
        self.sample_rate = int(sample_rate)
        self.silence_samples = max(1, int(self.sample_rate * silence_ms / 1000))
        self.min_speech_samples = max(1, int(self.sample_rate * min_speech_ms / 1000))
        self.max_segment_samples = max(1, int(self.sample_rate * max_segment_ms / 1000))
        self.threshold = float(threshold)
        self.frame_len = max(1, int(self.sample_rate * 0.02))  # 20ms 一帧
        self._reset()

    def _reset(self):
        self._in_speech = False
        self._chunks = []
        self._speech_len = 0
        self._silence_len = 0

    def _take(self):
        seg = np.concatenate(self._chunks) if self._chunks else np.zeros(0, dtype=np.float32)
        speech_len = self._speech_len
        self._reset()
        return seg, speech_len

    def feed(self, samples):
        raw = np.asarray(samples)
        if raw.ndim != 1:
            raw = raw.reshape(-1)
        if raw.size == 0:
            return []
        if raw.dtype.kind in ("i", "u"):
            arr = raw.astype(np.float32) / 32768.0
        else:
            arr = raw.astype(np.float32, copy=False)

        produced = []
        pos = 0
        total = arr.size
        while pos < total:
            frame = arr[pos:pos + self.frame_len]
            pos += frame.size
            is_speech = float(np.max(np.abs(frame))) >= self.threshold

            if is_speech:
                if not self._in_speech:
                    self._in_speech = True
                    self._chunks = []
                    self._speech_len = 0
                    self._silence_len = 0
                self._chunks.append(frame)
                self._speech_len += frame.size
                self._silence_len = 0
            elif self._in_speech:
                self._chunks.append(frame)
                self._silence_len += frame.size
                if self._silence_len >= self.silence_samples:
                    seg, speech_len = self._take()
                    if speech_len >= self.min_speech_samples:
                        produced.append(seg)
                    continue

            if self._in_speech and self._speech_len >= self.max_segment_samples:
                seg, speech_len = self._take()
                if speech_len >= self.min_speech_samples:
                    produced.append(seg)
        return produced

    def flush(self):
        produced = []
        if self._in_speech:
            seg, speech_len = self._take()
            if speech_len >= self.min_speech_samples:
                produced.append(seg)
        return produced


def load_model(model_name=None):
    """加载本地 faster-whisper 模型：绝不联网下载（HF_HUB_OFFLINE + local_files_only）。"""
    clear_proxy_env()
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["TRANSFORMERS_OFFLINE"] = "1"
    from faster_whisper import WhisperModel

    name = model_name or _env("CHARLIE_WAKE_MODEL") or _env("CHARLIE_ASR_MODEL") or "small"
    return WhisperModel(name, device="cpu", compute_type="int8", local_files_only=True)


def transcribe_audio(model, audio):
    segments, _info = model.transcribe(audio, language="zh")
    return "".join(seg.text for seg in segments).strip()


def do_transcribe_wav(wav_path):
    clear_proxy_env()
    model = load_model()
    text = transcribe_audio(model, wav_path)
    out({"text": text})
    return 0


def do_listen():
    """常驻监听：sounddevice 采音 → SpeechSegmenter 切段 → faster-whisper 离线转写 → stdout JSON 行。"""
    clear_proxy_env()
    import queue
    import threading

    import sounddevice as sd

    model = load_model()

    stop = threading.Event()

    def _watch_stdin():
        try:
            for line in sys.stdin:
                line = line.strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except Exception:
                    continue
                if isinstance(msg, dict) and msg.get("cmd") == "stop":
                    break
        except Exception:
            pass
        finally:
            stop.set()

    threading.Thread(target=_watch_stdin, name="wake-stdin", daemon=True).start()

    blocks = queue.Queue(maxsize=200)

    def _callback(indata, frames, time_info, status):  # noqa: ARG001
        try:
            blocks.put_nowait(np.asarray(indata, dtype=np.float32).reshape(-1).copy())
        except queue.Full:
            pass

    segmenter = SpeechSegmenter(sample_rate=16000)
    last_hb = time.monotonic()

    def _maybe_heartbeat():
        nonlocal last_hb
        now = time.monotonic()
        if now - last_hb >= 30.0:
            last_hb = now
            out({"type": "heartbeat", "at": _now_ms()})

    def _handle_segment(audio):
        try:
            text = transcribe_audio(model, audio)
        except Exception as e:  # noqa: BLE001
            out({"type": "error", "error": f"{type(e).__name__}: {e}"})
            return
        if text:
            out({"type": "transcript", "text": text, "at": _now_ms()})

    out({"type": "ready"})
    with sd.InputStream(
        samplerate=16000,
        channels=1,
        dtype="float32",
        blocksize=1024,
        callback=_callback,
    ):
        while not stop.is_set():
            _maybe_heartbeat()
            try:
                chunk = blocks.get(timeout=0.2)
            except queue.Empty:
                continue
            for seg in segmenter.feed(chunk):
                _handle_segment(seg)
                _maybe_heartbeat()
    for seg in segmenter.flush():
        _handle_segment(seg)
    return 0


def main(argv=None):
    args = list(sys.argv[1:] if argv is None else argv)
    if len(args) == 0:
        return do_listen()
    first = args[0]
    if first in ("-h", "--help"):
        print(USAGE, end="", flush=True)
        return 0
    if first == "--transcribe-wav":
        if len(args) < 2 or str(args[1]).strip() == "":
            out({"type": "error", "error": "缺少 wav 路径"})
            return 2
        return do_transcribe_wav(args[1])
    out({"type": "error", "error": f"未知参数: {first}"})
    return 2


if __name__ == "__main__":
    try:
        _code = main()
    except Exception as _e:  # noqa: BLE001
        out({"type": "error", "error": f"{type(_e).__name__}: {_e}"})
        _code = 5
    try:
        sys.stdout.flush()
    except Exception:
        pass
    sys.exit(_code)
