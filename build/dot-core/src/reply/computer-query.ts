/**
 * src/reply/computer-query.ts —— 直答通道的「查电脑」只读工具（本机 + PC2）。
 *
 * 一个工具两种形态：
 *   - host=local：用 Node 的 os/fs + 固定只读命令（tasklist / arp / PowerShell 蓝牙查询）
 *     采集本机状态/蓝牙/局域网/进程/白名单目录；不拼用户输入进命令行，query 只用于过滤输出。
 *   - host=pc2：复用现有 `ssh pc2` 隧道 + 固定只读探针脚本（build/tools/pc2-limb-probe.ps1，
 *     默认部署在 PC2 改名前的 C:\ProgramData\alldot\limb-probe.ps1，远端迁移后用 probePath 覆盖），只支持 status/bluetooth/lan；
 *     connect+probe 总超时 ≤9s，结果缓存 15s 并单飞。
 *
 * 只读契约：run 永不抛；失败一律折成 `电脑查询失败：…`（匹配 isToolFailureText），
 * 不返回 token/密钥/环境变量/命令行/私钥/SSID 密码；长串脱敏；列表 ≤15 行、摘要 ≤1500 字。
 */

import { execFile as nodeExecFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import { basename, isAbsolute, join, resolve as resolvePath, sep } from "node:path";

import type { ReplyToolRunner } from "./index.ts";

export const COMPUTER_QUERY_TOOL_NAME = "query_computer";
export const COMPUTER_READONLY_ACTIONS = ["status", "bluetooth", "lan", "processes", "dir", "window", "clipboard", "search", "power", "windows"] as const;
export const COMPUTER_HOSTS = ["local", "pc2"] as const;
export const COMPUTER_MAX_LIMIT = 20;
export const COMPUTER_MAX_SUMMARY_CHARS = 1500;
export const COMPUTER_MAX_LIST_LINES = 15;
export const COMPUTER_KEY_PORTS = [8799, 18789, 18801, 18802, 8178, 8787, 8933, 8000] as const;
export const COMPUTER_KEY_PROCESSES = ["node.exe", "python.exe", "pythonw.exe", "ffmpeg.exe", "explorer.exe"] as const;
export const COMPUTER_REPO_ROOT = "C:/Users/1/Documents/研究/dot";

export type ComputerAction = (typeof COMPUTER_READONLY_ACTIONS)[number];
export type ComputerHost = (typeof COMPUTER_HOSTS)[number];

const COMPUTER_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: COMPUTER_QUERY_TOOL_NAME,
    description:
      "电脑只读：host=local/pc2；action=status/bluetooth/lan/processes/dir/window/clipboard/search/power/windows；" +
      "dir/search 需 path（search 要 query，content=true 搜内容）；window 等仅本机；PC2 仅 status/bluetooth/lan；查不到说。",
    parameters: {
      type: "object",
      properties: {
        host: { type: "string", enum: [...COMPUTER_HOSTS] },
        action: { type: "string", enum: [...COMPUTER_READONLY_ACTIONS] },
        path: { type: "string" },
        query: { type: "string" },
        content: { type: "boolean" },
        limit: { type: "number" },
      },
      required: ["host", "action"],
    },
  },
};

export interface ExecFileOut {
  stdout: string;
  stderr: string;
}

export type ExecFileFn = (
  file: string,
  args: string[],
  opts: { timeoutMs: number; cwd?: string },
) => Promise<ExecFileOut>;

export interface ComputerQueryOptions {
  /** ssh 配置文件（默认 ~/.ssh/config，Host pc2 在里面）。 */
  sshConfigPath?: string;
  /** ssh 可执行文件（默认优先系统自带 C:\Windows\System32\OpenSSH\ssh.exe；Git Bash 的 msys ssh 会吃反斜杠参数）。 */
  sshBinary?: string;
  /** PC2 上的探针脚本路径（默认沿用改名前的 alldot 部署目录；远端迁到新目录后传新路径覆盖）。 */
  probePath?: string;
  /** 用户主目录（测试可换）。 */
  home?: string;
  /** 额外放开的目录白名单根（测试用；生产只用固定根）。 */
  roots?: readonly string[];
  /** 本地固定命令超时（默认 3000ms）。 */
  localTimeoutMs?: number;
  /** PC2 ssh 连接+探针总超时（默认 9000ms）。 */
  pc2TimeoutMs?: number;
  /** 本地结果缓存（默认 5000ms）。 */
  localCacheTtlMs?: number;
  /** PC2 探针结果缓存（默认 15000ms）。 */
  pc2CacheTtlMs?: number;
  /** 注入固定命令执行（测试用）。 */
  execFile?: ExecFileFn;
  /** 注入端口探活（测试用）。 */
  probePort?: (port: number) => Promise<boolean>;
  now?: () => number;
  platform?: NodeJS.Platform;
}

interface BluetoothInfo {
  service: string;
  radios: string[];
  paired: string[];
}

interface LanNeighbor {
  ip: string;
  mac: string;
  state: string;
}

interface LanData {
  hostLabel: string;
  interfaces: string[];
  neighbors: LanNeighbor[];
}

interface StatusData {
  hostLabel: string;
  host: string;
  os: string;
  uptimeSec: number;
  memTotalMb: number | null;
  memFreeMb: number | null;
  disks: Array<{ drive: string; totalGb: number; freeGb: number }> | null;
  ipv4: string[];
  openPorts: number[] | null;
  processesPresent: string[] | null;
  bluetooth: BluetoothInfo | null;
  notes: string[];
}

interface ProcessRow {
  name: string;
  pid: string;
  memKb: number;
}

interface DirEntry {
  kind: "dir" | "file";
  name: string;
  size?: number;
}

interface DirListing {
  path: string;
  total: number;
  entries: DirEntry[];
}

interface PowerInfo {
  idleSec: number;
  uptimeSec: number;
  battery: boolean | null;
  batteryPct: number | null;
  onAc: boolean | null;
}

interface WindowInfo {
  pid: string;
  title: string;
  process: string;
}

interface SearchHit {
  kind: "dir" | "file";
  name: string;
  path: string;
  size?: number;
  line?: number;
  snippet?: string;
}

interface SearchResult {
  keyword: string;
  scanned: number;
  matched: number;
  capHit: boolean;
  hits: SearchHit[];
  mode?: "content";
}

interface SearchState {
  scanned: number;
  matched: number;
  hits: SearchHit[];
}

class ComputerFailure extends Error {}

const LONG_SECRET_RE = /[A-Za-z0-9_-]{32,}/g;

/** 脱敏：长串 token/密钥、私钥块、明文口令字段一律抹掉。 */
export function redactComputerText(text: string): string {
  return text
    .replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, "[已脱敏]")
    .replace(/\b(?:bearer|token|password|passwd|secret|api[_-]?key)\s*[=:]\s*\S+/gi, "[已脱敏]")
    .replace(LONG_SECRET_RE, "[已脱敏]");
}

function failureText(detail: string): string {
  const clean = redactComputerText(detail).replace(/\s+/g, " ").trim();
  if (clean === "") return "电脑查询失败：查不到。";
  return `电脑查询失败：${clean.endsWith("。") ? clean : `${clean}。`}`;
}

