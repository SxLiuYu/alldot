/**
 * src/hands/phone.ts —— 手机只读手：把言出 APK 的 MCP 当手机数据源。
 *
 * 言出 APK（Mika）在手机上开 Streamable HTTP MCP（USB 方式 127.0.0.1:8765，需
 * `adb forward tcp:8765 tcp:8765`；局域网方式换地址），鉴权头是
 * `Authorization: Bearer <token>`。token 只从文件读，每次调用现读并 trim：
 * 文件不在或是空文件就如实回「干不了」，不抛未捕获异常，也不把 token 写进
 * 结果、artifact、日志或模型看得见的正文。
 *
 * 九个动作全是只读：status 设备状态 / device_status 设备详情（电量、内存、存储、
 * 网络、显示、声音、热点、手电、前台应用）/ files 共享目录文件列表 / screen 当前屏幕文字（可选 OCR）/
 * apps 已装应用 / notifications 最近通知 / notification_history 本机通知历史（时间窗、App、关键词、分页与裁剪）/
 * app_usage 应用使用记录（时间范围、App 过滤与裁剪）/ calls 通话状态。闸门侧统一压到 1 档，
 * 不进审批；data 留 MCP 原始 JSON，summary 给模型看中文。
 */

import type { GateInput, TierVerdict } from "../gate/types.ts";
import type { McpTransport } from "../mcp/client.ts";
import {
  asRecord,
  createPhoneMcpClient,
  expandHome,
  fmtMs,
  intIn,
  PHONE_DEFAULT_MCP_URL,
  PHONE_DEFAULT_TOKEN_FILE,
  textOf,
} from "../phone-mcp.ts";
import type {
  HandActResult,
  HandDeps,
  HandOutcome,
  HandPrepareResult,
  HandRequest,
  HandRunOverrides,
  HandSpec,
} from "./shell.ts";
import { runHandShell } from "./shell.ts";

export { expandHome, PHONE_DEFAULT_MCP_URL, PHONE_DEFAULT_TOKEN_FILE };

import { PHONE_TOOL_NAME } from "./tool-names.ts";
export { PHONE_TOOL_NAME };

export const PHONE_ACTIONS = ["status", "device_status", "files", "screen", "apps", "notifications", "notification_history", "app_usage", "calls"] as const;
export type PhoneAction = (typeof PHONE_ACTIONS)[number];

/** 全部只读：没有写手机的动作，所以这张表与 PHONE_ACTIONS 一致。 */
export const PHONE_READONLY_ACTIONS: readonly PhoneAction[] = Object.freeze([...PHONE_ACTIONS]);

/** charlie 动作 → 言出 MCP 工具名。旧 status 保持兼容，新详情走 device_status，文件列表走 files。 */
export const PHONE_TOOL_MAP: Readonly<Record<PhoneAction, string>> = Object.freeze({
  status: "mika_device_state",
  device_status: "mika_phone_device_status",
  files: "mika_phone_files",
  screen: "mika_phone_screen",
  apps: "mika_phone_apps",
  notifications: "mika_phone_notifications",
  notification_history: "mika_phone_notification_history",
  app_usage: "mika_phone_app_usage",
  calls: "mika_call_state",
});

