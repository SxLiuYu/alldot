/**
 * src/reply/feishu-schedule.ts —— 给只回答通道挂的「查今日/明日日程」只读工具。
 *
 * 三步 OpenAPI，全程不写飞书任何东西（与侦察结论一致）：
 *   ① POST /open-apis/auth/v3/tenant_access_token/internal 换 token（缓存 100 分钟）；
 *   ② GET /open-apis/calendar/v4/calendars/primary 取主日历 id —— 注意在 data 顶层
 *     （data.calendar_id），不是 data.calendar.calendar_id；
 *   ③ GET /open-apis/calendar/v4/calendars/{id}/events?start_time&end_time 读 items[]。
 * 凭据走 hands/feishu.ts 的 FeishuCreds（allbot.json 的 channels.feishu），不另存一份。
 *
 * run 永不抛：失败一律折成「日程取不到：…」回喂，让模型照实说取不到，不许编日程。
 */

import type { FeishuCreds } from "../hands/feishu.ts";
import type { ReplyToolRunner } from "./index.ts";

export const SCHEDULE_TOOL_NAME = "query_schedule";

const SCHEDULE_TOOL_DEF = {
  type: "function",
  function: {
    name: SCHEDULE_TOOL_NAME,
    description: "查飞书主日历日程（只读）：today/tomorrow。",
    parameters: {
      type: "object",
      properties: {
        day: {
          type: "string",
          enum: ["today", "tomorrow"],
        },
      },
      required: ["day"],
    },
  },
};

export interface ScheduleToolOptions {
  creds: FeishuCreds;
  /** 测试用：替掉 fetch。 */
  fetchImpl?: typeof fetch;
  /** 测试用：固定「现在」（今天/明天按本地日期算）。 */
  now?: () => Date;
  timeoutMs?: number;
  /** 错误细节只记日志，不把飞书内部错误码塞给用户。 */
  log?: (message: string) => void;
}

/** 即将开始的日程（给 proactive 的 calendar_soon 触发器等用）。 */
export interface UpcomingCalendarEvent {
  eventId: string;
  summary: string;
  startIso: string;
  endIso: string | null;
  allDay: boolean;
  location: string;
}

export interface UpcomingEventsOptions {
  creds: FeishuCreds;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  log?: (message: string) => void;
}

export interface FeishuUpcomingLister {
  list(withinMinutes: number, now?: Date): Promise<UpcomingCalendarEvent[]>;
}

const FEISHU_AUTH_EXPIRED_CODES = new Set([99991663, 99991664]);