function truncateSummary(text: string, maxChars = COMPUTER_MAX_SUMMARY_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars - 8)}…（已截断）`;
}

function capLines(text: string, maxLines = COMPUTER_MAX_LIST_LINES): string {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;
  const keep = lines.slice(0, maxLines - 1);
  return [...keep, `…（还有 ${lines.length - (maxLines - 1)} 行）`].join("\n");
}

function finalize(text: string): string {
  return truncateSummary(capLines(redactComputerText(text)));
}

function clampLimit(raw: unknown, def = 10): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : def;
  return Math.min(COMPUTER_MAX_LIMIT, Math.max(1, n));
}

function asArray(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (value === null || value === undefined) return [];
  return [value];
}

function asStringArray(value: unknown): string[] {
  return asArray(value)
    .map((v) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : ""))
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function asNumberArray(value: unknown): number[] {
  return asArray(value)
    .map((v) => (typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN))
    .filter((n): n is number => Number.isFinite(n));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanDeviceName(raw: string): string {
  return raw.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

function uniqueStrings(list: string[]): string[] {
  return [...new Set(list)];
}

function parseJsonObjectFromStdout(stdout: string): Record<string, unknown> | null {
  const text = stdout.replace(/^\uFEFF/, "").trim();
  if (text === "") return null;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function errorDetail(err: unknown): string {
  if (err !== null && typeof err === "object") {
    const rec = err as { stderr?: unknown; message?: unknown; killed?: unknown; code?: unknown };
    const raw =
      typeof rec.stderr === "string" && rec.stderr.trim() !== ""
        ? rec.stderr
        : typeof rec.message === "string"
          ? rec.message
          : "";
    const line = raw.split(/\r?\n/).map((s) => s.trim()).find((s) => s !== "") ?? "";
    return redactComputerText(line).slice(0, 120);
  }
  return redactComputerText(String(err)).slice(0, 120);
}

function isTimeoutError(err: unknown): boolean {
  if (err === null || typeof err !== "object") {
    return /timed? ?out|超时/i.test(String(err));
  }
  const rec = err as { killed?: unknown; code?: unknown; message?: unknown };
  if (rec.killed === true) return true;
  if (rec.code === "ETIMEDOUT") return true;
  return typeof rec.message === "string" && /timed? ?out|ETIMEDOUT/i.test(rec.message);
}

function decodeCommandOutput(buf: unknown): string {
  if (typeof buf === "string") return buf;
  if (!Buffer.isBuffer(buf)) return String(buf ?? "");
  const utf8 = buf.toString("utf8");
  if (!utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gbk").decode(buf);
  } catch {
    return utf8;
  }
}

const defaultExecFile: ExecFileFn = (file, args, opts) =>
  new Promise((resolve, reject) => {
    nodeExecFile(
      file,
      args,
      {
        timeout: opts.timeoutMs,
        windowsHide: true,
        maxBuffer: 512 * 1024,
        encoding: "buffer",
        ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      },
      (err, stdout, stderr) => {
        const out = decodeCommandOutput(stdout);
        const errOut = decodeCommandOutput(stderr);
        if (err !== null) {
          reject(Object.assign(err, { stdout: out, stderr: errOut }));
          return;
        }
        resolve({ stdout: out, stderr: errOut });
      },
    );
  });

function probeLocalPort(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(400, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

const SYSTEM_SSH = "C:\\Windows\\System32\\OpenSSH\\ssh.exe";

/** 本地蓝牙/已配对设备查询（固定只读 PowerShell 脚本，纯 ASCII 避免 PS5.1 编码问题；不扫 PnP 以适应 2s 预算）。 */
const PS_BLUETOOTH_LOCAL = [
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$paired = @()",
  "$reg = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\BTHPORT\\Parameters\\Devices'",
  "if (Test-Path $reg) {",
  "  $paired = @(Get-ChildItem $reg -ErrorAction SilentlyContinue | ForEach-Object {",
  "    $v = (Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue).Name",
  "    if ($v -is [byte[]]) { [Text.Encoding]::UTF8.GetString($v).Trim([char]0) }",
  "    elseif ($v) { ([string]$v).Trim([char]0) }",
  "  } | Where-Object { $_ } | Select-Object -Unique)",
  "}",
  "$svc = Get-Service bthserv -ErrorAction SilentlyContinue",
  "$svcState = if ($svc) { [string]$svc.Status } else { 'Missing' }",
  "@{ ok = $true; service = $svcState; radios = @(); paired = @($paired) } | ConvertTo-Json -Compress -Depth 4",
].join("\n");

/** 本机前台窗口查询（固定只读 PowerShell 脚本，纯 ASCII；返回 pid/title/process 的 JSON）。 */
const PS_WINDOW_LOCAL = [
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "public class FW {",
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
  "$info = [FW]::Info()",
  "if ($info -eq '') { @{ ok = $true; pid = ''; title = ''; process = '' } | ConvertTo-Json -Compress; exit }",
  "$sep = $info.IndexOf('|')",
  "$pidStr = if ($sep -ge 0) { $info.Substring(0, $sep) } else { $info }",
  "$title = if ($sep -ge 0) { $info.Substring($sep + 1) } else { '' }",
  "$proc = (Get-Process -Id ([int]$pidStr) -ErrorAction SilentlyContinue).ProcessName",
  "if ($proc) { $proc = $proc + '.exe' } else { $proc = '' }",
  "@{ ok = $true; pid = $pidStr; title = $title; process = $proc } | ConvertTo-Json -Compress -Depth 3",
].join("\n");

/** 本机剪贴板只读查询（-Sta + base64 输出，纯 ASCII；最多取前 1200 字，总字数另报）。 */
const PS_CLIPBOARD_LOCAL = [
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type -AssemblyName System.Windows.Forms",
  "$t = Get-Clipboard -Raw",
  "if ($null -eq $t) { $t = '' }",
  "$t = [string]$t",
  "$total = $t.Length",
  "$max = 1200",
  "$slice = if ($total -gt $max) { $t.Substring(0, $max) } else { $t }",
  "$b64 = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($slice))",
  "Write-Output (\"$total|\" + $b64)",
].join("\n");

/** 本机电源/空闲只读查询（纯 ASCII PowerShell：GetLastInputInfo + Win32_Battery + 开机时长）。 */
const PS_POWER_LOCAL = [
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type @'",
  "using System;",
  "using System.Runtime.InteropServices;",
  "public class CQIdle {",
  "  [StructLayout(LayoutKind.Sequential)] public struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  "  [DllImport(\"user32.dll\")] public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);",
  "  public static uint IdleMs() {",
  "    LASTINPUTINFO lii = new LASTINPUTINFO();",
  "    lii.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));",
  "    if (!GetLastInputInfo(ref lii)) return 0;",
  "    return ((uint)Environment.TickCount - lii.dwTime);",
  "  }",
  "}",
  "'@",
  "$idle = [int]([CQIdle]::IdleMs() / 1000)",
  "$os = Get-CimInstance Win32_OperatingSystem",
  "$uptime = 0",
  "if ($os -and $os.LastBootUpTime) { $uptime = [int]((Get-Date) - $os.LastBootUpTime).TotalSeconds }",
  "$bat = Get-CimInstance Win32_Battery | Select-Object -First 1",
  "$present = $false; $pct = $null; $ac = $null",
  "if ($bat) {",
  "  $present = $true",
  "  $pct = [int]$bat.EstimatedChargeRemaining",
  "  $st = [int]$bat.BatteryStatus",
  "  $ac = ($st -eq 2 -or $st -eq 6 -or $st -eq 7 -or $st -eq 8 -or $st -eq 9)",
  "}",
  "@{ ok = $true; idle_sec = $idle; uptime_sec = $uptime; battery = $present; battery_pct = $pct; on_ac = $ac } | ConvertTo-Json -Compress",
].join("\n");

function parsePowerObject(obj: Record<string, unknown>): PowerInfo {
  const numOrNull = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    idleSec: numOrNull(obj["idle_sec"]) ?? 0,
    uptimeSec: numOrNull(obj["uptime_sec"]) ?? 0,
    battery: typeof obj["battery"] === "boolean" ? obj["battery"] : null,
    batteryPct: numOrNull(obj["battery_pct"]),
    onAc: typeof obj["on_ac"] === "boolean" ? obj["on_ac"] : null,
  };
}

function formatPower(info: PowerInfo): string {
  const lines = ["本机电源与空闲："];
  if (info.battery === true && info.batteryPct !== null) {
    const ac = info.onAc === true ? "已接电源" : info.onAc === false ? "电池供电" : "供电状态未知";
    lines.push(`- 电源：电池 ${Math.round(info.batteryPct)}%（${ac}）`);
  } else {
    lines.push("- 电源：未检测到电池（台式机或未装电池）");
  }
  const idle = info.idleSec < 60 ? "不足 1 分钟（刚刚有操作）" : formatUptime(info.idleSec);
  lines.push(`- 空闲：${idle}`);
  lines.push(`- 开机：运行 ${formatUptime(info.uptimeSec)}`);
  return lines.join("\n");
}

/** 本机可见顶层窗口列表（只读；EnumWindows + IsWindowVisible + GetWindowText，进程名缓存）。 */
const PS_WINDOWS_LOCAL = [
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)",
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Add-Type @'",
  "using System;",
  "using System.Collections.Generic;",
  "using System.Runtime.InteropServices;",
  "using System.Text;",
  "public class CQWins {",
  "  public delegate bool EnumProc(IntPtr h, IntPtr l);",
  "  [DllImport(\"user32.dll\")] public static extern bool EnumWindows(EnumProc f, IntPtr l);",
  "  [DllImport(\"user32.dll\")] public static extern bool IsWindowVisible(IntPtr h);",
  "  [DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int c);",
  "  [DllImport(\"user32.dll\")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);",
  "  public static List<string> List() {",
  "    var res = new List<string>();",
  "    EnumWindows((h, l) => {",
  "      if (!IsWindowVisible(h)) return true;",
  "      var sb = new StringBuilder(512);",
  "      if (GetWindowText(h, sb, 512) <= 0) return true;",
  "      uint pid; GetWindowThreadProcessId(h, out pid);",
  "      string title = sb.ToString().Replace(\"|\", \" \").Replace(\"\\r\", \" \").Replace(\"\\n\", \" \");",
  "      res.Add(pid + \"|\" + title);",
  "      return true;",
  "    }, IntPtr.Zero);",
  "    return res;",
  "  }",
  "}",
  "'@",
  "$cache = @{}",
  "$out = @()",
  "foreach ($line in [CQWins]::List()) {",
  "  $sep = $line.IndexOf('|')",
  "  $pidStr = $line.Substring(0, $sep)",
  "  $title = $line.Substring($sep + 1)",
  "  $proc = ''",
  "  if ($cache.ContainsKey($pidStr)) { $proc = $cache[$pidStr] }",
  "  else {",
  "    $p = Get-Process -Id ([int]$pidStr) -ErrorAction SilentlyContinue",
  "    if ($p) { $proc = $p.ProcessName + '.exe' }",
  "    $cache[$pidStr] = $proc",
  "  }",
  "  $out += @{ pid = $pidStr; title = $title; process = $proc }",
  "}",
  "ConvertTo-Json -InputObject @($out) -Compress",
].join("\n");

function parseWindowObject(obj: Record<string, unknown>): WindowInfo {
  const pidRaw = obj["pid"];
  return {
    pid: typeof pidRaw === "string" ? pidRaw.trim() : typeof pidRaw === "number" ? String(pidRaw) : "",
    title: cleanDeviceName(typeof obj["title"] === "string" ? obj["title"] : ""),
    process: cleanDeviceName(typeof obj["process"] === "string" ? obj["process"] : ""),
  };
}

function formatWindow(info: WindowInfo, query: string): string {
  const title = info.title === "" ? "（无标题）" : info.title;
  const proc = info.process === "" ? "未知" : info.process;
  const pid = info.pid === "" ? "未知" : info.pid;
  const q = query.trim().toLowerCase();
  const mismatch =
    q !== "" && !title.toLowerCase().includes(q) && !proc.toLowerCase().includes(q) && pid.toLowerCase() !== q;
  const lines = [
    mismatch ? `本机当前窗口（不匹配过滤「${query.trim().slice(0, 30)}」）：` : "本机当前窗口：",
    `- 标题：${title}`,
    `- 进程：${proc}（PID ${pid}）`,
  ];
  return lines.join("\n");
}

function parseWindowList(stdout: string): WindowInfo[] {
  const text = stdout.trim();
  if (text === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ComputerFailure("窗口列表结果读不懂。");
  }
  return asArray(parsed).filter(isPlainObject).map((o) => parseWindowObject(o));
}

function formatWindows(list: WindowInfo[], query: string, limit: number, total: number): string {
  const q = query.trim();
  const lower = q.toLowerCase();
  const matched = lower === "" ? list : list.filter((w) =>
    w.title.toLowerCase().includes(lower) || w.process.toLowerCase().includes(lower) || w.pid.toLowerCase() === lower
  );
  if (matched.length === 0) {
    return q === ""
      ? "本机可见窗口：没找到带标题的可见窗口。"
      : `本机可见窗口：没有匹配「${q.slice(0, 30)}」的窗口（共 ${total} 个）。`;
  }
  const shown = matched.slice(0, limit);
  const lines = [
    q === ""
      ? `本机可见窗口（共 ${total} 个）：`
      : `本机可见窗口（匹配「${q.slice(0, 30)}」${matched.length} 个，共 ${total} 个）：`,
  ];
  for (const w of shown) {
    const proc = w.process === "" ? "未知" : w.process;
    const pid = w.pid === "" ? "未知" : w.pid;
    lines.push(`- ${w.title === "" ? "（无标题）" : w.title} [${proc}]（PID ${pid}）`);
  }
  if (matched.length > shown.length) lines.push(`…（还有 ${matched.length - shown.length} 个）`);
  return lines.join("\n");
}

function formatClipboard(total: number, shown: string): string {
  if (total <= 0) return "本机剪贴板：空（没有可读文本）。";
  const truncated = total > shown.length;
  return `本机剪贴板文本（共 ${total} 字${truncated ? `，只显示前 ${shown.length} 字` : ""}）：\n${shown}`;
}

const SEARCH_MAX_ENTRIES = 4000;
const SEARCH_MAX_DEPTH = 6;
const SEARCH_SKIP_DIRS = new Set(["node_modules", "$RECYCLE.BIN", "System Volume Information"]);

function existingDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function listSearchEntries(dir: string): Array<{ name: string; isDir: boolean }> {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && !e.isSymbolicLink())
      .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  } catch {
    return [];
  }
}

function recordSearchHit(
  full: string,
  name: string,
  isDir: boolean,
  state: SearchState,
  limit: number,
): void {
  state.matched += 1;
  if (state.hits.length >= limit) return;
  if (isDir) {
    state.hits.push({ kind: "dir", name, path: full });
    return;
  }
  let size: number | undefined;
  try {
    size = statSync(full).size;
  } catch { /* 大小未知就不写 */ }
  state.hits.push({ kind: "file", name, path: full, size });
}

function scanSearchDir(
  cur: { dir: string; depth: number },
  q: string,
  state: SearchState,
  limit: number,
  queue: Array<{ dir: string; depth: number }>,
): void {
  for (const entry of listSearchEntries(cur.dir)) {
    if (state.scanned >= SEARCH_MAX_ENTRIES) return;
    state.scanned += 1;
    const full = join(cur.dir, entry.name);
    if (entry.name.toLowerCase().includes(q)) recordSearchHit(full, entry.name, entry.isDir, state, limit);
    if (entry.isDir && cur.depth < SEARCH_MAX_DEPTH && !SEARCH_SKIP_DIRS.has(entry.name)) {
      queue.push({ dir: full, depth: cur.depth + 1 });
    }
  }
}

/** 在白名单根内按文件名找文件/目录：跳过隐藏项、符号链接、node_modules，最多扫描 4000 项、6 层深。 */
function searchLocalFiles(
  rawQuery: string,
  rawPath: string,
  limit: number,
  roots: readonly string[],
  home: string,
  platform: NodeJS.Platform,
): SearchResult {
  const keyword = rawQuery.trim();
  if (keyword === "") throw new ComputerFailure("search 需要 query（文件名关键词）。");
  const q = keyword.toLowerCase();
  const baseRoots = rawPath.trim() !== "" ? [resolveAllowedPath(rawPath, roots, home, platform)] : roots;
  const startRoots = baseRoots.filter(existingDir);
  const state: SearchState = { scanned: 0, matched: 0, hits: [] };
  const queue = startRoots.map((dir) => ({ dir, depth: 0 }));
  let qi = 0;
  while (qi < queue.length && state.scanned < SEARCH_MAX_ENTRIES) {
    scanSearchDir(queue[qi++]!, q, state, limit, queue);
  }
  return {
    keyword,
    scanned: state.scanned,
    matched: state.matched,
    capHit: state.scanned >= SEARCH_MAX_ENTRIES,
    hits: state.hits,
  };
}

function formatSearch(res: SearchResult): string {
  const head =
    `本机文件搜索：关键词「${res.keyword.slice(0, 30)}」（扫描 ${res.scanned} 项${res.capHit ? "，到扫描上限" : ""}，` +
    `命中 ${res.matched} 项，显示 ${res.hits.length} 项）：`;
  const lines = [head];
  if (res.hits.length === 0) {
    lines.push("- 没有匹配的文件或目录");
    return lines.join("\n");
  }
  for (const h of res.hits.slice(0, COMPUTER_MAX_LIST_LINES - 1)) {
    const size = h.kind === "file" && h.size !== undefined ? `（${formatSize(h.size)}）` : "";
    lines.push(`- [${h.kind === "dir" ? "目录" : "文件"}] ${h.name}${size} — ${h.path}`);
  }
  return lines.join("\n");
}

const CONTENT_EXTENSIONS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".tsv", ".log", ".json", ".jsonl", ".yml", ".yaml", ".xml",
  ".html", ".htm", ".css", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".py", ".ps1",
  ".bat", ".cmd", ".ini", ".conf", ".cfg", ".sql", ".sh",
]);
const CONTENT_MAX_FILES = 400;
const CONTENT_MAX_BYTES = 512 * 1024;
const CONTENT_SNIPPET_CHARS = 140;

function isTextCandidate(name: string): boolean {
  const idx = name.lastIndexOf(".");
  if (idx <= 0) return false;
  return CONTENT_EXTENSIONS.has(name.slice(idx).toLowerCase());
}

function readTextForSearch(path: string): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size <= 0 || st.size > CONTENT_MAX_BYTES) return null;
    const buf = readFileSync(path);
    if (buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

function firstContentMatch(text: string, q: string): { line: number; snippet: string } | null {
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.toLowerCase().includes(q)) {
      return { line: i + 1, snippet: line.replace(/\s+/g, " ").trim().slice(0, CONTENT_SNIPPET_CHARS) };
    }
  }
  return null;
}

function contentScanFile(full: string, name: string, q: string, state: SearchState, limit: number): void {
  if (state.scanned >= CONTENT_MAX_FILES || !isTextCandidate(name)) return;
  state.scanned += 1;
  const text = readTextForSearch(full);
  if (text === null) return;
  const match = firstContentMatch(text, q);
  if (match === null) return;
  state.matched += 1;
  if (state.hits.length >= limit) return;
  state.hits.push({ kind: "file", name, path: full, line: match.line, snippet: match.snippet });
}

function scanContentDir(
  cur: { dir: string; depth: number },
  q: string,
  state: SearchState,
  limit: number,
  queue: Array<{ dir: string; depth: number }>,
  counter: { entries: number },
): void {
  for (const entry of listSearchEntries(cur.dir)) {
    if (counter.entries >= SEARCH_MAX_ENTRIES || state.scanned >= CONTENT_MAX_FILES) return;
    counter.entries += 1;
    const full = join(cur.dir, entry.name);
    if (entry.isDir) {
      if (cur.depth < SEARCH_MAX_DEPTH && !SEARCH_SKIP_DIRS.has(entry.name)) {
        queue.push({ dir: full, depth: cur.depth + 1 });
      }
      continue;
    }
    contentScanFile(full, entry.name, q, state, limit);
  }
}

/** 在白名单根内搜文本文件内容：跳过隐藏项、符号链接、node_modules/跳过目录，只看常见文本后缀且 ≤512KB，最多读 400 个文件。 */
function searchFileContents(
  rawQuery: string,
  rawPath: string,
  limit: number,
  roots: readonly string[],
  home: string,
  platform: NodeJS.Platform,
): SearchResult {
  const keyword = rawQuery.trim();
  if (keyword === "") throw new ComputerFailure("search 需要 query（要搜的文本关键词）。");
  const q = keyword.toLowerCase();
  const baseRoots = rawPath.trim() !== "" ? [resolveAllowedPath(rawPath, roots, home, platform)] : roots;
  const queue = baseRoots.filter(existingDir).map((dir) => ({ dir, depth: 0 }));
  const state: SearchState = { scanned: 0, matched: 0, hits: [] };
  const counter = { entries: 0 };
  let qi = 0;
  while (qi < queue.length && state.scanned < CONTENT_MAX_FILES && counter.entries < SEARCH_MAX_ENTRIES) {
    scanContentDir(queue[qi++]!, q, state, limit, queue, counter);
  }
  const capHit = state.scanned >= CONTENT_MAX_FILES || counter.entries >= SEARCH_MAX_ENTRIES;
  return { keyword, scanned: state.scanned, matched: state.matched, capHit, hits: state.hits, mode: "content" };
}

function runLocalSearch(
  query: string,
  pathArg: string,
  limit: number,
  content: boolean,
  roots: readonly string[],
  home: string,
  platform: NodeJS.Platform,
): string {
  if (content) return formatContentSearch(searchFileContents(query, pathArg, limit, roots, home, platform));
  return formatSearch(searchLocalFiles(query, pathArg, limit, roots, home, platform));
}

function formatContentSearch(res: SearchResult): string {
  const head =
    `本机文件内容搜索：关键词「${res.keyword.slice(0, 30)}」（扫描 ${res.scanned} 个文本文件${res.capHit ? "，到扫描上限" : ""}，` +
    `命中 ${res.matched} 个文件，显示 ${res.hits.length} 处）：`;
  const lines = [head];
  if (res.hits.length === 0) {
    lines.push("- 没有匹配的文件内容");
    return lines.join("\n");
  }
  for (const h of res.hits.slice(0, COMPUTER_MAX_LIST_LINES - 1)) {
    lines.push(`- [文件] ${h.name}:${h.line ?? "?"} 「${h.snippet ?? ""}」 — ${h.path}`);
  }
  return lines.join("\n");
}

function parseBluetoothObject(obj: Record<string, unknown>): BluetoothInfo {
  const service = typeof obj["service"] === "string" ? obj["service"] : "Unknown";
  const radios = uniqueStrings(asStringArray(obj["radios"]).map(cleanDeviceName).filter((s) => s !== ""));
  const paired = uniqueStrings(asStringArray(obj["paired"]).map(cleanDeviceName).filter((s) => s !== ""));
  return { service, radios, paired };
}

/** 从 `pnputil /enum-devices /class Bluetooth` 输出解析本机蓝牙适配器（纯只读，避开慢 PnP 查询）。 */
function parseBluetoothAdaptersFromPnputil(stdout: string): string[] {
  const out: string[] = [];
  for (const block of stdout.split(/\r?\n\s*\r?\n/)) {
    const desc = /(?:设备描述|Device Description)\s*[:：]\s*(.+)/.exec(block)?.[1]?.trim() ?? "";
    const id = /(?:实例 ID|Instance ID)\s*[:：]\s*(.+)/.exec(block)?.[1]?.trim() ?? "";
    const status = /(?:状态|Status)\s*[:：]\s*(.+)/.exec(block)?.[1]?.trim() ?? "";
    if (desc === "" || id === "") continue;
    if (/^(BTHENUM|BTHLE)/i.test(id)) continue;
    if (!/Radio|Adapter|适配器/i.test(desc)) continue;
    const st = status === "" ? "" : /已启动|Started|OK|正常/i.test(status) ? "已启动" : status.slice(0, 20);
    out.push(st === "" ? desc : `${desc}（${st}）`);
  }
  return uniqueStrings(out);
}

function parseTasklistCsv(stdout: string): ProcessRow[] {
  const out: ProcessRow[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const m = /^"([^"]+)","([^"]*)","[^"]*","[^"]*","([^"]*)"/.exec(trimmed);
    if (m === null) continue;
    const memKb = Number(m[3]!.replace(/[^0-9]/g, "")) || 0;
    out.push({ name: m[1]!, pid: m[2]!, memKb });
  }
  return out;
}

function parseArp(stdout: string): LanNeighbor[] {
  const byKey = new Map<string, LanNeighbor>();
  for (const line of stdout.split(/\r?\n/)) {
    const m = /^\s*(\d{1,3}(?:\.\d{1,3}){3})\s+([0-9a-fA-F-]{11,17})\s+(\S+)/.exec(line);
    if (m === null) continue;
    const ip = m[1]!;
    const mac = m[2]!.toLowerCase();
    const state = m[3]!.toLowerCase();
    if (/^(00[-:]){5}00$/.test(mac) || /^(ff[-:]){5}ff$/.test(mac)) continue;
    if (/^(22[4-9]|23\d|255)\./.test(ip)) continue;
    byKey.set(`${ip}|${mac}`, { ip, mac, state });
  }
  return [...byKey.values()];
}

function describeOs(): string {
  const platform = os.platform();
  const name = platform === "win32" ? "Windows" : platform === "darwin" ? "macOS" : platform;
  return `${name} ${os.release()}（${os.arch()}）`;
}

function formatUptime(sec: number): string {
  const total = Math.max(0, Math.floor(sec));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const mins = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${mins} 分钟`;
  return `${mins} 分钟`;
}

