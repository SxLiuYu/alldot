/**
 * src/bridge/local-voice.test.ts —— 本地免费语音引擎的验收。
 * 不真跑模型（慢），只钉住接口形状、helper 路径、以及能找到 python。
 * 真机链路用 build/tools/local-voice.py 单独验证。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asrExtension, createLocalVoiceUpstream } from "./local-voice.ts";

test("createLocalVoiceUpstream：返回实现 VoiceUpstream 的对象", () => {
  const v = createLocalVoiceUpstream();
  assert.equal(typeof v.transcript, "function");
  assert.equal(typeof v.speak, "function");
});

test("本地语音 helper 文件存在", () => {
  // local-voice.ts 在 build/dot-core/src/bridge → ../../../tools/local-voice.py
  const helper = new URL("../../../tools/local-voice.py", import.meta.url);
  assert.equal(existsSync(helper), true, `helper 应在 ${helper.pathname}`);
});

test("asrExtension：按 content-type 给扩展名，手机传 wav 不再被当成 webm", () => {
  assert.equal(asrExtension("blob", "audio/wav"), "wav");
  assert.equal(asrExtension("blob", "audio/x-wav; codec=pcm"), "wav");
  assert.equal(asrExtension("blob", "audio/mp4"), "m4a");
  assert.equal(asrExtension("blob", "audio/mpeg"), "mp3");
  // 没有 content-type 时退回文件名
  assert.equal(asrExtension("voice.wav", ""), "wav");
  assert.equal(asrExtension("voice.M4A", "application/octet-stream"), "m4a");
  // 都不认识才用浏览器录音的默认容器
  assert.equal(asrExtension("blob", ""), "webm");
  assert.equal(asrExtension("voice.bin", "application/octet-stream"), "webm");
});

test("PATH 里能找到 python（本地引擎依赖它跑 edge-tts / whisper）", () => {
  const out = execFileSync(process.env.CHARLIE_VOICE_PYTHON || "python", ["--version"], { encoding: "utf8" });
  assert.match(out, /Python 3\./);
});

test("local-voice.py：CHARLIE_TTS_RATE/PITCH 透传，清失效代理不动 NO_PROXY", () => {
  const helper = fileURLToPath(new URL("../../../tools/local-voice.py", import.meta.url));
  const script = [
    "import importlib.util as u, json",
    `spec = u.spec_from_file_location("local_voice", ${JSON.stringify(helper)})`,
    "m = u.module_from_spec(spec); spec.loader.exec_module(m)",
    'env = {"CHARLIE_TTS_RATE": "+15%", "CHARLIE_TTS_PITCH": "+2Hz", "CHARLIE_TTS_VOLUME": ""}',
    'proxy_env = {"HTTP_PROXY": "http://127.0.0.1:1081", "ALL_PROXY": "socks5://127.0.0.1:1080", "NO_PROXY": "localhost"}',
    "out = m.tts_options(env)",
    "m.clear_proxy_env(proxy_env)",
    'print(json.dumps({"opts": out, "proxy": proxy_env}, ensure_ascii=True))',
  ].join("\n");
  const out = execFileSync(process.env.CHARLIE_VOICE_PYTHON || "python", ["-I", "-c", script], {
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out.trim()), {
    opts: { rate: "+15%", pitch: "+2Hz" },
    proxy: { NO_PROXY: "localhost" },
  });
});

test("local-voice.py：旧 ALLDOT_TTS_* 回落，CHARLIE_* 优先（空串也回落），都没有保持默认", () => {
  const helper = fileURLToPath(new URL("../../../tools/local-voice.py", import.meta.url));
  const script = [
    "import importlib.util as u, json",
    `spec = u.spec_from_file_location("local_voice", ${JSON.stringify(helper)})`,
    "m = u.module_from_spec(spec); spec.loader.exec_module(m)",
    "out = {",
    '  "legacy": m.tts_options({"ALLDOT_TTS_RATE": "+15%", "ALLDOT_TTS_PITCH": "+2Hz"}),',
    '  "newWins": m.tts_options({"CHARLIE_TTS_RATE": "+5%", "ALLDOT_TTS_RATE": "+15%"}),',
    '  "emptyNew": m.tts_options({"CHARLIE_TTS_RATE": "", "ALLDOT_TTS_RATE": "+15%"}),',
    '  "none": m.tts_options({}),',
    "}",
    "print(json.dumps(out, ensure_ascii=True))",
  ].join("\n");
  const out = execFileSync(process.env.CHARLIE_VOICE_PYTHON || "python", ["-I", "-c", script], {
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out.trim()), {
    legacy: { rate: "+15%", pitch: "+2Hz" },
    newWins: { rate: "+5%" },
    emptyNew: { rate: "+15%" },
    none: {},
  });
});

test("local-voice.py：ALLDOT_TTS_VOICE 回落，CHARLIE_TTS_VOICE 优先，默认音色不变", () => {
  const helper = fileURLToPath(new URL("../../../tools/local-voice.py", import.meta.url));
  const script = [
    "import importlib.util as u, json, os",
    `spec = u.spec_from_file_location("local_voice", ${JSON.stringify(helper)})`,
    "m = u.module_from_spec(spec); spec.loader.exec_module(m)",
    'for k in ("CHARLIE_TTS_VOICE", "ALLDOT_TTS_VOICE", "CHARLIE_TTS_RATE", "ALLDOT_TTS_RATE"): os.environ.pop(k, None)',
    "default_voice, default_opts = m.worker_tts_options({})",
    'os.environ["ALLDOT_TTS_VOICE"] = "zh-CN-YunxiNeural"; os.environ["ALLDOT_TTS_RATE"] = "+15%"',
    "legacy_voice, legacy_opts = m.worker_tts_options({})",
    'os.environ["CHARLIE_TTS_VOICE"] = "zh-CN-XiaoyiNeural"; os.environ["CHARLIE_TTS_RATE"] = ""',
    "new_voice, new_opts = m.worker_tts_options({})",
    'print(json.dumps({"default": [default_voice, default_opts], "legacy": [legacy_voice, legacy_opts], "new": [new_voice, new_opts]}, ensure_ascii=True))',
  ].join("\n");
  const out = execFileSync(process.env.CHARLIE_VOICE_PYTHON || "python", ["-I", "-c", script], {
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out.trim()), {
    default: ["zh-CN-XiaoxiaoNeural", {}],
    legacy: ["zh-CN-YunxiNeural", { rate: "+15%" }],
    new: ["zh-CN-XiaoyiNeural", { rate: "+15%" }],
  });
});

/** 写一个假 helper：worker 模式按 JSON 行处理，tts 单次模式照旧，每次启动记到 counter 文件。 */
function makeFakeHelper(opts: { workerMode: "ok" | "crash" | "hang"; delayByText?: boolean } = { workerMode: "ok" }): {
  dir: string;
  helper: string;
  counter: string;
} {
  const dir = mkdtempSync(join(tmpdir(), "dot-fake-voice-"));
  const helper = join(dir, "fake-voice.py");
  const counter = join(dir, "spawns.log");
  const script = `
import json, os, sys, time

sys.stdin.reconfigure(encoding="utf-8", errors="replace")

COUNTER = ${JSON.stringify(counter)}
MODE = ${JSON.stringify(opts.workerMode)}
DELAY = ${opts.delayByText === true ? "True" : "False"}

def log(kind):
    with open(COUNTER, "a", encoding="utf-8") as f:
        f.write(kind + "\\n")

def write_audio(path, text):
    with open(path, "wb") as f:
        f.write(("MP3:" + text).encode("utf-8"))

def main():
    args = sys.argv[1:]
    if args and args[0] == "worker":
        log("worker")
        if MODE == "crash":
            sys.exit(3)
        if MODE == "hang":
            time.sleep(30)
            sys.exit(0)
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            req = json.loads(line)
            if DELAY and req.get("text", "").startswith("slow"):
                time.sleep(0.2)
            write_audio(req["out"], req["text"])
            print(json.dumps({"id": req.get("id"), "ok": True, "bytes": len(req["text"]) + 4, "engine": "fake"}), flush=True)
        return 0
    if args and args[0] == "tts":
        log("single")
        write_audio(args[1], args[2])
        print(json.dumps({"ok": True, "bytes": len(args[2]) + 4, "engine": "fake-single"}), flush=True)
        return 0
    print(json.dumps({"ok": False, "error": "unknown"}), flush=True)
    return 2

if __name__ == "__main__":
    try:
        code = main()
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}), flush=True)
        code = 5
    sys.exit(code)
`;
  writeFileSync(helper, script);
  return { dir, helper, counter };
}

