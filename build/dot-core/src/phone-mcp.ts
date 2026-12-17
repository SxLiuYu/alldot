/**
 * src/phone-mcp.ts —— 言出 APK（Mika）手机 MCP 的共享客户端。
 *
 * 手机手（hands/phone.ts）和直答工具（reply/phone-query.ts）共用这一份：
 * 默认地址/令牌路径、token 每次现读、按 token 变化重建 McpHttpClient、
 * 脱敏（记住本次进程里出现过的所有 token，轮换后旧 token 回显也能抹掉）、
 * 解析 tools/call 的 JSON 正文并保留手机侧错误码（如 `app_blocked: …`）。
 *
 * token 只从文件读，不写进任何结果、artifact、日志或模型看得见的正文。
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { McpHttpClient, toolResultText, type McpTransport } from "./mcp/client.ts";

export const PHONE_DEFAULT_MCP_URL = "http://127.0.0.1:8765/mcp";
export const PHONE_DEFAULT_TOKEN_FILE = "~/.allbot/dot/phone-mcp-token";
export const PHONE_DEFAULT_TIMEOUT_MS = 30_000;

export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}

export function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** int 参数：接受数字或纯数字字符串，限幅到 [min,max]，其余回默认值。 */
export function intIn(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\d+$/i.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** 毫秒时间戳 → 北京时间字符串；无效值回「未知时间」。 */
export function fmtMs(value: unknown): string {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return "未知时间";
  return new Date(n).toLocaleString("zh-CN", {
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Shanghai",
  });
}

export interface PhoneMcpOptions {
  mcpUrl?: string;
  /** 覆盖 token 文件路径（~ 展开为 homedir）。 */
  tokenFile?: string;
  /** 测试注入：给了就不再读 token 文件。 */
  token?: string;
  /** 测试注入：不连真 MCP 服务器。 */
  transport?: McpTransport;
  timeoutMs?: number;
  clientName?: string;
}

export type PhoneMcpCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: string; detail: string };

export interface PhoneMcpClient {
  readonly mcpUrl: string;
  readonly tokenFile: string;
  /** 读当前 token；文件不在/空/读失败返回 null，不抛。 */
  readToken(): string | null;
  /** 抹掉本次进程见过的所有 token。 */
  redact(text: string): string;
  /** 调一个手机侧只读工具，把结果或错误折成返回值，不抛。 */
  call(toolName: string, args: Record<string, unknown>): Promise<PhoneMcpCallResult>;
}

/** `app_blocked: 说明` → `{ code: "app_blocked", detail: "说明" }`；没前缀就用 fallback。 */
export function splitToolErrorCode(detail: string, fallback: string): { code: string; detail: string } {
  const m = /^([a-z][a-z0-9_]{1,40}):\s*([\s\S]*)$/.exec(detail.trim());
  if (m === null) return { code: fallback, detail };
  const rest = m[2]!.trim();
  return { code: m[1]!, detail: rest === "" ? detail : rest };
}

export function createPhoneMcpClient(opts: PhoneMcpOptions = {}): PhoneMcpClient {
  const mcpUrl = (opts.mcpUrl ?? PHONE_DEFAULT_MCP_URL).trim();
  const tokenFile = expandHome(opts.tokenFile ?? PHONE_DEFAULT_TOKEN_FILE);
  const timeoutMs = opts.timeoutMs ?? PHONE_DEFAULT_TIMEOUT_MS;
  const injectedToken = opts.token === undefined ? undefined : opts.token.trim();
  let client: McpHttpClient | null = null;
  let clientToken: string | null = null;
  /** 本次进程见过的 token，只用来做脱敏；不进任何产物。 */
  const knownTokens = new Set<string>();
  if (injectedToken !== undefined && injectedToken !== "") knownTokens.add(injectedToken);

  const readToken = (): string | null => {
    let token = injectedToken ?? "";
    if (injectedToken === undefined) {
      try {
        token = readFileSync(tokenFile, "utf8").trim();
      } catch {
        token = "";
      }
    }
    if (token === "") return null;
    knownTokens.add(token);
    return token;
  };

  const redact = (text: string): string => {
    let out = text;
    for (const token of [...knownTokens].sort((a, b) => b.length - a.length)) {
      out = out.split(token).join("【已隐藏】");
    }
    return out;
  };

  const clientFor = (token: string): McpHttpClient => {
    if (client === null || clientToken !== token) {
      client = new McpHttpClient({
        url: mcpUrl,
        headers: { Authorization: `Bearer ${token}` },
        transport: opts.transport,
        timeoutMs,
        clientName: opts.clientName ?? "dot-core-phone",
      });
      clientToken = token;
    }
    return client;
  };

  /** 连接/协议类失败可能是手机端 MCP 还没起来或重启过：丢掉 client，下一次调用重新 initialize。 */
  const shouldResetClient = (code: string): boolean =>
    code !== "unauthorized" && code !== "forbidden" && code !== "tool_error";

  const call = async (toolName: string, args: Record<string, unknown>): Promise<PhoneMcpCallResult> => {
    const token = readToken();
    if (token === null) {
      return {
        ok: false,
        code: "token_missing",
        detail: `手机连接令牌没配置：把言出 USB 连接信息里的 token 写到 ${tokenFile}（一行明文）。`,
      };
    }
    let res;
    try {
      res = await clientFor(token).callTool(toolName, args);
    } catch (err) {
      client = null;
      clientToken = null;
      return {
        ok: false,
        code: "phone_tool_error",
        detail: redact(err instanceof Error ? err.message : String(err)),
      };
    }
    if (!res.ok) {
      if (shouldResetClient(res.code)) {
        client = null;
        clientToken = null;
      }
      if (res.code === "tool_error") {
        const split = splitToolErrorCode(redact(res.detail), "phone_tool_error");
        return { ok: false, code: split.code, detail: split.detail };
      }
      return { ok: false, code: res.code, detail: redact(res.detail) };
    }
    const raw = toolResultText(res.result);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return {
        ok: false,
        code: "phone_bad_json",
        detail: `言出 MCP 返回的不是 JSON（前 ${Math.min(raw.length, 160)} 字）`,
      };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, code: "phone_bad_json", detail: "言出 MCP 返回的 JSON 不是对象" };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj["ok"] === false) {
      const rawError = textOf(obj["error"]);
      const rawDetail = textOf(obj["detail"]) ?? textOf(obj["message"]);
      const fallback = rawDetail ?? rawError ?? "言出手机工具返回失败";
      let code = "phone_tool_error";
      if (rawError !== undefined && /^[a-z][a-z0-9_]{1,40}$/.test(rawError)) code = rawError;
      const split = splitToolErrorCode(fallback, code);
      return { ok: false, code: split.code, detail: redact(split.detail) };
    }
    return { ok: true, data: obj };
  };

  return { mcpUrl, tokenFile, readToken, redact, call };
}