function formatMb(mb: number): string {
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

function formatMemKb(memKb: number): string {
  if (memKb >= 1024 * 1024) return `${(memKb / 1024 / 1024).toFixed(1)} GB`;
  if (memKb >= 1024) return `${Math.round(memKb / 1024)} MB`;
  return `${memKb} KB`;
}

function readLocalDisks(): Array<{ drive: string; totalGb: number; freeGb: number }> {
  const out: Array<{ drive: string; totalGb: number; freeGb: number }> = [];
  for (const letter of ["C", "D", "E", "F", "G"]) {
    const root = `${letter}:\\`;
    try {
      statSync(root);
      const st = statfsSync(root);
      const total = Number(st.blocks) * Number(st.bsize);
      const free = Number(st.bavail) * Number(st.bsize);
      if (total > 0) out.push({ drive: `${letter}:`, totalGb: total / 1024 ** 3, freeGb: free / 1024 ** 3 });
    } catch {
      continue;
    }
  }
  return out;
}

function localIpv4Lines(withMask: boolean): string[] {
  const out: string[] = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const info of list ?? []) {
      const family = String(info.family);
      if ((family === "IPv4" || family === "4") && !info.internal) {
        out.push(withMask ? `${name} ${info.address}/${info.netmask ?? ""}` : `${name} ${info.address}`);
      }
    }
  }
  return out;
}

