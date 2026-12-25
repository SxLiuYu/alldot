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

/* ------------------------------------------------------------------ 窗口管理 / 亮度 / 本机通知 */

/** PowerShell 执行结果：可注入 runner 的导出函数统一用它（单测传假 runner，不碰真桌面）。 */
export interface PsRunResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type PsRunner = (ps: string) => Promise<PsRunResult>;

async function defaultPsRunner(ps: string): Promise<PsRunResult> {
  try {
    const { stdout, stderr } = await exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      timeout: PS_TIMEOUT_MS,
      windowsHide: true,
    });
    return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (err) {
    const e = err as { code?: unknown; stdout?: unknown; stderr?: unknown; message?: string };
    return {
      code: typeof e.code === "number" ? e.code : 1,
      stdout: typeof e.stdout === "string" ? e.stdout : "",
      stderr: typeof e.stderr === "string" && e.stderr !== "" ? e.stderr : String(e.message ?? ""),
    };
  }
}

/** PowerShell 单引号字符串转义：去换行/控制字符，再把单引号双写。 */
export function psQuote(value: string): string {
  return String(value ?? "")
    .replace(/[\r\n]+/g, " ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/'/g, "''");
}

function parseJsonLine(stdout: string): Record<string, unknown> | null {
  const lines = String(stdout ?? "").split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const value = JSON.parse(lines[i] as string);
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        return value as Record<string, unknown>;
      }
    } catch {
      // 不是 JSON 行，继续往上找
    }
  }
  return null;
}

type ParsedParams<T> = { ok: true; value: T } | { ok: false; error: string };

const WINDOW_MODES = ["minimize", "restore", "maximize", "switch", "move"] as const;
export type WindowManageMode = (typeof WINDOW_MODES)[number];

