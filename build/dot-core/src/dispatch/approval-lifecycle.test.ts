/**
 * 审批卡生命周期：同任务同动作键只留一张 pending、过期/任务终结自动回收、
 * 回收提示合并成单条（不再逐张/「另有 N 张」）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  createApproval,
  getApproval,
  listApprovals,
  migrate,
  queryEvents,
  type LedgerDb,
} from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { pickPushEvents } from "../bridge/push.ts";
import { answerApproval } from "../bridge/approvals.ts";
import {
  APPROVAL_LIFECYCLE_EVENT,
  approvalLifecycleNotice,
  reconcileApprovalLifecycle,
} from "./approval-lifecycle.ts";

const NOW = new Date("2026-12-18T10:00:00.000Z");

function temp(): ReturnType<typeof makeTempDb> {
  const t = makeTempDb();
  migrate(t.db);
  return t;
}

function pendingApproval(
  db: LedgerDb,
  input: {
    taskId?: string | null;
    subject: string;
    title?: string;
    askOnceKey?: string;
    kind?: "tool_call" | "question" | "handoff" | "intent";
    now?: Date;
    ttlMs?: number;
  },
): string {
  const { approval } = createApproval(db, {
    task_id: input.taskId ?? null,
    kind: input.kind ?? "tool_call",
    tier: 4,
    title: input.title ?? "执行一条命令",
    detail: { question: "允许吗", ...(input.askOnceKey === undefined ? {} : { ask_once_key: input.askOnceKey }) },
    subject_key: input.subject,
    ...(input.askOnceKey === undefined ? {} : { ask_once_key: input.askOnceKey }),
    now: input.now ?? NOW,
    ttlMs: input.ttlMs ?? 24 * 3600_000,
  });
  return approval.id;
}

test("同一任务同一动作键只保留一张 pending：不同 subject_key 也复用已有 pending", () => {
  const t = temp();
  try {
    const taskId = createTask(t.db, { state: "running" });
    const first = createApproval(t.db, {
      task_id: taskId,
      kind: "tool_call",
      tier: 4,
      title: "执行脚本",
      detail: { action: "run" },
      subject_key: "a:1",
      ask_once_key: "exec#run",
      now: NOW,
    });
    const second = createApproval(t.db, {
      task_id: taskId,
      kind: "tool_call",
      tier: 4,
      title: "执行脚本（参数不同）",
      detail: { action: "run" },
      subject_key: "a:2",
      ask_once_key: "exec#run",
      now: NOW,
    });
    assert.equal(first.reused, false);
    assert.equal(second.reused, true, "同任务同动作键第二张必须复用");
    assert.equal(second.approval.id, first.approval.id);
    const pending = listApprovals(t.db, { task_id: taskId, status: "pending" });
    assert.equal(pending.length, 1, "只能留一张 pending 卡");

    // 另一个动作键/另一个任务仍可各有一张 pending。
    const otherKey = createApproval(t.db, {
      task_id: taskId,
      kind: "tool_call",
      tier: 4,
      title: "另一个动作",
      detail: {},
      subject_key: "a:3",
      ask_once_key: "exec#other",
      now: NOW,
    });
    assert.equal(otherKey.reused, false);
    const otherTask = createTask(t.db, { state: "running" });
    createApproval(t.db, {
      task_id: otherTask,
      kind: "tool_call",
      tier: 4,
      title: "别的任务同一动作",
      detail: {},
      subject_key: "b:1",
      ask_once_key: "exec#run",
      now: NOW,
    });
    assert.equal(listApprovals(t.db, { status: "pending" }).length, 3);
  } finally {
    t.cleanup();
  }
});

test("生命周期回收：过期的 expired、任务已结束的 pending 作废、批过没执行与重复 pending 回收", () => {
  const t = temp();
  try {
    const done = createTask(t.db, { state: "done" });
    const failed = createTask(t.db, { state: "failed" });
    const running = createTask(t.db, { state: "running" });

    const dueId = pendingApproval(t.db, { taskId: running, subject: "s:due", ttlMs: -60_000, now: NOW });
    const endedId = pendingApproval(t.db, { taskId: done, subject: "s:ended" });
    const runningId = pendingApproval(t.db, { taskId: running, subject: "s:running" });

    const orphanApprovedId = pendingApproval(t.db, {
      taskId: failed,
      subject: "s:approved",
      title: "批过没执行",
    });
    t.db.prepare("UPDATE approvals SET status = 'approved', decided_by = 'cli' WHERE id = ?").run(orphanApprovedId);

    // 遗留的同任务同动作键重复 pending：直接插第二条（绕过建单去重）。
    const dupFirst = pendingApproval(t.db, { taskId: running, subject: "s:dup1", askOnceKey: "exec#dup" });
    const dupSecond = pendingApproval(t.db, { taskId: running, subject: "s:dup2", askOnceKey: "exec#dup" });
    t.db
      .prepare(
        `INSERT INTO approvals (id, task_id, step_id, kind, tier, title, detail_json, subject_key,
           status, decided_by, decision_note, pending_until, created_at, decided_at, executed_at)
         VALUES (?, ?, NULL, 'tool_call', 4, '重复卡', ?, ?, 'pending', NULL, NULL, ?, ?, NULL, NULL)`,
      )
      .run(
        "apv_legacy_dup",
        running,
        JSON.stringify({ ask_once_key: "exec#dup" }),
        "s:dup3",
        "2026-12-19T10:00:00.000Z",
        "2026-12-18T11:00:00.000Z",
      );

    const result = reconcileApprovalLifecycle(t.db, NOW);
    assert.ok(result.expired >= 1, `过期卡要回收：${JSON.stringify(result)}`);
    assert.equal(getApproval(t.db, dueId)?.status, "expired");
    assert.equal(getApproval(t.db, endedId)?.status, "revoked", "任务结束的 pending 要作废");
    assert.equal(getApproval(t.db, runningId)?.status, "pending", "任务还在跑的卡不能动");
    assert.equal(getApproval(t.db, orphanApprovedId)?.status, "revoked", "批过没执行要回收");
    assert.equal(dupSecond, dupFirst, "建单入口直接复用同类 pending，不产生第二张");
    assert.equal(getApproval(t.db, dupFirst)?.status, "pending", "同类保留最早一张");
    assert.equal(getApproval(t.db, "apv_legacy_dup")?.status, "revoked", "遗留的同任务同类重复卡回收");

    assert.equal(
      listApprovals(t.db, { status: "pending" }).length,
      2,
      "只该剩 running 任务下的两张（普通 + 保留的一张同类）",
    );

    const events = queryEvents(t.db, { type: APPROVAL_LIFECYCLE_EVENT, limit: 10 });
    assert.equal(events.length, 1, "一轮回收只落一条合并事件");
    const payload = JSON.parse(events[0]?.payload_json ?? "{}") as { count?: number };
    assert.ok((payload.count ?? 0) >= 4, `合并事件要带回收总数：${events[0]?.payload_json}`);

    // 幂等：没有新的失效卡就不再落事件。
    const again = reconcileApprovalLifecycle(t.db, NOW);
    assert.equal(again.ids.length, 0);
    assert.equal(queryEvents(t.db, { type: APPROVAL_LIFECYCLE_EVENT, limit: 10 }).length, 1);
  } finally {
    t.cleanup();
  }
});

test("回收提示合并为单条：5 张失效卡只产出一条合并提示，不逐张列标题、不出现「另有 N 张」", () => {
  const t = temp();
  try {
    const failed = createTask(t.db, { state: "failed" });
    for (let i = 0; i < 5; i++) {
      pendingApproval(t.db, { taskId: failed, subject: `s:many-${i}`, title: `第 ${i + 1} 张敏感标题` });
    }
    const rec = reconcileApprovalLifecycle(t.db, NOW);
    assert.equal(rec.taskEnded + rec.approvedUnexecuted + rec.expired + rec.duplicates, 5);

    const events = pickPushEvents(t.path, NOW, undefined, undefined, undefined, {
      approvalLifecycleEnabled: true,
    }).filter((e) => e.key.startsWith("approval_cleanup:"));
    assert.equal(events.length, 1, `5 张卡只能合并成 1 条提示：${JSON.stringify(events.map((e) => e.key))}`);
    const text = events[0]?.text ?? "";
    assert.match(text, /已自动回收 5 张失效的审批卡/);
    assert.equal(text.includes("敏感标题"), false, `不逐张列卡标题：${text}`);
    assert.equal(text.includes("另有"), false, `不出现「另有 N 张」：${text}`);
    assert.match(approvalLifecycleNotice({
      count: 2,
      expired: 1,
      task_ended: 1,
      approved_unexecuted: 0,
      duplicates: 0,
      approval_ids: ["a", "b"],
    }), /过期 1 张、任务已结束 1 张/);
  } finally {
    t.cleanup();
  }
});

test("没有失效卡时不产出清理提示（不打扰）", () => {
  const t = temp();
  try {
    const running = createTask(t.db, { state: "running" });
    pendingApproval(t.db, { taskId: running, subject: "s:ok" });
    const rec = reconcileApprovalLifecycle(t.db, NOW);
    assert.equal(rec.ids.length, 0);
    const events = pickPushEvents(t.path, NOW, undefined, undefined, undefined, {
      approvalLifecycleEnabled: true,
    }).filter((e) => e.key.startsWith("approval_cleanup:"));
    assert.deepEqual(events, []);
  } finally {
    t.cleanup();
  }
});


test("用户点旧卡只回那一张的一句话（不再逐张重念同批失效卡），任务已结束当场作废", () => {
  const t = temp();
  try {
    const failed = createTask(t.db, { state: "failed" });
    const ids = Array.from({ length: 13 }, (_, i) =>
      pendingApproval(t.db, { taskId: failed, subject: `s:old-${i}`, title: `旧卡 ${i + 1}` }),
    );

    // 还没等到生命周期扫描时点其中一张：当场作废，回包只讲这一张，不重念同批 12 张。
    const clicked = answerApproval(t.path, ids[0]!, "agree", NOW);
    assert.equal(clicked.ok, false);
    assert.equal(clicked.status, 409);
    assert.equal(clicked.error, "expired");
    assert.match(clicked.message, /任务已经结束/);
    assert.equal(clicked.message.includes("另有"), false, `点击回包不该重念同批失效卡：${clicked.message}`);
    assert.equal(getApproval(t.db, ids[0]!)?.status, "revoked");

    // 生命周期统一回收其余 12 张：只落一条合并事件、推送只出一条提示。
    const rec = reconcileApprovalLifecycle(t.db, NOW);
    assert.equal(rec.taskEnded, 12);
    const events = pickPushEvents(t.path, NOW, undefined, undefined, undefined, {
      approvalLifecycleEnabled: true,
    }).filter((e) => e.key.startsWith("approval_cleanup:"));
    assert.equal(events.length, 1);
    assert.match(events[0]?.text ?? "", /已自动回收 12 张失效的审批卡/);

    // 再点已回收的旧卡：仍只一条人话提示，不逐张报错、不露英文状态。
    const again = answerApproval(t.path, ids[1]!, "agree", NOW);
    assert.equal(again.ok, false);
    assert.equal(again.error, "expired");
    assert.match(again.message, /已经失效/);
    assert.equal(again.message.includes("revoked"), false);
  } finally {
    t.cleanup();
  }
});