function defaultWhitelistRoots(home: string): string[] {
  return [
    join(home, "Documents"),
    join(home, "Desktop"),
    join(home, "Downloads"),
    COMPUTER_REPO_ROOT,
    "D:/work",
  ].map((p) => resolvePath(p));
}

function resolveAllowedPath(raw: string, roots: readonly string[], home: string, platform: NodeJS.Platform): string {
  const trimmed = raw.trim();
  if (trimmed === "") throw new ComputerFailure("dir 需要 path（只能是 Documents/Desktop/Downloads/仓库/D:/work 白名单根内）。");
  let expanded = trimmed;
  if (expanded === "~") expanded = home;
  else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) expanded = join(home, expanded.slice(2));
  if (!isAbsolute(expanded)) throw new ComputerFailure("dir 的 path 要写绝对路径（白名单根内）。");
  const resolved = resolvePath(expanded);
  const norm = (p: string): string => (platform === "win32" ? p.toLowerCase() : p);
  const resolvedNorm = norm(resolved);
  let matchedRoot: string | null = null;
  for (const root of roots) {
    const r = resolvePath(root);
    const rn = norm(r);
    if (resolvedNorm === rn || resolvedNorm.startsWith(rn + sep)) {
      matchedRoot = r;
      break;
    }
  }
  if (matchedRoot === null) {
    throw new ComputerFailure("这个路径不在允许的目录里（只能看 Documents/Desktop/Downloads/仓库/D:/work）。");
  }
  const relSegments = resolved.slice(matchedRoot.length).split(/[\\/]/).filter((s) => s !== "");
  if (relSegments.some((s) => s.startsWith("."))) {
    throw new ComputerFailure("隐藏目录/凭据目录不能查（比如 .allbot、.ssh、.zen）。");
  }
  return resolved;
}