function baseUrl(creds: FeishuCreds): string {
  return creds.domain === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

function dayWindow(day: "today" | "tomorrow", now: Date): { start: number; end: number; label: string } {
  const offset = day === "tomorrow" ? 1 : 0;
  const base = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
  const start = Math.floor(base.getTime() / 1000);
  return {
    start,
    end: start + 24 * 3600,
    label: `${base.getFullYear()}-${two(base.getMonth() + 1)}-${two(base.getDate())}（${offset === 0 ? "今天" : "明天"}）`,
  };
}

function timeOf(value: unknown): string | null {
  const t = typeof value === "object" && value !== null ? (value as { timestamp?: unknown }).timestamp : value;
  const sec = typeof t === "string" && /^-?\d+$/.test(t) ? Number(t) : typeof t === "number" ? t : null;
  if (sec === null || !Number.isFinite(sec)) return null;
  const d = new Date(sec * 1000);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
}

interface CalendarTime {
  ms: number | null;
  iso: string;
  allDay: boolean;
}

function parseCalendarTime(value: unknown): CalendarTime {
  if (value === null || typeof value !== "object") return { ms: null, iso: "", allDay: false };
  const rec = value as { timestamp?: unknown; date?: unknown };
  const rawTs = rec.timestamp;
  const sec =
    typeof rawTs === "string" && /^-?\d+$/.test(rawTs) ? Number(rawTs) : typeof rawTs === "number" ? rawTs : null;
  if (sec !== null && Number.isFinite(sec)) {
    const ms = sec * 1000;
    return { ms, iso: new Date(ms).toISOString(), allDay: false };
  }
  const date = rec.date;
  if (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const ms = new Date(`${date}T00:00:00`).getTime();
    if (Number.isFinite(ms)) return { ms, iso: new Date(ms).toISOString(), allDay: true };
  }
  return { ms: null, iso: "", allDay: false };
}

function eventLocationOf(e: Record<string, unknown>): string {
  const loc = e["location"];
  if (typeof loc === "string") return loc.trim();
  if (loc === null || typeof loc !== "object") return "";
  const name = (loc as { name?: unknown }).name;
  return typeof name === "string" ? name.trim() : "";
}

function summaryOf(e: Record<string, unknown>): string {
  const s = e["summary"];
  return typeof s === "string" && s !== "" ? s : "(无标题)";
}

function eventIdOf(e: Record<string, unknown>, startIso: string): string {
  const id = e["event_id"];
  return typeof id === "string" && id !== "" ? id : `${startIso}|${String(e["summary"] ?? "")}`;
}

function upcomingEventFromRaw(raw: unknown, startMs: number, endMs: number): UpcomingCalendarEvent | null {
  if (raw === null || typeof raw !== "object") return null;
  const e = raw as Record<string, unknown>;
  const status = typeof e["status"] === "string" ? e["status"] : "";
  if (status === "cancelled" || status === "declined") return null;
  const start = parseCalendarTime(e["start_time"]);
  if (start.ms === null || start.ms < startMs || start.ms > endMs) return null;
  const end = parseCalendarTime(e["end_time"]);
  return {
    eventId: eventIdOf(e, start.iso),
    summary: summaryOf(e),
    startIso: start.iso,
    endIso: end.iso === "" ? null : end.iso,
    allDay: start.allDay,
    location: eventLocationOf(e),
  };
}

function extractUpcoming(items: unknown[], startMs: number, endMs: number): UpcomingCalendarEvent[] {
  const out: UpcomingCalendarEvent[] = [];
  for (const raw of items) {
    const ev = upcomingEventFromRaw(raw, startMs, endMs);
    if (ev !== null) out.push(ev);
  }
  out.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso));
  return out;
}

