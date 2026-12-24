/**
 * src/proactive/weekly-digest.test.ts —— 每周自动复盘（J5）的测试。
 *
 * 覆盖：周一 09:00 时段判定；账本周报汇总（任务状态/失败分类/子任务成功率/
 * 审批积压/花费最多）与渲染；空周静默；到点推一次、同周不重复、次周再推；
 * 建已完成主动任务 + 结论事件 + 通知 + 状态落盘。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApproval, migrate, openLedger, type LedgerDb } from "../ledger/index.ts";
import { createTask } from "../ledger/test-helpers.ts";
import {
  buildWeeklyDigest,
  formatWeeklyDigest,
  runWeeklyDigest,
  weeklyDigestSlot,
} from "./weekly-digest.ts";

function localDate(y: number, mo: number, d: number, h: number, mi: number): Date {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

interface Fixture {
  db: LedgerDb;
  dir: string;
  cleanup: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "weekly-digest-test-"));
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

test("weekly-digest：周一 09:00 时段判定，周初未到不触发", () => {
  assert.equal(weeklyDigestSlot(localDate(2026, 12, 28, 8, 59)), null, "周一 08:59 还没到 09:00");
  assert.equal(weeklyDigestSlot(localDate(2026, 12, 28, 9, 0)), "2026-12-28");
  assert.equal(weeklyDigestSlot(localDate(2026, 12, 28, 10, 0)), "2026-12-28");
  assert.equal(weeklyDigestSlot(localDate(2026, 12, 30, 15, 0)), "2026-12-28", "同一周仍是同一个周一键");
  assert.equal(weeklyDigestSlot(localDate(2026, 12, 27, 10, 0)), "2026-12-21", "周日归上一个周一");
  assert.equal(weeklyDigestSlot(localDate(2026, 12, 25, 10, 0)), "2026-12-21", "周五归本周一");
});

test("weekly-digest：汇总任务/失败/子任务/审批/花费并渲染，空账本返回空串", () => {
  const f = fixture();
  try {
    assert.equal(formatWeeklyDigest(buildWeeklyDigest(f.db)), "");
    createTask(f.db, { state: "done", intent: "写周报", spent_tokens: 3200 });
    const failId = createTask(f.db, {
      state: "failed",
      intent: "批量整理文件",
      state_reason: "步还没收工，已附收口摘要",
    });
    const subId = createTask(f.db, { state: "failed", intent: "子任务一", state_reason: "denied 拒绝执行" });
    const subDoneId = createTask(f.db, { state: "done", intent: "子任务二" });
    f.db.prepare("UPDATE tasks SET parent_id = ? WHERE id IN (?, ?)").run(failId, subId, subDoneId);
    f.db.prepare("UPDATE tasks SET spent_tokens = 900 WHERE id = ?").run(failId);
    const ap = createApproval(f.db, { tier: 2, title: "发邮件", detail: {}, subject_key: "weekly-test-1" });
    const oldIso = new Date(Date.now() - 20 * 3_600_000).toISOString();
    f.db.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(oldIso, ap.approval.id);

    const d = buildWeeklyDigest(f.db);
    assert.equal(d.tasks.total, 4);
    assert.equal(d.tasks.byState["done"], 2);
    assert.equal(d.tasks.byState["failed"], 2);
    assert.equal(d.tasks.totalSpentTokens, 4100);
    assert.equal(d.tasks.topSpent[0]?.tokens, 3200);
    assert.equal(d.failures.root["step_limit"], 1);
    assert.equal(d.failures.sub["denied"], 1);
    assert.equal(d.subtasks.done, 1);
    assert.equal(d.subtasks.failed, 1);
    assert.equal(d.subtasks.successRatePct, 50);
    assert.equal(d.approvals.pendingNow, 1);
    assert.ok((d.approvals.oldestPendingHours ?? 0) >= 19, String(d.approvals.oldestPendingHours));
    assert.ok(d.suggestions.some((s) => s.includes("步数耗尽")), d.suggestions.join("\n"));
    assert.ok(d.suggestions.some((s) => s.includes("审批卡等了")), d.suggestions.join("\n"));

    const text = formatWeeklyDigest(d);
    assert.ok(text.startsWith("Charlie 周报（最近 7 天，"), text);
    assert.ok(text.includes("任务：新建 4｜done 2｜failed 2"), text);
    assert.ok(text.includes("子任务：done 1｜failed 1｜成功率 50%"), text);
    assert.ok(text.includes("失败分类（主任务 / 子任务）：") && text.includes("- step_limit: 1 / 0"), text);
    assert.ok(text.includes("建议："), text);
  } finally {
    f.cleanup();
  }
});

test("weekly-digest：到点推一次、同周不重复、次周再推，建已完成主动任务", () => {
  const f = fixture();
  try {
    const statePath = join(f.dir, "state", "weekly-digest.json");
    const notices: string[] = [];
    createApproval(f.db, { tier: 1, title: "点个头", detail: {}, subject_key: "weekly-test-2" });
    const early = runWeeklyDigest({ db: f.db, statePath, now: localDate(2026, 12, 28, 8, 0), sendNotice: (t) => notices.push(t) });
    assert.equal(early.status, "skip");
    const first = runWeeklyDigest({ db: f.db, statePath, now: localDate(2026, 12, 28, 9, 5), sendNotice: (t) => notices.push(t) });
    assert.equal(first.status, "sent");
    if (first.status !== "sent") throw new Error("unreachable");
    assert.equal(notices.length, 1);
    assert.ok(first.text.startsWith("Charlie 周报"), first.text);
    const row = f.db.prepare("SELECT state, source, intent FROM tasks WHERE id = ?").get(first.taskId) as
      | { state: string; source: string; intent: string }
      | undefined;
    assert.equal(row?.state, "done");
    assert.equal(row?.source, "proactive");
    assert.ok(row?.intent.startsWith("每周复盘："), row?.intent);
    const ev = f.db
      .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'worker_conclusion'")
      .get(first.taskId) as { payload_json: string } | undefined;
    assert.ok(ev !== undefined && JSON.parse(ev.payload_json).text.includes("Charlie 周报"));
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).lastSlot, "2026-12-28");
    const sameWeek = runWeeklyDigest({ db: f.db, statePath, now: localDate(2026, 12, 31, 12, 0), sendNotice: (t) => notices.push(t) });
    assert.equal(sameWeek.status, "skip");
    if (sameWeek.status === "skip") assert.equal(sameWeek.reason, "already_sent");
    assert.equal(notices.length, 1);
    const nextWeek = runWeeklyDigest({ db: f.db, statePath, now: localDate(2027, 1, 4, 9, 0), sendNotice: (t) => notices.push(t) });
    assert.equal(nextWeek.status, "sent");
    assert.equal(notices.length, 2);
  } finally {
    f.cleanup();
  }
});

test("weekly-digest：空周静默但记本周已推", () => {
  const f = fixture();
  try {
    const statePath = join(f.dir, "state", "weekly-digest.json");
    const notices: string[] = [];
    const res = runWeeklyDigest({ db: f.db, statePath, now: localDate(2026, 12, 28, 9, 0), sendNotice: (t) => notices.push(t) });
    assert.equal(res.status, "empty");
    assert.equal(notices.length, 0);
    assert.equal(JSON.parse(readFileSync(statePath, "utf8")).lastSlot, "2026-12-28");
  } finally {
    f.cleanup();
  }
});