export const PHONE_ACTION_HELP =
  "手机只认这些动作：status（设备状态：亮屏/锁屏/解锁/无障碍助手是否可用/电量与是否充电/远程唤醒解锁许可，辅助你判断能不能读屏幕）/ " +
  "device_status（设备详情：电量与充电、内存、存储、网络、亮度与自动亮度/旋转/息屏、音量与响铃模式/勿扰、热点、手电、前台应用；读不到的字段会标未知）/ " +
  "files（共享目录文件列表：需要 path，如 /storage/emulated/0/Download；limit 1..200 默认 100；只列允许目录里的文件与子目录）/ " +
  "screen（当前屏幕文字，可带 ocr=true 走 OCR；elements=true 取界面元素；max_chars 200..20000 默认 8000；息屏或锁屏时可能读不到应用和文字）/ " +
  "apps（已装应用，可带 query 过滤、limit 1..500 默认 200）/ " +
  "notifications（最近通知，内存里最多 50 条，limit 1..50 默认 20，可带 since_ms）/ " +
  "notification_history（本机保存的通知历史，最新在前：可按 since_ms/until_ms 时间窗、package 精确包名、keyword 关键词过滤，limit 1..50 默认 20，offset 0..1000 分页；结果已裁剪；手机未开通知使用权会报 permission_required 并给系统授权页指引）/ " +
  "app_usage（应用使用记录：可按 since_ms/until_ms 时间窗过滤，默认最近 24 小时、最长 31 天；package 精确包名；limit 1..50 默认 20；返回各应用前台时长与最近使用时刻、最近前台活动，结果已裁剪；手机未开使用情况访问权限会报 permission_required 并给系统授权页指引）/ " +
  "calls（通话状态）。全部只读，直接做，不用审批；远程唤醒/解锁许可和锁屏凭据未开启不影响这些只读查询。";

export function normalizePhoneAction(action: unknown): PhoneAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  if (a === "") return null;
  const alias: Record<string, PhoneAction> = {
    status: "status",
    state: "status",
    device: "status",
    "状态": "status",
    "设备": "status",
    device_status: "device_status",
    "device-status": "device_status",
    devicestatus: "device_status",
    "设备状态": "device_status",
    "手机设备状态": "device_status",
    files: "files",
    file: "files",
    file_list: "files",
    list_files: "files",
    "文件": "files",
    "文件列表": "files",
    "手机文件": "files",
    screen: "screen",
    current: "screen",
    read_screen: "screen",
    "屏幕": "screen",
    "当前屏幕": "screen",
    apps: "apps",
    app: "apps",
    list_apps: "apps",
    "应用": "apps",
    "已装应用": "apps",
    notifications: "notifications",
    notification: "notifications",
    notices: "notifications",
    "通知": "notifications",
    notification_history: "notification_history",
    "notification-history": "notification_history",
    notif_history: "notification_history",
    notice_history: "notification_history",
    "通知历史": "notification_history",
    "通知记录": "notification_history",
    "消息历史": "notification_history",
    app_usage: "app_usage",
    "app-usage": "app_usage",
    appusage: "app_usage",
    usage: "app_usage",
    usage_stats: "app_usage",
    "使用情况": "app_usage",
    "应用使用": "app_usage",
    "使用记录": "app_usage",
    "应用使用记录": "app_usage",
    calls: "calls",
    call: "calls",
    "通话": "calls",
    "电话": "calls",
  };
  return alias[a] ?? null;
}

export function isPhoneReadOnly(action: PhoneAction | string | undefined): boolean {
  if (action === undefined) return false;
  return (PHONE_READONLY_ACTIONS as readonly string[]).includes(String(action));
}

/** bool 参数：只认布尔或 "true"/"false"；其他值回默认值，不静默当成 false。 */
function boolIn(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true") return true;
    if (v === "false") return false;
  }
  return fallback;
}

