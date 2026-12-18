/**
 * src/hands/feishu.ts —— 飞书手：日历四个动作（列日历 / 列日程 / 建日程 / 取消日程）
 * 加消息两个只读动作（列群会话 / 按时间读群消息）。
 *
 * 为什么走 OpenAPI 而不是再拉一个 MCP：这台机器上 allbot 已经有飞书应用凭据
 * （~/.allbot/allbot.json 的 channels.feishu，appId/appSecret），换 tenant_access_token 就能读
 * 自己的日历和机器人能看到的群。实测 2026-11-25：拿到 1 个日历（charlie，owner，primary 可读）。多一个 MCP 进程
 * 就多一条会死的服务，不如在插件里直接调。
 *
 * 四档：
 *   calendars / events / chats / messages 只读 → 1 档直接做；
 *   create 建日程 → unknown 副作用 → 出请示卡（日程会出现在别人日历上、会发提醒，删不干净）；
 *   cancel 取消日程同样要人点同意。
 *
 * 凭据只在内存里换 token 并缓存 100 分钟（飞书给 2 小时），过期自动重取。
 */

import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { GateInput, TierVerdict } from "../gate/types.ts";
import { declaredWorkspaceOfTask } from "../task-declared.ts";
import type { HandDeps, HandOutcome, HandPrepareResult, HandRequest, HandRunOverrides, HandSpec } from "./hand.ts";
import { runHandShell } from "./hand.ts";

export const FEISHU_TOOL_NAME = "feishu";

export const FEISHU_ACTIONS = [
  "calendars",
  "events",
  "chats",
  "messages",
  "create",
  "cancel",
  "send_image",
  "send_file",
  "download_image",
  "download_file",
] as const;
export type FeishuAction = (typeof FEISHU_ACTIONS)[number];

/** 只读动作：不往飞书写任何东西。 */
export const FEISHU_READONLY_ACTIONS: readonly FeishuAction[] = Object.freeze([
  "calendars",
  "events",
  "chats",
  "messages",
]);

export const FEISHU_ACTION_HELP =
  "飞书只认这些动作：calendars（我有哪几个日历）/ events（某个日历某段时间的日程）/ " +
  "chats（列当前应用能看到的群和会话，不用参数）/ " +
  "messages（按时间读某个群的聊天记录，必填 chat_id——先跑 chats 拿到 chat_id，可选 time_min/time_max、page_size、page_token、limit；默认最近 24 小时）/ " +
  "create（建一条日程：要 summary 和 start/end，可选 calendar_id、description）/ " +
  "cancel（取消一条日程：要 event_id，可选 calendar_id）/ " +
  "send_image（把本地图片发到用户的飞书：要 path；支持 png/jpg/jpeg/webp/gif/bmp，≤10MB）/ " +
  "send_file（把本地文件发到用户的飞书：要 path，可选 file_name；≤30MB）/ " +
  "download_image（下载用户入站图片到任务工作区：要 message_id 和 image_key，可选 path/file_name）/ " +
  "download_file（下载用户入站文件到任务工作区：要 message_id 和 file_key，可选 path/file_name）。" +
  "注意：动作名字叫 cancel 不叫 delete —— 闸门对 delete/remove 这类词一律第 6 档直接拒" +
  "（那条规则是防本机 rm/卸载的），飞书自己的接口也叫「取消日程」。取消同样要人点同意；" +
  "send_image/send_file/download_image/download_file 也会先出请示卡。";

export interface FeishuCreds {
  appId: string;
  appSecret: string;
  /** feishu → open.feishu.cn；lark → open.larksuite.com */
  domain: string;
}

export interface FeishuConfigLike {
  channels?: { feishu?: { appId?: unknown; appSecret?: unknown; domain?: unknown } };
}

/** 从 allbot.json 的形状里取飞书凭据；缺一个就返回 null（这只手就不该挂上）。 */
export function readFeishuCreds(allbotConfig: unknown): FeishuCreds | null {
  const cfg = allbotConfig as FeishuConfigLike | null;
  const f = cfg?.channels?.feishu;
  if (f === undefined || f === null) return null;
  const appId = typeof f.appId === "string" ? f.appId.trim() : "";
  const appSecret = typeof f.appSecret === "string" ? f.appSecret.trim() : "";
  if (appId === "" || appSecret === "") return null;
  const domain = typeof f.domain === "string" && f.domain.trim() !== "" ? f.domain.trim() : "feishu";
  return { appId, appSecret, domain };
}

export function readFeishuCredsFromFile(configPath: string): FeishuCreds | null {
  try {
    return readFeishuCreds(JSON.parse(readFileSync(configPath, "utf8")));
  } catch {
    return null;
  }
}

