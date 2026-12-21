/**
 * src/bridge/feishu-transport.ts —— 飞书发送的唯一原语（预重构工单 01）。
 *
 * 收敛四件事，别再散落各处：
 * - 凭据只从 ~/.allbot/allbot.json 的 channels.feishu 读一次（readCredentials）；
 * - tenant_access_token 一处换、一处缓存，发文本与 patch 卡片共用；
 * - 发文本 / patch 卡片走飞书 OpenAPI 直连 HTTP（Node 的 fetch 不读 HTTP_PROXY，
 *   本模块不设 dispatcher，避免死代理 127.0.0.1:1081 导致 ECONNREFUSED）；
 * - 群机器人 webhook 也走这里，载荷与成功判据只有一份。
 *
 * 不打印、不返回任何凭据：错误信息只带路径与飞书给的 code/msg。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface FeishuCredentials {
  appId: string;
  appSecret: string;
  /** "feishu" → open.feishu.cn；"lark" → open.larksuite.com */
  domain: string;
}

export interface FeishuSendOptions {
  /** 调用方已有凭据时直接传（飞书手 / 应用机器人 sender）；不传才读 allbot.json。 */
  creds?: FeishuCredentials;
  /** 测试用：替掉 fetch。生产一律用全局 fetch（不读代理环境变量）。 */
  fetchImpl?: typeof fetch;
  /** 测试用：换 OpenAPI 根地址。 */
  base?: string;
  /** 出口分段批次号；飞书原语不用，只为 opts 透传兼容。 */
  batchId?: string;
}

export interface FeishuTokenOptions extends FeishuSendOptions {
  timeoutMs?: number;
}

const FEISHU_BASE = "https://open.feishu.cn";
const LARK_BASE = "https://open.larksuite.com";
const TOKEN_TTL_MS = 100 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 20_000;

export function feishuBaseUrl(domain: string): string {
  return domain === "lark" ? LARK_BASE : FEISHU_BASE;
}

/** 从 allbot.json 的形状里解析飞书凭据；缺一个就返回 null。 */
export function parseFeishuCredentials(config: unknown): FeishuCredentials | null {
  const cfg = config as { channels?: { feishu?: { appId?: unknown; appSecret?: unknown; domain?: unknown } } } | null;
  const f = cfg?.channels?.feishu;
  if (f === undefined || f === null) return null;
  const appId = typeof f.appId === "string" ? f.appId.trim() : "";
  const appSecret = typeof f.appSecret === "string" ? f.appSecret.trim() : "";
  if (appId === "" || appSecret === "") return null;
  const domain = typeof f.domain === "string" && f.domain.trim() !== "" ? f.domain.trim() : "feishu";
  return { appId, appSecret, domain };
}

export function loadFeishuCredentials(configPath: string): FeishuCredentials | null {
  try {
    return parseFeishuCredentials(JSON.parse(readFileSync(configPath, "utf8")));
  } catch {
    return null;
  }
}

/** 默认凭据路径只读一次；解析错误也只在这里出，错误里不出现凭据本身。 */
function readDefaultConfig(): { path: string; parsed: unknown } {
  const path = join(homedir(), ".allbot", "allbot.json");
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`读不到飞书凭据文件 ${path}：${(err as Error).message}`);
  }
  try {
    return { path, parsed: JSON.parse(raw) };
  } catch (err) {
    throw new Error(`飞书凭据文件 ${path} 不是合法 JSON：${(err as Error).message}`);
  }
}

/** 供自行处理缺凭据的调用方（如长连接 WSClient）读取默认路径；缺项返回 null。 */
export function getFeishuCredentials(): FeishuCredentials | null {
  try {
    return parseFeishuCredentials(readDefaultConfig().parsed);
  } catch {
    return null;
  }
}

/** 唯一的凭据读取入口：读不到就抛清晰错误，错误里不出现凭据本身。 */
function readCredentials(): FeishuCredentials {
  const { path, parsed } = readDefaultConfig();
  const creds = parseFeishuCredentials(parsed);
  if (creds === null) throw new Error(`飞书凭据文件 ${path} 里没有 channels.feishu.appId/appSecret`);
  return creds;
}

/* token 缓存：按 base + appId + fetch 实现分桶。注入的假 fetch 各自一桶，
 * 这样测试里每只手仍会各自换一次 token（既有断言钉住这个行为）。 */
interface TokenEntry {
  value: string;
  expiresAt: number;
}
const tokenCache = new Map<string, TokenEntry>();
const fetchIds = new WeakMap<object, number>();
let nextFetchId = 1;

function fetchKey(impl: typeof fetch): string {
  const obj = impl as unknown as object;
  if (obj === null || (typeof obj !== "object" && typeof obj !== "function")) return "global";
  let id = fetchIds.get(obj);
  if (id === undefined) {
    id = nextFetchId++;
    fetchIds.set(obj, id);
  }
  return String(id);
}

