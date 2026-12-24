/**
 * src/hands/proactive-triggers.test.ts —— 主动触发器管理手（proactive_triggers）的验收。
 *
 * 覆盖：参数校验（时间三选一、url/port/stock/disk 等）、list 只读 1 档、
 * add 出请示卡不写盘 → 批准后重跑落盘、重名拒绝、子任务禁止改、toggle/remove 生效。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { defaultConfig } from "../config.ts";
import { decideApproval, getApproval, listApprovals, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import {
  addAdminTrigger,
  buildAdminTrigger,
  formatAdminTriggerList,
  listAdminTriggers,
  removeAdminTrigger,
  toggleAdminTrigger,
} from "../trigger-admin.ts";
import { createProactiveTriggersHand } from "./proactive-triggers.ts";
import type { HandDeps, HandOutcome } from "./hand.ts";

interface Fixture {
  dir: string;
  triggersPath: string;
  taskId: string;
  deps: HandDeps;
  hand: ReturnType<typeof createProactiveTriggersHand>;
  cleanup: () => void;
}

function fixture(opts: { parentId?: string } = {}): Fixture {
  const tmp = makeTempDb();
  migrate(tmp.db);
  const dir = mkdtempSync(join(tmpdir(), "pt-admin-"));
  const triggersPath = join(dir, "triggers.json");
  const deps: HandDeps = { db: tmp.db, config: defaultConfig() };
  const hand = createProactiveTriggersHand(deps, { triggersPath });
  const taskId = createTask(tmp.db, { intent: "设置提醒" });
  if (opts.parentId !== undefined) {
    createTask(tmp.db, { id: opts.parentId, intent: "父任务" });
    tmp.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(opts.parentId, taskId);
  }
  return {
    dir,
    triggersPath,
    taskId,
    deps,
    hand,
    cleanup: () => {
      tmp.cleanup();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function run(f: Fixture, action: string, params?: Record<string, unknown>): Promise<HandOutcome> {
  return await f.hand.run({ taskId: f.taskId, action, ...(params === undefined ? {} : { params }) });
}

function approve(f: Fixture, approvalId: string): void {
  const row = getApproval(f.deps.db, approvalId);
  assert.ok(row, "审批单要存在");
  decideApproval(f.deps.db, approvalId, { decision: "approved", decidedBy: "cli" });
}

function readList(f: Fixture): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(f.triggersPath, "utf8")) as Array<Record<string, unknown>>;
}

test("buildAdminTrigger：各类型必填/时间三选一/股票规则/磁盘阈值校验", () => {
  const ok = buildAdminTrigger(
    {
      name: "吃药",
      type: "schedule",
      once_at: "2026-12-26 10:00",
      task_template: "提醒我吃药",
    },
    new Date("2026-12-25T01:00:00.000Z"),
  );
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.trigger.type, "schedule");
    assert.deepEqual(ok.trigger.condition, { onceAt: "2026-12-26 10:00" });
    assert.equal(ok.trigger.cooldownSec, 3600);
    assert.equal(ok.trigger.enabled, true);
  }
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ type: "nope", task_template: "x" }, /type 要是/],
    [{ type: "schedule", task_template: "x" }, /其中一种/],
    [{ type: "schedule", task_template: "x", daily_at: ["09:00"], once_at: "2026-12-26 10:00" }, /其中一种/],
    [{ type: "schedule", task_template: "x", daily_at: ["25:00"] }, /daily_at/],
    [{ type: "schedule", task_template: "x", once_at: "2026-02-31 10:00" }, /once_at/],
    [{ type: "schedule", task_template: "x", every_minutes: 1 }, /every_minutes/],
    [{ type: "schedule" }, /task_template/],
    [{ type: "email", task_template: "x", keywords: ["ok", 3] }, /keywords/],
    [{ type: "http_watch", task_template: "x", url: "ftp://x" }, /url/],
    [{ type: "http_watch", task_template: "x", url: "https://x", expect_status: 99 }, /expect_status/],
    [{ type: "port_watch", task_template: "x", port: 70000 }, /port/],
    [{ type: "process_watch", task_template: "x", process: "a.exe", expect: "x" }, /expect/],
    [{ type: "calendar_soon", task_template: "x", lead_minutes: 500 }, /lead_minutes/],
    [{ type: "stock_watch", task_template: "x", rules: [{ symbol: "sh000001" }] }, /rules/],
    [{ type: "stock_watch", task_template: "x", rules: [{ symbol: "bad", above: 1 }] }, /rules/],
    [{ type: "disk_watch", task_template: "x", min_free_gb: 0 }, /min_free_gb/],
    [{ type: "schedule", task_template: "x", once_at: "2026-12-26 10:00", cooldown_sec: -1 }, /cooldown_sec/],
  ];
  for (const [params, expected] of cases) {
    const got = buildAdminTrigger(params);
    assert.equal(got.ok, false, JSON.stringify(params));
    if (!got.ok) assert.match(got.message, expected, JSON.stringify(params));
  }
  const daily = buildAdminTrigger({ type: "schedule", task_template: "x", daily_at: ["09:00", "21:00"] });
  assert.equal(daily.ok, true);
  if (daily.ok) assert.deepEqual(daily.trigger.condition.dailyAt, ["09:00", "21:00"]);
});

test("admin：add/list/toggle/remove 落盘与 .bak 备份；重名拒绝", () => {
  const f = fixture();
  try {
    const added = addAdminTrigger(f.triggersPath, {
      name: "重要邮件",
      type: "email",
      keywords: ["合同", "发票"],
      task_template: "读一下新到的重要邮件",
      cooldown_sec: 600,
    });
    assert.equal(added.ok, true);
    if (!added.ok) throw new Error(added.message);
    assert.equal(added.data.triggers.length, 1);
    assert.equal(added.data.triggers[0]?.type, "email");
    assert.deepEqual(added.data.triggers[0]?.condition.keywords, ["合同", "发票"]);
    assert.equal(existsSync(`${f.triggersPath}.bak`), false, "首次新建没有旧文件可备份");
    const dup = addAdminTrigger(f.triggersPath, { name: "重要邮件", type: "task_failed", task_template: "失败提醒" });
    assert.equal(dup.ok, false);
    if (!dup.ok) assert.match(dup.message, /同名/);
    const toggled = toggleAdminTrigger(f.triggersPath, "1", false);
    assert.equal(toggled.ok, true);
    if (toggled.ok) assert.equal(toggled.data.trigger?.enabled, false);
    assert.equal(existsSync(`${f.triggersPath}.bak`), true, "改已有文件前留 .bak");
    assert.deepEqual(listAdminTriggers(f.triggersPath).map((t) => t.enabled), [false]);
    const removed = removeAdminTrigger(f.triggersPath, "重要邮件");
    assert.equal(removed.ok, true);
    if (removed.ok) assert.equal(removed.data.removed, "重要邮件");
    assert.deepEqual(listAdminTriggers(f.triggersPath), []);
    assert.match(formatAdminTriggerList([]), /没有触发器/);
  } finally {
    f.cleanup();
  }
});

test("手 proactive_triggers：list 只读 1 档；add 出请示卡不写盘，批准后重跑才写入", async () => {
  const f = fixture();
  try {
    writeFileSync(f.triggersPath, "[]", "utf8");
    const before = readFileSync(f.triggersPath, "utf8");
    const empty = await run(f, "list");
    assert.equal(empty.ok, true, empty.text);
    assert.equal(empty.tier, 1);
    assert.match(empty.text, /没有触发器/);
    assert.equal(listApprovals(f.deps.db).length, 0);

    const params = {
      name: "明早交电费",
      type: "schedule",
      once_at: "2026-12-26 10:00",
      task_template: "提醒我交电费",
    };
    const first = await run(f, "add", params);
    assert.equal(first.code, "awaiting_approval", first.text);
    assert.equal(first.tier, 4);
    assert.ok(first.approvalId);
    assert.equal(readFileSync(f.triggersPath, "utf8"), before, "未批准不能写");
    const approval = getApproval(f.deps.db, first.approvalId ?? "");
    assert.equal(approval?.title, "主动触发器改动需要批准");

    approve(f, first.approvalId ?? "");
    const second = await run(f, "add", params);
    assert.equal(second.ok, true, second.text);
    assert.match(second.text, /已新建触发器「明早交电费」/);
    const saved = readList(f);
    assert.equal(saved.length, 1);
    assert.equal(saved[0]?.["type"], "schedule");
    assert.deepEqual((saved[0]?.["condition"] as Record<string, unknown>)["onceAt"], "2026-12-26 10:00");

    const listed = await run(f, "list");
    assert.ok(listed.text.includes("#1 明早交电费（schedule，启用）"), listed.text);

    const remove1 = await run(f, "remove", { key: "#1" });
    assert.equal(remove1.code, "awaiting_approval", remove1.text);
    approve(f, remove1.approvalId ?? "");
    const remove2 = await run(f, "remove", { key: "#1" });
    assert.equal(remove2.ok, true, remove2.text);
    assert.deepEqual(readList(f), []);
  } finally {
    f.cleanup();
  }
});

test("手 proactive_triggers：子任务改触发器被拒", async () => {
  const f = fixture({ parentId: "parent_1" });
  try {
    const blocked = await run(f, "add", {
      name: "子任务不该建",
      type: "task_failed",
      task_template: "失败提醒",
    });
    assert.equal(blocked.ok, false);
    assert.match(blocked.text, /子任务不能改/);
    assert.equal(listApprovals(f.deps.db).length, 0);
  } finally {
    f.cleanup();
  }
});

test("手 proactive_triggers：非法参数不出卡，重名写失败带 errorCode", async () => {
  const f = fixture();
  try {
    const bad = await run(f, "add", { name: "坏触发器", type: "schedule", task_template: "x", daily_at: ["25:00"] });
    assert.equal(bad.ok, false);
    assert.match(bad.text, /daily_at/);
    assert.equal(listApprovals(f.deps.db).length, 0);

    addAdminTrigger(f.triggersPath, { name: "已有", type: "task_failed", task_template: "旧" });
    const dup = await run(f, "add", { name: "已有", type: "task_failed", task_template: "新" });
    assert.equal(dup.ok, false);
    assert.match(dup.text, /同名/);
    assert.equal(listApprovals(f.deps.db).length, 0, "重名在出卡前就被拒");
  } finally {
    f.cleanup();
  }
});