function baseUrl(creds: FeishuCreds): string {
  return creds.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

export function normalizeFeishuAction(action: unknown): FeishuAction | null {
  const a = typeof action === "string" ? action.trim().toLowerCase() : "";
  const alias: Record<string, FeishuAction> = {
    calendars: "calendars",
    calendar: "calendars",
    list_calendars: "calendars",
    日历: "calendars",
    events: "events",
    event: "events",
    list_events: "events",
    agenda: "events",
    chats: "chats",
    chat: "chats",
    list_chats: "chats",
    会话: "chats",
    群: "chats",
    messages: "messages",
    message: "messages",
    list_messages: "messages",
    消息: "messages",
    聊天记录: "messages",
    create: "create",
    create_event: "create",
    add: "create",
    new: "create",
    cancel: "cancel",
    delete: "cancel",
    remove: "cancel",
    cancel_event: "cancel",
    delete_event: "cancel",
    取消: "cancel",
    删除: "cancel",
    send_image: "send_image",
    sendimage: "send_image",
    image: "send_image",
    send_photo: "send_image",
    发图片: "send_image",
    发图: "send_image",
    图片: "send_image",
    send_file: "send_file",
    sendfile: "send_file",
    file: "send_file",
    发文件: "send_file",
    文件: "send_file",
    download_image: "download_image",
    get_image: "download_image",
    下载图片: "download_image",
    download_file: "download_file",
    get_file: "download_file",
    下载文件: "download_file",
  };
  return alias[a] ?? null;
}

export function isFeishuReadOnly(action: string): boolean {
  return (FEISHU_READONLY_ACTIONS as readonly string[]).includes(action);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** 消息正文：text 解析出纯文本；其它类型只给中文占位，绝不把原始 JSON 贴给模型。 */
function messageText(msgType: string, content: unknown): string {
  if (msgType === "text" && typeof content === "string") {
    try {
      const parsed = JSON.parse(content) as { text?: unknown };
      if (typeof parsed.text === "string") return parsed.text;
    } catch {
      // 飞书偶尔回的不是 JSON，退回占位，不贴原始内容
    }
  }
  const table: Record<string, string> = {
    image: "[图片]",
    file: "[文件]",
    audio: "[语音]",
    media: "[视频]",
    video: "[视频]",
    interactive: "[卡片]",
  };
  return table[msgType] ?? `[${msgType || "消息"}]`;
}

/** 毫秒字符串（飞书 create_time）翻成本地可读时间。 */
function msTimeText(value: unknown): string {
  const raw = typeof value === "number" || typeof value === "string" ? textOf(String(value)) : undefined;
  if (raw !== undefined && /^\d+$/.test(raw)) {
    return new Date(Number(raw)).toLocaleString("zh-CN", { hour12: false });
  }
  return "?";
}

/**
 * 时间：认 ISO 带时区（2026-11-26T15:00:00+08:00）、也认「2026-11-26 15:00」。
 * 返回 unix 秒；认不出来返回 null（调用方在动手前就拒，不要瞎猜一个时间）。
 */
export function parseWhen(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.floor(value);
  const raw = textOf(value);
  if (raw === undefined) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(raw) ? raw.replace(" ", "T") : raw;
  const ms = Date.parse(normalized);
  if (!Number.isFinite(ms)) return null;
  return Math.floor(ms / 1000);
}

/** 分页大小：飞书日历 events 默认 50、最大 100；非法回退 null。 */
function parsePageSize(value: unknown, max = 100): number | null {
  const n = typeof value === "number"
    ? value
    : typeof value === "string" && /^\d+$/.test(value.trim())
      ? Number(value.trim())
      : NaN;
  if (!Number.isFinite(n)) return null;
  return Math.max(1, Math.min(max, Math.floor(n)));
}

export interface FeishuParams {
  calendar_id?: string;
  event_id?: string;
  chat_id?: string;
  summary?: string;
  description?: string;
  start?: number;
  end?: number;
  time_min?: number;
  time_max?: number;
  limit?: number;
  page_size?: number;
  page_token?: string;
  /** send_image / send_file：本地文件路径与可选文件名。 */
  path?: string;
  file_name?: string;
  /** download_image / download_file：入站消息与资源 key。 */
  message_id?: string;
  image_key?: string;
  file_key?: string;
}

/** 参数白名单裁剪 + 默认时间窗（列日程默认看未来 7 天）。 */
export function filterFeishuParams(
  action: FeishuAction,
  raw: Record<string, unknown> | undefined,
  nowSec: number,
): FeishuParams {
  const p = raw ?? {};
  if (action === "calendars") return {};
  if (action === "chats") {
    const out: FeishuParams = {};
    const pageSize = parsePageSize(p["page_size"]);
    if (pageSize !== null) out.page_size = pageSize;
    const pageToken = textOf(p["page_token"]);
    if (pageToken !== undefined) out.page_token = pageToken;
    const limit = parsePageSize(p["limit"]);
    if (limit !== null) out.limit = limit;
    return out;
  }
  if (action === "messages") {
    const chatId = textOf(p["chat_id"]) ?? textOf(p["chat"]);
    const out: FeishuParams = {
      time_min: parseWhen(p["time_min"]) ?? nowSec - 24 * 3600,
      time_max: parseWhen(p["time_max"]) ?? nowSec,
    };
    if (chatId !== undefined) out.chat_id = chatId;
    const pageSize = parsePageSize(p["page_size"], 50);
    if (pageSize !== null) out.page_size = pageSize;
    const pageToken = textOf(p["page_token"]);
    if (pageToken !== undefined) out.page_token = pageToken;
    const limit = parsePageSize(p["limit"]);
    if (limit !== null) out.limit = limit;
    return out;
  }
  if (action === "download_image" || action === "download_file") {
    const out: FeishuParams = {};
    const messageId = textOf(p["message_id"]) ?? textOf(p["messageId"]);
    if (messageId !== undefined) out.message_id = messageId;
    const genericKey = textOf(p["key"]);
    if (action === "download_image") {
      const imageKey = textOf(p["image_key"]) ?? genericKey;
      if (imageKey !== undefined) out.image_key = imageKey;
    } else {
      const fileKey = textOf(p["file_key"]) ?? genericKey;
      if (fileKey !== undefined) out.file_key = fileKey;
    }
    const path = textOf(p["path"]);
    if (path !== undefined) out.path = path;
    const fileName = textOf(p["file_name"]) ?? textOf(p["name"]);
    if (fileName !== undefined) out.file_name = fileName;
    return out;
  }
  if (action === "send_image" || action === "send_file") {
    const out: FeishuParams = {};
    const filePath = textOf(p["path"]) ?? textOf(p["file_path"]) ?? textOf(p["image_path"]) ?? textOf(p["file"]);
    if (filePath !== undefined) out.path = filePath;
    const fileName = textOf(p["file_name"]) ?? textOf(p["name"]);
    if (fileName !== undefined) out.file_name = fileName;
    return out;
  }
  const calendarId = textOf(p["calendar_id"]) ?? textOf(p["calendar"]) ?? undefined;
  if (action === "events") {
    const out: FeishuParams = {
      time_min: parseWhen(p["time_min"]) ?? nowSec,
      time_max: parseWhen(p["time_max"]) ?? nowSec + 7 * 24 * 3600,
      limit: 50,
    };
    if (calendarId !== undefined) out.calendar_id = calendarId;
    const pageSize = parsePageSize(p["page_size"]);
    if (pageSize !== null) out.page_size = pageSize;
    const pageToken = textOf(p["page_token"]);
    if (pageToken !== undefined) out.page_token = pageToken;
    return out;
  }
  if (action === "cancel") {
    const out: FeishuParams = {};
    const eventId = textOf(p["event_id"]) ?? textOf(p["id"]);
    if (eventId !== undefined) out.event_id = eventId;
    if (calendarId !== undefined) out.calendar_id = calendarId;
    return out;
  }
  const out: FeishuParams = {};
  const summary = textOf(p["summary"]) ?? textOf(p["title"]);
  if (summary !== undefined) out.summary = summary;
  const description = textOf(p["description"]) ?? textOf(p["note"]);
  if (description !== undefined) out.description = description;
  const start = parseWhen(p["start"]);
  const end = parseWhen(p["end"]);
  if (start !== null) out.start = start;
  if (end !== null) out.end = end;
  if (calendarId !== undefined) out.calendar_id = calendarId;
  return out;
}

/** 建日程要三样：标题、开始、结束（且结束晚于开始）。都在动手前拒。 */
export function validateFeishuRequest(
  action: FeishuAction,
  params: FeishuParams,
): { code: string; text: string } | null {
  if (action === "cancel") {
    return params.event_id === undefined
      ? { code: "missing_event_id", text: "cancel 要 event_id（先 events 查出来，事件 id 长这样 fs_xxx）" }
      : null;
  }
  if (action === "messages") {
    return params.chat_id === undefined
      ? {
          code: "missing_chat_id",
          text: "messages 要 chat_id（群/会话 id）：先跑一次 chats 列出机器人能看到的群，从结果里挑 chat_id 再查消息。",
        }
      : null;
  }
  if (action === "chats") return null;
  if (action === "download_image" || action === "download_file") {
    const key = action === "download_image" ? params.image_key : params.file_key;
    const keyName = action === "download_image" ? "image_key" : "file_key";
    if (params.message_id === undefined) {
      return {
        code: "missing_message_id",
        text: `${action} 要 message_id（用户入站消息的 message_id）${keyName ? ` 和 ${keyName}` : ""}。`,
      };
    }
    if (key === undefined) {
      return {
        code: "missing_key",
        text: `${action} 要 ${keyName}（用户入站${action === "download_image" ? "图片" : "文件"}的 ${keyName}，见消息附件）。`,
      };
    }
    return null;
  }
  if (action === "send_image" || action === "send_file") {
    if (params.path === undefined) {
      return {
        code: "missing_path",
        text: `${action} 要 path（本地文件路径，例如 C:/Users/.../shot.png）；发图片用 send_image，发任意文件用 send_file。`,
      };
    }
    if (action === "send_image" && !/\.(png|jpe?g|webp|gif|bmp)$/i.test(params.path)) {
      return { code: "not_image", text: "send_image 只发图片（png/jpg/jpeg/webp/gif/bmp）；其它文件用 send_file。" };
    }
    return null;
  }
  if (action !== "create") return null;
  if (params.summary === undefined) return { code: "missing_summary", text: "create 要 summary（日程标题）" };
  if (params.start === undefined) {
    return { code: "missing_start", text: "create 要 start（开始时间，例如 2026-11-26T15:00:00+08:00）" };
  }
  if (params.end === undefined) return { code: "missing_end", text: "create 要 end（结束时间，同上格式）" };
  if (params.end <= params.start) return { code: "bad_range", text: "end 必须晚于 start" };
  return null;
}

class FeishuApiError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "FeishuApiError";
    this.code = code;
  }
}