/** 按言出 MCP 的工具契约裁剪参数，默认值与它对上，多余键一律不递。 */
export function filterPhoneParams(
  action: PhoneAction,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const p = raw ?? {};
  switch (action) {
    case "status":
    case "device_status":
    case "calls":
      return {};
    case "files": {
      const out: Record<string, unknown> = { limit: intIn(p["limit"], 100, 1, 200) };
      const path = textOf(p["path"]);
      // 言出侧 path 上限 512 字符；按码点截，避免把代理对劈开。
      if (path !== undefined) out["path"] = Array.from(path).slice(0, 512).join("");
      return out;
    }
    case "screen":
      return {
        ocr: boolIn(p["ocr"], true),
        elements: boolIn(p["elements"], false),
        max_chars: intIn(p["max_chars"], 8000, 200, 20_000),
      };
    case "apps": {
      const out: Record<string, unknown> = { limit: intIn(p["limit"], 200, 1, 500) };
      const query = textOf(p["query"]);
      // 言出侧 query 上限 100 字符；按码点截，避免把代理对劈开。
      if (query !== undefined) out["query"] = Array.from(query).slice(0, 100).join("");
      return out;
    }
    case "notifications": {
      const out: Record<string, unknown> = { limit: intIn(p["limit"], 20, 1, 50) };
      const since = intIn(p["since_ms"], -1, 0, Number.MAX_SAFE_INTEGER);
      if (since >= 0) out["since_ms"] = since;
      return out;
    }
    case "notification_history": {
      const out: Record<string, unknown> = {
        limit: intIn(p["limit"], 20, 1, 50),
        offset: intIn(p["offset"], 0, 0, 1000),
      };
      const since = intIn(p["since_ms"], -1, 0, Number.MAX_SAFE_INTEGER);
      if (since >= 0) out["since_ms"] = since;
      const until = intIn(p["until_ms"], -1, 0, Number.MAX_SAFE_INTEGER);
      if (until >= 0) out["until_ms"] = until;
      const pkg = textOf(p["package"]) ?? textOf(p["package_name"]);
      // 言出侧 package 上限 200 字符；按码点截，避免把代理对劈开。
      if (pkg !== undefined) out["package"] = Array.from(pkg).slice(0, 200).join("");
      const keyword = textOf(p["keyword"]) ?? textOf(p["query"]);
      if (keyword !== undefined) out["keyword"] = Array.from(keyword).slice(0, 80).join("");
      return out;
    }
    case "app_usage": {
      const out: Record<string, unknown> = { limit: intIn(p["limit"], 20, 1, 50) };
      const since = intIn(p["since_ms"], -1, 0, Number.MAX_SAFE_INTEGER);
      if (since >= 0) out["since_ms"] = since;
      const until = intIn(p["until_ms"], -1, 0, Number.MAX_SAFE_INTEGER);
      if (until >= 0) out["until_ms"] = until;
      const pkg = textOf(p["package"]) ?? textOf(p["package_name"]);
      // 言出侧 package 上限 200 字符；按码点截，避免把代理对劈开。
      if (pkg !== undefined) out["package"] = Array.from(pkg).slice(0, 200).join("");
      return out;
    }
    default:
      return {};
  }
}

export class PhoneHandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PhoneHandError";
    this.code = code;
  }
}

/** 只读动作最多 1 档 allow；已经判成 deny/human 或命中敏感数据类的保持原样，不偷偷放行。 */
export function adjustPhoneVerdict(verdict: TierVerdict, action: string | undefined): TierVerdict {
  if (action === undefined || !isPhoneReadOnly(action)) return verdict;
  if (verdict.handling === "deny" || verdict.handling === "human") return verdict;
  if (verdict.dataClass !== undefined) return verdict;
  return {
    tier: 1,
    rule: "phone_readonly",
    reason: "手机只读查询（言出 APK MCP 的只读工具，不写手机）",
    handling: "allow",
    sideEffect: "safe",
    judgeNeeded: false,
  };
}

export interface PhoneHandOptions {
  /** 覆盖 config.phone.mcp_url。 */
  mcpUrl?: string;
  /** 覆盖 config.phone.token_file（~ 展开为 homedir）。 */
  tokenFile?: string;
  /** 测试注入：给了就不再读 token 文件。 */
  token?: string;
  /** 测试注入：不连真 MCP 服务器。 */
  transport?: McpTransport;
  timeoutMs?: number;
}

export interface PhoneHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly mcpUrl: string;
  readonly tokenFile: string;
}

interface PhoneContext {
  action: PhoneAction;
  params: Record<string, unknown>;
  taskId: string;
}

function firstString(...values: unknown[]): string | null {
  for (const v of values) {
    if (typeof v === "string" && v.trim() !== "") return v.trim();
  }
  return null;
}

function fmtScalar(value: unknown): string {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "未知";
}