function listLocalDir(
  rawPath: string,
  query: string,
  limit: number,
  roots: readonly string[],
  home: string,
  platform: NodeJS.Platform,
): DirListing {
  const resolved = resolveAllowedPath(rawPath, roots, home, platform);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new ComputerFailure("目录或文件不存在。");
  }
  if (!st.isDirectory()) {
    return {
      path: resolved,
      total: 1,
      entries: [{ kind: "file", name: basename(resolved), size: st.size }],
    };
  }
  let entriesRaw: Array<{ name: string; dir: boolean }>;
  try {
    entriesRaw = readdirSync(resolved, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."))
      .map((e) => ({ name: e.name, dir: e.isDirectory() }));
  } catch {
    throw new ComputerFailure("读不了这个目录。");
  }
  const q = query.trim().toLowerCase();
  const matched = entriesRaw
    .filter((e) => q === "" || e.name.toLowerCase().includes(q))
    .sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1;
      return a.name.localeCompare(b.name, "zh-CN");
    });
  const entries: DirEntry[] = [];
  for (const item of matched.slice(0, limit)) {
    if (item.dir) {
      entries.push({ kind: "dir", name: item.name });
      continue;
    }
    try {
      const s = statSync(join(resolved, item.name));
      entries.push({ kind: "file", name: item.name, size: s.size });
    } catch {
      entries.push({ kind: "file", name: item.name });
    }
  }
  return { path: resolved, total: matched.length, entries };
}

