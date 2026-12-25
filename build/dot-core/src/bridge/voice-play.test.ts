/**
 * src/bridge/voice-play.test.ts —— 本机播报（edge-tts mp3 → MCI，失败回落 SAPI）验收。
 * 全部注入假 upstream / 假 runner；测试绝不真出声、绝不起真 TTS。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { buildMciPlayScript, buildSapiSpeakScript, speakOnPc } from "./voice-play.ts";

const MCI_MARKERS = ["winmm.dll", "mciSendString", "StringBuilder", "type mpegvideo alias charliev", "play charliev wait", "close charliev"];

test("buildMciPlayScript：声明 winmm.dll mciSendString，open/play wait/close 齐全，单引号双写转义", () => {
  const script = buildMciPlayScript("C:\\tmp\\o'brien\\voice.mp3");
  for (const m of MCI_MARKERS) assert.ok(script.includes(m), `MCI 脚本缺 ${m}`);
  assert.ok(script.includes(`o''brien`), "路径里的单引号应双写成 ''");
  assert.ok(!/open "C:\\tmp\\o'brien/.test(script), "不得把未转义单引号留在 PS 字符串里");
  assert.ok(script.includes(`open "C:\\tmp\\o''brien\\voice.mp3" type mpegvideo alias charliev`));
  assert.match(script, /exit 1/);
});

test("buildSapiSpeakScript：System.Speech 合成朗读，单引号双写转义，最后 Dispose", () => {
  const script = buildSapiSpeakScript("别念了，I'm Charlie");
  assert.ok(script.includes("System.Speech"));
  assert.ok(script.includes("SpeechSynthesizer"));
  assert.ok(script.includes("Speak('别念了，I''m Charlie')"));
  assert.ok(script.includes("Dispose()"));
});

test("生成的 PowerShell 脚本语法解析 0 错误（只解析不执行）", { skip: process.platform !== "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-voice-play-parse-"));
  try {
    const runner = join(dir, "parse.ps1");
    writeFileSync(
      runner,
      [
        "param([string]$Path)",
        "$tokens = $null",
        "$errors = $null",
        "[System.Management.Automation.Language.Parser]::ParseInput([System.IO.File]::ReadAllText($Path), [ref]$tokens, [ref]$errors) | Out-Null",
        "Write-Output $errors.Count",
      ].join("\n"),
      "utf8",
    );
    const scripts: Record<string, string> = {
      mci: buildMciPlayScript("C:\\Users\\o'brien\\AppData\\Local\\Temp\\dot-voice\\voice.mp3"),
      sapi: buildSapiSpeakScript("你好，I'm Charlie！停一下。"),
    };
    for (const [name, script] of Object.entries(scripts)) {
      const file = join(dir, `${name}.ps1`);
      writeFileSync(file, script, "utf8");
      const out = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", runner, file],
        { encoding: "utf8", windowsHide: true, timeout: 30_000 },
      ).trim();
      assert.equal(out, "0", `${name} 脚本语法错误数应为 0，实际 ${out}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface RunCall {
  script: string;
  timeoutMs: number;
}

function fakeUpstream(textSeen: string[] = [], opts: { bytes?: Uint8Array; fail?: boolean } = {}) {
  const state = { closeCalls: 0 };
  return {
    state,
    upstream: {
      async speak(text: string) {
        textSeen.push(text);
        if (opts.fail === true) throw new Error("edge-tts 失败");
        return { bytes: opts.bytes ?? new Uint8Array([0x49, 0x44, 0x33, 1, 2, 3]), engine: "edge-tts" };
      },
      close() {
        state.closeCalls += 1;
      },
    },
  };
}

function fakeRunner(codes: number[]) {
  const calls: RunCall[] = [];
  const runner = async (script: string, timeoutMs: number) => {
    calls.push({ script, timeoutMs });
    const code = codes[calls.length - 1] ?? 1;
    return { code, stdout: "", stderr: code === 0 ? "" : "boom" };
  };
  return { calls, runner };
}

const MP3_PATH_RE = /open "([^"]+)" type mpegvideo alias charliev/;

test("空文本不调播放器直接 ok:false", async () => {
  const seen: string[] = [];
  const { upstream } = fakeUpstream(seen);
  const { calls, runner } = fakeRunner([0]);
  const r = await speakOnPc("   ", { upstream, runner });
  assert.equal(r.ok, false);
  assert.equal(r.engine, "none");
  assert.equal(seen.length, 0);
  assert.equal(calls.length, 0);
});

test("MCI 成功：engine=edge-tts-mci，只跑一次 runner，临时 mp3 清干净，注入的 upstream 不被关闭", async () => {
  const seen: string[] = [];
  const { upstream, state } = fakeUpstream(seen);
  const { calls, runner } = fakeRunner([0]);
  const r = await speakOnPc("  今天要批三件事  ", { upstream, runner, timeoutMs: 5000 });
  assert.deepEqual(r, { ok: true, engine: "edge-tts-mci" });
  assert.deepEqual(seen, ["今天要批三件事"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.timeoutMs, 5000);
  const m = MP3_PATH_RE.exec(calls[0]!.script);
  assert.ok(m !== null, "MCI 脚本应包含临时 mp3 路径");
  const mp3Path = m![1]!;
  assert.match(mp3Path.replace(/\\/g, "/"), /voice\.mp3$/);
  assert.equal(existsSync(mp3Path), false, "临时 mp3 应被清理");
  assert.equal(existsSync(dirname(mp3Path)), false, "临时目录应被清理");
  assert.equal(state.closeCalls, 0, "传入的 upstream 不替别人关");
});

test("MCI 失败回落 SAPI 成功：engine=sapi，跑两次 runner", async () => {
  const { upstream } = fakeUpstream();
  const { calls, runner } = fakeRunner([1, 0]);
  const r = await speakOnPc("你好", { upstream, runner });
  assert.deepEqual(r, { ok: true, engine: "sapi" });
  assert.equal(calls.length, 2);
  assert.ok(calls[0]!.script.includes("mciSendString"));
  assert.ok(calls[1]!.script.includes("Speak('你好')"));
});

test("MCI 与 SAPI 都失败：ok:false 且不外抛，临时文件清理", async () => {
  const { upstream } = fakeUpstream();
  const { calls, runner } = fakeRunner([1, 1]);
  const r = await speakOnPc("你好", { upstream, runner });
  assert.deepEqual(r, { ok: false, engine: "none" });
  assert.equal(calls.length, 2);
  const mp3Path = MP3_PATH_RE.exec(calls[0]!.script)![1]!;
  assert.equal(existsSync(mp3Path), false);
  assert.equal(existsSync(dirname(mp3Path)), false);
});

test("TTS 合成抛错也能回落 SAPI", async () => {
  const { upstream } = fakeUpstream([], { fail: true });
  const { calls, runner } = fakeRunner([0]);
  const r = await speakOnPc("离线也能念", { upstream, runner });
  assert.deepEqual(r, { ok: true, engine: "sapi" });
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.script.includes("Speak('离线也能念')"));
});

test("超长文本裁剪到 maxChars（默认 200）", async () => {
  const seen: string[] = [];
  const { upstream } = fakeUpstream(seen);
  const { runner } = fakeRunner([0]);
  await speakOnPc("长".repeat(400), { upstream, runner });
  assert.equal(seen[0]?.length, 200);
  await speakOnPc("短".repeat(50), { upstream, runner, maxChars: 10 });
  assert.equal(seen[1]?.length, 10);
});

test("文本含单引号时 SAPI 脚本转义成 ''", async () => {
  const { upstream } = fakeUpstream();
  const { calls, runner } = fakeRunner([1, 0]);
  await speakOnPc("I'm Charlie", { upstream, runner });
  assert.ok(calls[1]!.script.includes("Speak('I''m Charlie')"));
});