function renderStatus(obj: Record<string, unknown>): string {
  const device = asRecord(obj["device"]);
  const rawStatus = textOf(obj["status"]);
  const statusText =
    rawStatus === "state"
      ? "已读到（言出 MCP 正常返回）"
      : rawStatus === "device_unavailable"
        ? "读不到设备状态"
        : (rawStatus ?? "未知");
  const parts = [`手机状态：${statusText}`];
  // enabled/credential_configured 是手机本地的「远程唤醒/解锁许可」和「锁屏凭据」，
  // 只影响 mika_wake_device / mika_unlock_device，不影响只读查询；不能写成「助手未启用」。
  parts.push(`远程唤醒/解锁许可${obj["enabled"] === true ? "已开启" : "未开启"}`);
  parts.push(`锁屏凭据${obj["credential_configured"] === true ? "已配置" : "未配置"}`);
  if (obj["attempt_blocked"] === true) parts.push("有解锁尝试被拦截");
  if (Object.keys(device).length > 0) {
    parts.push(`屏幕${device["interactive"] === true ? "亮屏/可交互" : "不可交互（息屏或锁屏）"}`);
    parts.push(device["keyguard_showing"] === true ? "锁屏界面显示" : "无锁屏界面");
    parts.push(device["device_locked"] === true ? "已锁定" : "未锁定");
    parts.push(device["secure"] === true ? "设置了安全锁屏" : "无安全锁屏");
    parts.push(`无障碍助手${device["helper_available"] === true ? "可用" : "不可用"}`);
    parts.push(device["user_unlocked"] === true ? "已解锁" : "未解锁");
    parts.push(device["ready"] === true ? "可正常读取" : "暂不可读取");
    // 电量字段是手机 0.2.x 起的新增项：旧版 APK 没有就不提，保持旧摘要不变。
    const battery = device["battery_percent"];
    if (typeof battery === "number" && Number.isFinite(battery) && battery >= 0 && battery <= 100) {
      const charging = device["battery_charging"];
      const chargeText = charging === true ? "（充电中）" : charging === false ? "（未充电）" : "";
      parts.push(`电量 ${Math.round(battery)}%${chargeText}`);
    }
  }
  const note =
    "远程唤醒/解锁许可和锁屏凭据只影响远程唤醒/解锁，不影响上面这些只读查询怎么用；这两项只能在手机设置里改，电脑改不了。";
  return `${parts.join("；")}。（${note}）`;
}

function fmtBoolText(value: unknown, yes: string, no: string): string {
  return value === true ? yes : value === false ? no : "未知";
}

function fmtIntText(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? String(Math.round(value)) : "未知";
}

function fmtMbText(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? `${Math.round(value)} MB` : "未知";
}

