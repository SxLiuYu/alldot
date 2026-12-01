import test from "node:test";
import assert from "node:assert/strict";
import { listBusy, toSeconds, type FeishuHandLike, type FeishuRunResult } from "./feishu-calendar.ts";

const START = "2026-12-03T06:00:00.000Z";
const END = "2026-12-03T08:00:00.000Z";

test("feishu-calendar：分页拼接超过20条的日程，cancelled 不算冲突", async () => {
  const calls: Array<{ from: number; to: number }> = [];
  const startSec = toSeconds(START);
  const endSec = toSeconds(END);
  assert.ok(startSec !== null && endSec !== null);
  const hand: FeishuHandLike = {
    async run(req): Promise<FeishuRunResult> {
      calls.push({ from: req.params.time_min as number, to: req.params.time_max as number });
      return {
        ok: true,
        data: {
          items: [
            { summary: "周会", start_time: { timestamp: String(startSec) }, end_time: { timestamp: String(startSec + 600) }, status: "confirmed" },
            { summary: "取消的", start_time: { timestamp: String(startSec) }, end_time: { timestamp: String(startSec + 600) }, status: "cancelled" },
          ],
        },
      };
    },
  };
  const items = await listBusy(START, END, { hand, taskId: "t1", calendarId: "charlie", windowMinutes: 1 });
  assert.equal(calls.length, 120, "2 小时按 1 分钟分段应调用 120 次");
  assert.equal(calls[0]?.from, startSec);
  assert.equal(calls[119]?.to, endSec);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.summary, "周会");
});

test("feishu-calendar：手返回失败时抛错，不假装无冲突", async () => {
  const hand: FeishuHandLike = {
    async run(): Promise<FeishuRunResult> {
      return { ok: false, code: "scope_missing", text: "缺权限" };
    },
  };
  await assert.rejects(
    listBusy(START, END, { hand, taskId: "t1", calendarId: "charlie" }),
    /scope_missing/,
  );
});

test("feishu-calendar：单窗内循环 page_token，拉全多页并去重", async () => {
  const startSec = toSeconds(START);
  assert.ok(startSec !== null);
  const pages: Array<string | undefined> = [];
  const hand: FeishuHandLike = {
    async run(req): Promise<FeishuRunResult> {
      pages.push(req.params.page_token as string | undefined);
      if (pages.length === 1) {
        return {
          ok: true,
          data: {
            items: [
              { summary: "第一页", start_time: { timestamp: String(startSec) }, end_time: { timestamp: String(startSec + 600) } },
            ],
            has_more: true,
            page_token: "tok_p2",
          },
        };
      }
      return {
        ok: true,
        data: {
          items: [
            // 同一事件重复出现要去重
            { summary: "第一页", start_time: { timestamp: String(startSec) }, end_time: { timestamp: String(startSec + 600) } },
            { summary: "第二页", start_time: { timestamp: String(startSec + 1200) }, end_time: { timestamp: String(startSec + 1800) } },
          ],
          has_more: false,
        },
      };
    },
  };
  const items = await listBusy(START, END, { hand, taskId: "t1", calendarId: "charlie", windowMinutes: 1440 });
  assert.deepEqual(pages, [undefined, "tok_p2"], "一页没拉完要带 page_token 再拉");
  assert.equal(items.length, 2);
  assert.deepEqual(items.map((i) => i.summary).sort(), ["第一页", "第二页"]);
});
