#!/usr/bin/env python3
"""xiaozhi_limb 最小自测：TTS 配置优先级 + WS 握手设备头提取 + hello 覆盖。

跑法：python -I -m unittest build/tools/xiaozhi_limb.test.py
（不连外部 ws、不发大脑请求、不碰状态文件；用 importlib 按路径加载，避免 build/tools/email.py 遮蔽 stdlib email。）
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import numpy as np
import opuslib

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("xiaozhi_limb_under_test", HERE / "xiaozhi_limb.py")
assert SPEC is not None and SPEC.loader is not None
limb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(limb)


class TtsConfigTest(unittest.TestCase):
    def _write(self, root: Path, content: object) -> Path:
        p = root / "config.json"
        if isinstance(content, str):
            p.write_text(content, encoding="utf-8")
        else:
            p.write_text(json.dumps(content, ensure_ascii=False), encoding="utf-8")
        return p

    def test_config_used_when_env_unset(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({}, cfg), ("zh-CN-XiaoyiNeural", "+10%"))

    def test_env_overrides_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            env = {"XIAOZHI_TTS_VOICE": "zh-CN-YunxiNeural", "XIAOZHI_TTS_RATE": "-5%"}
            self.assertEqual(limb.resolve_tts_voice_rate(env, cfg), ("zh-CN-YunxiNeural", "-5%"))

    def test_env_empty_rate_means_edge_default(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({"XIAOZHI_TTS_RATE": ""}, cfg),
                             ("zh-CN-XiaoyiNeural", ""))

    def test_alldot_voice_env_still_wins_over_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({"ALLDOT_TTS_VOICE": "zh-CN-YunxiNeural"}, cfg),
                             ("zh-CN-YunxiNeural", "+10%"))

    def test_config_rate_empty_means_edge_default(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": ""}})
            self.assertEqual(limb.resolve_tts_voice_rate({}, cfg), ("zh-CN-XiaoyiNeural", ""))

    def test_missing_config_falls_back_to_defaults(self) -> None:
        cfg = Path(tempfile.gettempdir()) / "xiaozhi-limb-no-such-config.json"
        self.assertEqual(limb.resolve_tts_voice_rate({}, cfg),
                         (limb.DEFAULT_TTS_VOICE, limb.DEFAULT_TTS_RATE))
        self.assertEqual(limb.DEFAULT_TTS_VOICE, "zh-CN-XiaoxiaoNeural")
        self.assertEqual(limb.DEFAULT_TTS_RATE, "+35%")

    def test_invalid_config_falls_back(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            for bad in ("{not json", [], {"voice": "nope"}, {"voice": {"voice": "", "rate": ""}},
                        {"voice": {"voice": "bad voice!!", "rate": "fast"}},
                        {"voice": {"voice": 123, "rate": 10}}):
                cfg = self._write(root, bad)
                # 空串 rate 是合法「edge 默认」；voice 空串/非法回退晓晓
                expected_rate = "" if isinstance(bad, dict) and isinstance(bad.get("voice"), dict) \
                    and bad["voice"].get("rate") == "" else limb.DEFAULT_TTS_RATE
                self.assertEqual(limb.resolve_tts_voice_rate({}, cfg),
                                 (limb.DEFAULT_TTS_VOICE, expected_rate), msg=str(bad))

    def test_dot_config_file_env_override(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            env = {"DOT_CONFIG_FILE": str(cfg)}
            self.assertEqual(limb.resolve_dot_config_file(env), cfg)
            self.assertEqual(limb.resolve_tts_voice_rate(env), ("zh-CN-XiaoyiNeural", "+10%"))
        self.assertEqual(limb.resolve_dot_config_file({}).parts[-3:], (".allbot", "dot", "config.json"))


class DeviceIdentityTest(unittest.TestCase):
    def test_new_style_request_headers(self) -> None:
        from websockets.datastructures import Headers
        from websockets.http11 import Request
        req = Request("/ws/xiaozhi?token=t", Headers([("Device-Id", "AA:BB:CC:DD:EE:FF")]))
        ws = SimpleNamespace(request=req)
        self.assertEqual(limb.extract_ws_device_key(ws), "AABBCCDDEEFF")
        self.assertEqual(limb._ws_path(ws), "/ws/xiaozhi?token=t")

    def test_client_id_header_fallback(self) -> None:
        from websockets.datastructures import Headers
        ws = SimpleNamespace(request=SimpleNamespace(path="/ws", headers=Headers([("Client-Id", "cli-123")])))
        self.assertEqual(limb.extract_ws_device_key(ws), "cli-123")

    def test_old_style_request_headers_and_path(self) -> None:
        ws = SimpleNamespace(request_headers={"device-id": "AA:BB:CC"}, path="/ws/xiaozhi?token=t")
        self.assertEqual(limb.extract_ws_device_key(ws), "AABBCC")
        self.assertEqual(limb._ws_path(ws), "/ws/xiaozhi?token=t")

    def test_list_headers_and_missing_safe(self) -> None:
        ws = SimpleNamespace(request_headers=[("Device-Id", "dev-9")])
        self.assertEqual(limb.extract_ws_device_key(ws), "dev-9")
        self.assertEqual(limb.extract_ws_device_key(SimpleNamespace()), "")
        self.assertEqual(limb.extract_ws_device_key(SimpleNamespace(request=None, request_headers=None)), "")
        self.assertEqual(limb._ws_path(SimpleNamespace()), "")

    def test_sanitize_truncate_and_unknown(self) -> None:
        self.assertEqual(limb.sanitize_device_key("unknown"), "")
        self.assertEqual(limb.sanitize_device_key("UNKNOWN"), "")
        self.assertEqual(limb.sanitize_device_key("a" * 40), "a" * 32)
        self.assertEqual(limb.sanitize_device_key("  "), "")

    def test_hello_overrides_only_with_valid_device(self) -> None:
        self.assertEqual(limb.hello_device_key({"client_id": "cli-1"}), "cli-1")
        self.assertEqual(limb.hello_device_key({"device": {"mac": "AA:BB:CC"}}), "AABBCC")
        self.assertEqual(limb.hello_device_key({"device_id": "unknown"}), "")
        self.assertEqual(limb.hello_device_key({"hello": 1}), "")
        self.assertEqual(limb.hello_device_key({"device": {}}), "")


class HandlerIntegrationTest(unittest.IsolatedAsyncioTestCase):
    async def _run_handler(self, hello: dict) -> tuple[dict, list[dict]]:
        from websockets.datastructures import Headers
        from types import SimpleNamespace as NS
        with tempfile.TemporaryDirectory() as d:
            old_state, old_token = limb.STATE_FILE, limb.XZ_TOKEN_FILE
            limb.STATE_FILE = Path(d) / "state.json"
            limb.XZ_TOKEN_FILE = Path(d) / "no-token"
            sent: list[dict] = []
            try:
                class FakeWs:
                    request = NS(path="/ws/xiaozhi", headers=Headers([("Device-Id", "AA:BB:CC")]))
                    close_code = None
                    close_reason = ""

                    def __init__(self) -> None:
                        self.msgs = [json.dumps(hello)]

                    def __aiter__(self):
                        return self

                    async def __anext__(self):
                        if not self.msgs:
                            raise StopAsyncIteration
                        return self.msgs.pop(0)

                    async def send(self, data):
                        sent.append(json.loads(data))

                    async def close(self, **kwargs):
                        pass

                await limb.handler(FakeWs())
                state = json.loads(limb.STATE_FILE.read_text(encoding="utf-8"))
                return state, sent
            finally:
                limb.STATE_FILE, limb.XZ_TOKEN_FILE = old_state, old_token

    async def test_header_device_reaches_state_before_and_without_hello_device(self) -> None:
        state, sent = await self._run_handler({"type": "hello"})
        self.assertEqual(state["device_key"], "AABBCC")
        self.assertTrue(any(m.get("type") == "hello" for m in sent))

    async def test_valid_hello_device_overrides_header(self) -> None:
        state, _ = await self._run_handler({"type": "hello", "client_id": "cli-9"})
        self.assertEqual(state["device_key"], "cli-9")

    async def test_invalid_hello_device_keeps_header(self) -> None:
        state, _ = await self._run_handler({"type": "hello", "device_id": "unknown"})
        self.assertEqual(state["device_key"], "AABBCC")


class _FakeWs:
    def __init__(self) -> None:
        self.sent: list[object] = []

    async def send(self, data) -> None:
        self.sent.append(json.loads(data) if isinstance(data, str) else data)


def _tone_stream(segments: list[tuple[int, int]], freq: float = 300.0) -> list[bytes]:
    """按 (振幅, 帧数) 段生成同一编码器流的 60ms 16k 单声道 Opus 帧（解码 RMS ≈ amp*0.67）。"""
    enc = opuslib.Encoder(limb.UPLINK_RATE, 1, opuslib.APPLICATION_VOIP)
    t = np.arange(limb.UPLINK_SAMPLES) / limb.UPLINK_RATE
    pkts: list[bytes] = []
    for amp, count in segments:
        pcm = (amp * np.sin(2 * np.pi * freq * t)).astype("<i2").tobytes()
        pkts.extend(enc.encode(pcm, limb.UPLINK_SAMPLES) for _ in range(count))
    return pkts


def _tone_pkt(amp: int, freq: float = 300.0) -> bytes:
    return _tone_stream([(amp, 1)], freq)[0]


def _tts_stop_sent(ws: _FakeWs) -> bool:
    return any(isinstance(m, dict) and m.get("type") == "tts" and m.get("state") == "stop" for m in ws.sent)


class PlaybackInterruptTest(unittest.IsolatedAsyncioTestCase):
    """播放中允许打断：低 RMS 忽略，高 RMS 连续帧触发 cancel_reply 并开始新一句。"""

    def _speaking_session(self) -> tuple[limb.LimbSession, _FakeWs, asyncio.Task]:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)

        async def hang() -> None:
            await asyncio.sleep(30)

        task = asyncio.create_task(hang())
        sess.reply_task = task
        return sess, ws, task

    async def _cleanup(self, task: asyncio.Task) -> None:
        if not task.done():
            task.cancel()
        try:
            await task
        except (asyncio.CancelledError, Exception):
            pass

    async def test_low_rms_during_playback_does_not_interrupt(self) -> None:
        sess, ws, task = self._speaking_session()
        try:
            low = _tone_pkt(200)  # 解码后 RMS 约 120，低于普通起始阈值
            for _ in range(12):
                await sess.handle_frame(low)
            self.assertFalse(task.cancelled())
            self.assertFalse(_tts_stop_sent(ws))
            self.assertFalse(sess.active)
        finally:
            await self._cleanup(task)

    async def test_high_rms_frames_interrupt_and_start_new_utterance(self) -> None:
        sess, ws, task = self._speaking_session()
        try:
            high = _tone_pkt(8000)
            for _ in range(limb.INTERRUPT_FRAMES - 1):
                await sess.handle_frame(high)
            self.assertFalse(task.cancelled(), "连续帧数不够时不应打断")
            await sess.handle_frame(high)
            self.assertTrue(task.cancelled(), "连续高 RMS 帧应取消当前回复")
            self.assertTrue(_tts_stop_sent(ws))
            # 触发打断的那一帧作为新一句起点：继续喂高 RMS 帧应进入 active
            for _ in range(limb.BARGE_IN_FRAMES):
                await sess.handle_frame(high)
            self.assertTrue(sess.active)
        finally:
            await self._cleanup(task)


class UtteranceFramingTest(unittest.IsolatedAsyncioTestCase):
    """VAD 收尾静音帧数与最长句上限（改常量后的行为验收）。"""

    async def _collect(self, pkts: list[bytes]) -> list[list[bytes]]:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        started: list[list[bytes]] = []

        async def fake_start(frames: list[bytes]) -> None:
            started.append(frames)

        sess.start_reply = fake_start  # type: ignore[method-assign]
        for pkt in pkts:
            await sess.handle_frame(pkt)
        return started

    async def test_utterance_ends_after_silence_frames(self) -> None:
        speech_frames = limb.BARGE_IN_FRAMES + 4  # 过起始阈值且 ≥ MIN_SPEECH_FRAMES
        # 紧接语音后的第 1 帧静音受 Opus 编码器拖尾影响仍高于阈值（实测 RMS≈850–1080），
        # 会被计入语音；真正算静音的从第 2 帧开始。
        hangover = 1
        pkts = _tone_stream([(8000, speech_frames), (0, hangover + limb.SILENCE_FRAMES)])
        started = await self._collect(pkts[: speech_frames + hangover + limb.SILENCE_FRAMES - 1])
        self.assertEqual(started, [], f"{limb.SILENCE_FRAMES - 1} 帧静音还不该收尾")
        started = await self._collect(pkts)
        self.assertEqual(len(started), 1)
        self.assertEqual(len(started[0]), len(pkts))

    async def test_utterance_capped_at_max_frames(self) -> None:
        pkts = _tone_stream([(8000, limb.MAX_UTTERANCE_FRAMES)])
        # 前 BARGE_IN_FRAMES 帧进 active，之后每帧追加 1 个，直到 MAX_UTTERANCE_FRAMES 触发硬收尾
        before = await self._collect(pkts[: limb.MAX_UTTERANCE_FRAMES - 1])
        self.assertEqual(before, [])
        started = await self._collect(pkts)
        self.assertEqual(len(started), 1)
        self.assertEqual(len(started[0]), limb.MAX_UTTERANCE_FRAMES)

    def test_framing_constants_within_budget(self) -> None:
        # 收尾静音 ≤ 0.4s、最长句 ≤ 10s（60ms/帧）；防止有人再把上限调回 24s
        self.assertLessEqual(limb.SILENCE_FRAMES * limb.FRAME_MS, 400)
        self.assertLessEqual(limb.MAX_UTTERANCE_FRAMES * limb.FRAME_MS, 10000)
        self.assertGreaterEqual(limb.MAX_UTTERANCE_FRAMES, 10 * 1000 // limb.FRAME_MS // 2)


class FillerNoiseTest(unittest.IsolatedAsyncioTestCase):
    def test_single_interjections_are_filler(self) -> None:
        for t in ("嗯", "啊", "呵", "哦", "呃", "唉", "嗯嗯", "啊？", " 哦。 "):
            self.assertTrue(limb._is_filler_noise(t), t)

    def test_real_short_questions_are_kept(self) -> None:
        for t in ("在吗", "你好", "几点了", "今天天气怎么样", "嗯什么", "啊不对"):
            self.assertFalse(limb._is_filler_noise(t), t)

    async def _run_process(self, asr_text: str) -> tuple[list[str], list[object]]:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        brain_calls: list[str] = []
        saved = (limb.STATE_FILE, limb._decode_frames_to_pcm, limb._asr_sense_pcm, limb._brain_reply)
        with tempfile.TemporaryDirectory() as d:
            limb.STATE_FILE = Path(d) / "state.json"
            limb._decode_frames_to_pcm = lambda frames: b"\x00" * 400
            limb._asr_sense_pcm = lambda pcm: asr_text

            def fake_brain(text: str, device_key: str) -> str:
                brain_calls.append(text)
                return ""

            limb._brain_reply = fake_brain
            try:
                await sess.process_utterance([b"x"])
            finally:
                limb.STATE_FILE, limb._decode_frames_to_pcm, limb._asr_sense_pcm, limb._brain_reply = saved
        return brain_calls, ws.sent

    async def test_filler_does_not_call_brain(self) -> None:
        calls, sent = await self._run_process("嗯")
        self.assertEqual(calls, [])
        self.assertFalse(any(isinstance(m, dict) and m.get("type") == "tts" for m in sent))

    async def test_normal_short_question_calls_brain(self) -> None:
        calls, _ = await self._run_process("现在几点了")
        self.assertEqual(calls, ["现在几点了"])


if __name__ == "__main__":
    unittest.main()