function renderDeviceStatus(obj: Record<string, unknown>): string {
  const battery = asRecord(obj["battery"]);
  const memory = asRecord(obj["memory"]);
  const storage = asRecord(obj["storage"]);
  const network = asRecord(obj["network"]);
  const display = asRecord(obj["display"]);
  const audio = asRecord(obj["audio"]);
  const foreground = asRecord(obj["foreground"]);

  const level = battery["level"];
  const levelText =
    typeof level === "number" && Number.isFinite(level) && level >= 0 && level <= 100
      ? `${Math.round(level)}%`
      : "未知";
  const timeout = display["screen_off_timeout_ms"];
  const timeoutText =
    typeof timeout === "number" && Number.isFinite(timeout) ? `${Math.round(timeout)} ms` : "未知";

  const ringerRaw = textOf(audio["ringer_mode"]);
  const ringerLabels: Record<string, string> = { normal: "响铃", vibrate: "震动", silent: "静音" };
  const ringerText =
    ringerRaw === undefined ? "未知" : (ringerLabels[ringerRaw.toLowerCase()] ?? ringerRaw);
  const volumes = asRecord(audio["volumes"]);
  const volumeLabels: Array<[string, string]> = [
    ["music", "媒体"],
    ["ring", "铃声"],
    ["notification", "通知"],
    ["voice_call", "通话"],
    ["system", "系统"],
    ["alarm", "闹钟"],
  ];
  const volumeText = volumeLabels
    .map(([key, label]) => {
      const volume = asRecord(volumes[key]);
      const current = fmtIntText(volume["current"]);
      const max = fmtIntText(volume["max"]);
      return current === "未知" && max === "未知" ? `${label} 未知` : `${label} ${current}/${max}`;
    })
    .join("、");

  const fgPackage = textOf(foreground["package"]);
  const fgApp = textOf(foreground["app"]);
  const fgText =
    fgPackage === undefined && fgApp === undefined
      ? "未知"
      : `${fgApp ?? "未知应用"}（${fgPackage ?? "未知包名"}）`;

  const parts = [
    `电量：${levelText}（${fmtBoolText(battery["charging"], "充电中", "未充电")}）`,
    `内存：可用 ${fmtMbText(memory["available_mb"])} / 共 ${fmtMbText(memory["total_mb"])}`,
    `存储：可用 ${fmtMbText(storage["available_mb"])} / 共 ${fmtMbText(storage["total_mb"])}`,
    `网络：${textOf(network["type"]) ?? "未知"}（${fmtBoolText(network["connected"], "已连接", "未连接")}）；Wi-Fi ${fmtBoolText(network["wifi_enabled"], "开", "关")}；飞行模式 ${fmtBoolText(network["airplane_mode"], "开", "关")}`,
    `屏幕：亮度 ${fmtIntText(display["brightness"])}；自动亮度 ${fmtBoolText(display["auto_brightness"], "开", "关")}；自动旋转 ${fmtBoolText(display["auto_rotate"], "开", "关")}；旋转 ${fmtIntText(display["rotation"])}；息屏等待 ${timeoutText}`,
    `声音：响铃模式 ${ringerText}；勿扰 ${fmtBoolText(audio["dnd_enabled"], "开", "关")}；音量 ${volumeText}`,
    `热点 ${fmtBoolText(obj["hotspot_enabled"], "开", "关")}`,
    `手电 ${fmtBoolText(obj["flashlight_enabled"], "开", "关")}`,
    `前台应用：${fgText}`,
  ];
  const unknown = Array.isArray(obj["unknown_fields"])
    ? obj["unknown_fields"].filter((field): field is string => typeof field === "string" && field.trim() !== "")
    : [];
  if (unknown.length > 0) parts.push(`读不到的字段：${unknown.join("、")}`);
  return `手机设备状态：${parts.join("；")}。`;
}

function renderFiles(obj: Record<string, unknown>): string {
  const path = textOf(obj["path"]) ?? "未知路径";
  const entries = Array.isArray(obj["entries"]) ? obj["entries"] : [];
  const count = intIn(obj["count"], entries.length, 0, Number.MAX_SAFE_INTEGER);
  const truncated = obj["truncated"] === true;
  const lines = entries.map((item) => {
    const e = asRecord(item);
    const name = textOf(e["name"]) ?? "未知名称";
    const type = textOf(e["type"]) ?? "other";
    const typeLabel =
      type === "dir" ? "目录" : type === "file" ? "文件" : type === "link" ? "链接" : type === "other" ? "其他" : type;
    const size = e["size_bytes"];
    const sizeText =
      type === "file" && typeof size === "number" && Number.isFinite(size) ? `（${Math.round(size)} 字节）` : "";
    return `· [${typeLabel}] ${name}${sizeText}`;
  });
  const header = `手机文件列表 ${path}（${count} 项${truncated ? "，已截断" : ""}）：`;
  return [header, ...(lines.length > 0 ? lines : ["（空目录）"])].join("\n");
}