function formatStatus(d: StatusData): string {
  const lines: string[] = [];
  lines.push(`${d.hostLabel}电脑状态（${d.host}）：`);
  lines.push(`系统：${d.os}；运行 ${formatUptime(d.uptimeSec)}`);
  if (d.memTotalMb !== null && d.memFreeMb !== null) {
    const used = Math.max(0, d.memTotalMb - d.memFreeMb);
    lines.push(`内存：已用 ${formatMb(used)} / ${formatMb(d.memTotalMb)}（剩 ${formatMb(d.memFreeMb)}）`);
  } else {
    lines.push("内存：查不到");
  }
  if (d.disks === null || d.disks.length === 0) {
    lines.push("磁盘：查不到");
  } else {
    lines.push(`磁盘：${d.disks.map((x) => `${x.drive} 剩 ${x.freeGb.toFixed(1)} / ${x.totalGb.toFixed(1)} GB`).join("；")}`);
  }
  lines.push(d.ipv4.length === 0 ? "IPv4：无" : `IPv4：${d.ipv4.join("；")}`);
  if (d.openPorts === null) {
    lines.push("关键端口：查不到");
  } else {
    const open = new Set(d.openPorts);
    lines.push(`关键端口：${COMPUTER_KEY_PORTS.map((p) => `${p} ${open.has(p) ? "开" : "关"}`).join("、")}`);
  }
  if (d.processesPresent === null) {
    lines.push("关键进程：查不到");
  } else {
    const present = new Set(d.processesPresent.map((s) => s.toLowerCase()));
    lines.push(
      `关键进程：${COMPUTER_KEY_PROCESSES.map((p) => `${p} ${present.has(p.toLowerCase()) ? "有" : "无"}`).join("、")}`,
    );
  }
  if (d.bluetooth === null) {
    lines.push("蓝牙：查不到");
  } else {
    const radioText = d.bluetooth.radios.length > 0 ? `${d.bluetooth.radios.length} 个` : "未查到";
    lines.push(`蓝牙：服务 ${d.bluetooth.service}；适配器 ${radioText}；已配对 ${d.bluetooth.paired.length} 个`);
  }
  if (d.notes.length > 0) lines.push(`备注：${d.notes.join("；")}`);
  return lines.join("\n");
}

function formatBluetooth(bt: BluetoothInfo, hostLabel: string, query: string): string {
  const q = query.trim().toLowerCase();
  const match = (s: string): boolean => q === "" || s.toLowerCase().includes(q);
  const radios = bt.radios.filter(match);
  const paired = bt.paired.filter(match);
  const lines: string[] = [];
  lines.push(`${hostLabel}蓝牙：`);
  lines.push(`蓝牙服务：${bt.service}`);
  lines.push(
    radios.length === 0
      ? "适配器：未查到"
      : `适配器（${radios.length} 个）：${radios.slice(0, 3).join("、")}`,
  );
  const filterNote = q === "" ? "" : `，过滤「${query.trim().slice(0, 30)}」`;
  lines.push(`已配对设备（${paired.length} 个${filterNote}）：`);
  if (paired.length === 0) {
    lines.push("- 无");
  } else {
    for (const name of paired.slice(0, COMPUTER_MAX_LIST_LINES - lines.length)) lines.push(`- ${name}`);
  }
  return lines.join("\n");
}

function formatLan(data: LanData, query: string): string {
  const q = query.trim().toLowerCase();
  const match = (n: LanNeighbor): boolean =>
    q === "" || n.ip.toLowerCase().includes(q) || n.mac.toLowerCase().includes(q) || n.state.toLowerCase().includes(q);
  const neighbors = data.neighbors.filter(match);
  const lines: string[] = [];
  lines.push(`${data.hostLabel}局域网：`);
  lines.push(data.interfaces.length === 0 ? "网卡：无" : `网卡：${data.interfaces.join("；")}`);
  const filterNote = q === "" ? "" : `，过滤「${query.trim().slice(0, 30)}」`;
  lines.push(`邻居设备（${neighbors.length} 个${filterNote}）：`);
  if (neighbors.length === 0) {
    lines.push("- 无");
  } else {
    for (const n of neighbors.slice(0, COMPUTER_MAX_LIST_LINES - lines.length)) {
      lines.push(`- ${n.ip}（${n.mac}，${n.state}）`);
    }
  }
  return lines.join("\n");
}

function formatProcesses(
  rows: ProcessRow[],
  total: number,
  hostLabel: string,
  query: string,
  limit: number,
): string {
  const filterNote = query.trim() === "" ? "" : `，过滤「${query.trim().slice(0, 30)}」`;
  const lines: string[] = [];
  lines.push(`${hostLabel}进程（匹配 ${total} 个${filterNote}，按内存显示 ${rows.length} 个）：`);
  for (const r of rows.slice(0, COMPUTER_MAX_LIST_LINES - lines.length)) {
    lines.push(`- ${r.name}（PID ${r.pid}，内存 ${formatMemKb(r.memKb)}）`);
  }
  if (rows.length === 0) lines.push("- 无匹配进程");
  return lines.join("\n");
}

function formatDir(listing: DirListing, hostLabel: string): string {
  const lines: string[] = [];
  const shown = Math.min(listing.entries.length, COMPUTER_MAX_LIST_LINES - 1);
  lines.push(`${hostLabel}目录：${listing.path}（共 ${listing.total} 项，显示 ${shown} 项，只列名字和大小）：`);
  for (const e of listing.entries.slice(0, COMPUTER_MAX_LIST_LINES - 1)) {
    if (e.kind === "dir") lines.push(`- [目录] ${e.name}`);
    else if (e.size !== undefined) lines.push(`- [文件] ${e.name}（${formatSize(e.size)}）`);
    else lines.push(`- [文件] ${e.name}`);
  }
  if (listing.entries.length === 0) lines.push("- 无");
  return lines.join("\n");
}

function pc2BluetoothFrom(raw: Record<string, unknown>): BluetoothInfo {
  const nested = isPlainObject(raw["bluetooth"]) ? raw["bluetooth"] : raw;
  return parseBluetoothObject(nested);
}

function pc2LanFrom(raw: Record<string, unknown>): LanData {
  const interfaces: string[] = [];
  for (const item of asArray(raw["interfaces"])) {
    if (!isPlainObject(item)) continue;
    const name = typeof item["name"] === "string" ? item["name"] : "";
    const ipv4 = typeof item["ipv4"] === "string" ? item["ipv4"] : "";
    const mask = typeof item["netmask"] === "string" ? item["netmask"] : "";
    if (ipv4 !== "") interfaces.push(`${name} ${ipv4}${mask === "" ? "" : `/${mask}`}`);
  }
  const neighbors: LanNeighbor[] = [];
  for (const item of asArray(raw["neighbors"])) {
    if (!isPlainObject(item)) continue;
    const ip = typeof item["ip"] === "string" ? item["ip"] : "";
    if (ip === "") continue;
    const mac = typeof item["mac"] === "string" ? item["mac"].toLowerCase() : "";
    const state = typeof item["state"] === "string" ? item["state"].toLowerCase() : "";
    if (/^(00[-:]){5}00$/.test(mac) || /^(ff[-:]){5}ff$/.test(mac)) continue;
    if (state === "unreachable" || state === "incomplete") continue;
    if (/^(22[4-9]|23\d|255)\./.test(ip)) continue;
    neighbors.push({ ip, mac, state });
  }
  return { hostLabel: "PC2", interfaces, neighbors };
}

