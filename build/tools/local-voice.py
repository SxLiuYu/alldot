"""本地免费语音 helper：TTS 用 edge-tts，ASR 用 faster-whisper（本机 CPU）。

不依赖任何 API key，也不依赖外部服务器。被 dot-core 的 local-voice.ts 以子进程调用。
用法（由 local-voice.ts 拼参数，不直接给用户用）：
  python local-voice.py tts <输出mp3路径> <文本>
  python local-voice.py asr <音频文件路径>
  python local-voice.py worker
输出：stdout 最后一行 JSON {"ok":true,...}，失败 {"ok":false,"error":"..."}。

worker 模式：常驻进程，import edge_tts 只做一次；从 stdin 按行读 JSON 请求
  {"id":..., "text":..., "out":..., "voice":..., "rate":..., "pitch":..., "volume":...}
每行处理完立刻向 stdout 写一行 JSON 响应（带原 id 与 ok/error/bytes/engine/ms），
直到 stdin 关闭退出。单次 tts/asr 子命令保留，供回落与 ASR 用。

TTS 可选环境变量（旧名 ALLDOT_TTS_* / ALLDOT_HF_ENDPOINT / ALLDOT_ASR_MODEL 仍兼容，CHARLIE_* 优先）：
  CHARLIE_TTS_VOICE   音色（默认 zh-CN-XiaoxiaoNeural）
  CHARLIE_TTS_RATE    语速（如 +10%；空=回落 ALLDOT_TTS_RATE 或默认）
  CHARLIE_TTS_PITCH   音高（如 +2Hz；空=回落 ALLDOT_TTS_PITCH 或默认）
  CHARLIE_TTS_VOLUME  音量（如 +0%；空=回落 ALLDOT_TTS_VOLUME 或默认）
"""

import json
import os
import sys
import time


def _env(name, default=None, source=None):
    """读 CHARLIE_* 环境变量；未设置或空串时回落改名前的 ALLDOT_*，都没有再给 default。"""
    env = os.environ if source is None else source
    legacy = name.replace("CHARLIE_", "ALLDOT_", 1)
    keys = (name, legacy) if legacy != name else (name,)
    for key in keys:
        val = env.get(key)
        if val is not None and str(val).strip() != "":
            return val
    return default


# huggingface.co 在本机连不上（2026-12 实测 ConnectTimeout），模型只能走镜像；
# CHARLIE_HF_ENDPOINT（旧名 ALLDOT_HF_ENDPOINT）可覆盖。必须在 import faster_whisper 之前设好，它读 env 决定去哪个 Hub。
os.environ.setdefault("HF_ENDPOINT", _env("CHARLIE_HF_ENDPOINT", "https://hf-mirror.com"))

sys.stdout.reconfigure(encoding="utf-8", errors="replace")
sys.stderr.reconfigure(encoding="utf-8", errors="replace")
# Windows 上 stdin 默认是本地代码页（cp936），Node 写的是 utf-8；不显式改会解码失败/乱码。
sys.stdin.reconfigure(encoding="utf-8", errors="replace")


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
        ("CHARLIE_TTS_RATE", "rate"),
        ("CHARLIE_TTS_PITCH", "pitch"),
        ("CHARLIE_TTS_VOLUME", "volume"),
    ):
        val = str(_env(env_name, "", source) or "").strip()
        if val:
            opts[key] = val
    return opts


def do_tts(out_path, text):
    # edge-tts 直连更稳也更快；本机环境里残留的失效代理会让 trust_env 请求连错地方。
    clear_proxy_env()
    import asyncio
    import edge_tts

    async def go():
        # zh-CN 女声，免费；音色/语速可由调用方通过 CHARLIE_TTS_* 环境变量覆盖。
        voice = _env("CHARLIE_TTS_VOICE", "zh-CN-XiaoxiaoNeural")
        await edge_tts.Communicate(text, voice, **tts_options()).save(out_path)

    asyncio.run(go())
    size = os.path.getsize(out_path) if os.path.exists(out_path) else 0
    if size == 0:
        out({"ok": False, "error": "TTS 输出为空"})
        return 4
    out({"ok": True, "bytes": size, "engine": "edge-tts"})
    return 0


def worker_tts_options(req):
    """worker 请求里的 voice/rate/pitch/volume 优先于环境变量；rate 等显式空串表示用默认。"""
    opts = tts_options()
    for key in ("rate", "pitch", "volume"):
        if key in req:
            val = str(req.get(key) or "").strip()
            if val:
                opts[key] = val
            else:
                opts.pop(key, None)
    voice = str(req.get("voice") or "").strip() or _env("CHARLIE_TTS_VOICE", "zh-CN-XiaoxiaoNeural")
    return voice, opts


async def _worker_tts(edge_tts, text, voice, opts, out_path):
    await edge_tts.Communicate(text, voice, **opts).save(out_path)


def do_worker():
    """常驻 TTS：import edge_tts 只做一次（每次冷启动约 1.5s），之后逐行处理请求。"""
    clear_proxy_env()
    import asyncio
    import edge_tts

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        req_id = None
        started = time.monotonic()
        try:
            req = json.loads(line)
            req_id = req.get("id")
            out_path = str(req.get("out") or "")
            text = str(req.get("text") or "")
            if not out_path or not text:
                out({"id": req_id, "ok": False, "error": "缺少 out 或 text"})
                continue
            voice, opts = worker_tts_options(req)
            loop.run_until_complete(_worker_tts(edge_tts, text, voice, opts, out_path))
            size = os.path.getsize(out_path) if os.path.exists(out_path) else 0
            if size == 0:
                out({"id": req_id, "ok": False, "error": "TTS 输出为空"})
                continue
            out({
                "id": req_id,
                "ok": True,
                "bytes": size,
                "engine": "edge-tts",
                "ms": int((time.monotonic() - started) * 1000),
            })
        except Exception as e:  # noqa: BLE001
            # 单条失败不退出 worker；回错误行让调用方决定是否回落单次路径。
            out({"id": req_id, "ok": False, "error": f"{type(e).__name__}: {e}"})
    return 0


def do_asr(audio_path):
    # huggingface_hub 导入时会按环境里的 ALL_PROXY/HTTP_PROXY 建 httpx 客户端；
    # 本机残留的失效代理（1081/1080）会让纯本地 Whisper 直接 ImportError（2026-12-19 踩到）。
    # ASR 用本机缓存模型，不需要代理，进函数先清掉，不影响 TTS 走网络。
    clear_proxy_env()
    from faster_whisper import WhisperModel

    model_name = _env("CHARLIE_ASR_MODEL", "small")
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
    if len(args) >= 1 and args[0] == "worker":
        return do_worker()
    if len(args) < 2:
        out({"ok": False, "error": "用法: local-voice.py tts <out> <text> | asr <audio> | worker"})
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
