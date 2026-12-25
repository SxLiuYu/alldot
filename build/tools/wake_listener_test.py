#!/usr/bin/env python3
"""wake-listener.py 的纯函数单测：python -I build/tools/wake_listener_test.py

不碰声卡、不加载 Whisper 模型、不联网。
"""

import importlib.util
import os
import subprocess
import sys
import unittest
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
HELPER = HERE / "wake-listener.py"

SR = 16000


def load_helper():
    spec = importlib.util.spec_from_file_location("wake_listener", str(HELPER))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


wl = load_helper()


def sine(seconds, amp=0.2, freq=440.0):
    n = int(SR * seconds)
    t = np.arange(n, dtype=np.float32) / SR
    return (amp * np.sin(2 * np.pi * freq * t)).astype(np.float32)


def silence(seconds):
    return np.zeros(int(SR * seconds), dtype=np.float32)


class TestImportHygiene(unittest.TestCase):
    def test_import_does_not_load_sounddevice_or_faster_whisper(self):
        code = (
            "import importlib.util, sys; "
            f"spec = importlib.util.spec_from_file_location('wl', r'{HELPER}'); "
            "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); "
            "assert 'sounddevice' not in sys.modules, 'sounddevice imported'; "
            "assert 'faster_whisper' not in sys.modules, 'faster_whisper imported'; "
            "print('OK')"
        )
        r = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "OK")

    def test_help_flag(self):
        r = subprocess.run([sys.executable, "-I", str(HELPER), "--help"], capture_output=True, encoding="utf-8", errors="replace")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("用法", r.stdout)
        self.assertIn("--transcribe-wav", r.stdout)

    def test_unknown_arg_emits_error_json(self):
        r = subprocess.run([sys.executable, "-I", str(HELPER), "--bogus"], capture_output=True, encoding="utf-8", errors="replace")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn('"type": "error"', r.stdout)


class TestSpeechSegmenter(unittest.TestCase):
    def test_cuts_speech_segment_then_trailing_silence(self):
        seg = wl.SpeechSegmenter()
        audio = np.concatenate([silence(0.5), sine(1.0), silence(0.8)])
        out = seg.feed(audio)
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0].dtype, np.float32)
        # 1s 语音 + 约 600ms 静音才触发切分
        self.assertGreaterEqual(out[0].size, int(SR * 1.5))
        self.assertLessEqual(out[0].size, int(SR * 1.7))
        self.assertAlmostEqual(float(np.max(np.abs(out[0]))), 0.2, delta=0.02)
        self.assertEqual(seg.flush(), [])

    def test_short_noise_is_dropped(self):
        seg = wl.SpeechSegmenter()
        out = seg.feed(np.concatenate([sine(0.05), silence(0.8)]))
        self.assertEqual(out, [])
        self.assertEqual(seg.flush(), [])

    def test_force_cut_long_segment_at_max_segment_ms(self):
        seg = wl.SpeechSegmenter(max_segment_ms=5000)
        out = seg.feed(sine(6.0))
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0].size, int(SR * 5.0))
        flushed = seg.flush()
        self.assertEqual(len(flushed), 1)
        self.assertAlmostEqual(flushed[0].size / SR, 1.0, delta=0.05)
        self.assertEqual(out[0].size + flushed[0].size, int(SR * 6.0))

    def test_flush_emits_pending_speech(self):
        seg = wl.SpeechSegmenter()
        self.assertEqual(seg.feed(sine(0.5)), [])
        out = seg.flush()
        self.assertEqual(len(out), 1)
        self.assertEqual(out[0].size, int(SR * 0.5))
        self.assertEqual(seg.flush(), [])

    def test_int16_input_supported(self):
        seg = wl.SpeechSegmenter()
        spoken = (sine(1.0) * 32767).astype(np.int16)
        sil = np.zeros(int(SR * 0.8), dtype=np.int16)
        out = seg.feed(np.concatenate([spoken, sil]))
        self.assertEqual(len(out), 1)
        self.assertGreater(float(np.max(np.abs(out[0]))), 0.15)

    def test_feed_in_small_blocks(self):
        seg = wl.SpeechSegmenter()
        audio = np.concatenate([silence(0.3), sine(1.0), silence(0.9)])
        got = []
        for i in range(0, audio.size, 1024):
            got.extend(seg.feed(audio[i:i + 1024]))
        got.extend(seg.flush())
        self.assertEqual(len(got), 1)


class TestTextMatching(unittest.TestCase):
    def test_normalize_text(self):
        self.assertEqual(wl.normalize_text("你好，查理！ Hi "), "你好查理hi")
        self.assertEqual(wl.normalize_text("  停一下…… "), "停一下")
        self.assertEqual(wl.normalize_text(None), "")

    def test_is_wake_phrase_positive(self):
        for text in ("你好查理", "你好，查理！", "嗨，查理", "charlie", "CHARLIE 在吗", "小查", "查理现在几点"):
            self.assertTrue(wl.is_wake_phrase(text), text)

    def test_is_wake_phrase_negative(self):
        for text in ("今天天气不错", "", "查", "你好"):
            self.assertFalse(wl.is_wake_phrase(text), text)

    def test_is_wake_phrase_custom_keywords(self):
        self.assertTrue(wl.is_wake_phrase("小爱同学", ("小爱",)))
        self.assertFalse(wl.is_wake_phrase("查理", ("小爱",)))

    def test_is_bargein_phrase_positive(self):
        for text in ("停一下", "别说了！", "停止播放", "停止朗读", "打断", "安静", "别念了", "别讲了", "好了停一下"):
            self.assertTrue(wl.is_bargein_phrase(text), text)

    def test_is_bargein_phrase_negative(self):
        for text in ("今天天气不错", "查理", "", "停"):
            self.assertFalse(wl.is_bargein_phrase(text), text)

    def test_clear_proxy_env(self):
        env = {"HTTP_PROXY": "http://127.0.0.1:1081", "HTTPS_PROXY": "x", "all_proxy": "y", "ALL_PROXY": "z", "PATH": "keep"}
        wl.clear_proxy_env(env)
        self.assertEqual(env, {"PATH": "keep"})


if __name__ == "__main__":
    unittest.main(verbosity=2)
