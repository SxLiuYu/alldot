#!/usr/bin/env python3
"""xiaozhi_limb 最小自测：TTS 配置优先级 + WS 握手设备头提取 + hello 覆盖。

跑法：python -I -m unittest build/tools/xiaozhi_limb.test.py
（不连外部 ws、不发大脑请求、不碰状态文件；用 importlib 按路径加载，避免 build/tools/email.py 遮蔽 stdlib email。）
"""

from __future__ import annotations

import asyncio
import importlib.util
import json
import os
import tempfile
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import numpy as np
import opuslib

HERE = Path(__file__).resolve().parent
if str(HERE) not in __import__("sys").path:
    __import__("sys").path.append(str(HERE))
import bridge_client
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

    def test_charlie_voice_env_still_wins_over_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"voice": "zh-CN-XiaoyiNeural", "rate": "+10%"}})
            self.assertEqual(limb.resolve_tts_voice_rate({"CHARLIE_TTS_VOICE": "zh-CN-YunxiNeural"}, cfg),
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

    def test_tts_volume_env_over_config(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            cfg = self._write(Path(d), {"voice": {"volume": "+30%"}})
            self.assertEqual(limb.resolve_tts_volume({}, cfg), "+30%")
            self.assertEqual(limb.resolve_tts_volume({"XIAOZHI_TTS_VOLUME": "+60%"}, cfg), "+60%")
            self.assertEqual(limb.resolve_tts_volume({"XIAOZHI_TTS_VOLUME": "loud"}, cfg), "")
            self.assertEqual(limb.resolve_tts_volume({}, self._write(Path(d), {"voice": {"volume": "bad"}})), "")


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


class VadDefaultsTest(unittest.TestCase):
    """VAD 常量默认值与环境变量解析（默认值改动要在测试里钉住）。"""

    def test_default_silence_frames_is_600ms(self) -> None:
        if os.environ.get("XIAOZHI_SILENCE_FRAMES"):
            self.skipTest("XIAOZHI_SILENCE_FRAMES 已被环境变量覆盖")
        self.assertEqual(limb.SILENCE_FRAMES, 10)
        self.assertEqual(limb.SILENCE_FRAMES * limb.FRAME_MS, 600)

    def test_default_pretranscribe_is_240ms(self) -> None:
        if os.environ.get("XIAOZHI_PRETRANSCRIBE_SILENCE_FRAMES"):
            self.skipTest("XIAOZHI_PRETRANSCRIBE_SILENCE_FRAMES 已被环境变量覆盖")
        self.assertEqual(limb.PRETRANSCRIBE_SILENCE_FRAMES, 4)
        self.assertEqual(limb.PRETRANSCRIBE_SILENCE_FRAMES * limb.FRAME_MS, 240)

    def test_default_noise_floor_cap_is_300(self) -> None:
        if os.environ.get("XIAOZHI_NOISE_FLOOR_MAX"):
            self.skipTest("XIAOZHI_NOISE_FLOOR_MAX 已被环境变量覆盖")
        self.assertEqual(limb.NOISE_FLOOR_MAX, 300.0)

    def test_env_helpers_override_and_fallback(self) -> None:
        with mock.patch.dict(os.environ, {"XIAOZHI_SILENCE_FRAMES": "12"}):
            self.assertEqual(limb._env_int("XIAOZHI_SILENCE_FRAMES", 10, minimum=1), 12)
        with mock.patch.dict(os.environ, {"XIAOZHI_SILENCE_FRAMES": "0"}):
            self.assertEqual(limb._env_int("XIAOZHI_SILENCE_FRAMES", 10, minimum=1), 1)
        with mock.patch.dict(os.environ, {"XIAOZHI_SILENCE_FRAMES": "abc"}):
            self.assertEqual(limb._env_int("XIAOZHI_SILENCE_FRAMES", 10, minimum=1), 10)
        with mock.patch.dict(os.environ, {"XIAOZHI_PRETRANSCRIBE_SILENCE_FRAMES": "0"}):
            self.assertEqual(limb._env_int("XIAOZHI_PRETRANSCRIBE_SILENCE_FRAMES", 4, minimum=0), 0)
        with mock.patch.dict(os.environ, {"XIAOZHI_NOISE_FLOOR_MAX": "450"}):
            self.assertEqual(limb._env_float("XIAOZHI_NOISE_FLOOR_MAX", 300.0, minimum=1.0), 450.0)
        with mock.patch.dict(os.environ, {"XIAOZHI_NOISE_FLOOR_MAX": "bad"}):
            self.assertEqual(limb._env_float("XIAOZHI_NOISE_FLOOR_MAX", 300.0, minimum=1.0), 300.0)


class NoiseFloorCapTest(unittest.IsolatedAsyncioTestCase):
    """底噪估计硬上限（≤ NOISE_FLOOR_MAX），以及播放结束/打断后的复位。"""

    def test_threshold_capped_even_if_floor_poisoned(self) -> None:
        sess = limb.LimbSession(_FakeWs())
        sess.noise_floor = 5000.0
        self.assertEqual(sess._speech_threshold(), limb.NOISE_FLOOR_MAX * limb.SIG_RATIO)
        self.assertLessEqual(sess._speech_threshold(), 300 * limb.SIG_RATIO)

    async def test_noise_floor_update_respects_cap(self) -> None:
        sess = limb.LimbSession(_FakeWs())
        sess.noise_floor = limb.NOISE_FLOOR_MAX
        # 解码 RMS≈536：低于 thr*0.8（600）会更新底噪，高于上限 300 会被截断
        pkt = _tone_pkt(800)
        for _ in range(15):
            await sess.handle_frame(pkt)
        self.assertFalse(sess.active)
        self.assertLessEqual(sess.noise_floor, limb.NOISE_FLOOR_MAX)

    async def test_cancel_reply_resets_noise_floor(self) -> None:
        sess = limb.LimbSession(_FakeWs())
        sess.noise_floor = 250.0

        async def hang() -> None:
            await asyncio.sleep(30)

        task = asyncio.create_task(hang())
        sess.reply_task = task
        await sess.cancel_reply()
        self.assertEqual(sess.noise_floor, 0.0)


class UtteranceFramingTest(unittest.IsolatedAsyncioTestCase):
    """VAD 收尾静音帧数与最长句上限（改常量后的行为验收）。"""

    def setUp(self) -> None:
        # 预转写会在静音第 1 帧起后台任务；单测里桩掉 ASR，避免加载真模型拖慢/串扰
        self._saved_asr = limb._asr_sense_pcm
        limb._asr_sense_pcm = lambda pcm: "测试"

    def tearDown(self) -> None:
        limb._asr_sense_pcm = self._saved_asr

    async def _collect(self, pkts: list[bytes]) -> list[list[bytes]]:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        started: list[list[bytes]] = []

        async def fake_start(frames: list[bytes], pre_task=None, pre_frames=None) -> None:
            if pre_task is not None:
                pre_task.cancel()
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
        # 收尾静音 0.6s（能量 VAD 单麦无 AEC，0.36s 会把句中停顿切碎）、最长句 ≤ 10s（60ms/帧）
        self.assertLessEqual(limb.SILENCE_FRAMES * limb.FRAME_MS, 600)
        self.assertGreaterEqual(limb.SILENCE_FRAMES * limb.FRAME_MS, 480)
        self.assertLessEqual(limb.MAX_UTTERANCE_FRAMES * limb.FRAME_MS, 10000)
        self.assertGreaterEqual(limb.MAX_UTTERANCE_FRAMES, 10 * 1000 // limb.FRAME_MS // 2)
        # 噪声误触发（过起始阈值但有效语音帧不足 MIN_SPEECH_FRAMES）最多 2.4s 就丢弃，不能拖到 100 帧（6s）
        self.assertLessEqual(limb.NOISE_DROP_FRAMES * limb.FRAME_MS, 2400)
        self.assertGreater(limb.NOISE_DROP_FRAMES, limb.BARGE_IN_FRAMES + 2)
        # 预转写触发点必须早于收尾静音帧数（否则没意义）
        self.assertLess(limb.PRETRANSCRIBE_SILENCE_FRAMES, limb.SILENCE_FRAMES)

    async def test_noise_only_utterance_drops_at_noise_drop_frames(self) -> None:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        started: list[list[bytes]] = []

        async def fake_start(frames: list[bytes], pre_task=None, pre_frames=None) -> None:
            if pre_task is not None:
                pre_task.cancel()
            started.append(frames)

        sess.start_reply = fake_start  # type: ignore[method-assign]
        pkts = _tone_stream([(8000, limb.BARGE_IN_FRAMES), (0, limb.NOISE_DROP_FRAMES)])
        for pkt in pkts[: limb.NOISE_DROP_FRAMES - 1]:
            await sess.handle_frame(pkt)
        self.assertTrue(sess.active, "未到 NOISE_DROP_FRAMES 帧，不该提前丢弃")
        with mock.patch.object(limb, "log") as logged:
            await sess.handle_frame(pkts[limb.NOISE_DROP_FRAMES - 1])
        self.assertFalse(sess.active, "纯噪声误触发应在 NOISE_DROP_FRAMES 帧丢弃并复位")
        self.assertEqual(started, [])
        # 丢弃要留一行日志，带帧数 / speech_count / rms 均值，便于量化漏检
        drop_logs = [c.args[0] for c in logged.call_args_list if c.args and "noise drop" in str(c.args[0])]
        self.assertEqual(len(drop_logs), 1, f"应有一行 noise drop 日志，实际: {logged.call_args_list}")
        msg = str(drop_logs[0])
        self.assertIn("frames=", msg)
        self.assertIn("speech=", msg)
        self.assertIn("rms=", msg)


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


class SenseVoiceEmptyTest(unittest.IsolatedAsyncioTestCase):
    """SenseVoice 正常解码但没识别出字（噪声/静音）不是模型故障，不能回落远端 ASR（一次 5s+）。"""

    class _EmptyStream:
        def __init__(self) -> None:
            self.result = SimpleNamespace(text="")

        def accept_waveform(self, rate: int, samples) -> None:
            pass

    class _EmptyRecognizer:
        def create_stream(self):
            return SenseVoiceEmptyTest._EmptyStream()

        def decode_stream(self, stream) -> None:
            pass

    async def _run(self, recognizer) -> tuple[list[bytes], list[str], list[object]]:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        remote_calls: list[bytes] = []
        brain_calls: list[str] = []
        saved = (
            limb.STATE_FILE,
            limb._decode_frames_to_pcm,
            limb._get_sense_recognizer,
            limb._asr_remote_wav,
            limb._brain_reply,
        )
        with tempfile.TemporaryDirectory() as d:
            limb.STATE_FILE = Path(d) / "state.json"
            limb._decode_frames_to_pcm = lambda frames: b"\x00" * 400
            limb._get_sense_recognizer = lambda: recognizer

            def fake_remote(wav: bytes) -> str:
                remote_calls.append(wav)
                return "远端识别"

            def fake_brain(text: str, device_key: str) -> str:
                brain_calls.append(text)
                return ""

            limb._asr_remote_wav = fake_remote
            limb._brain_reply = fake_brain
            try:
                await sess.process_utterance([b"x"])
            finally:
                (
                    limb.STATE_FILE,
                    limb._decode_frames_to_pcm,
                    limb._get_sense_recognizer,
                    limb._asr_remote_wav,
                    limb._brain_reply,
                ) = saved
        return remote_calls, brain_calls, ws.sent

    async def test_empty_recognition_does_not_fallback_to_remote_asr(self) -> None:
        remote_calls, brain_calls, sent = await self._run(self._EmptyRecognizer())
        self.assertEqual(remote_calls, [], "识别为空不该回落远端 ASR")
        self.assertEqual(brain_calls, [])
        self.assertTrue(any(isinstance(m, dict) and m.get("type") == "stt" and m.get("text") == "" for m in sent))

    async def test_missing_model_still_falls_back_to_remote_asr(self) -> None:
        remote_calls, brain_calls, _ = await self._run(None)
        self.assertEqual(len(remote_calls), 1, "模型不可用仍应回落远端 ASR")
        self.assertEqual(brain_calls, ["远端识别"])


class PreTranscribeTest(unittest.IsolatedAsyncioTestCase):
    """静音一开始就提前发 ASR（waihu 预转写经验）：commit 时转写已就绪，不重复识别。"""

    @staticmethod
    def _restore(saved) -> None:
        limb.STATE_FILE, limb._decode_frames_to_pcm, limb._asr_sense_pcm, limb._brain_reply = saved

    async def _make(self, asr_fn):
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        saved = (limb.STATE_FILE, limb._decode_frames_to_pcm, limb._asr_sense_pcm, limb._brain_reply)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(self._restore, saved)
        limb.STATE_FILE = Path(tmp.name) / "state.json"
        limb._decode_frames_to_pcm = lambda frames: b"\x00" * 400
        limb._asr_sense_pcm = asr_fn
        limb._brain_reply = lambda text, device_key: ""
        return sess, ws

    async def test_asr_starts_on_first_silence_and_is_reused_at_commit(self) -> None:
        calls: list[bytes] = []
        lock = threading.Lock()

        def fake_asr(pcm: bytes) -> str:
            with lock:
                calls.append(pcm)
            return "预转写"

        sess, ws = await self._make(fake_asr)
        speech_frames = limb.BARGE_IN_FRAMES + 4
        hangover = 1
        pkts = _tone_stream([(8000, speech_frames), (0, hangover + limb.SILENCE_FRAMES)])
        for pkt in pkts[: speech_frames + hangover + limb.PRETRANSCRIBE_SILENCE_FRAMES]:
            await sess.handle_frame(pkt)
        await asyncio.sleep(0.1)
        self.assertEqual(len(calls), 1, f"静音第 {limb.PRETRANSCRIBE_SILENCE_FRAMES} 帧就该提前发 ASR")
        self.assertIsNone(sess.reply_task, "还没到收尾静音帧数，不该开始回复")
        for pkt in pkts[speech_frames + hangover + limb.PRETRANSCRIBE_SILENCE_FRAMES:]:
            await sess.handle_frame(pkt)
        self.assertIsNotNone(sess.reply_task)
        await sess.reply_task
        self.assertEqual(len(calls), 1, "commit 时应复用预转写结果，不能再识别一次")
        stt = [m for m in ws.sent if isinstance(m, dict) and m.get("type") == "stt"]
        self.assertEqual([m.get("text") for m in stt], ["预转写"])

    async def test_speech_resume_cancels_stale_pretranscribe(self) -> None:
        gate = threading.Event()
        calls: list[int] = []
        lock = threading.Lock()

        def fake_asr(pcm: bytes) -> str:
            with lock:
                calls.append(1)
                n = len(calls)
            if n == 1:
                gate.wait(timeout=2.0)
                return "旧预转写"
            return "新识别"

        sess, ws = await self._make(fake_asr)
        speech_frames = limb.BARGE_IN_FRAMES + 4
        hangover = 1
        for pkt in _tone_stream([(8000, speech_frames), (0, hangover + limb.PRETRANSCRIBE_SILENCE_FRAMES)]):
            await sess.handle_frame(pkt)
        await asyncio.sleep(0.1)
        self.assertEqual(len(calls), 1, f"静音第 {limb.PRETRANSCRIBE_SILENCE_FRAMES} 帧应已起预转写")
        # 又开口说话：静音计数清零，旧预转写作废
        for pkt in _tone_stream([(8000, 3)]):
            await sess.handle_frame(pkt)
        gate.set()
        for pkt in _tone_stream([(0, hangover + limb.SILENCE_FRAMES)]):
            await sess.handle_frame(pkt)
        await asyncio.sleep(0.1)
        self.assertIsNotNone(sess.reply_task)
        await sess.reply_task
        stt = [m for m in ws.sent if isinstance(m, dict) and m.get("type") == "stt"]
        self.assertEqual([m.get("text") for m in stt], ["新识别"], "旧预转写不能当本句结果")
        self.assertEqual(len(calls), 2)


class PreTranscribeLockTest(unittest.IsolatedAsyncioTestCase):
    """预转写作废后即使还在等 _sense_decode_lock，拿到锁也不再解码，不拖慢新解码。"""

    async def test_cancelled_pre_returns_without_decoding(self) -> None:
        decoded: list[int] = []

        class _Rec:
            def create_stream(self):
                raise AssertionError("作废的预转写不该创建 stream / 占用模型")

            def decode_stream(self, stream) -> None:
                decoded.append(1)

        saved = limb._get_sense_recognizer
        limb._get_sense_recognizer = lambda: _Rec()
        try:
            evt = threading.Event()
            evt.set()
            text = await asyncio.to_thread(limb._asr_sense_pcm, b"\x00\x00" * 160, evt)
            self.assertEqual(text, "")
            self.assertEqual(decoded, [])
        finally:
            limb._get_sense_recognizer = saved


class DownlinkAudioQualityTest(unittest.TestCase):
    """下行 TTS 音质：AUDIO 模式 + 显式码率、尾帧补零、播放节拍无累积漂移。"""

    def test_encoder_is_audio_mode_with_bitrate(self) -> None:
        enc = limb._new_opus_encoder()
        self.assertEqual(enc.application, opuslib.APPLICATION_AUDIO)
        self.assertEqual(enc.bitrate, limb.OPUS_BITRATE)
        self.assertGreaterEqual(limb.OPUS_BITRATE, 48000)

    def test_audio_mode_snr_beats_voip(self) -> None:
        # 合成多音信号：VOIP 默认 ~7dB，AUDIO 64k ~22dB；门槛设在 15dB
        rate = limb.DOWNLINK_RATE
        t = np.arange(limb.DOWNLINK_SAMPLES) / rate
        one = (6000 * np.sin(2 * np.pi * 300 * t) + 3000 * np.sin(2 * np.pi * 3000 * t)
               + 1500 * np.sin(2 * np.pi * 8000 * t)).astype("<i2").tobytes()
        pcm = one * 20
        pkts = limb._encode_pcm_frames(limb._new_opus_encoder(), pcm)
        self.assertEqual(len(pkts), 20)
        dec = opuslib.Decoder(rate, 1)
        out = b"".join(dec.decode(p, frame_size=limb.DOWNLINK_SAMPLES) for p in pkts)
        ref = np.frombuffer(pcm, "<i2").astype(np.float64)
        test = np.frombuffer(out, "<i2").astype(np.float64)
        best = -99.0
        for lag in range(-100, 101, 2):
            if lag >= 0:
                rr, tt = ref[: len(ref) - lag], test[lag: lag + len(ref)]
            else:
                tt, rr = test[: len(test) + lag], ref[-lag: -lag + len(test)]
            n = min(len(rr), len(tt))
            rr, tt = rr[:n], tt[:n]
            snr = 10 * np.log10(np.mean(rr ** 2) + 1e-9) - 10 * np.log10(np.mean((rr - tt) ** 2) + 1e-9)
            best = max(best, snr)
        self.assertGreater(best, 15.0, f"AUDIO 64k SNR 过低: {best:.1f}dB")

    def test_short_tail_is_padded_not_dropped(self) -> None:
        pcm = b"\x01\x00" * (limb.DOWNLINK_SAMPLES + 100)  # 1 帧 + 100 采样尾音
        pkts = limb._encode_pcm_frames(limb._new_opus_encoder(), pcm)
        self.assertEqual(len(pkts), 2, "不足一帧的尾音应补零编成一帧，不能丢")

    async def test_play_chunk_pacing_has_no_cumulative_drift(self) -> None:
        ws = _FakeWs()
        sess = limb.LimbSession(ws)
        stream = SimpleNamespace(queue=asyncio.Queue(), error=None, backend="edge", text="x")
        for _ in range(20):
            stream.queue.put_nowait(b"\x00" * 10)
        stream.queue.put_nowait(None)
        t0 = time.perf_counter()
        sent = await sess.play_chunk(stream)
        elapsed = time.perf_counter() - t0
        self.assertEqual(sent, 20)
        ideal = 20 * limb.FRAME_MS / 1000.0
        self.assertLess(abs(elapsed - ideal), 0.08, f"20 帧应约 {ideal:.2f}s，实际 {elapsed:.3f}s")


class BridgeApiTest(unittest.TestCase):
    """言出的桥版本：默认 v2 直连网关，DOT_BRIDGE_API=v1 回退 8799；请求体两版一致。"""

    class _Resp:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self) -> bytes:
            return json.dumps({"ok": True, "text": "收到"}, ensure_ascii=False).encode("utf-8")

    class _Opener:
        def __init__(self, calls):
            self.calls = calls

        def open(self, req, timeout=None):
            self.calls.append({
                "url": req.full_url,
                "headers": {k.lower(): v for k, v in req.header_items()},
                "body": json.loads(req.data.decode("utf-8")),
                "timeout": timeout,
            })
            return BridgeApiTest._Resp()

    def _run(self, version: str):
        calls = []
        with tempfile.TemporaryDirectory() as d:
            cfg = Path(d) / "allbot.json"
            cfg.write_text(json.dumps({"gateway": {"auth": {"token": "gw-token"}}}), encoding="utf-8")
            token = Path(d) / "bridge-token"
            token.write_text("bridge-token\n", encoding="utf-8")
            saved = (limb.BRIDGE_API, limb.GATEWAY_BASE, limb.BRIDGE_BASE,
                     limb.ALLBOT_JSON, limb.BRIDGE_TOKEN_FILE, limb._OPENER)
            try:
                limb.BRIDGE_API = version
                limb.GATEWAY_BASE = "http://gw.test:18789"
                limb.BRIDGE_BASE = "http://bridge.test:8799"
                limb.ALLBOT_JSON = cfg
                limb.BRIDGE_TOKEN_FILE = token
                limb._OPENER = self._Opener(calls)
                reply = limb._brain_reply("你好", "dev1")
            finally:
                (limb.BRIDGE_API, limb.GATEWAY_BASE, limb.BRIDGE_BASE,
                 limb.ALLBOT_JSON, limb.BRIDGE_TOKEN_FILE, limb._OPENER) = saved
        self.assertEqual(reply, "收到")
        self.assertEqual(len(calls), 1)
        return calls[0]

    def test_switch_defaults_to_v2_and_only_explicit_v1_falls_back(self) -> None:
        self.assertEqual(bridge_client.resolve_api({}), "v2")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": ""}), "v2")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "v1"}), "v1")
        self.assertEqual(bridge_client.resolve_api({"DOT_BRIDGE_API": "typo"}), "v2")

    def test_default_v2_posts_to_gateway_with_contract_body(self) -> None:
        call = self._run(bridge_client.resolve_api({}))
        self.assertEqual(call["url"], "http://gw.test:18789/dot/bridge/v2/messages")
        self.assertEqual(call["headers"].get("authorization"), "Bearer gw-token")
        self.assertEqual(call["headers"].get("x-dot-bridge-token"), "bridge-token")
        self.assertEqual(call["timeout"], 160)
        self.assertEqual(set(call["body"]), {"channel", "session_id", "user_id", "message_id", "text"})
        self.assertEqual(call["body"]["channel"], "xiaozhi")
        self.assertEqual(call["body"]["session_id"], "xiaozhi-dev1")
        self.assertEqual(call["body"]["user_id"], "esp32")
        self.assertTrue(call["body"]["message_id"].startswith("xz-"))
        self.assertEqual(call["body"]["text"], "你好")

    def test_v1_fallback_posts_to_8799_with_same_body(self) -> None:
        call = self._run("v1")
        self.assertEqual(call["url"], "http://bridge.test:8799/bridge/messages")
        self.assertNotIn("authorization", call["headers"])
        self.assertEqual(call["headers"].get("x-dot-bridge-token"), "bridge-token")
        self.assertEqual(set(call["body"]), {"channel", "session_id", "user_id", "message_id", "text"})
        self.assertEqual(call["body"]["text"], "你好")


if __name__ == "__main__":
    unittest.main()