function pc2StatusFrom(raw: Record<string, unknown>): StatusData {
  const disks: Array<{ drive: string; totalGb: number; freeGb: number }> = [];
  for (const item of asArray(raw["disks"])) {
    if (!isPlainObject(item)) continue;
    const drive = typeof item["drive"] === "string" ? item["drive"] : "";
    const totalGb = typeof item["total_gb"] === "number" ? item["total_gb"] : Number(item["total_gb"]);
    const freeGb = typeof item["free_gb"] === "number" ? item["free_gb"] : Number(item["free_gb"]);
    if (drive !== "" && Number.isFinite(totalGb) && Number.isFinite(freeGb)) {
      disks.push({ drive, totalGb, freeGb });
    }
  }
  const numOrNull = (v: unknown): number | null => {
    const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
    return Number.isFinite(n) ? n : null;
  };
  const openPortsRaw = raw["open_ports"];
  const openPorts = openPortsRaw === null || openPortsRaw === undefined ? null : asNumberArray(openPortsRaw);
  const procsRaw = raw["processes_present"];
  const processesPresent =
    procsRaw === null || procsRaw === undefined
      ? null
      : asStringArray(procsRaw).map((s) => s.toLowerCase());
  const bluetooth = isPlainObject(raw["bluetooth"]) ? pc2BluetoothFrom(raw) : null;
  return {
    hostLabel: "PC2",
    host: typeof raw["host"] === "string" && raw["host"].trim() !== "" ? raw["host"] : "pc2",
    os: typeof raw["os"] === "string" && raw["os"].trim() !== "" ? raw["os"] : "Windows",
    uptimeSec: numOrNull(raw["uptime_sec"]) ?? 0,
    memTotalMb: numOrNull(raw["mem_total_mb"]),
    memFreeMb: numOrNull(raw["mem_free_mb"]),
    disks,
    ipv4: asStringArray(raw["ipv4"]),
    openPorts,
    processesPresent,
    bluetooth,
    notes: [],
  };
}

