#!/usr/bin/env python3
"""Time the iCTRL runner's basic operations from a paired computer.

usage: bench_runner.py [--host 127.0.0.1:8200] [--reps 10]

Opens Calculator, times screenshots, screen reads and taps on its keys, then
returns to the Home Screen. Wall times include the USB hop and the client's
encryption, so they are an upper bound on what an on-phone caller would see.
"""
import argparse
import base64
import json
import os
import statistics
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "iCTRL", "Scripts"))
import ictrl_rpc as rpc  # noqa: E402


def call(host, method, params=None, timeout=30.0):
    t0 = time.perf_counter()
    out = rpc.call(host, method, params or {}, timeout=timeout)
    ms = (time.perf_counter() - t0) * 1000
    if "error" in out:
        raise SystemExit(f"{method} failed: {json.dumps(out['error'])[:300]}")
    return out.get("result", {}), ms


def summarize(name, samples, extra=""):
    s = sorted(samples)
    print(f"{name:34s} n={len(s):2d}  median {statistics.median(s):7.0f} ms   min {s[0]:6.0f}   max {s[-1]:6.0f}  {extra}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1:8200")
    ap.add_argument("--reps", type=int, default=10)
    a = ap.parse_args()
    h, n = a.host, a.reps

    info, _ = call(h, "device_info")
    print("device:", {k: info.get(k) for k in ("server_version", "screen_width", "screen_height", "screen_scale", "os_version")})

    _, ms = call(h, "launch_app", {"bundle_id": "com.apple.calculator"})
    print(f"launch Calculator: {ms:.0f} ms")
    time.sleep(1.5)

    for label, params in [
        ("screenshot jpeg scale1 q0.5", {"format": "jpeg", "scale": 1, "quality": 0.5}),
        ("screenshot jpeg scale2 q0.5", {"format": "jpeg", "scale": 2, "quality": 0.5}),
    ]:
        samples, size = [], 0
        for _ in range(n):
            r, ms = call(h, "screenshot", params)
            samples.append(ms)
            size = int(r.get("bytes") or 0) or len(base64.b64decode(r.get("data") or ""))
        summarize(label, samples, f"{size / 1024:.0f} KB")

    samples, count = [], 0
    for _ in range(max(3, n // 2)):
        r, ms = call(h, "page_source")
        samples.append(ms)
        count = len(json.dumps(r))
    summarize("page_source (element read)", samples, f"{count / 1024:.1f} KB of JSON")
    first = r
    keys = list(first.keys())
    print("page_source keys:", keys[:12])

    samples = []
    for _ in range(max(3, n // 2)):
        _, ms = call(h, "screen_text")
        samples.append(ms)
    summarize("screen_text (on-device OCR)", samples)

    w, hgt = info.get("screen_width") or 440, info.get("screen_height") or 956
    # A digit key in the lower half of Calculator; tapping digits changes nothing outside the app.
    x, y = int(w * 0.38), int(hgt * 0.72)
    samples, detail = [], None
    for _ in range(n):
        r, ms = call(h, "tap", {"x": x, "y": y})
        samples.append(ms)
        detail = r
        time.sleep(0.15)
    summarize(f"tap at ({x},{y})", samples)
    print("last tap result:", json.dumps(detail)[:500])

    _, ms = call(h, "home")
    print(f"home: {ms:.0f} ms")


if __name__ == "__main__":
    main()
