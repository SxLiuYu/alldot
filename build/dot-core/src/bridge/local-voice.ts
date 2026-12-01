/**
 * src/bridge/local-voice.ts —— 免费本地语音引擎（无需 key / 无需外部服务器）。
 *
 * TTS：edge-tts（微软免费在线合成，中文音色），ASR：faster-whisper（本机 CPU）。
 * 都通过 build/tools/local-voice.py 子进程调用；那台连不上的 sxliuyu.bond 不再依赖。
 *
 * 优先级：上游（如果配了 key）不可用或没配时，回落到这里；两边都不行才让
 * 前端走浏览器 Web Speech。
 */

import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { VoiceUpstream } from "./voice.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** build/dot-core/src/bridge → build/tools */
const HELPER = join(HERE, "..", "..", "..", "tools", "local-voice.py");
/** 系统 python（edge-tts / faster-whisper 装在这里；用 PATH 里的裸名，部署时若不在 PATH 可用环境变量覆盖）。 */
const PYTHON = process.env.ALLDOT_VOICE_PYTHON || "python";
const RUN_TIMEOUT_MS = 120_000;

function runPython(args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(PYTHON, ["-I", HELPER, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: (err as Error).message });
      return;
    }
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), RUN_TIMEOUT_MS);
    child.stdout?.on("data", (d) => { out += String(d); });
    child.stderr?.on("data", (d) => { err += String(d); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ code: -1, stdout: out, stderr: e.message }); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: out, stderr: err });
    });
  });
}

/** stdout 最后一行 JSON。 */
function lastJson<T>(stdout: string): T | null {
  const line = stdout.trim().split(/\r?\n/).reverse().find((l) => l.trim().startsWith("{"));
  if (line === undefined) return null;
  try { return JSON.parse(line) as T; } catch { return null; }
}

export function createLocalVoiceUpstream(defaultVoice = "zh-CN-XiaoxiaoNeural"): VoiceUpstream {
  return {
    async transcript(audio: Uint8Array, _filename: string, _contentType: string): Promise<string> {
      const dir = mkdtempSync(join(tmpdir(), "dot-asr-"));
      const audioPath = join(dir, "voice.webm");
      try {
        writeFileSync(audioPath, audio);
        const r = await runPython(["asr", audioPath]);
        const j = lastJson<{ ok?: boolean; text?: string; error?: string }>(r.stdout);
        if (j?.ok === true && typeof j.text === "string" && j.text.trim() !== "") return j.text.trim();
        throw new Error(j?.error ?? `本地 ASR 失败（exit ${r.code}）：${r.stderr.slice(0, 160)}`);
      } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录删不掉不影响 */ }
      }
    },

    async speak(text: string, voice?: string): Promise<{ bytes: Uint8Array; engine: string | null }> {
      const dir = mkdtempSync(join(tmpdir(), "dot-tts-"));
      const outPath = join(dir, "voice.mp3");
      try {
        // 总是显式设音色：不依赖进程环境（可能残留 alloy 等旧值导致 edge-tts 报 NoAudioReceived）。
        const chosen = voice ?? defaultVoice;
        const prev = process.env.ALLDOT_TTS_VOICE;
        process.env.ALLDOT_TTS_VOICE = chosen;
        let r;
        try { r = await runPython(["tts", outPath, text]); }
        finally {
          if (prev === undefined) delete process.env.ALLDOT_TTS_VOICE;
          else process.env.ALLDOT_TTS_VOICE = prev;
        }
        const j = lastJson<{ ok?: boolean; error?: string; engine?: string }>(r.stdout);
        if (j?.ok !== true) throw new Error(j?.error ?? `本地 TTS 失败（exit ${r.code}）：${r.stderr.slice(0, 160)}`);
        return { bytes: new Uint8Array(readFileSync(outPath)), engine: j.engine ?? "edge-tts" };
      } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 同上 */ }
      }
    },
  };
}
