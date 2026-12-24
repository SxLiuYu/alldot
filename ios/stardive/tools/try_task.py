#!/usr/bin/env python3
"""Send one instruction to a running Stardive session over the cable and report what happened.

usage: try_task.py "<instruction>" [--speak | --stream] [--timeout 40]

With neither flag the text is injected as one finished sentence. With --stream it is injected a
word at a time at speaking pace, the way the recogniser reports a sentence in progress, and then
as the finished sentence. With --speak the Mac says it aloud, so it goes through the phone's
microphone and Soniox. Needs `iproxy 8201:8201`.
"""
import argparse
import json
import subprocess
import time
import urllib.request

BASE = "http://127.0.0.1:8201"
WORDS_PER_MINUTE = 175
# How long after the last word the recogniser takes to call the sentence finished.
END_OF_SENTENCE_PAUSE = 0.4


def get(path="/status", data=None):
    req = urllib.request.Request(BASE + path, data=data, method="POST" if data is not None else "GET")
    return json.load(urllib.request.urlopen(req, timeout=15))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("instruction")
    ap.add_argument("--speak", action="store_true")
    ap.add_argument("--stream", action="store_true")
    ap.add_argument("--timeout", type=float, default=40)
    a = ap.parse_args()

    before = get()
    if not before["running"]:
        raise SystemExit(f"no session is running: {before.get('problem')}")
    seen = len(before["utterances"])
    previous = json.dumps(before.get("last_task"), sort_keys=True)

    t0 = time.perf_counter()
    spoke_until = None
    if a.speak:
        subprocess.run(["say", "-r", "175", a.instruction])
        spoke_until = time.perf_counter()
    elif a.stream:
        words = a.instruction.split()
        for count in range(1, len(words) + 1):
            get("/partial", " ".join(words[:count]).encode())
            time.sleep(60 / WORDS_PER_MINUTE)
        time.sleep(END_OF_SENTENCE_PAUSE)
        get("/utterance", a.instruction.encode())
        spoke_until = time.perf_counter()
    else:
        get("/utterance", a.instruction.encode())

    trail, last = [], None
    heard_at = None
    while time.perf_counter() - t0 < a.timeout:
        s = get()
        now = time.perf_counter()
        if heard_at is None and len(s["utterances"]) > seen:
            heard_at = now
        step = (s["phase"], s["label"], s["heard"][:70])
        if step != last:
            trail.append((round(now - t0, 2), *step))
            last = step
        task = s.get("last_task")
        if task and json.dumps(task, sort_keys=True) != previous and s["phase"] in ("listening",):
            break
        time.sleep(0.12)

    s = get()
    for t, phase, label, heard in trail:
        print(f"  {t:6.2f}s  {phase:10s} {label:18s} {heard}")
    if a.speak and heard_at:
        print(f"utterance recognised {heard_at - spoke_until:+.2f}s after the Mac stopped speaking: {s['utterances'][-1]!r}")
    print("last_task:", json.dumps(s.get("last_task"), indent=1))
    if s.get("problem"):
        print("problem:", s["problem"])


if __name__ == "__main__":
    main()
