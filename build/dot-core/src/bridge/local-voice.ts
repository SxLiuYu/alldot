/**
 * src/bridge/local-voice.ts —— 免费本地语音引擎（无需 key / 无需外部服务器）。
 *
 * TTS：edge-tts（微软免费在线合成，中文音色），ASR：faster-whisper（本机 CPU）。
 * 都通过 build/tools/local-voice.py 子进程调用；那台连不上的 example.com 不再依赖。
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
import { guardChildStreams } from "../runtime/child-streams.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** build/dot-core/src/bridge → build/tools */
const HELPER = join(HERE, "..", "..", "..", "tools", "local-voice.py");
/** 系统 python（edge-tts / faster-whisper 装在这里；用 PATH 里的裸名，部署时若不在 PATH 可用环境变量覆盖）。 */
const PYTHON = process.env.ALLDOT_VOICE_PYTHON || "python";
const RUN_TIMEOUT_MS = 120_000;

function runPython(args: string[], extraEnv: Record<string, string> = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(PYTHON, ["-I", HELPER, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
      });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: (err as Error).message });
      return;
    }
    let out = "";
    let err = "";
    // 超时 child.kill() 后管道读端可能发 ECONNRESET/EPIPE；没监听会变成未捕获异常（2026-12-20）。
    guardChildStreams(child);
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

/**
 * 上传音频的扩展名：faster-whisper 靠 ffmpeg 按扩展名猜容器，写错就当坏文件拒掉。
 * 2026-12-08 真机踩到：手机 App 传 wav，桥一律存成 voice.webm，识别直接报
 * `InvalidDataError: Invalid data found when processing input`。浏览器录音是 webm，
 * 手机原生录音多是 wav/m4a，所以按 content-type、再按文件名、最后才回 webm。
 */
export function asrExtension(filename: string, contentType: string): string {
  const ct = (contentType ?? "").toLowerCase();
  const map: Record<string, string> = {
    "audio/wav": "wav",
    "audio/x-wav": "wav",
    "audio/wave": "wav",
    "audio/vnd.wave": "wav",
    "audio/mpeg": "mp3",
    "audio/mp3": "mp3",
    "audio/mp4": "m4a",
    "audio/m4a": "m4a",
    "audio/x-m4a": "m4a",
    "audio/ogg": "ogg",
    "audio/opus": "opus",
    "audio/webm": "webm",
    "video/webm": "webm",
  };
  const byType = map[ct.split(";")[0]?.trim() ?? ""];
  if (byType !== undefined) return byType;
  const byName = /\.([a-z0-9]{2,5})$/i.exec(filename ?? "")?.[1]?.toLowerCase();
  if (byName !== undefined && ["wav", "mp3", "m4a", "ogg", "opus", "webm", "flac"].includes(byName)) return byName;
  return "webm";
}

export function createLocalVoiceUpstream(defaultVoice = "zh-CN-XiaoxiaoNeural", defaultRate = ""): VoiceUpstream {
  return {
    async transcript(audio: Uint8Array, filename: string, contentType: string): Promise<string> {
      const dir = mkdtempSync(join(tmpdir(), "dot-asr-"));
      const audioPath = join(dir, `voice.${asrExtension(filename, contentType)}`);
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
        // 语速非空才传；空串留给 edge-tts 默认（进程环境里的 ALLDOT_TTS_RATE 仍可兜底）。
        const chosen = voice ?? defaultVoice;
        const extraEnv: Record<string, string> = { ALLDOT_TTS_VOICE: chosen };
        const rate = defaultRate.trim();
        if (rate !== "") extraEnv.ALLDOT_TTS_RATE = rate;
        const r = await runPython(["tts", outPath, text], extraEnv);
        const j = lastJson<{ ok?: boolean; error?: string; engine?: string }>(r.stdout);
        if (j?.ok !== true) throw new Error(j?.error ?? `本地 TTS 失败（exit ${r.code}）：${r.stderr.slice(0, 160)}`);
        return { bytes: new Uint8Array(readFileSync(outPath)), engine: j.engine ?? "edge-tts" };
      } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 同上 */ }
      }
    },
  };
}
