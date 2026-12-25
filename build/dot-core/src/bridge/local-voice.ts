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
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { VoiceUpstream } from "./voice.ts";
import { guardChildStreams } from "../runtime/child-streams.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** build/dot-core/src/bridge → build/tools */
const HELPER = join(HERE, "..", "..", "..", "tools", "local-voice.py");
/** 系统 python（edge-tts / faster-whisper 装在这里；用 PATH 里的裸名，部署时若不在 PATH 可用环境变量覆盖）。 */
const PYTHON = process.env.CHARLIE_VOICE_PYTHON || process.env.ALLDOT_VOICE_PYTHON || "python";
const RUN_TIMEOUT_MS = 120_000;

interface PythonOpts {
  python?: string;
  helper?: string;
  timeoutMs?: number;
}

function runPython(args: string[], extraEnv: Record<string, string> = {}, opts: PythonOpts = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const python = opts.python ?? PYTHON;
  const helper = opts.helper ?? HELPER;
  const timeoutMs = opts.timeoutMs ?? RUN_TIMEOUT_MS;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(python, ["-I", helper, ...args], {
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
    const timer = setTimeout(() => child.kill(), timeoutMs);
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

export interface LocalVoiceOptions {
  /** 覆盖系统 python / helper 路径（测试注入用，默认走 PYTHON / HELPER）。 */
  python?: string;
  helper?: string;
  /** 单次子进程超时（毫秒）。 */
  runTimeoutMs?: number;
}

export interface LocalVoiceUpstream extends VoiceUpstream {
  /** 结束常驻 TTS worker（测试/退出用）。 */
  close(): void;
}

interface WorkerReply {
  id?: number | string;
  ok?: boolean;
  error?: string;
  engine?: string;
  bytes?: number;
}

interface Inflight {
  id: number;
  resolve: (msg: WorkerReply) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createLocalVoiceUpstream(
  defaultVoice = "zh-CN-XiaoxiaoNeural",
  defaultRate = "",
  options: LocalVoiceOptions = {},
): LocalVoiceUpstream {
  const python = options.python ?? PYTHON;
  const helper = options.helper ?? HELPER;
  const runTimeoutMs = options.runTimeoutMs ?? RUN_TIMEOUT_MS;
  const run = (args: string[], extraEnv: Record<string, string> = {}) =>
    runPython(args, extraEnv, { python, helper, timeoutMs: runTimeoutMs });

  // 常驻 TTS worker：每次冷启动 python -I + import edge_tts 约 1.5s，改成进程常驻、
  // 请求走 stdin/stdout 的 JSON 行。worker 崩溃/超时/返回失败时回落单次 tts 子进程。
  let worker: ReturnType<typeof spawn> | null = null;
  let workerBuf = "";
  let seq = 0;
  let inflight: Inflight | null = null;
  let chain: Promise<unknown> = Promise.resolve();

  function failInflight(err: Error): void {
    if (inflight === null) return;
    const p = inflight;
    inflight = null;
    clearTimeout(p.timer);
    p.reject(err);
  }

  function killWorker(): void {
    const w = worker;
    worker = null;
    workerBuf = "";
    if (w !== null) {
      try { w.stdin?.end(); } catch { /* 已关闭 */ }
      try { w.kill(); } catch { /* 已退出 */ }
    }
  }

  function ensureWorker(): ReturnType<typeof spawn> {
    if (worker !== null && worker.exitCode === null && !worker.killed) return worker;
    workerBuf = "";
    const child = spawn(python, ["-I", helper, "worker"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env },
    });
    worker = child;
    guardChildStreams(child);
    child.stdout?.on("data", (d) => {
      if (worker !== child) return;
      workerBuf += String(d);
      for (;;) {
        const nl = workerBuf.indexOf("\n");
        if (nl < 0) break;
        const line = workerBuf.slice(0, nl).trim();
        workerBuf = workerBuf.slice(nl + 1);
        if (line === "") continue;
        let msg: WorkerReply;
        try { msg = JSON.parse(line) as WorkerReply; } catch { continue; }
        if (inflight !== null && msg !== null && String(msg.id) === String(inflight.id)) {
          const p = inflight;
          inflight = null;
          clearTimeout(p.timer);
          p.resolve(msg);
        }
      }
    });
    // stderr 只丢弃也要挂监听，否则管道写满会阻塞 worker。
    child.stderr?.on("data", () => { /* 错误经 stdout JSON 行回报 */ });
    child.on("error", (e) => {
      if (worker === child) worker = null;
      failInflight(new Error(e.message));
    });
    child.on("close", (code) => {
      if (worker === child) worker = null;
      failInflight(new Error(`TTS worker 退出（${code}）`));
    });
    return child;
  }

  function workerSpeak(text: string, voice: string, rate: string, outPath: string): Promise<WorkerReply> {
    return new Promise((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try {
        child = ensureWorker();
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
        return;
      }
      if (child.exitCode !== null) {
        reject(new Error("TTS worker 不可用"));
        return;
      }
      const id = ++seq;
      const timer = setTimeout(() => {
        if (inflight !== null && inflight.id === id) {
          inflight = null;
          killWorker();
          reject(new Error("TTS worker 超时"));
        }
      }, runTimeoutMs);
      inflight = { id, resolve, reject, timer };
      // 空 rate 不发字段：让 worker 沿用进程环境里的 CHARLIE_TTS_RATE，与单次路径行为一致。
      const payload = rate === "" ? { id, text, out: outPath, voice } : { id, text, out: outPath, voice, rate };
      try {
        child.stdin?.write(`${JSON.stringify(payload)}\n`);
      } catch (err) {
        failInflight(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** 同一时刻只让一个请求在 worker 上跑，避免 stdout 响应交错、id 对不上。 */
  function serialize<T>(task: () => Promise<T>): Promise<T> {
    const next = chain.then(task, task);
    chain = next.then(() => undefined, () => undefined);
    return next;
  }

  return {
    async transcript(audio: Uint8Array, filename: string, contentType: string): Promise<string> {
      const dir = mkdtempSync(join(tmpdir(), "dot-asr-"));
      const audioPath = join(dir, `voice.${asrExtension(filename, contentType)}`);
      try {
        writeFileSync(audioPath, audio);
        const r = await run(["asr", audioPath]);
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
        // 语速非空才传；空串留给 edge-tts 默认（进程环境里的 CHARLIE_TTS_RATE 仍可兜底）。
        const chosen = voice ?? defaultVoice;
        const rate = defaultRate.trim();

        // 先走常驻 worker；任何异常（崩溃/超时/单条失败）都回落单次 tts 子进程。
        let j: { ok?: boolean; error?: string; engine?: string } | null = null;
        try {
          const reply = await serialize(() => workerSpeak(text, chosen, rate, outPath));
          if (reply.ok === true && existsSync(outPath)) {
            return { bytes: new Uint8Array(readFileSync(outPath)), engine: reply.engine ?? "edge-tts" };
          }
        } catch { /* 回落单次路径 */ }

        const extraEnv: Record<string, string> = { CHARLIE_TTS_VOICE: chosen };
        if (rate !== "") extraEnv.CHARLIE_TTS_RATE = rate;
        const r = await run(["tts", outPath, text], extraEnv);
        j = lastJson<{ ok?: boolean; error?: string; engine?: string }>(r.stdout);
        if (j?.ok !== true) throw new Error(j?.error ?? `本地 TTS 失败（exit ${r.code}）：${r.stderr.slice(0, 160)}`);
        return { bytes: new Uint8Array(readFileSync(outPath)), engine: j.engine ?? "edge-tts" };
      } finally {
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 同上 */ }
      }
    },

    close(): void {
      failInflight(new Error("local-voice 已关闭"));
      killWorker();
    },
  };
}