interface FeishuContext {
  action: FeishuAction;
  params: FeishuParams;
  taskId: string;
  /** 任务声明的工作区；没声明时下载落到临时收件箱。 */
  workspace: string | null;
}

/** 下载目标根：任务工作区；没声明就放临时收件箱（不能写任意路径）。 */
function downloadRootOf(ctx: FeishuContext): string {
  return ctx.workspace ?? join(tmpdir(), "dot-feishu-inbox", ctx.taskId);
}

function safeFileName(value: string, fallback: string): string {
  const cleaned = value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim();
  return cleaned === "" ? fallback : cleaned.slice(0, 120);
}

/** 下载落盘路径：必须在任务工作区/临时收件箱内，`..`、绝对路径越界一律拒。 */
export function resolveFeishuDownloadPath(
  workspace: string | null,
  taskId: string,
  params: FeishuParams,
  action: "download_image" | "download_file",
): { ok: true; abs: string } | { ok: false; text: string } {
  const root = resolve(workspace ?? join(tmpdir(), "dot-feishu-inbox", taskId));
  const isImage = action === "download_image";
  const key = String((isImage ? params.image_key : params.file_key) ?? "attachment");
  const defaultName = safeFileName(params.file_name ?? "", `${key.replace(/[^A-Za-z0-9._-]/g, "_")}${isImage ? ".png" : ".bin"}`);
  const rel = params.path ?? defaultName;
  const abs = isAbsolute(rel) ? resolve(rel) : resolve(root, rel);
  const inside = relative(root, abs);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
    return { ok: false, text: `下载路径要在任务工作区里：${params.path ?? rel}。` };
  }
  return { ok: true, abs };
}

export interface FeishuHandOptions {
  creds?: FeishuCreds;
  /** 测试用：替掉 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试用：固定「现在」。 */
  now?: () => number;
  timeoutMs?: number;
}

