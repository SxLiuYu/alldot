/**
 * src/dispatch/approved-approvals-prompt.test.ts —— 审批点同意后，本机工人的系统提示词要点名「原样再调一次」。
 *
 * 2026-12-17 真机实测：线上派 phone_task run → 出卡 → 点同意 → 任务重排 → 本机工人新开一轮，
 * 只调了 phone_task list 就收工，还回「卡还在待批」；任务被结算成 done，批准的动作从没执行。
 * 根因：派发器把「已经有人批过了，原样再调一次」拼在 message 里，本机工人只用 extraSystemPrompt
 * 和 task.intent，message 没进来。这里钉住 systemPrompt 会从账本点名已批未用的审批单。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createApproval, getTask, migrate } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { systemPrompt } from "./local-worker.ts";

function addApproval(db: Parameters<typeof createApproval>[0], taskId: string, title: string, status: string): string {
  const { approval } = createApproval(db, {
    task_id: taskId,
    kind: "tool_call",
    tier: 4,
    title,
    subject_key: `subj:${Math.random().toString(36).slice(2, 10)}`,
    detail: { action: "run" },
  });
  db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, approval.id);
  return approval.id;
}

test("已批未用的审批单：系统提示词点名审批单，要工人原样再调一次", () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const taskId = createTask(tmp.db, { intent: "用 phone_task 的 run 动作让手机打开系统设置页面" });
    const task = getTask(tmp.db, taskId);
    assert.ok(task);

    const before = systemPrompt(tmp.db, task, ["practice", "phone", "phone_task"]);
    assert.doesNotMatch(before, /已经有人批过了/);

    const id = addApproval(tmp.db, taskId, "手机任务需要你同意：run", "approved");
    const after = systemPrompt(tmp.db, task, ["practice", "phone", "phone_task"]);
    assert.match(after, /这些动作已经有人批过了/);
    assert.match(after, /原样再调一次/);
    assert.match(after, /手机任务需要你同意：run/);
    assert.ok(after.includes(id), "要点名批单号");
    assert.match(after, /调完就把结果回报出来/);
  } finally {
    tmp.cleanup();
  }
});

test("待批、被拒、别的任务的审批单：都不该冒出「已经有人批过了」", () => {
  const tmp = makeTempDb();
  migrate(tmp.db);
  try {
    const taskId = createTask(tmp.db, { intent: "让手机打开设置" });
    const otherId = createTask(tmp.db, { intent: "别的任务" });
    const task = getTask(tmp.db, taskId);
    assert.ok(task);

    addApproval(tmp.db, taskId, "待批的卡", "pending");
    addApproval(tmp.db, taskId, "被拒的卡", "rejected");
    addApproval(tmp.db, otherId, "别的任务已批的卡", "approved");

    const text = systemPrompt(tmp.db, task, ["practice", "phone_task"]);
    assert.doesNotMatch(text, /已经有人批过了/);
  } finally {
    tmp.cleanup();
  }
});
