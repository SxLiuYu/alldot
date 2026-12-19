/**
 * src/bridge/local-voice.test.ts —— 本地免费语音引擎的验收。
 * 不真跑模型（慢），只钉住接口形状、helper 路径、以及能找到 python。
 * 真机链路用 build/tools/local-voice.py 单独验证。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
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
  const out = execFileSync(process.env.ALLDOT_VOICE_PYTHON || "python", ["--version"], { encoding: "utf8" });
  assert.match(out, /Python 3\./);
});

test("local-voice.py：ALLDOT_TTS_RATE/PITCH 透传，清失效代理不动 NO_PROXY", () => {
  const helper = fileURLToPath(new URL("../../../tools/local-voice.py", import.meta.url));
  const script = [
    "import importlib.util as u, json",
    `spec = u.spec_from_file_location("local_voice", ${JSON.stringify(helper)})`,
    "m = u.module_from_spec(spec); spec.loader.exec_module(m)",
    'env = {"ALLDOT_TTS_RATE": "+15%", "ALLDOT_TTS_PITCH": "+2Hz", "ALLDOT_TTS_VOLUME": ""}',
    'proxy_env = {"HTTP_PROXY": "http://127.0.0.1:1081", "ALL_PROXY": "socks5://127.0.0.1:1080", "NO_PROXY": "localhost"}',
    "out = m.tts_options(env)",
    "m.clear_proxy_env(proxy_env)",
    'print(json.dumps({"opts": out, "proxy": proxy_env}, ensure_ascii=True))',
  ].join("\n");
  const out = execFileSync(process.env.ALLDOT_VOICE_PYTHON || "python", ["-I", "-c", script], {
    encoding: "utf8",
  });
  assert.deepEqual(JSON.parse(out.trim()), {
    opts: { rate: "+15%", pitch: "+2Hz" },
    proxy: { NO_PROXY: "localhost" },
  });
});