/** 换/取 tenant_access_token。飞书给 2 小时，这里按 100 分钟（或 expires_in-60s）提前换。 */
export async function getTenantToken(opts: FeishuTokenOptions = {}): Promise<string> {
  const creds = opts.creds ?? readCredentials();
  const base = opts.base ?? feishuBaseUrl(creds.domain);
  const doFetch = opts.fetchImpl ?? fetch;
  const key = `${base}|${creds.appId}|${fetchKey(doFetch)}`;
  const now = Date.now();
  const hit = tokenCache.get(key);
  if (hit !== undefined && hit.expiresAt > now) return hit.value;

  let res: Response;
  try {
    res = await doFetch(`${base}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`换飞书 token 失败（网络）：${(err as Error).message}`);
  }
  let j: { code?: number; msg?: string; tenant_access_token?: string; expires_in?: number };
  try {
    j = (await res.json()) as typeof j;
  } catch (err) {
    throw new Error(`换飞书 token 失败（响应不是 JSON）：${(err as Error).message}`);
  }
  const value = j.tenant_access_token;
  if (typeof value !== "string" || value === "") {
    throw new Error(`换飞书 token 失败：${j.code ?? "?"} ${j.msg ?? ""}`.trim());
  }
  const ttl =
    typeof j.expires_in === "number" && j.expires_in > 60
      ? Math.min(TOKEN_TTL_MS, (j.expires_in - 60) * 1000)
      : TOKEN_TTL_MS;
  tokenCache.set(key, { value, expiresAt: now + ttl });
  return value;
}

/** OpenAPI 调用共用：带 Bearer token、JSON 请求体、按飞书 code 判失败。 */
async function callApi<T>(
  path: string,
  method: string,
  body: unknown,
  opts: FeishuTokenOptions,
): Promise<T> {
  const creds = opts.creds ?? readCredentials();
  const base = opts.base ?? feishuBaseUrl(creds.domain);
  const doFetch = opts.fetchImpl ?? fetch;
  const token = await getTenantToken({ ...opts, creds, base });
  let res: Response;
  try {
    res = await doFetch(`${base}/open-apis${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`飞书接口 ${path} 调不动：${(err as Error).message}`);
  }
  let j: { code?: number; msg?: string; data?: T };
  try {
    j = (await res.json()) as typeof j;
  } catch (err) {
    throw new Error(`飞书接口 ${path} 响应不是 JSON：${(err as Error).message}`);
  }
  if (j.code !== 0) throw new Error(`飞书接口 ${path} 失败：${j.code ?? "?"} ${j.msg ?? ""}`.trim());
  return j.data as T;
}

/** 发一条文本消息到 chat_id。 */
export async function sendText(chatId: string, text: string, opts: FeishuSendOptions = {}): Promise<void> {
  await callApi(
    "/im/v1/messages?receive_id_type=chat_id",
    "POST",
    { receive_id: chatId, msg_type: "text", content: JSON.stringify({ text }) },
    opts,
  );
}

/** 原地更新一张应用发的卡片（审批卡按钮回调后的结果卡）。 */
export async function patchCard(messageId: string, card: unknown, opts: FeishuSendOptions = {}): Promise<void> {
  await callApi(
    `/im/v1/messages/${encodeURIComponent(messageId)}`,
    "PATCH",
    { content: JSON.stringify(card) },
    opts,
  );
}

/** 发一张 interactive 卡片到 chat_id（审批请示卡）。和 sendText 共用同一条直连 HTTP 路径。 */
export async function sendCard(chatId: string, card: unknown, opts: FeishuSendOptions = {}): Promise<void> {
  await callApi(
    "/im/v1/messages?receive_id_type=chat_id",
    "POST",
    { receive_id: chatId, msg_type: "interactive", content: JSON.stringify(card) },
    opts,
  );
}

/** webhook 失败带出可读 detail，供 push.ts / daily-report.mjs 保持既有返回形状。 */
export class FeishuWebhookError extends Error {
  readonly detail: string;
  constructor(detail: string) {
    super(detail);
    this.name = "FeishuWebhookError";
    this.detail = detail;
  }
}

/** 群机器人 webhook：payload 原样 JSON 化，成功判据仍是 code/StatusCode 为 0。 */
export async function sendWebhook(
  webhook: string,
  payload: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const doFetch = fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(webhook, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    throw new FeishuWebhookError(`发不出去：${(err as Error).message}`);
  }
  let body = "";
  try {
    body = typeof res?.text === "function" ? await res.text() : String(res?.body ?? "");
  } catch {
    body = "";
  }
  const ok = res?.ok === true && /"(?:code|StatusCode)"\s*:\s*0\b/.test(body);
  if (!ok) throw new FeishuWebhookError(`HTTP ${res?.status ?? "?"}：${body.slice(0, 160)}`);
}