function renderScreen(obj: Record<string, unknown>): string {
  const app = textOf(obj["app"]) ?? "未知应用";
  const pkg = textOf(obj["package"]) ?? "未知包名";
  const text = typeof obj["text"] === "string" ? obj["text"] : "";
  const notes = [`OCR：${obj["used_ocr"] === true ? "已启用" : "未启用"}`];
  if (obj["ocr_status"] !== undefined) notes.push(`OCR 状态：${fmtScalar(obj["ocr_status"])}`);
  notes.push(`防截屏：${obj["protected"] === true ? "是" : "否"}`);
  if (obj["truncated"] === true) notes.push("内容已截短（调大 max_chars 可多读）");
  if (obj["elements"] !== undefined) {
    notes.push(`界面元素：${Array.isArray(obj["elements"]) ? `${obj["elements"].length} 个` : fmtScalar(obj["elements"])}`);
  }
  if (pkg === "未知包名") notes.push("手机可能息屏或锁屏，读不到当前应用和屏幕文字");
  return [`手机当前屏幕：${app}（${pkg}）`, text, `（${notes.join("；")}）`].join("\n");
}

function renderApps(obj: Record<string, unknown>): string {
  const apps = Array.isArray(obj["apps"]) ? obj["apps"] : [];
  const count = intIn(obj["count"], apps.length, 0, Number.MAX_SAFE_INTEGER);
  const total = intIn(obj["total"], count, 0, Number.MAX_SAFE_INTEGER);
  const lines = apps.map((item) => {
    const app = asRecord(item);
    return `· ${textOf(app["label"]) ?? "未知应用"}（${textOf(app["package"]) ?? "未知包名"}）`;
  });
  return [`手机已装应用 ${total} 个（显示 ${apps.length} 个）：`, ...lines].join("\n");
}

function renderNotifications(obj: Record<string, unknown>): string {
  const items = Array.isArray(obj["notifications"]) ? obj["notifications"] : [];
  const count = intIn(obj["count"], items.length, 0, Number.MAX_SAFE_INTEGER);
  const lines = items.map((item) => {
    const n = asRecord(item);
    return `[${fmtMs(n["at_ms"])}] ${textOf(n["package"]) ?? "未知应用"}：${textOf(n["title"]) ?? "无标题"} - ${typeof n["text"] === "string" ? n["text"] : ""}`;
  });
  return [`手机最近通知 ${count} 条：`, ...lines].join("\n");
}

function renderNotificationHistory(obj: Record<string, unknown>): string {
  const items = Array.isArray(obj["notifications"]) ? obj["notifications"] : [];
  const count = intIn(obj["count"], items.length, 0, Number.MAX_SAFE_INTEGER);
  const total = intIn(obj["total"], count, 0, Number.MAX_SAFE_INTEGER);
  const offset = intIn(obj["offset"], 0, 0, Number.MAX_SAFE_INTEGER);
  const hasMore = obj["has_more"] === true;
  const truncated = obj["truncated"] === true;
  const lines = items.map((item) => {
    const n = asRecord(item);
    const pkg = textOf(n["package"]) ?? "未知应用";
    const app = textOf(n["app"]);
    const name = app === undefined || app === pkg ? pkg : `${app}（${pkg}）`;
    const title = textOf(n["title"]) ?? "无标题";
    const body = typeof n["text"] === "string" ? n["text"] : "";
    const cut = n["title_truncated"] === true || n["text_truncated"] === true ? "…" : "";
    return `[${fmtMs(n["at_ms"])}] ${name}：${title} - ${body}${cut}`;
  });
  const notes = [`显示 ${items.length} 条`, `偏移 ${offset}`];
  if (hasMore) notes.push("还有更多");
  if (truncated) notes.push("内容已裁剪");
  const header = `手机通知历史 ${total} 条（${notes.join("，")}）：`;
  return [header, ...(lines.length > 0 ? lines : ["（没有符合条件的通知）"])].join("\n");
}

function fmtDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (hours > 0) return minutes > 0 ? `${hours} 小时 ${minutes} 分钟` : `${hours} 小时`;
  if (minutes > 0) return seconds > 0 ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
  return `${seconds} 秒`;
}

