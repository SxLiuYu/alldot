#!/usr/bin/env python3
"""Grade OpenRouter endpoints on the saved Calculator screen with the app's own prompt.

usage: source tools/dev-keys.sh && python3 tools/probe_openrouter.py SYSTEM USER [-n 10] CONFIG...

SYSTEM and USER are files holding the system prompt and the user text the app would send
(ActionPrompt.system() and ActionPrompt.userText(for:)). Each CONFIG is
model@provider-tag[@options], where options are joined by "+": a reasoning effort (low, high,
...), maxN for a reasoning budget of N tokens, tX for temperature X. For example
deepseek/deepseek-v4.1-flash-1214@particle-ai/us/fast@high+t0. The task is "Work out 7 times 8":
right means tap 37, tap 40, tap 38, then a point tap inside the unlisted equals key, optionally
after All Clear (tap 34).
"""
import argparse, base64, json, os, statistics, sys, time, urllib.error, urllib.request
from concurrent.futures import ThreadPoolExecutor

URL = "https://openrouter.ai/api/v1/chat/completions"
HERE = os.path.dirname(os.path.abspath(__file__))


def ask(key, model, tag, effort, system, user, image):
    content = [{"type": "text", "text": user}]
    if image:
        content.append({"type": "image_url", "image_url": {"url": "data:image/jpeg;base64," + image}})
    body = {"model": model, "stream": True, "max_tokens": 2000, "usage": {"include": True},
            "provider": {"order": [tag], "allow_fallbacks": False},
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": content}]}
    for option in (effort or "").split("+"):
        if option.startswith("max"):
            body["reasoning"] = {"max_tokens": int(option[3:])}
        elif option.startswith("t"):
            body["temperature"] = float(option[1:])
        elif option:
            body["reasoning"] = {"effort": option}
    req = urllib.request.Request(URL, data=json.dumps(body).encode(), headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/json", "Accept": "text/event-stream"})
    t0 = time.perf_counter()
    text, first_line, usage = "", None, {}
    with urllib.request.urlopen(req, timeout=30) as resp:
        for raw in resp:
            line = raw.decode().strip()
            if not line.startswith("data:") or line.endswith("[DONE]"):
                continue
            chunk = json.loads(line[5:])
            usage = chunk.get("usage") or usage
            for choice in chunk.get("choices") or []:
                text += (choice.get("delta") or {}).get("content") or ""
            if first_line is None and "\n" in text.strip():
                first_line = (time.perf_counter() - t0) * 1000
    total = (time.perf_counter() - t0) * 1000
    return {"text": text.strip(), "first": first_line or total, "total": total, "usage": usage}


def grade(text):
    lines = [l.strip() for l in text.splitlines() if l.strip()]
    if lines[:1] == ["tap 34"]:
        lines = lines[1:]
    if lines[:3] != ["tap 37", "tap 40", "tap 38"] or len(lines) < 4:
        return False
    if lines[3] == "tap 52":
        # The equals key, when the user text lists it as the unlabelled key 52.
        return True
    if not lines[3].startswith("tap_xy"):
        return False
    try:
        x, y = [float(v) for v in lines[3].split()[1:3]]
    except ValueError:
        return False
    return abs(x - 376) <= 48 and abs(y - 870) <= 24


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("system"); ap.add_argument("user"); ap.add_argument("configs", nargs="+")
    ap.add_argument("-n", type=int, default=10)
    ap.add_argument("--no-image", action="store_true")
    ap.add_argument("--first-line", help="replace the first line of USER (the instruction) and print the replies ungraded")
    a = ap.parse_args()
    key = os.environ["OPENROUTER_API_KEY"]
    system, user = open(a.system).read(), open(a.user).read()
    if a.first_line:
        user = a.first_line + "\n" + user.split("\n", 1)[1]
    image = None if a.no_image else base64.b64encode(open(os.path.join(HERE, "../Core/Fixtures/calculator.jpg"), "rb").read()).decode()
    for config in a.configs:
        model, tag, *rest = config.split("@")
        effort = rest[0] if rest else None
        def one(_):
            try:
                return ask(key, model, tag, effort, system, user, image)
            except urllib.error.HTTPError as e:
                return {"error": f"HTTP {e.code} {e.read()[:160]!r}"}
            except Exception as e:
                return {"error": repr(e)[:160]}
        with ThreadPoolExecutor(2) as pool:
            runs = list(pool.map(one, range(a.n)))
        good = [r for r in runs if "error" not in r]
        errors = [r["error"] for r in runs if "error" in r]
        if not good:
            print(f"{config}: all failed: {errors[0]}"); continue
        first = sorted(r["first"] for r in good)
        if a.first_line:
            print(f"{config} | {a.first_line} | median {statistics.median(first):.0f} ms")
            for r in good:
                print("   ", r["text"].replace("\n", " / ")[:110])
            continue
        right = sum(grade(r["text"]) for r in good)
        wrong = [r["text"].replace("\n", " / ")[:90] for r in good if not grade(r["text"])]
        reasoning = statistics.median((r["usage"].get("completion_tokens_details") or {}).get("reasoning_tokens") or 0 for r in good)
        cost = sum(r["usage"].get("cost") or 0 for r in good)
        print(f"{config}\n   right {right}/{len(good)} | first action median {statistics.median(first):.0f} ms, slowest {first[-1]:.0f} | "
              f"reasoning tokens median {reasoning:.0f} | cost ${cost:.4f}" + (f" | {len(errors)} errors: {errors[0]}" if errors else ""))
        for w in wrong[:4]:
            print("   wrong:", w)


if __name__ == "__main__":
    main()
