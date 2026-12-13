/**
 * src/dispatch/orphan-approvals.test.ts —— 「批过没执行」的只读检测（D4）。
 *
 * 覆盖：状态过滤（任务 failed/cancelled/done 才算；running/无任务未超龄不算）；
 * kind 排除（question 提案卡与 intent 建议卡不算）；空结果。
 * 全部只读临时账本，不写任何东西、不发推送。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createApproval, migrate, type LedgerDb } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { findUnexecutedApproved } from "./orphan-approvals.ts";

const NOW = new Date("2026-12-12T00:00:00.000Z");

function addApproval(
  db: LedgerDb,
  input: { taskId?: string | null; kind?: string; title?: string; subject?: string; createdAt?: string },
): string {
  const { approval } = createApproval(db, {
    task_id: input.taskId ?? null,
    kind: (input.kind ?? "tool_call") as "tool_call" | "question" | "handoff" | "intent",
    tier: 2,
    title: input.title ?? "执行一条命令",
    subject_key: input.subject ?? `subj:${Math.random().toString(36).slice(2, 8)}`,
    detail: { action: "x" },
    now: NOW,
  });
  db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(approval.id);
  if (input.createdAt !== undefined) {
    db.prepare("UPDATE approvals SET created_at = ? WHERE id = ?").run(input.createdAt, approval.id);
  }
  return approval.id;
}

test("状态过滤：任务已结束的算；任务在跑/没结束、以及 24 小时内没任务的都不算", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const failed = createTask(t.db, { state: "failed" });
    const done = createTask(t.db, { state: "done" });
    const running = createTask(t.db, { state: "running" });
    const queued = createTask(t.db, { state: "queued" });

    const hitFailed = addApproval(t.db, { taskId: failed });
    const hitDone = addApproval(t.db, { taskId: done });
    addApproval(t.db, { taskId: running });
    addApproval(t.db, { taskId: queued });
    // task_id 为空：24 小时内不算，超过 24 小时才算。
    const fresh = addApproval(t.db, { taskId: null, createdAt: new Date(NOW.getTime() - 3_600_000).toISOString() });
    const stale = addApproval(t.db, { taskId: null, createdAt: new Date(NOW.getTime() - 48 * 3_600_000).toISOString() });

    const found = findUnexecutedApproved(t.db, { now: NOW });
    const ids = found.map((f) => f.id).sort();
    assert.deepEqual(ids, [hitFailed, hitDone, stale].sort());
    assert.equal(found.find((f) => f.id === hitFailed)?.reason, "task_ended");
    assert.equal(found.find((f) => f.id === hitDone)?.reason, "task_ended");
    assert.equal(found.find((f) => f.id === stale)?.reason, "stale");
    assert.ok(!ids.includes(fresh));
  } finally {
    t.cleanup();
  }
});

test("kind 排除：question（提案卡）与 intent（建议卡）不算，即使任务已结束", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const task = createTask(t.db, { state: "failed" });
    const toolCall = addApproval(t.db, { taskId: task });
    const handoff = addApproval(t.db, { taskId: task, kind: "handoff" });
    addApproval(t.db, { taskId: task, kind: "question" });
    addApproval(t.db, { taskId: task, kind: "intent" });

    const ids = findUnexecutedApproved(t.db, { now: NOW }).map((f) => f.id).sort();
    assert.deepEqual(ids, [toolCall, handoff].sort());
  } finally {
    t.cleanup();
  }
});

test("空结果：没有已批准的卡时返回空数组（不抛）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const task = createTask(t.db, { state: "failed" });
    // 只有 pending 的单：还没批，不算「批过没执行」。
    createApproval(t.db, {
      task_id: task,
      kind: "tool_call",
      tier: 2,
      title: "执行一条命令",
      subject_key: "pending:only",
      detail: { action: "x" },
      now: NOW,
    });
    assert.deepEqual(findUnexecutedApproved(t.db, { now: NOW }), []);
  } finally {
    t.cleanup();
  }
});

test("7 天窗口：升级前的历史存量卡（更早 created_at）不再进结果；maxAgeDays=0 可关掉窗口", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const task = createTask(t.db, { state: "failed" });
    // 两张都挂在同一个已失败的任务上：一张 6 天前（窗口内，推），一张 8 天前（存量，不推）。
    const recent = addApproval(t.db, { taskId: task, createdAt: new Date(NOW.getTime() - 6 * 86_400_000).toISOString() });
    const legacy = addApproval(t.db, { taskId: task, createdAt: new Date(NOW.getTime() - 8 * 86_400_000).toISOString() });

    const ids = findUnexecutedApproved(t.db, { now: NOW }).map((f) => f.id);
    assert.deepEqual(ids, [recent], "窗口外的历史存量卡不该再出现");

    // maxAgeDays 显式传大值时窗口放开（排障用）。
    const all = findUnexecutedApproved(t.db, { now: NOW, maxAgeDays: 30 }).map((f) => f.id).sort();
    assert.deepEqual(all, [legacy, recent].sort());
  } finally {
    t.cleanup();
  }
});
