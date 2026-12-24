/**
 * src/hands/native-desktop.ts —— 电脑手的原生实现（不走 MCP）。
 *
 * 为什么要这个（2026-11-26 真机）：Windows-MCP（:8000）的 Snapshot / Screenshot /
 * Wait 三个操作经常超时（20 秒 abort），工人等不到结果就判失败。这三件事用
 * PowerShell 直接做，1-2 秒就回，不依赖外部进程。
 *
 * 覆盖的高频操作：
 * - screenshot：截全屏 PNG
 * - wait：等 N 毫秒（纯计时，根本不需要 MCP）
 * - status：拿前台窗口信息（进程名 + 窗口标题）
 * - clipboard_get / clipboard_set / volume / media：剪贴板、音量、媒体键（系统控制）
 *
 * 其余操作（click / type / key / scroll / move / app / snapshot）仍然走 MCP——
 * 那些需要 UI Automation 或 SendInput，内联成本太高。
 */

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

/** PowerShell 超时：截图 10 秒、查窗口 5 秒。超了就回 null 让调用方走 MCP 兜底。 */
const PS_TIMEOUT_MS = 10_000;

export interface NativeResult {
  ok: boolean;
  result: unknown;
  detail?: string;
}

/** 截全屏 PNG，返回 base64。 */
export async function nativeScreenshot(): Promise<NativeResult> {
  const dir = mkdtempSync(join(tmpdir(), "dot-shot-"));
  const path = join(dir, "screen.png");
  const ps = [
    "Add-Type -AssemblyName System.Windows.Forms,System.Drawing",
    "$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
    "$bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height)",
    "$g = [System.Drawing.Graphics]::FromImage($bmp)",
    "$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size)",
    `$bmp.Save('${path.replace(/'/g, "''")}', [System.Drawing.Imaging.ImageFormat]::Png)`,
    "$g.Dispose(); $bmp.Dispose()",
  ].join("\n");
  try {
    await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    const buf = readFileSync(path);
    return {
      ok: true,
      result: {
        content: [{ type: "image", data: buf.toString("base64"), mimeType: "image/png" }],
      },
    };
  } catch (err) {
    return { ok: false, result: null, detail: `原生截图失败：${(err as Error).message}` };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
  }
}

/** 等 N 毫秒。纯计时，不需要 MCP。 */
export async function nativeWait(ms: number): Promise<NativeResult> {
  const clamped = Math.max(0, Math.min(ms, 60_000));
  await new Promise((r) => setTimeout(r, clamped));
  return { ok: true, result: { content: [{ type: "text", text: `等待 ${clamped}ms 完成` }] } };
}

/** 拿前台窗口的进程名和标题。 */
export async function nativeStatus(): Promise<NativeResult> {
  const ps = [
    "Add-Type @'",
    "using System;using System.Runtime.InteropServices;using System.Text;",
    "public class W {",
    "  [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow();",
    "  [DllImport(\"user32.dll\")] public static extern int GetWindowText(IntPtr h, StringBuilder s, int c);",
    "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);",
    "  public static string Info() {",
    "    var h = GetForegroundWindow(); if (h == IntPtr.Zero) return \"\";",
    "    var sb = new StringBuilder(512); GetWindowText(h, sb, 512);",
    "    GetWindowThreadProcessId(h, out uint pid);",
    "    return pid + \"|\" + sb.ToString();",
    "  }",
    "}",
    "'@",
    "[W]::Info()",
  ].join("\n");
  try {
    const { stdout } = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    const line = stdout.trim();
    // 只切第一个 |，标题里含 | 不截断
    const sepIdx = line.indexOf("|");
    const pidStr = sepIdx >= 0 ? line.slice(0, sepIdx) : "";
    const title = sepIdx >= 0 ? line.slice(sepIdx + 1) : line;
    return {
      ok: true,
      result: {
        // structuredContent 是 readDesktopStatus 的主解析面。
        // app/window_id 用 pid 填（非空且稳定），这样 signature 不会是 null，
        // 「接管即停」的基线比对在原生 status 路径也能生效。
        structuredContent: {
          pid: pidStr,
          window: title,
          app: pidStr,
          window_id: pidStr,
          signature: `${pidStr}|${title}`,
        },
        content: [{
          type: "text",
          text: JSON.stringify({ pid: pidStr, window: title, app: pidStr }),
        }],
      },
    };
  } catch (err) {
    return { ok: false, result: null, detail: `原生 status 失败：${(err as Error).message}` };
  }
}