test("常驻 TTS worker：连续两次 speak 只 spawn 一次 worker，返回各自音频", async () => {
  const fx = makeFakeHelper();
  const voice = createLocalVoiceUpstream("zh-CN-XiaoyiNeural", "+10%", { helper: fx.helper });
  try {
    const a = await voice.speak("你好");
    const b = await voice.speak("再见");
    assert.equal(Buffer.from(a.bytes).toString("utf8"), "MP3:你好");
    assert.equal(Buffer.from(b.bytes).toString("utf8"), "MP3:再见");
    assert.equal(a.engine, "fake");
    const spawns = readFileSync(fx.counter, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(spawns, ["worker"], `应只起一个常驻 worker，实际：${spawns.join(",")}`);
  } finally {
    voice.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("常驻 TTS worker 崩溃后回落单次 tts，仍能返回音频", async () => {
  const fx = makeFakeHelper({ workerMode: "crash" });
  const voice = createLocalVoiceUpstream("zh-CN-XiaoyiNeural", "", { helper: fx.helper });
  try {
    const a = await voice.speak("崩溃回落");
    assert.equal(Buffer.from(a.bytes).toString("utf8"), "MP3:崩溃回落");
    assert.equal(a.engine, "fake-single");
    const spawns = readFileSync(fx.counter, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(spawns, ["worker", "single"]);
  } finally {
    voice.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("常驻 TTS worker 超时后回落单次 tts，仍能返回音频", async () => {
  const fx = makeFakeHelper({ workerMode: "hang" });
  const voice = createLocalVoiceUpstream("zh-CN-XiaoyiNeural", "", {
    helper: fx.helper,
    runTimeoutMs: 500,
  });
  try {
    const a = await voice.speak("超时回落");
    assert.equal(Buffer.from(a.bytes).toString("utf8"), "MP3:超时回落");
    assert.equal(a.engine, "fake-single");
  } finally {
    voice.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("常驻 TTS worker 并发请求串行且按 id 匹配，不串文本", async () => {
  const fx = makeFakeHelper({ workerMode: "ok", delayByText: true });
  const voice = createLocalVoiceUpstream("zh-CN-XiaoyiNeural", "", { helper: fx.helper });
  try {
    const [a, b, c] = await Promise.all([
      voice.speak("slow-甲"),
      voice.speak("fast-乙"),
      voice.speak("fast-丙"),
    ]);
    assert.equal(Buffer.from(a.bytes).toString("utf8"), "MP3:slow-甲");
    assert.equal(Buffer.from(b.bytes).toString("utf8"), "MP3:fast-乙");
    assert.equal(Buffer.from(c.bytes).toString("utf8"), "MP3:fast-丙");
    const spawns = readFileSync(fx.counter, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(spawns, ["worker"]);
  } finally {
    voice.close();
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("local-voice.py worker 模式：按行 JSON 协议，id 对应、音色/语速透传、写到指定路径", () => {
  const helper = fileURLToPath(new URL("../../../tools/local-voice.py", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "dot-voice-py-worker-"));
  try {
    const fakeDir = join(dir, "fake");
    const outDir = join(dir, "out");
    mkdirSync(fakeDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(fakeDir, "edge_tts.py"),
      [
        "import asyncio, json, os",
        "class Communicate:",
        "    def __init__(self, text, voice, **kw):",
        "        self.text = text; self.voice = voice; self.kw = kw",
        "        with open(os.environ.get('FAKE_EDGE_LOG', 'log.jsonl'), 'a', encoding='utf-8') as f:",
        "            f.write(json.dumps({'text': text, 'voice': voice, 'kw': kw}) + '\\n')",
        "    async def save(self, path):",
        "        with open(path, 'wb') as f: f.write(('AUDIO:' + self.text).encode('utf-8'))",
        "    async def stream(self):",
        "        yield {'type': 'audio', 'data': ('AUDIO:' + self.text).encode('utf-8')}",
        "",
      ].join("\n"),
    );
    const runner = [
      "import runpy, sys",
      "sys.path.insert(0, sys.argv[2])",
      "sys.argv = [sys.argv[1], 'worker']",
      "runpy.run_path(sys.argv[0], run_name='__main__')",
    ].join("\n");
    const out1 = join(outDir, "a.mp3");
    const out2 = join(outDir, "b.mp3");
    const requests = [
      JSON.stringify({ id: "r1", text: "第一条", out: out1, voice: "zh-CN-XiaoyiNeural", rate: "+10%" }),
      JSON.stringify({ id: "r2", text: "第二条", out: out2, voice: "zh-CN-YunxiNeural", rate: "" }),
    ].join("\n") + "\n";
    const logPath = join(dir, "edge.log");
    const res = execFileSync(process.env.CHARLIE_VOICE_PYTHON || "python", ["-I", "-c", runner, helper, fakeDir], {
      input: requests,
      encoding: "utf8",
      env: { ...process.env, FAKE_EDGE_LOG: logPath },
    });
    const lines = res.trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.deepEqual(lines.map((l) => l.id), ["r1", "r2"]);
    assert.deepEqual(lines.map((l) => l.ok), [true, true]);
    assert.equal(readFileSync(out1, "utf8"), "AUDIO:第一条");
    assert.equal(readFileSync(out2, "utf8"), "AUDIO:第二条");
    const calls = readFileSync(logPath, "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
    assert.deepEqual(calls.map((c) => c.voice), ["zh-CN-XiaoyiNeural", "zh-CN-YunxiNeural"]);
    assert.deepEqual(calls.map((c) => c.kw.rate), ["+10%", undefined]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