/** 读主日历接下来 withinMinutes 分钟内开始的日程；走同一套三步 OpenAPI，带 token 缓存。 */
export function createFeishuUpcomingLister(opts: UpcomingEventsOptions): FeishuUpcomingLister {
  const creds = opts.creds;
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const log = opts.log ?? (() => {});
  let token: { value: string; at: number } | null = null;

  async function getToken(): Promise<string> {
    if (token !== null && Date.now() - token.at <= 100 * 60 * 1000) return token.value;
    const res = await doFetch(`${baseUrl(creds)}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string };
    if (typeof j.tenant_access_token !== "string" || j.tenant_access_token === "") {
      log(`换飞书 token 失败：${j.code ?? "?"} ${j.msg ?? ""}`.trim());
      throw new Error("飞书日历授权失败");
    }
    token = { value: j.tenant_access_token, at: Date.now() };
    return token.value;
  }

  async function getJson<T>(path: string): Promise<T> {
    const tok = await getToken();
    const res = await doFetch(`${baseUrl(creds)}/open-apis${path}`, {
      headers: { authorization: `Bearer ${tok}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = (await res.json()) as { code?: number; msg?: string; data?: unknown };
    if (j.code === 0) return j.data as T;
    log(`飞书日历接口 ${path} 回 ${j.code ?? "?"}：${j.msg ?? ""}`.trim());
    if (FEISHU_AUTH_EXPIRED_CODES.has(Number(j.code))) token = null;
    throw new Error("飞书日历接口出错");
  }

  return {
    async list(withinMinutes: number, now: Date = new Date()): Promise<UpcomingCalendarEvent[]> {
      const startMs = now.getTime();
      const clamped = Number.isFinite(withinMinutes) ? Math.floor(withinMinutes) : 15;
      const endMs = startMs + Math.max(1, Math.min(240, clamped)) * 60_000;
      const primary = await getJson<{ calendar_id?: string }>("/calendar/v4/calendars/primary");
      const calendarId = typeof primary?.calendar_id === "string" ? primary.calendar_id : "";
      if (calendarId === "") throw new Error("飞书没返回主日历");
      const startSec = Math.floor(startMs / 1000);
      const endSec = Math.floor(endMs / 1000);
      const data = await getJson<{ items?: unknown[] }>(
        `/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events?start_time=${startSec}&end_time=${endSec}&page_size=100`,
      );
      return extractUpcoming(Array.isArray(data?.items) ? data.items : [], startMs, endMs);
    },
  };
}

export function createScheduleToolRunner(opts: ScheduleToolOptions): ReplyToolRunner {
  const creds = opts.creds;
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? (() => {});
  let token: { value: string; at: number } | null = null;

  async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (token === null || Date.now() - token.at > 100 * 60 * 1000) {
        const res = await doFetch(`${baseUrl(creds)}/open-apis/auth/v3/tenant_access_token/internal`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ app_id: creds.appId, app_secret: creds.appSecret }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const j = (await res.json()) as { code?: number; msg?: string; tenant_access_token?: string };
        if (typeof j.tenant_access_token !== "string" || j.tenant_access_token === "") {
          log(`换飞书 token 失败：${j.code ?? "?"} ${j.msg ?? ""}`.trim());
          throw new Error("飞书日历授权失败，需要重新授权");
        }
        token = { value: j.tenant_access_token, at: Date.now() };
      }
      const res = await doFetch(`${baseUrl(creds)}/open-apis${path}`, {
        method: init.method ?? "GET",
        headers: {
          authorization: `Bearer ${token.value}`,
          ...(init.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const j = (await res.json()) as { code?: number; msg?: string; data?: unknown };
      if (j.code === 0) return j.data as T;
      log(`飞书日历接口 ${path} 回 ${j.code ?? "?"}：${j.msg ?? ""}`.trim());
      if (FEISHU_AUTH_EXPIRED_CODES.has(Number(j.code)) && attempt === 0) {
        // 缓存的 tenant token 被服务端提前作废：清掉换一次新 token 再试，别让用户看到 99991663。
        token = null;
        continue;
      }
      if (FEISHU_AUTH_EXPIRED_CODES.has(Number(j.code))) {
        throw new Error("飞书日历授权失效，需要重新授权");
      }
      throw new Error("飞书日历接口出错，稍后再试");
    }
    throw new Error("飞书日历接口出错，稍后再试");
  }

  async function querySchedule(day: "today" | "tomorrow"): Promise<string> {
    const { start, end, label } = dayWindow(day, now());
    const primary = await api<{ calendar_id?: string }>("/calendar/v4/calendars/primary");
    const calendarId = typeof primary?.calendar_id === "string" ? primary.calendar_id : "";
    if (calendarId === "") throw new Error("飞书没返回主日历");
    const data = await api<{ items?: Array<Record<string, unknown>> }>(
      `/calendar/v4/calendars/${encodeURIComponent(calendarId)}/events?start_time=${start}&end_time=${end}&page_size=100`,
    );
    const items = Array.isArray(data?.items) ? data.items : [];
    const lines: string[] = [];
    for (const raw of items) {
      if (raw === null || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>;
      const status = typeof e["status"] === "string" ? e["status"] : "";
      if (status === "cancelled" || status === "declined") continue;
      const s = timeOf(e["start_time"]);
      const t = timeOf(e["end_time"]);
      const summary = typeof e["summary"] === "string" && e["summary"] !== "" ? e["summary"] : "(无标题)";
      lines.push(s === null && t === null ? `· 全天 ${summary}` : `· ${s ?? "??"}-${t ?? "??"} ${summary}`);
    }
    if (lines.length === 0) return `${label}没有日程。`;
    return `${label}有 ${lines.length} 个日程：\n${lines.join("\n")}`;
  }

  return {
    tools: [SCHEDULE_TOOL_DEF],
    async run(name: string, argumentsJson: string): Promise<string> {
      if (name !== SCHEDULE_TOOL_NAME) return `没有这个工具：${name}`;
      let day = "";
      try {
        const args = JSON.parse(argumentsJson === "" ? "{}" : argumentsJson) as { day?: unknown };
        day = typeof args.day === "string" ? args.day : "";
      } catch {
        return "日程取不到：参数不是合法 JSON。";
      }
      if (day !== "today" && day !== "tomorrow") return "日程取不到：day 只能是 today 或 tomorrow。";
      try {
        return await querySchedule(day);
      } catch (err) {
        return `日程取不到：${err instanceof Error ? err.message : String(err)}`;
      }
    },
  };
}