export interface WindowManageOpts {
  mode: WindowManageMode;
  title?: string;
  hwnd?: number;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

type WinFieldNum = { ok: true; value?: number } | { ok: false; error: string };
type WinFieldStr = { ok: true; value?: string } | { ok: false; error: string };

function intInRange(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function hasPresentField(v: unknown): boolean {
  return v !== undefined && v !== null && v !== "";
}

function parseWindowModeValue(raw: Record<string, unknown>): WindowManageMode | null {
  const modeRaw = typeof raw["mode"] === "string" ? raw["mode"].trim().toLowerCase() : "";
  return (WINDOW_MODES as readonly string[]).includes(modeRaw) ? (modeRaw as WindowManageMode) : null;
}

function parseWindowTitleField(raw: Record<string, unknown>): WinFieldStr {
  if (!hasPresentField(raw["title"])) return { ok: true };
  if (typeof raw["title"] !== "string") return { ok: false, error: "window_manage 的 title 要是字符串" };
  const cleaned = raw["title"].replace(/[\r\n]+/g, " ").trim();
  if (cleaned.length < 1 || cleaned.length > 120) return { ok: false, error: "window_manage 的 title 长度要 1..120" };
  return { ok: true, value: cleaned };
}

function parseWindowHwndField(raw: Record<string, unknown>): WinFieldNum {
  if (!hasPresentField(raw["hwnd"])) return { ok: true };
  const v = raw["hwnd"];
  if (typeof v !== "number" || !Number.isInteger(v) || v <= 0) return { ok: false, error: "window_manage 的 hwnd 要是正整数句柄" };
  return { ok: true, value: v };
}

function parseWindowCoordsField(raw: Record<string, unknown>, mode: WindowManageMode): WinFieldStr {
  if (mode !== "move") return { ok: true };
  const px = intInRange(raw["x"], -10000, 10000);
  const py = intInRange(raw["y"], -10000, 10000);
  if (px === null || py === null) return { ok: false, error: "window_manage move 需要整数 x,y（-10000..10000）" };
  return { ok: true };
}

function windowCoordsOk(raw: Record<string, unknown>): { x: number; y: number } | null {
  const px = intInRange(raw["x"], -10000, 10000);
  const py = intInRange(raw["y"], -10000, 10000);
  return px === null || py === null ? null : { x: px, y: py };
}

function parseWindowSizeField(raw: Record<string, unknown>): { ok: true; width?: number; height?: number } | { ok: false; error: string } {
  const hasW = hasPresentField(raw["width"]);
  const hasH = hasPresentField(raw["height"]);
  if (!hasW && !hasH) return { ok: true };
  if (!hasW || !hasH) return { ok: false, error: "window_manage 的 width/height 要一起给（50..10000）" };
  const w = intInRange(raw["width"], 50, 10000);
  const h = intInRange(raw["height"], 50, 10000);
  if (w === null || h === null) return { ok: false, error: "window_manage 的 width/height 要是 50..10000 的整数" };
  return { ok: true, width: w, height: h };
}

export function parseWindowManageParams(raw: Record<string, unknown>): ParsedParams<WindowManageOpts> {
  const mode = parseWindowModeValue(raw);
  if (mode === null) return { ok: false, error: "window_manage 需要 params.mode=minimize/restore/maximize/switch/move" };
  const t = parseWindowTitleField(raw);
  if (!t.ok) return t;
  const h = parseWindowHwndField(raw);
  if (!h.ok) return h;
  if (t.value === undefined && h.value === undefined) {
    return { ok: false, error: "window_manage 需要 params.title 或 params.hwnd 指定窗口" };
  }
  const cOk = parseWindowCoordsField(raw, mode);
  if (!cOk.ok) return cOk;
  const coords = windowCoordsOk(raw);
  const sz = parseWindowSizeField(raw);
  if (!sz.ok) return sz;
  return {
    ok: true,
    value: {
      mode,
      ...(t.value === undefined ? {} : { title: t.value }),
      ...(h.value === undefined ? {} : { hwnd: h.value }),
      ...(coords === null || mode !== "move" ? {} : { x: coords.x, y: coords.y }),
      ...(sz.width === undefined || sz.height === undefined ? {} : { width: sz.width, height: sz.height }),
    },
  };
}

const WINDOW_MANAGE_PS_HEADER: string[] = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type @'",
    "using System;using System.Runtime.InteropServices;using System.Text;",
    "public class Wman {",
    "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
    "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);",
    "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int c);",
    "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr h, int n);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr h);",
    "  [DllImport(\"user32.dll\")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);",
    "  public static IntPtr Find(string title) {",
    "    string want = (title ?? \"\").ToLowerInvariant(); IntPtr sub = IntPtr.Zero; IntPtr exact = IntPtr.Zero;",
    "    EnumWindows(delegate(IntPtr h, IntPtr l) {",
    "      if (!IsWindowVisible(h)) return true;",
    "      var sb = new StringBuilder(512); GetWindowText(h, sb, 512);",
    "      string t = sb.ToString(); if (t.Length == 0) return true;",
    "      string low = t.ToLowerInvariant();",
    "      if (low == want) { exact = h; return false; }",
    "      if (sub == IntPtr.Zero && low.IndexOf(want) >= 0) sub = h;",
    "      return true;",
    "    }, IntPtr.Zero);",
    "    return exact != IntPtr.Zero ? exact : sub;",
    "  }",
    "}",
    "'@",
    "try {",
    "  $hwnd = [IntPtr]::Zero",
  ];;

function isValidWinHwnd(opts: WindowManageOpts): boolean {
  return typeof opts.hwnd === "number" && Number.isInteger(opts.hwnd) && opts.hwnd > 0;
}

function windowHandleInitLine(opts: WindowManageOpts): string {
  const title = typeof opts.title === "string" ? opts.title : "";
  return isValidWinHwnd(opts) ? `  $hwnd = [IntPtr]${String(opts.hwnd)}` : `  $hwnd = [Wman]::Find('${psQuote(title)}')`;
}

function windowMovePsLine(opts: WindowManageOpts): string {
  const x = typeof opts.x === "number" ? Math.trunc(opts.x) : 0;
  const y = typeof opts.y === "number" ? Math.trunc(opts.y) : 0;
  const sized = typeof opts.width === "number" && typeof opts.height === "number";
  const w = sized && typeof opts.width === "number" ? Math.trunc(opts.width) : 0;
  const h = sized && typeof opts.height === "number" ? Math.trunc(opts.height) : 0;
  const flags = sized ? 20 : 21;
  return `    $ok = [Wman]::SetWindowPos($hwnd, [IntPtr]::Zero, ${x}, ${y}, ${w}, ${h}, ${flags})`;
}

const WINDOW_FIXED_MODE_PS: Partial<Record<WindowManageMode, string>> = {
  minimize: "    $ok = [Wman]::ShowWindowAsync($hwnd, 6)",
  restore: "    $ok = [Wman]::ShowWindowAsync($hwnd, 9)",
  maximize: "    $ok = [Wman]::ShowWindowAsync($hwnd, 3)",
  switch: "    [void][Wman]::ShowWindowAsync($hwnd, 9); $ok = [Wman]::SetForegroundWindow($hwnd)",
};

function windowActionPsLine(opts: WindowManageOpts): string {
  const fixed = WINDOW_FIXED_MODE_PS[opts.mode];
  return fixed !== undefined ? fixed : windowMovePsLine(opts);
}

/** 生成窗口最小化/还原/最大化/切换/移动的 PowerShell 脚本（只用 Win32 user32）。 */
export function buildWindowManagePs(opts: WindowManageOpts): string {
  const mode = opts.mode;
  const lines = [
    ...WINDOW_MANAGE_PS_HEADER,
    windowHandleInitLine(opts),
    "  $matched = 0; $ok = $false",
    "  if ($hwnd -ne [IntPtr]::Zero) {",
    "    $matched = 1",
    windowActionPsLine(opts),
    "  }",
    `  [pscustomobject]@{ ok = [bool]$ok; matched = $matched; mode = '${psQuote(mode)}' } | ConvertTo-Json -Compress`,
    "} catch {",
    `  [pscustomobject]@{ ok = $false; matched = 0; mode = '${psQuote(mode)}' } | ConvertTo-Json -Compress`,
    "}",
  ];
  return lines.join("\n");
}

export async function runWindowManage(
  opts: WindowManageOpts,
  runner: PsRunner = defaultPsRunner,
): Promise<{ ok: boolean; matched: number; mode: string; error?: string }> {
  const res = await runner(buildWindowManagePs(opts));
  const parsed = parseJsonLine(res.stdout);
  const mode = parsed !== null && typeof parsed["mode"] === "string" ? parsed["mode"] : opts.mode;
  if (parsed === null) {
    return { ok: false, matched: 0, mode, error: res.stderr.trim() || `window_manage 失败（退出码 ${res.code}）` };
  }
  const out: { ok: boolean; matched: number; mode: string; error?: string } = {
    ok: parsed["ok"] === true,
    matched: typeof parsed["matched"] === "number" && Number.isFinite(parsed["matched"]) ? parsed["matched"] : 0,
    mode,
  };
  if (typeof parsed["error"] === "string") out.error = parsed["error"];
  return out;
}

export async function nativeWindowManage(
  params: Record<string, unknown>,
  runner?: PsRunner,
): Promise<NativeResult> {
  const parsed = parseWindowManageParams(params);
  if (!parsed.ok) return { ok: false, result: null, detail: parsed.error };
  const out = await runWindowManage(parsed.value, runner);
  if (!out.ok) {
    return {
      ok: false,
      result: out,
      detail: `window_manage ${out.mode} 没做成：${out.error ?? (out.matched === 0 ? "没找到匹配的窗口" : "系统返回失败")}`,
    };
  }
  return {
    ok: true,
    result: {
      structuredContent: out,
      content: [{ type: "text", text: JSON.stringify(out) }],
    },
  };
}

export interface BrightnessOpts {
  op: "get" | "set";
  level?: number;
}

export function parseBrightnessParams(raw: Record<string, unknown>): ParsedParams<BrightnessOpts> {
  const rawOp = raw["op"];
  const op = rawOp === undefined || rawOp === null || rawOp === "" ? "get" : String(rawOp).trim().toLowerCase();
  if (op !== "get" && op !== "set") return { ok: false, error: "brightness 的 op 只认 get 或 set" };
  if (op === "get") return { ok: true, value: { op: "get" } };
  const level = raw["level"];
  if (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 100) {
    return { ok: false, error: "brightness set 的 level 要是 0..100 的整数" };
  }
  return { ok: true, value: { op: "set", level } };
}

/** 生成读/设屏幕亮度的 PowerShell 脚本（WMI root/wmi WmiMonitorBrightness）。 */
export function buildBrightnessPs(opts: BrightnessOpts): string {
  const op = opts.op === "set" ? "set" : "get";
  if (op === "set") {
    const level = opts.level;
    if (typeof level !== "number" || !Number.isInteger(level) || level < 0 || level > 100) {
      throw new Error("brightness set 的 level 要是 0..100 的整数");
    }
    return [
      "$ErrorActionPreference = 'Stop'",
      "try {",
      "  $mth = Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightnessMethods -ErrorAction Stop | Select-Object -First 1",
      "  if ($null -eq $mth) { [pscustomobject]@{ ok = $false; error = '这台显示器不支持亮度调节' } | ConvertTo-Json -Compress }",
      "  else {",
      `    Invoke-CimMethod -InputObject $mth -MethodName WmiSetBrightness -Arguments @{ Timeout = [uint32]1; Brightness = [byte]${level} } | Out-Null`,
      `    [pscustomobject]@{ ok = $true; level = ${level} } | ConvertTo-Json -Compress`,
      "  }",
      "} catch {",
      "  [pscustomobject]@{ ok = $false; error = \"$($_.Exception.Message)\" } | ConvertTo-Json -Compress",
      "}",
    ].join("\n");
  }
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  $m = Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorBrightness -ErrorAction Stop | Select-Object -First 1",
    "  if ($null -eq $m) { [pscustomobject]@{ ok = $false; error = '这台显示器不支持亮度读取' } | ConvertTo-Json -Compress }",
    "  else { [pscustomobject]@{ ok = $true; level = [int]$m.CurrentBrightness } | ConvertTo-Json -Compress }",
    "} catch {",
    "  [pscustomobject]@{ ok = $false; error = \"$($_.Exception.Message)\" } | ConvertTo-Json -Compress",
    "}",
  ].join("\n");
}