/** 音量键每次大约改变 2 个百分点；限制连按次数，避免一次调用把音量打到头。 */
export const VOLUME_STEP_POINTS = 2;
export const VOLUME_MAX_PRESSES = 50;

/** 音量相对调整（百分点）→ 需要发的音量键与次数；0/非法值返回 null。 */
export function volumePressPlan(delta: number): { key: "up" | "down"; presses: number } | null {
  if (!Number.isFinite(delta) || delta === 0) return null;
  const presses = Math.min(VOLUME_MAX_PRESSES, Math.max(1, Math.round(Math.abs(delta) / VOLUME_STEP_POINTS)));
  return { key: delta > 0 ? "up" : "down", presses };
}

/** 媒体键名字 → Windows 虚拟键码；不认识返回 null。 */
export function mediaVirtualKey(key: unknown): number | null {
  const k = String(key ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (k === "play_pause" || k === "playpause" || k === "play" || k === "pause" || k === "toggle") return 0xb3;
  if (k === "next" || k === "next_track" || k === "track_next") return 0xb0;
  if (k === "prev" || k === "previous" || k === "prev_track" || k === "track_prev") return 0xb1;
  if (k === "stop") return 0xb2;
  return null;
}

/** 剪贴板读取最多返回多少字符：默认 2000，夹在 1..8000。 */
export function clampClipboardChars(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 2000;
  return Math.max(1, Math.min(8000, n));
}

/** 生成按 Win32 虚拟键码连按 N 次的 PowerShell 脚本（纯 ASCII）。 */
function keyPressScript(steps: ReadonlyArray<{ vk: number; presses: number }>): string {
  const lines = [
    "Add-Type @'",
    "using System;using System.Runtime.InteropServices;",
    "public class K {",
    "  [DllImport(\"user32.dll\")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);",
    "  public static void Press(byte vk) { keybd_event(vk, 0, 0, UIntPtr.Zero); keybd_event(vk, 0, 2, UIntPtr.Zero); }",
    "}",
    "'@",
  ];
  for (const step of steps) {
    lines.push(`for ($i = 0; $i -lt ${step.presses}; $i++) { [K]::Press([byte]${step.vk}); Start-Sleep -Milliseconds 30 }`);
  }
  return lines.join("\n");
}

/** 读剪贴板文本；空或非文本返回明确说明，超长截断并告知原长度。 */
export async function nativeClipboardGet(params: Record<string, unknown>): Promise<NativeResult> {
  const maxChars = clampClipboardChars(params["max_chars"]);
  const ps = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "Add-Type -AssemblyName System.Windows.Forms",
    "$t = Get-Clipboard -Raw",
    "if ($null -eq $t) { $t = '' }",
    "$t = [string]$t",
    "$total = $t.Length",
    `$slice = if ($total -gt ${maxChars}) { $t.Substring(0, ${maxChars}) } else { $t }`,
    "$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($slice))",
    "Write-Output (\"$total|\" + $b64)",
  ].join("\n");
  try {
    const { stdout } = await exec("powershell", ["-Sta", "-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    const line = stdout.trim();
    const sep = line.indexOf("|");
    const total = sep >= 0 ? Number.parseInt(line.slice(0, sep), 10) : 0;
    const b64 = sep >= 0 ? line.slice(sep + 1) : "";
    const shown = b64 === "" ? "" : Buffer.from(b64, "base64").toString("utf8");
    const totalNum = Number.isFinite(total) ? total : shown.length;
    const text = totalNum === 0
      ? "剪贴板为空（没有可读文本）"
      : `剪贴板文本（共 ${totalNum} 字${totalNum > shown.length ? `，仅显示前 ${shown.length} 字` : ""}）：\n${shown}`;
    return { ok: true, result: { content: [{ type: "text", text }] } };
  } catch (err) {
    return { ok: false, result: null, detail: `原生 clipboard_get 失败：${(err as Error).message}` };
  }
}

/** 写剪贴板文本（经临时 UTF-8 文件传内容，避开命令行长度与中文编码问题）。 */
export async function nativeClipboardSet(params: Record<string, unknown>): Promise<NativeResult> {
  const text = typeof params["text"] === "string" ? params["text"] : null;
  if (text === null) {
    return { ok: false, result: null, detail: "clipboard_set 需要 params.text（要写入剪贴板的文本）" };
  }
  const dir = mkdtempSync(join(tmpdir(), "dot-clip-"));
  const file = join(dir, "clip.txt");
  try {
    writeFileSync(file, text, "utf8");
    const escaped = file.replace(/'/g, "''");
    const ps = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Windows.Forms",
      `$t = [IO.File]::ReadAllText('${escaped}', [Text.Encoding]::UTF8)`,
      "Set-Clipboard -Value $t",
    ].join("\n");
    await exec("powershell", ["-Sta", "-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    return { ok: true, result: { content: [{ type: "text", text: `已写入剪贴板（${text.length} 字）` }] } };
  } catch (err) {
    return { ok: false, result: null, detail: `原生 clipboard_set 失败：${(err as Error).message}` };
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }
  }
}

/** 调系统音量（相对百分点）或切换静音（Windows 音量键）。 */
export async function nativeVolume(params: Record<string, unknown>): Promise<NativeResult> {
  const rawDelta = params["delta"];
  const delta = typeof rawDelta === "number" && Number.isFinite(rawDelta) ? rawDelta : null;
  const toggleMute = params["toggle_mute"] === true || params["mute"] === true;
  if (delta === null && !toggleMute) {
    return { ok: false, result: null, detail: "volume 需要 params.delta（相对百分比，负=调小、正=调大）或 params.toggle_mute=true" };
  }
  const steps: Array<{ vk: number; presses: number }> = [];
  const notes: string[] = [];
  if (delta !== null) {
    const plan = volumePressPlan(delta);
    if (plan === null) return { ok: false, result: null, detail: "volume 的 delta 不能是 0" };
    steps.push({ vk: plan.key === "up" ? 0xaf : 0xae, presses: plan.presses });
    notes.push(`音量${plan.key === "up" ? "调大" : "调小"}约 ${Math.abs(delta)} 点`);
  }
  if (toggleMute) {
    steps.push({ vk: 0xad, presses: 1 });
    notes.push("切换静音");
  }
  try {
    await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", keyPressScript(steps)], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    return { ok: true, result: { content: [{ type: "text", text: notes.join("；") }] } };
  } catch (err) {
    return { ok: false, result: null, detail: `原生 volume 失败：${(err as Error).message}` };
  }
}

/** 发媒体键（播放/暂停、下一首、上一首、停止）。 */
export async function nativeMedia(params: Record<string, unknown>): Promise<NativeResult> {
  const rawKey = params["key"] ?? params["media_key"] ?? params["action"];
  const vk = mediaVirtualKey(rawKey);
  if (vk === null) {
    return { ok: false, result: null, detail: "media 需要 params.key=play_pause/next/prev/stop" };
  }
  try {
    await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", keyPressScript([{ vk, presses: 1 }])], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    return { ok: true, result: { content: [{ type: "text", text: `已发送媒体键：${String(rawKey)}` }] } };
  } catch (err) {
    return { ok: false, result: null, detail: `原生 media 失败：${(err as Error).message}` };
  }
}

/** 只能走原生实现的工具名：原生失败时直接报错，不再拿 MCP 兜底。 */
export const NATIVE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "ClipboardGet",
  "ClipboardSet",
  "Volume",
  "Media",
]);

/** 能内联的 MCP 工具名 → 原生实现。 */
export const NATIVE_HANDLERS: Record<string, (params: Record<string, unknown>) => Promise<NativeResult>> = {
  Screenshot: () => nativeScreenshot(),
  Wait: (params) => {
    const ms = typeof params["timeout"] === "number" ? params["timeout"]
      : typeof params["seconds"] === "number" ? params["seconds"] * 1000
      : 1000;
    return nativeWait(ms);
  },
  ControlStatus: () => nativeStatus(),
  ClipboardGet: (params) => nativeClipboardGet(params),
  ClipboardSet: (params) => nativeClipboardSet(params),
  Volume: (params) => nativeVolume(params),
  Media: (params) => nativeMedia(params),
};
