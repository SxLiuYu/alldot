/**
 * src/bridge/voice-play.ts —— 本机实际播放 TTS（ZHU-6 的出声层）。
 *
 * 流程：edge-tts 合成 mp3 字节 → 临时文件 → Windows MCI（winmm.dll mciSendString）
 * `play ... wait` 同步播完；MCI 失败（或合成失败）回落 Windows 离线 SAPI
 * （System.Speech.Synthesis.SpeechSynthesizer）朗读。都失败返回 ok:false，不外抛。
 *
 * 脚本构建是纯函数；默认 runner 用 powershell.exe 执行，单测注入假 runner，绝不真出声。
 */

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createLocalVoiceUpstream } from "./local-voice.ts";

export interface VoicePlayUpstream {
  speak(text: string): Promise<{ bytes: Uint8Array; engine: string | null }>;
  close?(): void;
}

export type VoicePlayRunner = (
  script: string,
  timeoutMs: number,
) => Promise<{ code: number; stdout: string; stderr: string }>;

export interface SpeakOnPcOptions {
  upstream?: VoicePlayUpstream;
  runner?: VoicePlayRunner;
  /** 单次 PowerShell 播放超时；默认 45000ms。 */
  timeoutMs?: number;
  /** 文本裁剪上限；默认 200 字。 */
  maxChars?: number;
}

/** PowerShell 单引号字符串转义：' → ''。 */
function psSingleQuote(s: string): string {
  return s.replace(/'/g, "''");
}

/**
 * 生成 MCI 同步播放 mp3 的 PowerShell 脚本（纯构建，不执行）。
 * winmm.dll 的 mciSendString(string, StringBuilder, int, IntPtr)：open → play wait → close。
 */
export function buildMciPlayScript(mp3Path: string): string {
  const openCmd = psSingleQuote(`open "${mp3Path}" type mpegvideo alias charliev`);
  return [
    "$ErrorActionPreference = 'Stop'",
    "$src = @'",
    "using System;",
    "using System.Text;",
    "using System.Runtime.InteropServices;",
    "public static class CharlieMci {",
    '  [DllImport("winmm.dll", CharSet = CharSet.Unicode)]',
    "  public static extern int mciSendString(string lpstrCommand, StringBuilder lpstrReturnString, int uReturnLength, IntPtr hwndCallback);",
    "}",
    "'@",
    "Add-Type -TypeDefinition $src",
    "$sb = [System.Text.StringBuilder]::new()",
    `$open = [CharlieMci]::mciSendString('${openCmd}', $sb, 0, [IntPtr]::Zero)`,
    "if ($open -ne 0) {",
    '  [Console]::Error.WriteLine("mci open failed: $open")',
    "  exit 1",
    "}",
    "try {",
    "  $r = [CharlieMci]::mciSendString('play charliev wait', $sb, 0, [IntPtr]::Zero)",
    "  if ($r -ne 0) {",
    '    [Console]::Error.WriteLine("mci play failed: $r")',
    "    exit 1",
    "  }",
    "} finally {",
    "  [void][CharlieMci]::mciSendString('close charliev', $sb, 0, [IntPtr]::Zero)",
    "}",
    "exit 0",
  ].join("\n");
}

/** 生成 Windows 离线 SAPI 朗读脚本（纯构建，不执行）。 */
export function buildSapiSpeakScript(text: string): string {
  const literal = psSingleQuote(text);
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Speech",
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "try {",
    `  $synth.Speak('${literal}')`,
    "} finally {",
    "  $synth.Dispose()",
    "}",
    "exit 0",
  ].join("\n");
}

/** 真 runner：powershell.exe 执行脚本（超时由 execFile timeout 兜底，不挂起）。 */
function defaultRunner(script: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    try {
      execFile(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err === null) {
            resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
            return;
          }
          const rawCode = (err as { code?: unknown }).code;
          const code = typeof rawCode === "number" ? rawCode : 1;
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? err.message) });
        },
      );
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * 本机播报一句话：edge-tts → MCI 同步播放；失败回落 SAPI；都失败 ok:false。
 * 传入的 upstream 不替调用方关闭；自己创建的 upstream 在 finally 里 close 防 TTS worker 泄漏。
 */
export async function speakOnPc(
  text: string,
  opts: SpeakOnPcOptions = {},
): Promise<{ ok: boolean; engine: string }> {
  const trimmed = (text ?? "").trim();
  if (trimmed === "") return { ok: false, engine: "none" };
  const maxChars = opts.maxChars ?? 200;
  const clipped = trimmed.length > maxChars ? trimmed.slice(0, maxChars) : trimmed;
  const timeoutMs = opts.timeoutMs ?? 45_000;
  const runner = opts.runner ?? defaultRunner;

  let ownUpstream: { close?: () => void } | null = null;
  const upstream: VoicePlayUpstream =
    opts.upstream ?? (ownUpstream = createLocalVoiceUpstream());

  let dir: string | null = null;
  try {
    dir = await synthesizeVoiceMp3(clipped, upstream);
    const mp3Path = dir === null ? null : join(dir, "voice.mp3");
    const engine = await playVoiceFallbacks(clipped, mp3Path, runner, timeoutMs);
    return engine === null ? { ok: false, engine: "none" } : { ok: true, engine };
  } finally {
    closeOwnVoiceUpstream(ownUpstream);
    cleanupVoiceTempDir(dir);
  }
}

async function synthesizeVoiceMp3(clipped: string, upstream: VoicePlayUpstream): Promise<string | null> {
  try {
    const synth = await upstream.speak(clipped);
    if (synth.bytes.byteLength === 0) return null;
    const dir = mkdtempSync(join(tmpdir(), "dot-voice-play-"));
    writeFileSync(join(dir, "voice.mp3"), synth.bytes);
    return dir;
  } catch {
    return null; // 合成失败：还有离线 SAPI 兜底
  }
}

async function playVoiceFallbacks(
  clipped: string,
  mp3Path: string | null,
  runner: VoicePlayRunner,
  timeoutMs: number,
): Promise<string | null> {
  if (mp3Path !== null) {
    try {
      const r = await runner(buildMciPlayScript(mp3Path), timeoutMs);
      if (r.code === 0) return "edge-tts-mci";
    } catch {
      /* 回落 SAPI */
    }
  }
  try {
    const r = await runner(buildSapiSpeakScript(clipped), timeoutMs);
    if (r.code === 0) return "sapi";
  } catch {
    /* 都失败 */
  }
  return null;
}

function closeOwnVoiceUpstream(own: { close?: () => void } | null): void {
  try {
    own?.close?.();
  } catch {
    /* 关 TTS worker 失败不影响播放结果 */
  }
}

function cleanupVoiceTempDir(dir: string | null): void {
  if (dir === null) return;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* 临时目录删不掉不影响 */
  }
}

