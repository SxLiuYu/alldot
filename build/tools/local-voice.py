"""本地免费语音 helper：TTS 用 edge-tts，ASR 用 faster-whisper（本机 CPU）。

不依赖任何 API key，也不依赖外部服务器。被 dot-core 的 local-voice.ts 以子进程调用。
用法（由 local-voice.ts 拼参数，不直接给用户用）：
  python local-voice.py tts <输出mp3路径> <文本>
  python local-voice.py asr <音频文件路径>
输出：stdout 最后一行 JSON {"ok":true,...}，失败 {"ok":false,"error":"..."}。

TTS 可选环境变量：
  ALLDOT_TTS_VOICE   音色（默认 zh-CN-XiaoxiaoNeural）
  ALLDOT_TTS_RATE    语速（如 +10%；空=默认）
  ALLDOT_TTS_PITCH   音高（如 +2Hz；空=默认）
  ALLDOT_TTS_VOLUME  音量（如 +0%；空=默认）
"""

import json
import os
import sys

# huggingface.co 在本机连不上（2026-12 实测 ConnectTimeout），模型只能走镜像；
# ALLDOT_HF_ENDPOINT 可覆盖。必须在 import faster_whisper 之前设好，它读 env 决定去哪个 Hub。
os.environ.setdefault("HF_ENDPOINT", os.environ.get("ALLDOT_HF_ENDPOINT", "https://hf-mirror.com"))

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def out(obj):
    print(json.dumps(obj, ensure_ascii=False), flush=True)


_PROXY_KEYS = ("ALL_PROXY", "all_proxy", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")


def clear_proxy_env(env=None):
    """清掉本机残留的失效代理（1081/1080），避免 trust_env 的请求连错地方。"""
    target = os.environ if env is None else env
    for k in _PROXY_KEYS:
        target.pop(k, None)


def tts_options(env=None):
    """从环境变量读 edge-tts 可选参数（rate/pitch/volume）；空串不传，保持默认。"""
    source = os.environ if env is None else env
    opts = {}
    for env_name, key in (
        ("ALLDOT_TTS_RATE", "rate"),
        ("ALLDOT_TTS_PITCH", "pitch"),
        ("ALLDOT_TTS_VOLUME", "volume"),
    ):
        val = str(source.get(env_name) or "").strip()
        if val:
            opts[key] = val
    return opts


def do_tts(out_path, text):
    # edge-tts 直连更稳也更快；本机环境里残留的失效代理会让 trust_env 请求连错地方。
    clear_proxy_env()
    import asyncio
    import edge_tts

    async def go():
        # zh-CN 女声，免费；音色/语速可由调用方通过 ALLDOT_TTS_* 环境变量覆盖。
        voice = os.environ.get("ALLDOT_TTS_VOICE") or "zh-CN-XiaoxiaoNeural"
        await edge_tts.Communicate(text, voice, **tts_options()).save(out_path)

    asyncio.run(go())
    size = os.path.getsize(out_path) if os.path.exists(out_path) else 0
    if size == 0:
        out({"ok": False, "error": "TTS 输出为空"})
        return 4
    out({"ok": True, "bytes": size, "engine": "edge-tts"})
    return 0


def do_asr(audio_path):
    # huggingface_hub 导入时会按环境里的 ALL_PROXY/HTTP_PROXY 建 httpx 客户端；
    # 本机残留的失效代理（1081/1080）会让纯本地 Whisper 直接 ImportError（2026-12-19 踩到）。
    # ASR 用本机缓存模型，不需要代理，进函数先清掉，不影响 TTS 走网络。
    clear_proxy_env()
    from faster_whisper import WhisperModel

    model_name = os.environ.get("ALLDOT_ASR_MODEL", "small")
    model = WhisperModel(model_name, device="cpu", compute_type="int8")
    segments, info = model.transcribe(audio_path, language="zh")
    text = "".join(seg.text for seg in segments).strip()
    if text == "":
        out({"ok": False, "error": "ASR 返回空文本"})
        return 4
    out({"ok": True, "text": text, "engine": "faster-whisper", "model": model_name})
    return 0


def main():
    args = sys.argv[1:]
    if len(args) < 2:
        out({"ok": False, "error": "用法: local-voice.py tts <out> <text> | asr <audio>"})
        return 2
    mode = args[0]
    if mode == "tts" and len(args) >= 3:
        return do_tts(args[1], args[2])
    if mode == "asr":
        return do_asr(args[1])
    out({"ok": False, "error": f"未知模式或参数不足: {mode}"})
    return 2


if __name__ == "__main__":
    try:
        code = main()
    except Exception as e:  # noqa: BLE001
        out({"ok": False, "error": f"{type(e).__name__}: {e}"})
        code = 5
    sys.stdout.flush()
    os._exit(code)
