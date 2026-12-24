/**
 * src/proactive/pending-digest.test.ts —— 「需要你」定时清单的测试。
 *
 * 覆盖：时段判定（09:30 / 18:00 两个时段、同段只推一次、跨日再推）；
 * 账本清单渲染（待审批/卡住/在跑/未读邮件，空清单不打扰）；
 * 运行结果（建已完成主动任务 + 通知 + 状态落盘）；邮件读取失败忽略；
 * ProactiveMonitor 钩子每轮调用且失败不影响触发器。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApproval, migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { createTask } from "../ledger/test-helpers.ts";
import { ProactiveMonitor } from "./index.ts";
import {
  buildPendingDigest,
  formatPendingDigest,
  pendingDigestSlot,
  runPendingDigest,
} from "./pending-digest.ts";

interface Fixture {
  db: LedgerDb;
  dir: string;
  cleanup: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "pending-digest-test-"));
  const db = openLedger(":memory:");
  migrate(db);
  return {
    db,
    dir,
    cleanup: () => {
      try { db.close(); } catch { /* 已关 */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 删不掉就算了 */ }
    },
  };
}

function localDate(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

test("pending-digest：时段判定在两个固定时段，跨日换键", () => {
  assert.equal(pendingDigestSlot(localDate(2026, 12, 25, 9, 29)), null);
  assert.equal(pendingDigestSlot(localDate(2026, 12, 25, 9, 30)), "2026-12-25 09:30");
  assert.equal(pendingDigestSlot(localDate(2026, 12, 25, 12, 0)), "2026-12-25 09:30");
  assert.equal(pendingDigestSlot(localDate(2026, 12, 25, 18, 0)), "2026-12-25 18:00");
  assert.equal(pendingDigestSlot(localDate(2026, 12, 25, 23, 59)), "2026-12-25 18:00");
  assert.equal(pendingDigestSlot(localDate(2026, 12, 26, 9, 31)), "2026-12-26 09:30");
  assert.equal(pendingDigestSlot(localDate(2026, 12, 26, 9, 0), []), null);
});

test("pending-digest：账本清单渲染待批/卡住/在跑/未读邮件，空清单返回空串", () => {
  const f = fixture();
  try {
    assert.equal(formatPendingDigest(buildPendingDigest(f.db, { now: localDate(2026, 12, 25, 9, 30) })), "");
    const waitingId = createTask(f.db, {
      state: "awaiting_approval",
      intent: "修一下构建脚本",
      state_reason: "等你点头",
    });
    const runningId = createTask(f.db, { state: "running", intent: "写周报" });
    createApproval(f.db, {
      tier: 2,
      title: "发邮件给客户",
      detail: { tool: "email" },
      subject_key: "pending-digest-test-1",
    });
    const digest = buildPendingDigest(f.db, {
      now: localDate(2026, 12, 25, 9, 30),
      unreadEmails: [{ subject: "合同确认", from: "客户 <a@example.com>" }],
    });
    assert.deepEqual(digest.counts, { approvals: 1, waitingTasks: 1, activeTasks: 1, unreadEmails: 1 });
    const text = formatPendingDigest(digest);
    assert.ok(text.startsWith("需要你（2026-12-25 09:30）：待批 1、卡住 1、未读邮件 1、在跑 1"), text);
    assert.ok(text.includes("等你点头（1）") && text.includes("发邮件给客户"), text);
    assert.ok(text.includes(`#${waitingId.slice(5, 13)} awaiting_approval 修一下构建脚本（等你点头）`), text);
    assert.ok(text.includes(`#${runningId.slice(5, 13)} running 写周报`), text);
    assert.ok(text.includes("未读邮件（1）") && text.includes("合同确认 — 客户 <a@example.com>"), text);
  } finally {
    f.cleanup();
  }
});

test("pending-digest：到点推一次、同段不重复、下一时段/次日可再推，并建已完成主动任务", async () => {
  const f = fixture();
  try {
    const statePath = join(f.dir, "state", "pending-digest.json");
    const notices: string[] = [];
    createApproval(f.db, {
      tier: 1,
      title: "买咖啡",
      detail: {},
      subject_key: "pending-digest-test-2",
    });
    const before = await runPendingDigest({
      db: f.db, statePath, now: localDate(2026, 12, 25, 8, 0),
      sendNotice: (t) => notices.push(t),
    });
    assert.equal(before.status, "skip");
    const first = await runPendingDigest({
      db: f.db, statePath, now: localDate(2026, 12, 25, 9, 31),
      sendNotice: (t) => notices.push(t),
    });
    assert.equal(first.status, "sent");
    if (first.status !== "sent") throw new Error("unreachable");
    assert.ok(first.text.includes("待批 1"), first.text);
    assert.equal(notices.length, 1);
    const row = f.db
      .prepare("SELECT state, source, intent FROM tasks WHERE id = ?")
      .get(first.taskId) as { state: string; source: string; intent: string } | undefined;
    assert.equal(row?.state, "done");
    assert.equal(row?.source, "proactive");
    assert.ok(row?.intent.startsWith("需要你："), row?.intent);
    const ev = f.db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'worker_conclusion'")
      .get(first.taskId) as { payload_json: string } | undefined;
    assert.ok(ev !== undefined && JSON.parse(ev.payload_json).text.includes("买咖啡"));
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { lastSlot: string };
    assert.equal(state.lastSlot, "2026-12-25 09:30");
    const again = await runPendingDigest({
      db: f.db, statePath, now: localDate(2026, 12, 25, 12, 0),
      sendNotice: (t) => notices.push(t),
    });
    assert.equal(again.status, "skip");
    if (again.status === "skip") assert.equal(again.reason, "already_sent");
    assert.equal(notices.length, 1);
    const evening = await runPendingDigest({
      db: f.db, statePath, now: localDate(2026, 12, 25, 18, 5),
      sendNotice: (t) => notices.push(t),
    });
    assert.equal(evening.status, "sent");
    assert.equal(notices.length, 2);
    const nextDay = await runPendingDigest({
      db: f.db, statePath, now: localDate(2026, 12, 26, 9, 30),
      sendNotice: (t) => notices.push(t),
    });
    assert.equal(nextDay.status, "sent");
    assert.equal(notices.length, 3);
  } finally {
    f.cleanup();
  }
});

test("pending-digest：空清单静默但记时段；未读邮件读取失败被忽略", async () => {
  const f = fixture();
  try {
    const statePath = join(f.dir, "state", "pending-digest.json");
    const notices: string[] = [];
    const logs: string[] = [];
    const empty = await runPendingDigest({
      db: f.db,
      statePath,
      now: localDate(2026, 12, 25, 9, 30),
      listUnreadEmails: async () => { throw new Error("没配邮箱"); },
      sendNotice: (t) => notices.push(t),
      log: (line) => logs.push(line),
    });
    assert.equal(empty.status, "empty");
    assert.equal(notices.length, 0);
    assert.ok(logs.some((l) => l.includes("未读邮件读取失败")), logs.join("\n"));
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).lastSlot, "2026-12-25 09:30");
  } finally {
    f.cleanup();
  }
});

test("pending-digest：ProactiveMonitor 每轮调用钩子，钩子抛错不影响触发器", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pending-digest-hook-"));
  let calls = 0;
  const fired: string[] = [];
  const monitor = new ProactiveMonitor(
    async (t) => { fired.push(t.name); },
    join(dir, "triggers.json"),
    {
      onPendingDigestTick: async () => {
        calls += 1;
        throw new Error("boom");
      },
    },
  );
  try {
    monitor.add({
      name: "测试定时", type: "schedule", enabled: true,
      condition: { everyMinutes: 30 }, taskTemplate: "干活", cooldownSec: 0,
    });
    await monitor.tick();
    assert.equal(calls, 1);
    assert.deepEqual(fired, ["测试定时"]);
  } finally {
    monitor.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
