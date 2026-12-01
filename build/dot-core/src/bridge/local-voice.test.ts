/**
 * src/bridge/local-voice.test.ts —— 本地免费语音引擎的验收。
 * 不真跑模型（慢），只钉住接口形状、helper 路径、以及能找到 python。
 * 真机链路用 build/tools/local-voice.py 单独验证。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createLocalVoiceUpstream } from "./local-voice.ts";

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

test("PATH 里能找到 python（本地引擎依赖它跑 edge-tts / whisper）", () => {
  const out = execFileSync(process.env.ALLDOT_VOICE_PYTHON || "python", ["--version"], { encoding: "utf8" });
  assert.match(out, /Python 3\./);
});