export interface BrightnessResult {
  ok: boolean;
  level?: number;
  error?: string;
}

export async function runBrightness(
  opts: BrightnessOpts,
  runner: PsRunner = defaultPsRunner,
): Promise<BrightnessResult> {
  const res = await runner(buildBrightnessPs(opts));
  const parsed = parseJsonLine(res.stdout);
  if (parsed === null) {
    return { ok: false, error: res.stderr.trim() || `brightness 失败（退出码 ${res.code}）` };
  }
  const out: BrightnessResult = { ok: parsed["ok"] === true };
  if (typeof parsed["level"] === "number" && Number.isFinite(parsed["level"])) out.level = parsed["level"];
  if (typeof parsed["error"] === "string") out.error = parsed["error"];
  return out;
}

export async function nativeBrightness(
  params: Record<string, unknown>,
  runner?: PsRunner,
): Promise<NativeResult> {
  const parsed = parseBrightnessParams(params);
  if (!parsed.ok) return { ok: false, result: null, detail: parsed.error };
  const out = await runBrightness(parsed.value, runner);
  if (!out.ok) {
    return { ok: false, result: out, detail: `brightness ${parsed.value.op} 没做成：${out.error ?? "显示器不支持亮度控制"}` };
  }
  return {
    ok: true,
    result: {
      structuredContent: out,
      content: [{ type: "text", text: JSON.stringify(out) }],
    },
  };
}

