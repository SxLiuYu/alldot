#!/usr/bin/env python3
"""Time candidate actor models on one real screen from the phone.

usage: source tools/dev-keys.sh && python3 tools/probe_models.py [--reps 3] [--no-image]

Captures the current screen through the iCTRL runner (screenshot plus a numbered list of
visible elements), asks each model for the next actions in Stardive's line format, and
reports time to first token, time to the first complete action line, and total time.
"""
import argparse
import base64
import json
import os
import re
import statistics
import sys
import time
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "vendor", "iCTRL", "Scripts"))
import ictrl_rpc as rpc  # noqa: E402

HOST = "127.0.0.1:8200"

SYSTEM = """You operate an iPhone for the user. You are given the user's instruction, a screenshot, and a numbered list of visible elements.
Reply with actions only, one per line, no other text:
tap <number>            tap a listed element
tap_xy <x> <y>          tap a point (in points) when no listed element fits
type "<text>"           type into the focused field
swipe <up|down|left|right>
home                    go to the Home Screen
open "<app name>"       open an app
done "<few words>"      the instruction is complete
Emit every action you can decide from this screen, in order, then stop. Ignore the status pill at the top of the screen."""

MODELS = [
    ("cerebras", "https://api.cerebras.ai/v1/chat/completions", "CEREBRAS_API_KEY", "inkling-2-small", {"max_tokens": 2000}),
    ("gmi", "https://api.gmi-serving.com/v1/chat/completions", "GMI_API_KEY", "openai/gpt-6.1-terra", {}),
    ("gmi", "https://api.gmi-serving.com/v1/chat/completions", "GMI_API_KEY", "google/gemini-3.5-flash-lite", {}),
]

ELEMENT = re.compile(r"^\s*(\w+)(?:, label: '([^']*)')?(?:, id: '([^']*)')?.*\{\{(-?[\d.]+), (-?[\d.]+)\}, \{([\d.]+), ([\d.]+)\}\}")
ACTIONABLE = {"Button", "Key", "Cell", "TextField", "SecureTextField", "SearchField", "Switch", "Link", "Icon", "Tab", "StaticText", "Slider", "TextView", "MenuItem"}


def observe():
    shot = rpc.call(HOST, "screenshot", {"format": "jpeg", "scale": 1, "quality": 0.5}, timeout=20.0)["result"]
    source = rpc.call(HOST, "page_source", {"visible_only": True}, timeout=20.0)["result"].get("source", "")
    elements = []
    for line in source.splitlines():
        m = ELEMENT.match(line)
        if not m:
            continue
        kind, label, ident, x, y, w, h = m.groups()
        name = label or ident
        if kind not in ACTIONABLE or not name or float(w) < 4 or float(h) < 4:
            continue
        elements.append((kind, name[:40], round(float(x) + float(w) / 2), round(float(y) + float(h) / 2)))
    listing = "\n".join(f"{i + 1} {kind} \"{name}\" at {cx},{cy}" for i, (kind, name, cx, cy) in enumerate(elements))
    return shot["data"], listing, elements


def ask(url, key, model, extra, instruction, image_b64, listing, with_image):
    content = [{"type": "text", "text": f"Instruction: {instruction}\n\nVisible elements:\n{listing}"}]
    if with_image:
        content.append({"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{image_b64}"}})
    body = dict({
        "model": model,
        "stream": True,
        "max_tokens": 400,
        "messages": [{"role": "system", "content": SYSTEM}, {"role": "user", "content": content}],
    }, **extra)
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/json", "User-Agent": "stardive-probe/0.1",
    })
    t0 = time.perf_counter()
    first_any = first_content = first_line = None
    text, reasoning_chars, usage = "", 0, None
    with urllib.request.urlopen(req, timeout=60) as resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                break
            try:
                event = json.loads(payload)
            except json.JSONDecodeError:
                continue
            usage = event.get("usage") or usage
            for choice in event.get("choices") or []:
                delta = choice.get("delta") or {}
                reasoning = delta.get("reasoning") or delta.get("reasoning_content") or ""
                piece = delta.get("content") or ""
                now = (time.perf_counter() - t0) * 1000
                if (reasoning or piece) and first_any is None:
                    first_any = now
                reasoning_chars += len(reasoning)
                if piece:
                    if first_content is None:
                        first_content = now
                    text += piece
                    if first_line is None and "\n" in text.strip():
                        first_line = now
    total = (time.perf_counter() - t0) * 1000
    return {"first_any": first_any, "first_content": first_content, "first_line": first_line or total, "total": total,
            "text": text.strip(), "reasoning_chars": reasoning_chars, "usage": usage}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--reps", type=int, default=3)
    ap.add_argument("--no-image", action="store_true", help="send only the element list")
    ap.add_argument("--instruction", default="Work out 7 times 8")
    ap.add_argument("--only", help="substring of the model id to run")
    a = ap.parse_args()

    image, listing, elements = observe()
    print(f"screen: {len(elements)} elements, screenshot {len(image) * 3 // 4 // 1024} KB, image {'off' if a.no_image else 'on'}")
    for provider, url, env, model, extra in MODELS:
        if a.only and a.only not in model:
            continue
        key = os.environ.get(env, "")
        if not key:
            print(f"{model}: {env} is not set, skipped")
            continue
        runs = []
        for _ in range(a.reps):
            try:
                runs.append(ask(url, key, model, extra, a.instruction, image, listing, not a.no_image))
            except urllib.error.HTTPError as e:
                print(f"{model}: HTTP {e.code} {e.read()[:300]!r}")
                break
            except Exception as e:  # noqa: BLE001
                print(f"{model}: {e!r}")
                break
        if not runs:
            continue
        med = lambda k: statistics.median([r[k] for r in runs if r[k] is not None] or [float('nan')])
        print(f"\n{model} ({provider})  n={len(runs)}")
        print(f"  first token {med('first_any'):6.0f} ms | first answer token {med('first_content'):6.0f} ms | first action line {med('first_line'):6.0f} ms | done {med('total'):6.0f} ms")
        print(f"  reasoning chars {runs[-1]['reasoning_chars']} | usage {runs[-1]['usage']}")
        print("  reply: " + runs[-1]["text"].replace("\n", " / ")[:300])


if __name__ == "__main__":
    main()
