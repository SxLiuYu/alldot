/**
 * src/reply/web-query.ts —— 直答通道的联网只读工具 query_web（search / fetch）。
 *
 * 只读契约：
 *   - 只发 GET；search 走 Bing HTML 结果页，fetch 只允许公网 http/https（拒 localhost/内网/链路本地/file 等）；
 *   - 不登录、不带用户 cookie、不提交表单；
 *   - 总超时（默认 6s）、读取字节上限、输出字符上限（默认 900 字，语音直答回喂不撑上下文）；
 *   - run 永不抛：失败一律折成 `联网查询失败：…`（匹配 isToolFailureText），查不到如实说。
 */

import type { ReplyToolRunner } from "./index.ts";

export const WEB_QUERY_TOOL_NAME = "query_web";
export const WEB_READONLY_ACTIONS = ["search", "fetch"] as const;
export const WEB_MAX_QUERY_CHARS = 120;
export const WEB_MAX_OUTPUT_CHARS = 900;
export const WEB_MAX_RESULTS = 5;
export const WEB_FETCH_MAX_BYTES = 200_000;
export const WEB_DEFAULT_TIMEOUT_MS = 6000;

const WEB_QUERY_TOOL_DEF = {
  type: "function",
  function: {
    name: WEB_QUERY_TOOL_NAME,
    description:
      "联网只读查询：action=search 用 query 搜网页（返回标题+摘要）；action=fetch 用 url 读 http/https 网页正文摘要；" +
      "只读、不登录不提交；查不到如实说。",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: [...WEB_READONLY_ACTIONS] },
        query: { type: "string" },
        url: { type: "string" },
        limit: { type: "number" },
      },
      required: ["action"],
    },
  },
};

export interface WebQueryOptions {
  /** 注入 fetch（测试用；生产用全局 fetch）。 */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxOutputChars?: number;
  maxResults?: number;
}

function failure(detail: string): string {
  const clean = detail.replace(/\s+/g, " ").trim().slice(0, 120);
  return clean === "" ? "联网查询失败：查不到。" : `联网查询失败：${clean}${clean.endsWith("。") ? "" : "。"}`;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : "";
    });
}

function htmlToText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

function cap(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** 只允许公网 http/https：拒 localhost、内网、链路本地、单标签主机名与非 http 协议。 */
export function isPublicHttpUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "" || host === "localhost" || host === "::1" || host === "0.0.0.0") return false;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) return false;
  if (!host.includes(".") && !host.includes(":")) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 !== null) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
  }
  if (host.includes(":")) {
    // IPv6 字面量：只放行公网（不以 fc/fd/fe80 开头）。
    if (/^(?:fc|fd|fe8|fe9|fea|feb)/.test(host)) return false;
  }
  return true;
}

interface SearchHit {
  title: string;
  snippet: string;
  url: string;
}

function parseBingResults(html: string, limit: number): SearchHit[] {
  const hits: SearchHit[] = [];
  const blocks = html.split(/<li[^>]*class="[^"]*b_algo[^"]*"[^>]*>/i).slice(1);
  for (const block of blocks) {
    if (hits.length >= limit) break;
    const link = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
    if (link === null) continue;
    const title = htmlToText(link[2] ?? "");
    if (title === "") continue;
    const para = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block);
    const snippet = para === null ? "" : htmlToText(para[1] ?? "").slice(0, 160);
    hits.push({ title: title.slice(0, 80), snippet, url: (link[1] ?? "").slice(0, 200) });
  }
  return hits;
}

async function readTextCapped(resp: Response, maxBytes: number): Promise<string> {
  if (resp.body === null) return (await resp.text()).slice(0, maxBytes);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let out = "";
  let read = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    read += value.byteLength;
    out += decoder.decode(value, { stream: true });
    if (read >= maxBytes) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return out;
}

export function createWebQueryToolRunner(opts: WebQueryOptions = {}): ReplyToolRunner {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? WEB_DEFAULT_TIMEOUT_MS;
  const maxOutputChars = opts.maxOutputChars ?? WEB_MAX_OUTPUT_CHARS;
  const maxResults = Math.min(WEB_MAX_RESULTS, Math.max(1, opts.maxResults ?? 3));
  const request = async (url: string): Promise<Response> =>
    fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) alldot-readonly",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.5",
        accept: "text/html,application/xhtml+xml,application/json;q=0.8,*/*;q=0.5",
      },
    });

  const search = async (queryRaw: unknown, limitRaw: unknown): Promise<string> => {
    const query = typeof queryRaw === "string" ? queryRaw.replace(/\s+/g, " ").trim().slice(0, WEB_MAX_QUERY_CHARS) : "";
    if (query === "") return failure("缺少搜索词 query");
    const limit =
      typeof limitRaw === "number" && Number.isFinite(limitRaw)
        ? Math.min(maxResults, Math.max(1, Math.floor(limitRaw)))
        : maxResults;
    const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-Hans`;
    const resp = await request(url);
    if (!resp.ok) return failure(`搜索返回 HTTP ${resp.status}`);
    const html = await readTextCapped(resp, WEB_FETCH_MAX_BYTES);
    const hits = parseBingResults(html, limit);
    if (hits.length === 0) return failure("没搜到结果");
    const lines = hits.map(
      (h, i) => `${i + 1}. ${h.title}${h.snippet === "" ? "" : ` — ${h.snippet}`}（${h.url}）`,
    );
    return cap(`搜索「${query}」的结果：\n${lines.join("\n")}`, maxOutputChars);
  };

  const fetchPage = async (urlRaw: unknown): Promise<string> => {
    const raw = typeof urlRaw === "string" ? urlRaw.trim() : "";
    if (raw === "") return failure("缺少 url");
    if (!isPublicHttpUrl(raw)) return failure("只允许公网 http/https 网址");
    const resp = await request(raw);
    if (!resp.ok) return failure(`网页返回 HTTP ${resp.status}`);
    const html = await readTextCapped(resp, WEB_FETCH_MAX_BYTES);
    const text = htmlToText(html);
    if (text === "") return failure("网页没有可读正文");
    return cap(`网页摘要（${raw}）：\n${text}`, maxOutputChars);
  };

  return {
    tools: [WEB_QUERY_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== WEB_QUERY_TOOL_NAME) return failure(`没有这个工具：${name}`);
      try {
        let args: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson);
          if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
            args = parsed as Record<string, unknown>;
          }
        } catch {
          return failure("参数不是合法 JSON");
        }
        const action = typeof args["action"] === "string" ? args["action"].trim().toLowerCase() : "";
        if (action === "search") return await search(args["query"], args["limit"]);
        if (action === "fetch") return await fetchPage(args["url"]);
        return failure(`不支持的动作：${action === "" ? "空" : action}`);
      } catch (err) {
        return failure(err instanceof Error ? err.message : String(err));
      }
    },
  };
}