export interface ToastNotifyOpts {
  title: string;
  message: string;
}

export const TOAST_TITLE_MAX = 60;
export const TOAST_MESSAGE_MAX = 240;

export function parseNotifyParams(raw: Record<string, unknown>): ParsedParams<ToastNotifyOpts> {
  for (const key of ["title", "message"]) {
    const value = raw[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      return { ok: false, error: `notify 的 ${key} 要是字符串` };
    }
  }
  const title = typeof raw["title"] === "string" ? raw["title"].trim() : "";
  const message = typeof raw["message"] === "string" ? raw["message"].trim() : "";
  if (title === "" && message === "") {
    return { ok: false, error: "notify 需要 params.title 或 params.message（不能都为空）" };
  }
  return {
    ok: true,
    value: { title: title.slice(0, TOAST_TITLE_MAX), message: message.slice(0, TOAST_MESSAGE_MAX) },
  };
}

/** 生成发本机 Windows Toast 通知的 PowerShell 脚本（不联网、不外发）。 */
export function buildToastNotifyPs(opts: ToastNotifyOpts): string {
  const title = String(opts.title ?? "").slice(0, TOAST_TITLE_MAX);
  const message = String(opts.message ?? "").slice(0, TOAST_MESSAGE_MAX);
  if (title.trim() === "" && message.trim() === "") {
    throw new Error("notify 需要 title 或 message（不能都为空）");
  }
  const appId = "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";
  return [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    "  [void][Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "  [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]",
    "  [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]",
    `  $title = [System.Security.SecurityElement]::Escape('${psQuote(title)}')`,
    `  $message = [System.Security.SecurityElement]::Escape('${psQuote(message)}')`,
    "  $xml = '<toast><visual><binding template=\"ToastGeneric\"><text>' + $title + '</text><text>' + $message + '</text></binding></visual></toast>'",
    "  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument",
    "  $doc.LoadXml($xml)",
    "  $toast = New-Object Windows.UI.Notifications.ToastNotification $doc",
    `  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('${psQuote(appId)}').Show($toast)`,
    "  [pscustomobject]@{ ok = $true } | ConvertTo-Json -Compress",
    "} catch {",
    "  [pscustomobject]@{ ok = $false; error = \"$($_.Exception.Message)\" } | ConvertTo-Json -Compress",
    "}",
  ].join("\n");
}

