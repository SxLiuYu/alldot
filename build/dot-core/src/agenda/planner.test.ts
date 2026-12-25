import test from "node:test";
import assert from "node:assert/strict";
import { plan, type PlannerConfig, type BusyItem } from "./planner.ts";
import type { Matter } from "./matter-extractor.ts";

const config: PlannerConfig = {
  calendarId: "charlie",
  timezone: "Asia/Shanghai",
  defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"],
  ignoreCategories: ["promotion", "notification"],
  autoCreate: false,
};

const NOW = Date.parse("2026-12-01T08:00:00.000Z");
const matter = (over: Partial<Matter> = {}): Matter => ({
  title: "项目周会",
  category: "meeting",
  start: "2026-12-03T06:00:00.000Z", // 北京 14:00
  evidence: ["后天下午两点开项目周会"],
  confidence: "high",
  needsUserConfirmation: [],
  ...over,
});

test("planner：时间合法无冲突出 create 提案，不写飞书", async () => {
  const p = await plan(
    { sourceEventId: "sev_1", matterId: "m1", matter: matter() },
    { config, now: () => NOW },
  );
  assert.equal(p.action, "create");
  assert.equal(p.summary, "项目周会");
  assert.equal(p.start, "2026-12-03T06:00:00.000Z");
  assert.equal(p.end, "2026-12-03T06:30:00.000Z");
  assert.match(p.description ?? "", /charlie:source=sev_1/);
});

test("planner：忽略类别、待确认、过去时间都不出 create", async () => {
  const ignore = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter({ category: "promotion" }) },
    { config, now: () => NOW },
  );
  assert.equal(ignore.action, "ignore");

  const confirm = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter({ needsUserConfirmation: ["时间不明"] }) },
    { config, now: () => NOW },
  );
  assert.equal(confirm.action, "confirm_time");

  const past = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter({ start: "2026-11-01T06:00:00.000Z" }) },
    { config, now: () => NOW },
  );
  assert.equal(past.action, "confirm_time");
});

test("planner：工作时段外不自动出草稿", async () => {
  const p = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter({ start: "2026-12-03T22:00:00.000Z" }) }, // 北京 06:00
    { config, now: () => NOW },
  );
  assert.equal(p.action, "confirm_time");
  assert.match(p.reason, /之外/);
});

test("planner：冲突不覆盖，给备选；cancelled 不算冲突", async () => {
  const busy: BusyItem[] = [{
    summary: "设计评审", start: "2026-12-03T06:00:00.000Z",
    end: "2026-12-03T06:30:00.000Z", status: "confirmed",
  }];
  const conflicted = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter() },
    { config, now: () => NOW, listBusy: async () => busy },
  );
  assert.equal(conflicted.action, "create");
  assert.match(conflicted.reason, /冲突/);
  assert.ok(conflicted.alternatives !== undefined && conflicted.alternatives.length >= 1);

  const cancelled = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter() },
    { config, now: () => NOW, listBusy: async () => [{ ...busy[0]!, status: "cancelled" }] },
  );
  assert.equal(cancelled.reason, "时间合法且无冲突");
});

test("planner：轻微重叠按偏好保留原时间，写明重叠分钟数，不偷偷改期", async () => {
  // 目标 14:00–14:30，忙闲 13:55–14:05 → 重叠 5 分钟
  const busy: BusyItem[] = [{
    summary: "上一场", start: "2026-12-03T05:55:00.000Z",
    end: "2026-12-03T06:05:00.000Z", status: "confirmed",
  }];
  const p = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter() },
    { config, now: () => NOW, listBusy: async () => busy },
  );
  assert.equal(p.action, "create");
  assert.equal(p.start, "2026-12-03T06:00:00.000Z", "原时间不动");
  assert.equal(p.alternatives, undefined, "轻微重叠不给备选");
  assert.match(p.reason, /重叠 5 分钟/);
  assert.match(p.reason, /轻微重叠/);
  assert.match(p.description ?? "", /冲突：与「上一场」重叠 5 分钟/);

  // 偏好改成 offer_alternatives，同样轻微重叠就给备选
  const alt = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter() },
    {
      config: { ...config, minorOverlapPolicy: "offer_alternatives" },
      now: () => NOW,
      listBusy: async () => busy,
    },
  );
  assert.ok(alt.alternatives !== undefined && alt.alternatives.length >= 1);
});

test("planner：忙闲查询失败只出确认，不猜无冲突", async () => {
  const p = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter() },
    { config, now: () => NOW, listBusy: async () => { throw new Error("scope_missing"); } },
  );
  assert.equal(p.action, "confirm_time");
  assert.match(p.reason, /忙闲查询失败/);
});

test("planner：审批回来复用已保存提案，不重新提取", async () => {
  const previous = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter() },
    { config, now: () => NOW },
  );
  const again = await plan(
    { sourceEventId: "s", matterId: "m", matter: matter({ title: "改过的标题" }), previous },
    { config, now: () => NOW },
  );
  assert.equal(again.id, previous.id);
  assert.equal(again.summary, previous.summary);
});