function renderAppUsage(obj: Record<string, unknown>): string {
  const apps = Array.isArray(obj["apps"]) ? obj["apps"] : [];
  const count = intIn(obj["count"], apps.length, 0, Number.MAX_SAFE_INTEGER);
  const total = intIn(obj["total"], count, 0, Number.MAX_SAFE_INTEGER);
  const totalUsage =
    typeof obj["total_usage_ms"] === "number" && Number.isFinite(obj["total_usage_ms"])
      ? Math.max(0, obj["total_usage_ms"])
      : 0;
  const lines = apps.map((item) => {
    const app = asRecord(item);
    const pkg = textOf(app["package"]) ?? "未知包名";
    const name = textOf(app["app"]);
    const label = name === undefined || name === pkg ? pkg : `${name}（${pkg}）`;
    const usage = typeof app["usage_ms"] === "number" && Number.isFinite(app["usage_ms"]) ? app["usage_ms"] : 0;
    const last = typeof app["last_used_ms"] === "number" && app["last_used_ms"] > 0 ? fmtMs(app["last_used_ms"]) : "未知";
    const cut = app["app_truncated"] === true ? "…" : "";
    return `· ${label}${cut}：前台 ${fmtDuration(usage)}，最近使用 ${last}`;
  });
  const recentItems = Array.isArray(obj["recent"]) ? obj["recent"] : [];
  const recentLines = recentItems.map((item) => {
    const event = asRecord(item);
    const pkg = textOf(event["package"]) ?? "未知包名";
    const name = textOf(event["app"]);
    const label = name === undefined || name === pkg ? pkg : `${name}（${pkg}）`;
    return `· [${fmtMs(event["at_ms"])}] ${label}`;
  });
  const notes = [`显示 ${apps.length} 条`, `共 ${total} 个应用`, `前台合计 ${fmtDuration(totalUsage)}`];
  const pkgFilter = textOf(obj["package"]);
  if (pkgFilter !== undefined) notes.push(`筛选 ${pkgFilter}`);
  if (obj["truncated"] === true) notes.push("应用列表已裁剪");
  const header = `手机应用使用 ${fmtMs(obj["since_ms"])} ~ ${fmtMs(obj["until_ms"])}（${notes.join("，")}）：`;
  const sections = [header, ...(lines.length > 0 ? lines : ["（没有应用使用记录）"])];
  if (recentLines.length > 0) {
    const cut = obj["recent_truncated"] === true ? "（已裁剪）" : "";
    sections.push(`最近前台活动 ${recentLines.length} 条${cut}：`, ...recentLines);
  }
  return sections.join("\n");
}

function renderCalls(obj: Record<string, unknown>): string {
  const parts = [`手机通话状态：${fmtScalar(obj["phase"])}`];
  const direction = textOf(obj["direction"]);
  if (direction !== undefined) parts.push(`方向：${direction}`);
  const number = textOf(obj["number"]);
  if (number !== undefined) parts.push(`号码：${number}`);
  const callId = textOf(obj["call_id"]);
  if (callId !== undefined) parts.push(`通话编号：${callId}`);
  const detail = textOf(obj["detail"]);
  if (detail !== undefined) parts.push(`说明：${detail}`);
  parts.push(`通话功能${obj["enabled"] === true ? "已开启" : "未开启"}`);
  parts.push(`无障碍助手${obj["helper_connected"] === true ? "已连接" : "未连接"}`);
  if (obj["ai_active"] === true) parts.push("AI 正在通话");
  parts.push(obj["auto_answer"] === true ? "自动接听已开" : "自动接听未开");
  if (obj["credentials_configured"] === false) parts.push("AI 通话凭据未配置");
  const sims = Array.isArray(obj["sims"]) ? obj["sims"] : [];
  if (sims.length > 0) {
    const labels = sims.map((item) => {
      const sim = asRecord(item);
      const label = textOf(sim["label"]) ?? textOf(sim["id"]) ?? "未知 SIM";
      return sim["default"] === true ? `${label}（默认）` : label;
    });
    parts.push(`SIM：${labels.join("、")}`);
  } else {
    const simsDetail = textOf(obj["sims_detail"]);
    if (simsDetail !== undefined) parts.push(simsDetail);
  }
  return `${parts.join("；")}。`;
}