export async function runToastNotify(
  opts: ToastNotifyOpts,
  runner: PsRunner = defaultPsRunner,
): Promise<{ ok: boolean; error?: string }> {
  const res = await runner(buildToastNotifyPs(opts));
  const parsed = parseJsonLine(res.stdout);
  if (parsed === null) {
    return { ok: false, error: res.stderr.trim() || `notify 失败（退出码 ${res.code}）` };
  }
  const out: { ok: boolean; error?: string } = { ok: parsed["ok"] === true };
  if (typeof parsed["error"] === "string") out.error = parsed["error"];
  return out;
}

export async function nativeToastNotify(
  params: Record<string, unknown>,
  runner?: PsRunner,
): Promise<NativeResult> {
  const parsed = parseNotifyParams(params);
  if (!parsed.ok) return { ok: false, result: null, detail: parsed.error };
  const out = await runToastNotify(parsed.value, runner);
  if (!out.ok) {
    return { ok: false, result: out, detail: `notify 没发出去：${out.error ?? "系统通知接口返回失败"}` };
  }
  return {
    ok: true,
    result: {
      structuredContent: out,
      content: [{ type: "text", text: `已发本机通知：${parsed.value.title || parsed.value.message.slice(0, 30)}` }],
    },
  };
}

/** 只能走原生实现的工具名：原生失败时直接报错，不再拿 MCP 兜底。 */
export const NATIVE_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "ClipboardGet",
  "ClipboardSet",
  "Volume",
  "Media",
  "WindowManage",
  "Brightness",
  "Notify",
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
  WindowManage: (params) => nativeWindowManage(params),
  Brightness: (params) => nativeBrightness(params),
  Notify: (params) => nativeToastNotify(params),
};
