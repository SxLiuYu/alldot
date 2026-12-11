/**
 * src/reply/feishu-schedule.test.ts —— 只回答通道挂的「查今日/明日日程」只读工具验收。
 *
 * 覆盖：
 * - 工具定义就是 query_schedule（day: today|tomorrow）；
 * - 三步 OpenAPI：token → 主日历 id 在 data.calendar_id → events；窗口按本地零点算；
 * - cancelled/declined 过滤、无时间戳按「全天」列、空日程回「没有日程」；
 * - 任何失败折成「日程取不到：…」，永不抛（模型照实说，不许编日程）；
 * - 未知工具名 / 坏参数如实回文本。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createScheduleToolRunner, SCHEDULE_TOOL_NAME } from "./feishu-schedule.ts";

const NOW = new Date(2026, 11, 11, 14, 30, 0);
const CREDS = { appId: "cli_x", appSecret: "s", domain: "feishu" };

function sec(y: number, mo: number, d: number, h: number, mi: number): number {
  return Math.floor(new Date(y, mo, d, h, mi).getTime() / 1000);
}

function jsonResp(data: unknown): Response {
  return { ok: true, status: 200, json: async () => data } as unknown as Response;
}

interface FakeHttp {
  fetchImpl: typeof fetch;
  calls: string[];
}

function fakeFetch(events: Array<Record<string, unknown>>, opts: { primaryCode?: number } = {}): FakeHttp {
  const calls: string[] = [];
  const impl = async (input: string | URL | Request): Promise<Response> => {
    const u = String(input);
    calls.push(u);
    if (u.includes("/auth/v3/tenant_access_token/internal")) return jsonResp({ code: 0, tenant_access_token: "tok_1" });
    if (u.includes("/calendar/v4/calendars/primary")) {
      return jsonResp({ code: opts.primaryCode ?? 0, msg: "denied", data: { calendar_id: "cal_1" } });
    }
    if (u.includes("/calendar/v4/calendars/cal_1/events")) return jsonResp({ code: 0, data: { items: events } });
    throw new Error(`意外的请求：${u}`);
  };
  return { fetchImpl: impl as unknown as typeof fetch, calls };
}

test("工具定义是 query_schedule；查今天按时间列日程、过滤 cancelled、无时间戳记全天", async () => {
  const events = [
    {
      event_id: "e1",
      summary: "周会",
      status: "confirmed",
      start_time: { timestamp: String(sec(2026, 11, 11, 9, 0)) },
      end_time: { timestamp: String(sec(2026, 11, 11, 10, 0)) },
    },
    {
      event_id: "e3",
      summary: "取消的",
      status: "cancelled",
      start_time: { timestamp: String(sec(2026, 11, 11, 11, 0)) },
      end_time: { timestamp: String(sec(2026, 11, 11, 12, 0)) },
    },
    {
      event_id: "e2",
      summary: "评审",
      status: "confirmed",
      start_time: { timestamp: String(sec(2026, 11, 11, 14, 0)) },
      end_time: { timestamp: String(sec(2026, 11, 11, 15, 30)) },
    },
    { event_id: "e4", summary: "全天事项", status: "confirmed", start_time: { date: "2026-12-11" }, end_time: { date: "2026-12-11" } },
  ];
  const http = fakeFetch(events);
  const runner = createScheduleToolRunner({ creds: CREDS, fetchImpl: http.fetchImpl, now: () => NOW });

  const def = runner.tools[0] as { type: string; function: { name: string; parameters: { required?: string[] } } };
  assert.equal(def.type, "function");
  assert.equal(def.function.name, SCHEDULE_TOOL_NAME);
  assert.deepEqual(def.function.parameters.required, ["day"]);

  const out = await runner.run(SCHEDULE_TOOL_NAME, '{"day":"today"}');
  assert.equal(out, "2026-12-11（今天）有 3 个日程：\n· 09:00-10:00 周会\n· 14:00-15:30 评审\n· 全天 全天事项");

  const eventsUrl = http.calls.find((u) => u.includes("/calendars/cal_1/events")) ?? "";
  assert.ok(eventsUrl.includes(`start_time=${sec(2026, 11, 11, 0, 0)}`), "窗口从本地零点起");
  assert.ok(eventsUrl.includes(`end_time=${sec(2026, 11, 12, 0, 0)}`), "到下一个本地零点");
  assert.ok(http.calls.some((u) => u.includes("/calendars/primary")), "主日历 id 走 primary 接口");
});

test("查明天：没有日程就明说，token 会复用（auth 只换一次）", async () => {
  const http = fakeFetch([]);
  const runner = createScheduleToolRunner({ creds: CREDS, fetchImpl: http.fetchImpl, now: () => NOW });
  const out = await runner.run(SCHEDULE_TOOL_NAME, '{"day":"tomorrow"}');
  assert.equal(out, "2026-12-12（明天）没有日程。");
  await runner.run(SCHEDULE_TOOL_NAME, '{"day":"today"}');
  assert.equal(http.calls.filter((u) => u.includes("tenant_access_token")).length, 1, "token 缓存 100 分钟");
});

test("飞书接口报错/网络失败 → 「日程取不到：…」，不抛", async () => {
  const denied = fakeFetch([], { primaryCode: 99991672 });
  const runner = createScheduleToolRunner({ creds: CREDS, fetchImpl: denied.fetchImpl, now: () => NOW });
  const out = await runner.run(SCHEDULE_TOOL_NAME, '{"day":"today"}');
  assert.ok(out.startsWith("日程取不到："), out);
  assert.ok(out.includes("99991672"), out);

  const broken = createScheduleToolRunner({
    creds: CREDS,
    fetchImpl: (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch,
    now: () => NOW,
  });
  const out2 = await broken.run(SCHEDULE_TOOL_NAME, '{"day":"today"}');
  assert.ok(out2.startsWith("日程取不到："), out2);
  assert.ok(out2.includes("connection refused"), out2);
});

test("未知工具名 / 坏参数如实回文本", async () => {
  const http = fakeFetch([]);
  const runner = createScheduleToolRunner({ creds: CREDS, fetchImpl: http.fetchImpl, now: () => NOW });
  assert.equal(await runner.run("files_write", "{}"), "没有这个工具：files_write");
  assert.equal(await runner.run(SCHEDULE_TOOL_NAME, "{不是JSON"), "日程取不到：参数不是合法 JSON。");
  assert.equal(await runner.run(SCHEDULE_TOOL_NAME, '{"day":"yesterday"}'), "日程取不到：day 只能是 today 或 tomorrow。");
});