/** 手机 MCP 返回的 JSON → 给模型/用户看的中文摘要（直答 query_phone 也复用它）。 */
export function formatPhoneSummary(action: PhoneAction, obj: Record<string, unknown>): string {
  switch (action) {
    case "status":
      return renderStatus(obj);
    case "device_status":
      return renderDeviceStatus(obj);
    case "files":
      return renderFiles(obj);
    case "screen":
      return renderScreen(obj);
    case "apps":
      return renderApps(obj);
    case "notifications":
      return renderNotifications(obj);
    case "notification_history":
      return renderNotificationHistory(obj);
    case "app_usage":
      return renderAppUsage(obj);
    case "calls":
      return renderCalls(obj);
    default:
      return `手机返回：${JSON.stringify(obj).slice(0, 4000)}`;
  }
}

function render(action: PhoneAction, obj: Record<string, unknown>): HandActResult {
  return { data: obj, summary: formatPhoneSummary(action, obj) };
}

/** 造一只手机只读手。token 每次调用现读；变化时重建 MCP client。 */
export function createPhoneHand(deps: HandDeps, opts: PhoneHandOptions = {}): PhoneHand {
  const phoneMcp = createPhoneMcpClient({
    mcpUrl: opts.mcpUrl ?? deps.config.phone.mcp_url,
    tokenFile: opts.tokenFile ?? deps.config.phone.token_file,
    token: opts.token,
    transport: opts.transport,
    timeoutMs: opts.timeoutMs,
    clientName: "dot-core-phone",
  });
  const { mcpUrl, tokenFile } = phoneMcp;

  const spec: HandSpec<PhoneContext> = {
    toolName: PHONE_TOOL_NAME,
    gateTool: PHONE_TOOL_NAME,
    normalize: (req) => normalizePhoneAction(req.action),
    badActionText: PHONE_ACTION_HELP,

    prepare(d, task, action, req): HandPrepareResult<PhoneContext> {
      if (d.config.phone.enabled === false) {
        return { ok: false, code: "disabled", text: "手机只读手已关闭（config.phone.enabled=false）。" };
      }
      const typed = action as PhoneAction;
      const params = filterPhoneParams(typed, asRecord(req.params));
      if (phoneMcp.readToken() === null) {
        return {
          ok: false,
          code: "failed",
          text:
            `手机只读手读不到令牌：请把言出 USB 连接信息里的 token 写到 ${tokenFile}` +
            "（一行明文，保存后重试）；不要把 token 发给我或贴进聊天、日志。",
        };
      }
      return { ok: true, ctx: { action: typed, params, taskId: task.id } };
    },

    gateInput(action, _req, ctx): GateInput {
      return {
        tool: PHONE_TOOL_NAME,
        action,
        args: { action, side_effect: "safe", ...ctx.params },
      };
    },

    adjustVerdict(verdict, action) {
      return adjustPhoneVerdict(verdict, action);
    },

    subjectParams(action, _req, ctx) {
      return { action, ...ctx.params };
    },

    snapshotTarget() {
      return null;
    },

    lockResource() {
      return null;
    },

    async act(action, _req, ctx): Promise<HandActResult> {
      const typed = action as PhoneAction;
      const out = await phoneMcp.call(PHONE_TOOL_MAP[typed], ctx.params);
      if (!out.ok) throw new PhoneHandError(out.code, phoneMcp.redact(out.detail));
      return render(typed, out.data);
    },

    errorCode(err) {
      return err instanceof PhoneHandError ? err.code : "unexpected";
    },

    resultArtifact(action, _req, ctx, extra) {
      return { ok: true, tool: PHONE_TOOL_NAME, action, params: ctx.params, data: extra.data };
    },
  };

  return {
    mcpUrl,
    tokenFile,
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
