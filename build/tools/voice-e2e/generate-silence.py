"""生成 20 条含 -45 dBFS 房间底噪的静音 WAV（16kHz / 单声道 / 16bit）。

用法：python -I generate-silence.py
产出：同目录下 silence-01.wav ... silence-20.wav（与 manifest.json 的 silence 列表对应）。
白噪声用固定种子伪随机，目标 RMS 严格调到 -45 dBFS；不使用外部依赖。
"""

import math
import os
import random
import struct
import wave

SAMPLE_RATE = 16000
SECONDS = 2.0
NOISE_DBFS = -45.0
COUNT = 20

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.normpath(os.path.join(HERE, "fixtures"))


def noise_samples(seed: int, count: int) -> list[int]:
    rng = random.Random(seed)
    # 均匀分布 [-1,1] 的 RMS = 1/sqrt(3)；幅度取目标 RMS * sqrt(3)。
    target_rms = 32768.0 * (10.0 ** (NOISE_DBFS / 20.0))
    amp = target_rms * math.sqrt(3.0)
    return [max(-32768, min(32767, int(round(rng.uniform(-1.0, 1.0) * amp)))) for _ in range(count)]


def write_wav(path: str, samples: list[int]) -> None:
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SAMPLE_RATE)
        w.writeframes(b"".join(struct.pack("<h", s) for s in samples))


def main() -> None:
    os.makedirs(OUT_DIR, exist_ok=True)
    n = int(SAMPLE_RATE * SECONDS)
    for i in range(1, COUNT + 1):
        samples = noise_samples(20261226 + i, n)
        rms = math.sqrt(sum(s * s for s in samples) / len(samples))
        dbfs = 20.0 * math.log10(rms / 32768.0)
        path = os.path.join(OUT_DIR, f"silence-{i:02d}.wav")
        write_wav(path, samples)
        print(f"silence-{i:02d}.wav  {os.path.getsize(path)} bytes  rms={dbfs:.2f} dBFS")


if __name__ == "__main__":
    main()