export function createComputerQueryToolRunner(opts: ComputerQueryOptions = {}): ReplyToolRunner {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? os.homedir();
  const sshConfigPath = opts.sshConfigPath ?? join(home, ".ssh", "config");
  const sshBinary = opts.sshBinary ?? (existsSync(SYSTEM_SSH) ? SYSTEM_SSH : "ssh");
  // 远端 PC2 尚未部署改名后的 charlie 目录，默认继续用旧路径；需要时用 probePath 覆盖。
  const probePath = opts.probePath ?? "C:\\ProgramData\\alldot\\limb-probe.ps1";
  const localTimeoutMs = opts.localTimeoutMs ?? 3000;
  const pc2TimeoutMs = opts.pc2TimeoutMs ?? 9000;
  const localTtlMs = opts.localCacheTtlMs ?? 5000;
  const pc2TtlMs = opts.pc2CacheTtlMs ?? 15000;
  const execFile = opts.execFile ?? defaultExecFile;
  const probePort = opts.probePort ?? probeLocalPort;
  const now = opts.now ?? (() => Date.now());
  const roots = uniqueStrings([...defaultWhitelistRoots(home), ...(opts.roots ?? []).map((r) => resolvePath(r))]).map(
    (r) => resolvePath(r),
  );

  const localCache = new Map<string, { value: string; expires: number }>();
  const pc2Cache = new Map<string, { data: Record<string, unknown>; expires: number }>();
  const pc2Inflight = new Map<string, Promise<Record<string, unknown>>>();

  async function runLocalBluetoothScript(): Promise<Record<string, unknown>> {
    let res: ExecFileOut;
    try {
      res = await execFile(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-Command", PS_BLUETOOTH_LOCAL],
        { timeoutMs: localTimeoutMs },
      );
    } catch (err) {
      throw new ComputerFailure(
        isTimeoutError(err) ? "本机蓝牙查询超时。" : `本机蓝牙查询失败：${errorDetail(err)}。`,
      );
    }
    const obj = parseJsonObjectFromStdout(res.stdout);
    if (obj === null) throw new ComputerFailure("本机蓝牙结果读不懂。");
    return obj;
  }

  async function runLocalPowerShell(ps: string, label: string, sta = false): Promise<string> {
    try {
      const res = await execFile(
        "powershell",
        [...(sta ? ["-Sta"] : []), "-NoProfile", "-NonInteractive", "-Command", ps],
        { timeoutMs: localTimeoutMs },
      );
      return res.stdout;
    } catch (err) {
      throw new ComputerFailure(
        isTimeoutError(err) ? `本机${label}查询超时。` : `本机${label}查询失败：${errorDetail(err)}。`,
      );
    }
  }

  async function localWindow(query: string): Promise<string> {
    const stdout = await runLocalPowerShell(PS_WINDOW_LOCAL, "当前窗口");
    const obj = parseJsonObjectFromStdout(stdout);
    if (obj === null) throw new ComputerFailure("当前窗口结果读不懂。");
    return finalize(formatWindow(parseWindowObject(obj), query));
  }

  async function localWindows(query: string, limit: number): Promise<string> {
    const stdout = await runLocalPowerShell(PS_WINDOWS_LOCAL, "窗口列表");
    const list = parseWindowList(stdout);
    return finalize(formatWindows(list, query, limit, list.length));
  }

  async function localPower(): Promise<string> {
    const stdout = await runLocalPowerShell(PS_POWER_LOCAL, "电源");
    const obj = parseJsonObjectFromStdout(stdout);
    if (obj === null || obj["ok"] !== true) throw new ComputerFailure("电源与空闲结果读不懂。");
    return finalize(formatPower(parsePowerObject(obj)));
  }

  async function localClipboard(): Promise<string> {
    const stdout = await runLocalPowerShell(PS_CLIPBOARD_LOCAL, "剪贴板", true);
    const line = stdout.trim();
    const sep = line.indexOf("|");
    if (sep < 0) throw new ComputerFailure("剪贴板结果读不懂。");
    const total = Number.parseInt(line.slice(0, sep), 10);
    const b64 = line.slice(sep + 1);
    const shown = b64 === "" ? "" : Buffer.from(b64, "base64").toString("utf8");
    return finalize(formatClipboard(Number.isFinite(total) ? total : shown.length, shown));
  }

  function localSearch(query: string, pathArg: string, limit: number, content: boolean): string {
    return finalize(
      runLocalSearch(query, pathArg, limit, content, roots, home, platform),
    );
  }

  async function localStatus(): Promise<StatusData> {
    const ifaces = localIpv4Lines(false);
    const notes: string[] = [];
    const [portsRes, procsRes, btRes, pnpRes] = await Promise.allSettled([
      Promise.all(COMPUTER_KEY_PORTS.map(async (p) => ((await probePort(p)) ? p : null))),
      execFile("tasklist", ["/FO", "CSV", "/NH"], { timeoutMs: localTimeoutMs }),
      runLocalBluetoothScript(),
      execFile("pnputil", ["/enum-devices", "/class", "Bluetooth"], { timeoutMs: localTimeoutMs }),
    ]);
    let openPorts: number[] | null = null;
    if (portsRes.status === "fulfilled") {
      openPorts = [];
      for (const p of portsRes.value) {
        if (p !== null) openPorts.push(p);
      }
    } else {
      notes.push("端口查不到");
    }
    let processesPresent: string[] | null = null;
    if (procsRes.status === "fulfilled") {
      const present = new Set(parseTasklistCsv(procsRes.value.stdout).map((r) => r.name.toLowerCase()));
      processesPresent = COMPUTER_KEY_PROCESSES.filter((p) => present.has(p.toLowerCase()));
    } else {
      notes.push("进程查不到");
    }
    const adapters = pnpRes.status === "fulfilled" ? parseBluetoothAdaptersFromPnputil(pnpRes.value.stdout) : [];
    let bluetooth: BluetoothInfo | null = null;
    if (btRes.status === "fulfilled") {
      try {
        bluetooth = parseBluetoothObject(btRes.value);
        bluetooth.radios = uniqueStrings([...bluetooth.radios, ...adapters]);
      } catch {
        notes.push("蓝牙查不到");
      }
    } else if (adapters.length > 0) {
      bluetooth = { service: "Unknown", radios: adapters, paired: [] };
    } else {
      notes.push("蓝牙查不到");
    }
    return {
      hostLabel: "本机",
      host: os.hostname(),
      os: describeOs(),
      uptimeSec: Math.floor(os.uptime()),
      memTotalMb: Math.round(os.totalmem() / 1048576),
      memFreeMb: Math.round(os.freemem() / 1048576),
      disks: readLocalDisks(),
      ipv4: ifaces,
      openPorts,
      processesPresent,
      bluetooth,
      notes,
    };
  }

  async function localLan(): Promise<LanData> {
    const interfaces = localIpv4Lines(true);
    let neighbors: LanNeighbor[] = [];
    try {
      const res = await execFile("arp", ["-a"], { timeoutMs: localTimeoutMs });
      neighbors = parseArp(res.stdout);
    } catch {
      neighbors = [];
    }
    return { hostLabel: "本机", interfaces, neighbors };
  }

  async function localProcesses(query: string, limit: number): Promise<{ rows: ProcessRow[]; total: number }> {
    let res: ExecFileOut;
    try {
      res = await execFile("tasklist", ["/FO", "CSV", "/NH"], { timeoutMs: localTimeoutMs });
    } catch (err) {
      throw new ComputerFailure(isTimeoutError(err) ? "本机进程查询超时。" : "本机进程查不到。");
    }
    const all = parseTasklistCsv(res.stdout);
    const q = query.trim().toLowerCase();
    const filtered = q === "" ? all : all.filter((r) => r.name.toLowerCase().includes(q) || r.pid === q);
    filtered.sort((a, b) => b.memKb - a.memKb);
    return { rows: filtered.slice(0, limit), total: filtered.length };
  }

  async function probePc2(action: "status" | "bluetooth" | "lan"): Promise<Record<string, unknown>> {
    const hit = pc2Cache.get(action);
    if (hit !== undefined && now() < hit.expires) return hit.data;
    const flying = pc2Inflight.get(action);
    if (flying !== undefined) return flying;
    const p: Promise<Record<string, unknown>> = (async () => {
      let res: ExecFileOut;
      try {
        res = await execFile(
          sshBinary,
          [
            "-F",
            sshConfigPath,
            "-o",
            "BatchMode=yes",
            "-o",
            "ConnectTimeout=5",
            "pc2",
            "powershell",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            probePath,
            action,
          ],
          { timeoutMs: pc2TimeoutMs },
        );
      } catch {
        throw new ComputerFailure("PC2 隧道不通或电脑没开机。");
      }
      const obj = parseJsonObjectFromStdout(res.stdout);
      if (obj === null) throw new ComputerFailure("PC2 探针返回读不懂。");
      if (obj["ok"] !== true) {
        const detail = redactComputerText(String(obj["error"] ?? "unknown")).slice(0, 120);
        throw new ComputerFailure(`PC2 探针报错：${detail}`);
      }
      return obj;
    })()
      .then((data) => {
        pc2Cache.set(action, { data, expires: now() + pc2TtlMs });
        return data;
      })
      .finally(() => {
        pc2Inflight.delete(action);
      });
    p.catch(() => undefined);
    pc2Inflight.set(action, p);
    return p;
  }

  async function runLocal(action: ComputerAction, args: { query: string; pathArg: string; limit: number }): Promise<string> {
    const key = `${action}|${args.query}|${args.pathArg}|${args.limit}`;
    const hit = localCache.get(key);
    if (hit !== undefined && now() < hit.expires) return hit.value;
    let out: string;
    switch (action) {
      case "status":
        out = finalize(formatStatus(await localStatus()));
        break;
      case "bluetooth": {
        const [obj, pnpRes] = await Promise.all([
          runLocalBluetoothScript(),
          execFile("pnputil", ["/enum-devices", "/class", "Bluetooth"], { timeoutMs: localTimeoutMs }).then(
            (r) => parseBluetoothAdaptersFromPnputil(r.stdout),
            () => [] as string[],
          ),
        ]);
        const bt = parseBluetoothObject(obj);
        bt.radios = uniqueStrings([...bt.radios, ...pnpRes]);
        out = finalize(formatBluetooth(bt, "本机", args.query));
        break;
      }
      case "lan":
        out = finalize(formatLan(await localLan(), args.query));
        break;
      case "processes": {
        const { rows, total } = await localProcesses(args.query, args.limit);
        out = finalize(formatProcesses(rows, total, "本机", args.query, args.limit));
        break;
      }
      case "dir": {
        const listing = listLocalDir(args.pathArg, args.query, args.limit, roots, home, platform);
        out = finalize(formatDir(listing, "本机"));
        break;
      }
      default:
        throw new ComputerFailure(`本机不支持动作：${String(action)}`);
    }
    localCache.set(key, { value: out, expires: now() + localTtlMs });
    return out;
  }

  const localSpecialRunners: Partial<
    Record<ComputerAction, (args: { query: string; pathArg: string; limit: number; content: boolean }) => Promise<string>>
  > = {
    window: (a) => localWindow(a.query),
    clipboard: () => localClipboard(),
    power: () => localPower(),
    windows: async (a) => localWindows(a.query, a.limit),
    search: async (a) => localSearch(a.query, a.pathArg, a.limit, a.content),
  };

  async function runLocalAction(
    action: ComputerAction,
    args: { query: string; pathArg: string; limit: number; content: boolean },
  ): Promise<string> {
    const run = localSpecialRunners[action];
    if (run !== undefined) return run(args);
    return runLocal(action, args);
  }

  async function runPc2(action: "status" | "bluetooth" | "lan", query: string): Promise<string> {
    const raw = await probePc2(action);
    if (action === "status") return finalize(formatStatus(pc2StatusFrom(raw)));
    if (action === "bluetooth") return finalize(formatBluetooth(pc2BluetoothFrom(raw), "PC2", query));
    return finalize(formatLan(pc2LanFrom(raw), query));
  }

  return {
    tools: [COMPUTER_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== COMPUTER_QUERY_TOOL_NAME) return `没有这个工具：${name}`;
      let raw: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
        if (!isPlainObject(parsed)) return failureText("参数要是 JSON 对象。");
        raw = parsed;
      } catch {
        return failureText("参数不是合法 JSON。");
      }
      const host = typeof raw["host"] === "string" ? raw["host"].trim().toLowerCase() : "";
      if (host !== "local" && host !== "pc2") return failureText("host 只能是 local 或 pc2。");
      const action = typeof raw["action"] === "string" ? raw["action"].trim().toLowerCase() : "";
      if (!(COMPUTER_READONLY_ACTIONS as readonly string[]).includes(action)) {
        return failureText("query_computer 只读，动作只能是 status/bluetooth/lan/processes/dir/window/clipboard/search/power/windows。");
      }
      const query = typeof raw["query"] === "string" ? raw["query"].trim().slice(0, 80) : "";
      const pathArg = typeof raw["path"] === "string" ? raw["path"].trim().slice(0, 400) : "";
      const limit = clampLimit(raw["limit"]);
      const content = raw["content"] === true;
      try {
        if (host === "local") {
          return await runLocalAction(action as ComputerAction, { query, pathArg, limit, content });
        }
        if (action !== "status" && action !== "bluetooth" && action !== "lan") {
          return failureText("PC2 只支持查 status/bluetooth/lan。");
        }
        return await runPc2(action, query);
      } catch (err) {
        if (err instanceof ComputerFailure) return failureText(err.message);
        return failureText(errorDetail(err) || "查不到");
      }
    },
  };
}