export interface FeishuHand {
  run(req: HandRequest, overrides?: HandRunOverrides): Promise<HandOutcome>;
  readonly creds: FeishuCreds | null;
}

export function createFeishuHand(deps: HandDeps, opts: FeishuHandOptions = {}): FeishuHand {
  const creds = opts.creds ?? null;
  const doFetch = opts.fetchImpl ?? fetch;
  const nowSec = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const timeoutMs = opts.timeoutMs ?? 20_000;
  /** token 缓存：飞书给 2 小时，这里按 100 分钟换一次。 */
  let token: { value: string; at: number } | null = null;

  async function ensureToken(): Promise<string> {
    if (creds === null) throw new FeishuApiError("no_creds", "allbot.json 里没有飞书 appId/appSecret");
    if (token === null || Date.now() - token.at > 100 * 60 * 1000) {
      const res = await doFetch(`${baseUrl(creds)}/open-apis/auth/v3/tenant_access_token/internal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string };
      if (typeof j.tenant_access_token !== "string" || j.tenant_access_token === "") {
        throw new FeishuApiError("auth_failed", `换飞书 token 失败：${j.code ?? "?"} ${j.msg ?? ""}`.trim());
      }
      token = { value: j.tenant_access_token, at: Date.now() };
    }
    return token.value;
  }

  async function parseReply<T>(path: string, res: Response): Promise<T> {
    const j = (await res.json()) as { code?: number; msg?: string; data?: unknown };
    if (j.code !== 0) {
      // 99991672 = 应用没开通这个接口要的权限。这不是「重试一下就好」的错误，
      // 必须把该开哪个权限、去哪儿开说清楚，否则工人会一直重试、人也不知道卡在哪
      // （2026-11-25 实测：读日历通、建日程被拒，就是这个）。
      if (j.code === 99991672 || /scope/i.test(j.msg ?? "")) {
        // 把飞书原话里方括号包着的 scope 名抠出来（例如 [calendar:calendar]），
        // 让人照着这个名去开通，不用猜「读写权限」到底是哪一个。
        const scopes = [...(j.msg ?? "").matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]).filter((s) => s.includes(":"));
        const scopeText = scopes.length > 0 ? `要开通的具体权限：${scopes.join("、")}。` : "";
        throw new FeishuApiError(
          "scope_missing",
          `飞书应用没开通这个操作要的权限：${j.msg ?? ""}。${scopeText}` +
            "怎么开（都要你本人做，代码绕不过去）：" +
            "① 打开飞书开放平台 open.feishu.cn → 开发者后台 → 找到这个应用（appId 见 ~/.allbot/allbot.json 的 channels.feishu）；" +
            "② 权限管理 → 搜上面列出的权限名（例如 im:chat:readonly）→ 申请开通对应权限；" +
            "③ 版本管理与发布 → 新建一个版本并发布，等管理员审核通过、应用更新生效；" +
            "④ 回 alldot 重新派这条任务。没发布版本前，相关接口一律会被拒。",
        );
      }
      throw new FeishuApiError("api_error", `飞书接口 ${path} 回 ${j.code ?? "?"}：${j.msg ?? ""}`.trim());
    }
    return j.data as T;
  }

  async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const tok = await ensureToken();
    const res = await doFetch(`${baseUrl(creds as FeishuCreds)}/open-apis${path}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${tok}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return parseReply<T>(path, res);
  }

  /** multipart 上传（发图片/发文件用）：不能走 api()，那里固定按 JSON 发。 */
  async function upload<T>(path: string, form: FormData): Promise<T> {
    const tok = await ensureToken();
    const res = await doFetch(`${baseUrl(creds as FeishuCreds)}/open-apis${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tok}` },
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return parseReply<T>(path, res);
  }

  /** 发给谁：只发用户自己的飞书会话（notify.feishu_app_chat_id），不接受参数指定别人。 */
  function configuredChatId(): string {
    const id = deps.config?.notify?.feishu_app_chat_id;
    return typeof id === "string" ? id.trim() : "";
  }

  async function primaryCalendarId(): Promise<string> {
    const data = await api<{ calendar_id?: string }>("/calendar/v4/calendars/primary");
    const id = typeof data?.calendar_id === "string" ? data.calendar_id : "";
    if (id === "") throw new FeishuApiError("no_primary", "飞书没返回主日历");
    return id;
  }

  async function runAction(ctx: FeishuContext): Promise<{ summary: string; data: Record<string, unknown> }> {
    if (ctx.action === "calendars") {
      const data = await api<{ calendar_list?: Array<{ calendar_id: string; summary: string; role: string; type: string }> }>(
        "/calendar/v4/calendars",
      );
      const list = data?.calendar_list ?? [];
      const lines = list.map((c) => `· ${c.summary}（${c.type === "primary" ? "主日历" : c.type}，${c.role}）${c.calendar_id}`);
      return {
        summary: list.length === 0 ? "飞书上一个日历都没有" : `有 ${list.length} 个日历：\n${lines.join("\n")}`,
        data: { calendars: list },
      };
    }

    if (ctx.action === "chats") {
      const qs = new URLSearchParams({ page_size: String(ctx.params.page_size ?? 100) });
      if (ctx.params.page_token !== undefined) qs.set("page_token", ctx.params.page_token);
      const data = await api<{ items?: Array<Record<string, unknown>>; has_more?: boolean; page_token?: string }>(
        `/im/v1/chats?${qs.toString()}`,
      );
      const items = data?.items ?? [];
      const chats = items.map((c) => ({
        chat_id: typeof c["chat_id"] === "string" ? c["chat_id"] : "",
        name: typeof c["name"] === "string" ? c["name"] : "",
        chat_mode: typeof c["chat_mode"] === "string" ? c["chat_mode"] : "",
        chat_type: typeof c["chat_type"] === "string" ? c["chat_type"] : "",
        description: typeof c["description"] === "string" ? c["description"] : "",
        owner_id: typeof c["owner_id"] === "string" ? c["owner_id"] : "",
      }));
      const hasMore = data?.has_more === true;
      const nextPageToken = typeof data?.page_token === "string" && data.page_token !== "" ? data.page_token : null;
      const lines = chats.slice(0, 20).map((c) => `· ${c.name || "(无名)"}（${c.chat_id}）`);
      return {
        summary:
          chats.length === 0
            ? "飞书上没有机器人能看到的群/会话。"
            : `机器人能看到 ${chats.length} 个群/会话：\n${lines.join("\n")}`,
        data: { chats, count: chats.length, has_more: hasMore, page_token: nextPageToken },
      };
    }

    if (ctx.action === "messages") {
      const start = ctx.params.time_min ?? nowSec() - 24 * 3600;
      const end = ctx.params.time_max ?? nowSec();
      const qs = new URLSearchParams({
        container_id_type: "chat",
        container_id: String(ctx.params.chat_id),
        start_time: String(start),
        end_time: String(end),
        page_size: String(ctx.params.page_size ?? 50),
        sort_type: "ByCreateTimeDesc",
      });
      if (ctx.params.page_token !== undefined) qs.set("page_token", ctx.params.page_token);
      const data = await api<{ items?: Array<Record<string, unknown>>; has_more?: boolean; page_token?: string }>(
        `/im/v1/messages?${qs.toString()}`,
      );
      const items = data?.items ?? [];
      const messages = items.map((m) => {
        const msgType = typeof m["msg_type"] === "string" ? m["msg_type"] : "";
        return {
          message_id: typeof m["message_id"] === "string" ? m["message_id"] : "",
          msg_type: msgType,
          create_time: typeof m["create_time"] === "string" ? m["create_time"] : "",
          chat_id: typeof m["chat_id"] === "string" ? m["chat_id"] : "",
          sender: m["sender"] ?? {},
          body: { content: messageText(msgType, asRecord(m["body"])["content"]) },
          mentions: Array.isArray(m["mentions"]) ? m["mentions"] : [],
        };
      });
      const hasMore = data?.has_more === true;
      const nextPageToken = typeof data?.page_token === "string" && data.page_token !== "" ? data.page_token : null;
      const fmt = (sec: number): string => new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false });
      const lines = messages.slice(0, 20).map((m) => {
        const sender = asRecord(m.sender);
        const who = typeof sender.name === "string" ? sender.name : JSON.stringify(sender);
        const text = String(m.body.content).slice(0, 120);
        return `· ${who} ${msTimeText(m.create_time)}：${text}`;
      });
      const summary =
        messages.length === 0
          ? `这个时间窗（${fmt(start)} → ${fmt(end)}）群里没有消息。`
          : `群里 ${messages.length} 条消息（${fmt(start)} → ${fmt(end)}）：\n${lines.join("\n")}`;
      return {
        summary,
        data: {
          chat_id: ctx.params.chat_id,
          messages,
          count: messages.length,
          has_more: hasMore,
          page_token: nextPageToken,
          window: { start, end },
        },
      };
    }

    if (ctx.action === "download_image" || ctx.action === "download_file") {
      const isImage = ctx.action === "download_image";
      const messageId = String(ctx.params.message_id ?? "");
      const key = String((isImage ? ctx.params.image_key : ctx.params.file_key) ?? "");
      const target = resolveFeishuDownloadPath(ctx.workspace, ctx.taskId, ctx.params, ctx.action);
      if (!target.ok) throw new FeishuApiError("path_outside_workspace", target.text);
      const tok = await ensureToken();
      const apiPath = `/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(key)}?type=${isImage ? "image" : "file"}`;
      let res: Response;
      try {
        res = await doFetch(`${baseUrl(creds as FeishuCreds)}/open-apis${apiPath}`, {
          method: "GET",
          headers: { authorization: `Bearer ${tok}` },
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        throw new FeishuApiError("network", `下载飞书${isImage ? "图片" : "文件"}失败：${(err as Error).message}`);
      }
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const j = (await res.json()) as { code?: number; msg?: string };
          if (typeof j?.code === "number") detail = `${j.code}：${j.msg ?? ""}`;
        } catch {
          // 错误体不是 JSON 就保留 HTTP 状态
        }
        throw new FeishuApiError("download_failed", `下载飞书${isImage ? "图片" : "文件"}失败：${detail}`);
      }
      const contentType = res.headers?.get?.("content-type") ?? "";
      if (contentType.includes("application/json")) {
        let detail = "飞书没返回附件内容";
        try {
          const j = (await res.json()) as { code?: number; msg?: string };
          if (typeof j?.code === "number" && j.code !== 0) detail = `${j.code}：${j.msg ?? ""}`;
        } catch {
          // 忽略解析失败，按空内容处理
        }
        throw new FeishuApiError("download_failed", `下载飞书${isImage ? "图片" : "文件"}失败：${detail}`);
      }
      let buf: Buffer;
      try {
        buf = Buffer.from(await res.arrayBuffer());
      } catch (err) {
        throw new FeishuApiError("download_failed", `读取飞书${isImage ? "图片" : "文件"}内容失败：${(err as Error).message}`);
      }
      if (buf.length === 0) throw new FeishuApiError("download_empty", "飞书返回的附件是空的");
      if (buf.length > 100 * 1024 * 1024) throw new FeishuApiError("file_too_large", "飞书附件超过 100 MB，不下载");
      try {
        mkdirSync(dirname(target.abs), { recursive: true });
        writeFileSync(target.abs, buf);
      } catch (err) {
        throw new FeishuApiError("write_failed", `附件存不进工作区：${(err as Error).message}`);
      }
      const fileName = basename(target.abs);
      const kb = Math.max(1, Math.round(buf.length / 1024));
      const keyField = isImage ? "image_key" : "file_key";
      return {
        summary: `已把飞书${isImage ? "图片" : "文件"}下载到：${target.abs}（${kb} KB）`,
        data: {
          message_id: messageId,
          [keyField]: key,
          path: target.abs,
          file_name: fileName,
          size: buf.length,
          msg_type: isImage ? "image" : "file",
        },
      };
    }

    if (ctx.action === "send_image" || ctx.action === "send_file") {
      const targetChat = configuredChatId();
      if (targetChat === "") {
        throw new FeishuApiError(
          "missing_chat_id",
          "没配置接收飞书的会话（config.json 的 notify.feishu_app_chat_id 为空），发不了给你。",
        );
      }
      const rawPath = String(ctx.params.path ?? "");
      const abs = isAbsolute(rawPath) ? rawPath : resolve(process.cwd(), rawPath);
      let st;
      try {
        st = statSync(abs);
      } catch {
        throw new FeishuApiError("file_not_found", `找不到要发的文件：${abs}`);
      }
      if (!st.isFile()) throw new FeishuApiError("not_a_file", `不是普通文件：${abs}`);
      const isImage = ctx.action === "send_image";
      const limitMb = isImage ? 10 : 30;
      if (st.size <= 0) throw new FeishuApiError("empty_file", `文件是空的，没法发：${abs}`);
      if (st.size > limitMb * 1024 * 1024) {
        throw new FeishuApiError(
          "file_too_large",
          `文件太大（约 ${(st.size / 1024 / 1024).toFixed(1)} MB），飞书${isImage ? "图片" : "文件"}上限 ${limitMb} MB。`,
        );
      }
      let buf: Buffer;
      try {
        buf = readFileSync(abs);
      } catch (err) {
        throw new FeishuApiError("file_read_failed", `读不了文件：${(err as Error).message}`);
      }
      const fileName = ctx.params.file_name ?? basename(abs);
      let keyField: "image_key" | "file_key";
      let keyValue = "";
      let msgType: "image" | "file";
      if (isImage) {
        const form = new FormData();
        form.append("image_type", "message");
        form.append("image", new Blob([new Uint8Array(buf)]), fileName);
        const uploaded = await upload<{ image_key?: string }>("/im/v1/images", form);
        keyValue = typeof uploaded?.image_key === "string" ? uploaded.image_key : "";
        keyField = "image_key";
        msgType = "image";
      } else {
        const form = new FormData();
        form.append("file_type", "stream");
        form.append("file_name", fileName);
        form.append("file", new Blob([new Uint8Array(buf)]), fileName);
        const uploaded = await upload<{ file_key?: string }>("/im/v1/files", form);
        keyValue = typeof uploaded?.file_key === "string" ? uploaded.file_key : "";
        keyField = "file_key";
        msgType = "file";
      }
      if (keyValue === "") {
        throw new FeishuApiError("upload_empty_key", `飞书上传${isImage ? "图片" : "文件"}没返回 key`);
      }
      const sent = await api<{ message_id?: string }>("/im/v1/messages?receive_id_type=chat_id", {
        method: "POST",
        body: {
          receive_id: targetChat,
          msg_type: msgType,
          content: JSON.stringify({ [keyField]: keyValue }),
        },
      });
      const kb = Math.max(1, Math.round(st.size / 1024));
      return {
        summary: isImage
          ? `已把图片用飞书发给用户：${fileName}（${kb} KB）`
          : `已把文件用飞书发给用户：${fileName}（${kb} KB）`,
        data: {
          chat_id: targetChat,
          message_id: typeof sent?.message_id === "string" ? sent.message_id : "",
          path: abs,
          file_name: fileName,
          size: st.size,
          msg_type: msgType,
          [keyField]: keyValue,
        },
      };
    }

    const calendarId = ctx.params.calendar_id ?? (await primaryCalendarId());

    if (ctx.action === "events") {
      const qs = new URLSearchParams({
        start_time: String(ctx.params.time_min ?? nowSec()),
        end_time: String(ctx.params.time_max ?? nowSec() + 7 * 24 * 3600),
        page_size: String(ctx.params.page_size ?? 50),
      });
      if (ctx.params.page_token !== undefined) qs.set("page_token", ctx.params.page_token);
      const data = await api<{
        items?: Array<Record<string, unknown>>;
        has_more?: boolean;
        page_token?: string;
      }>(
        `/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events?${qs.toString()}`,
      );
      const items = data?.items ?? [];
      const hasMore = data?.has_more === true;
      const nextPageToken = typeof data?.page_token === "string" && data.page_token !== "" ? data.page_token : null;
      const fmt = (v: unknown): string => {
        if (typeof v !== "object" || v === null) return "?";
        const t = (v as { timestamp?: unknown; date?: unknown }).timestamp ?? (v as { date?: unknown }).date;
        if (typeof t === "string" && /^\d+$/.test(t)) {
          return new Date(Number(t) * 1000).toLocaleString("zh-CN", { hour12: false });
        }
        return typeof t === "string" ? t : "?";
      };
      const lines = items
        .slice(0, 20)
        .map(
          (e) =>
            `· ${String(e["summary"] ?? "(无标题)")}：${fmt(e["start_time"])} → ${fmt(e["end_time"])}` +
            `（event_id ${String(e["event_id"] ?? "?")}）`,
        );
      const show = (sec: number | undefined): string =>
        sec === undefined ? "?" : new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false });
      const window = `${show(ctx.params.time_min)} → ${show(ctx.params.time_max)}`;
      return {
        summary:
          items.length === 0
            ? `这段时间（${window}）日历上是空的。换一个时间再查同一件事没有意义，直接照这个结果回答。`
            : `这段时间（${window}）有 ${items.length} 个日程：\n${lines.join("\n")}`,
        data: {
          calendar_id: calendarId,
          count: items.length,
          items,
          has_more: hasMore,
          page_token: nextPageToken,
        },
      };
    }

    if (ctx.action === "cancel") {
      // 建错了要能撤。删的也是别人日历上看得见的东西，所以同样走请示卡（第 4 档）。
      await api<Record<string, unknown>>(
        `/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(String(ctx.params.event_id))}`,
        { method: "DELETE" },
      );
      return {
        summary: `已取消日程 ${String(ctx.params.event_id)}（日历 ${calendarId}）`,
        data: { calendar_id: calendarId, event_id: ctx.params.event_id, deleted: true },
      };
    }

    // 重试、断点续跑、或人先在别处建过，都会走到这里；同标题同开始时间已经在日历上就不再建第二条。
    if (ctx.params.start !== undefined && ctx.params.end !== undefined) {
      try {
        const qs = new URLSearchParams({
          start_time: String(ctx.params.start - 60),
          end_time: String(ctx.params.end + 60),
          page_size: "50",
        });
        const nearby = await api<{ items?: Array<Record<string, unknown>> }>(
          `/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events?${qs.toString()}`,
        );
        const startSec = String(ctx.params.start);
        const dup = (nearby?.items ?? []).find((e) => {
          if (String(e["summary"] ?? "").trim() !== String(ctx.params.summary ?? "").trim()) return false;
          const st = e["start_time"];
          const ts = typeof st === "object" && st !== null ? (st as { timestamp?: unknown }).timestamp : undefined;
          return String(ts ?? "") === startSec;
        });
        if (dup !== undefined) {
          return {
            summary: `日程已存在，没有重复建：${String(dup["summary"] ?? "")}（event_id ${String(dup["event_id"] ?? "?")}）。这件事算做完了，直接收工。`,
            data: { calendar_id: calendarId, event: dup, created: false, duplicated: true },
          };
        }
      } catch {
        // 查不到就照旧建，不让去重查询挡住正事
      }
    }

    const created = await api<{ event?: Record<string, unknown> }>(
      `/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events`,
      {
        method: "POST",
        body: {
          summary: ctx.params.summary,
          ...(ctx.params.description === undefined ? {} : { description: ctx.params.description }),
          start_time: { timestamp: String(ctx.params.start), timezone: "Asia/Shanghai" },
          end_time: { timestamp: String(ctx.params.end), timezone: "Asia/Shanghai" },
        },
      },
    );
    const ev = created?.event ?? {};
    const fmt = (v: unknown): string => {
      const t = typeof v === "object" && v !== null ? (v as { timestamp?: unknown }).timestamp : undefined;
      return typeof t === "string" && /^\d+$/.test(t)
        ? new Date(Number(t) * 1000).toLocaleString("zh-CN", { hour12: false })
        : "?";
    };
    return {
      summary: `已建日程：${String(ev["summary"] ?? ctx.params.summary)}（${fmt(ev["start_time"])} → ${fmt(ev["end_time"])}）`,
      data: { calendar_id: calendarId, event: ev },
    };
  }

  const spec: HandSpec<FeishuContext> = {
    toolName: FEISHU_TOOL_NAME,
    gateTool: FEISHU_TOOL_NAME,
    normalize: (req) => normalizeFeishuAction(req.action),
    badActionText: FEISHU_ACTION_HELP,

    prepare(_deps, task, action, req): HandPrepareResult<FeishuContext> {
      const typed = action as FeishuAction;
      const params = filterFeishuParams(typed, asRecord(req.params), nowSec());
      const bad = validateFeishuRequest(typed, params);
      if (bad !== null) return { ok: false, code: "bad_action", text: bad.text };
      if ((typed === "send_image" || typed === "send_file") && configuredChatId() === "") {
        return {
          ok: false,
          code: "bad_action",
          text: "没配置接收飞书的会话（config.json 的 notify.feishu_app_chat_id 为空），发不了给你；先把和机器人单聊的 chat_id 填进 notify.feishu_app_chat_id。",
        };
      }
      const workspace = declaredWorkspaceOfTask(task);
      if (typed === "download_image" || typed === "download_file") {
        const target = resolveFeishuDownloadPath(workspace, task.id, params, typed);
        if (!target.ok) return { ok: false, code: "bad_action", text: target.text };
      }
      return { ok: true, ctx: { action: typed, params, taskId: task.id, workspace } };
    },

    gateInput(action, _req, ctx): GateInput {
      const typed = action as FeishuAction;
      const sideEffect = isFeishuReadOnly(typed) ? "safe" : "unknown";
      return {
        tool: FEISHU_TOOL_NAME,
        action: typed,
        args: { action: typed, side_effect: sideEffect, ...ctx.params },
      };
    },

    adjustVerdict(verdict: TierVerdict, action): TierVerdict {
      if (isFeishuReadOnly(action) && verdict.tier > 1) {
        return {
          tier: 1,
          rule: "feishu_readonly",
          reason: `飞书只读动作（${action}）`,
          handling: "allow",
          sideEffect: "safe",
          judgeNeeded: false,
        };
      }
      return verdict;
    },

    // 通用飞书手保留既有自动同意语义；agenda 通过请求级 forceManualApproval 强制人工审批。
    // send_image / send_file 固定发到用户自己的飞书（configuredChatId），没有可选的收件人：
    // 这是把结果交给用户本人，不送模型审批（真实模型对「发截图给你」会判成要用户批准）。
    // 前提：notify.feishu_app_chat_id 填的是和机器人单聊的会话 id；配成群 id 时这两个动作会失去
    // 模型审批这一道（2026-12-16 方案 P2-9，写入口径见 config-schema 的描述）。
    deliversToUserOnly(action): boolean {
      return action === "send_image" || action === "send_file";
    },

    subjectParams(_action, _req, ctx) {
      // 主题键必须稳定到「同一件事」，否则批过的那张用不上：
      // 恢复后模型会重新解析「明天上午 11 点」，时间戳差几秒就成了另一张单
      // （2026-11-25 真机：批了建日程，重排后同一个动作又去开新单）。
      // create 看标题 + 开始/结束时间（都取到分钟）+ 日历 ID：
      // 只带 start 会让「换结束时间 / 换日历」复用已批的那张单（写错对象）。
      // cancel 只看 event_id。
      if (ctx.action === "create") {
        const minute = (v: number | undefined): number | null =>
          v === undefined ? null : Math.floor(v / 60) * 60;
        return {
          summary: ctx.params.summary ?? null,
          start: minute(ctx.params.start),
          end: minute(ctx.params.end),
          calendar_id: ctx.params.calendar_id ?? null,
        };
      }
      if (ctx.action === "cancel") return { event_id: ctx.params.event_id ?? null };
      return ctx.params;
    },

    snapshotTarget() {
      return null;
    },

    async act(_action, _req, ctx) {
      try {
        return await runAction(ctx);
      } catch (err) {
        if (err instanceof FeishuApiError) throw err;
        throw new FeishuApiError("network", `飞书接口调不动：${(err as Error).message}`);
      }
    },

    approvalCard(action, req, ctx, task, _verdict) {
      const supplied = req.approval_detail;
      const extra = Array.isArray(supplied?.fields) && supplied.fields.length > 0
        ? supplied.fields
            .filter((f) => f !== null && typeof f === "object" && typeof f.label === "string" && typeof f.value === "string")
            .map((f) => `· ${f.label}：${f.value}`)
            .join("\n")
        : "";
      // 2026-12-09 真机：请示卡原来拿 verdict.reason 当问句，推给用户的是一句
      // 「写动作的第 2 档放行要能确认工作区：请传 inWorkspace=true…」——那是给模型的
      // 内部指令，人看不懂。这里改成按动作自己拼人类可读的标题和问句。
      const p = ctx.params;
      const when = (sec: number | undefined): string =>
        sec === undefined
          ? "?"
          : new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai" });
      const baseNameOf = (value: string | undefined): string => {
        const raw = String(value ?? "").trim();
        if (raw === "") return "?";
        const parts = raw.split(/[\\/]/);
        return parts[parts.length - 1] || raw;
      };
      const autoTitle =
        action === "create"
          ? `建日程需要批准：${p.summary ?? "(无标题)"}`
          : action === "cancel"
            ? `取消日程需要批准：${p.event_id ?? "?"}`
            : action === "send_image"
              ? `发图片给你需要批准：${baseNameOf(p.path)}`
              : action === "send_file"
                ? `发文件给你需要批准：${baseNameOf(p.path)}`
                : action === "download_image"
                  ? `下载入站图片需要批准：${p.image_key ?? "?"}`
                  : action === "download_file"
                    ? `下载入站文件需要批准：${p.file_key ?? "?"}`
                    : `飞书日历需要批准：${action}`;
      const autoQuestion =
        action === "create"
          ? `允许把「${p.summary ?? "(无标题)"}」加到你的日历吗？（${when(p.start)} → ${when(p.end)}）`
          : action === "cancel"
            ? `允许取消日程 ${p.event_id ?? "?"} 吗？`
            : action === "send_image" || action === "send_file"
              ? `允许把 ${baseNameOf(p.path)} 发到你的飞书吗？`
              : action === "download_image" || action === "download_file"
                ? `允许把飞书里的${action === "download_image" ? "图片" : "文件"}下载到任务工作区吗？`
                : `允许这一步吗：feishu/${action}`;
      const autoDetail =
        action === "create"
          ? `${task.intent}\n动作：feishu/create\n标题：${p.summary ?? "(无标题)"}\n` +
            `开始：${when(p.start)}\n结束：${when(p.end)}\n说明：${p.description ?? "(无)"}`
          : action === "cancel"
            ? `${task.intent}\n动作：feishu/cancel\n日程：${p.event_id ?? "?"}`
            : action === "send_image" || action === "send_file"
              ? `${task.intent}\n动作：feishu/${action}\n文件：${p.path ?? "?"}\n目标：你的飞书会话`
              : action === "download_image" || action === "download_file"
                ? `${task.intent}\n动作：feishu/${action}\n消息：${p.message_id ?? "?"}\n` +
                  `${action === "download_image" ? "image_key" : "file_key"}：${action === "download_image" ? p.image_key ?? "?" : p.file_key ?? "?"}`
                : `${task.intent}\n动作：feishu/${action}`;
      return {
        args: { action, params: ctx.params },
        title: supplied?.title ?? autoTitle,
        detail: {
          question: supplied?.question ?? autoQuestion,
          options: supplied?.options ?? ["同意", "拒绝"],
          detail:
            (supplied?.detail ?? autoDetail) +
            (extra === "" ? "" : `\n${extra}`) +
            `\n参数：${JSON.stringify(ctx.params).slice(0, 800)}`,
        },
      };
    },

    stepArgs(action, _req, ctx, extra) {
      return { tool: FEISHU_TOOL_NAME, action, params: ctx.params, task_id: extra.taskId, approval_id: extra.approvalId };
    },

    errorCode(err) {
      return err instanceof FeishuApiError ? err.code : "unexpected";
    },

    resultArtifact(action, _req, ctx, extra) {
      return { ok: true, tool: FEISHU_TOOL_NAME, action, params: ctx.params, data: extra.data };
    },

    lockResource() {
      // 飞书是远端服务，不需要单例锁；按日程主体串行由闸门的 subject_key 保证。
      return null;
    },
  };

  return {
    creds,
    run: (req: HandRequest, overrides?: HandRunOverrides) => runHandShell(deps, req, spec, overrides),
  };
}
