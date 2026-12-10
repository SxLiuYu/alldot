import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  beginStep,
  closeOrphanedExecutingApprovals,
  computeSubjectKey,
  createApproval,
  createTask,
  decideApproval,
  getStep,
  getTask,
  listApprovals,
  markApprovalExecuting,
  migrate,
  openLedger,
  recordSpend,
  sumSpend,
} from "../ledger/index.ts";
import { judgeTier } from "../gate/judge.ts";
import { ApprovalService } from "./approval-service.ts";
import { GovernedExecutor } from "./execution.ts";
import { FakeExecutionAdapter } from "./fake-adapters.ts";

function fixture(budgetTokens = 100_000) {
  const dir = mkdtempSync(join(tmpdir(), "dot-runtime-test-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const task = createTask(db, {
    intent: "runtime test",
    declared: { workspace: dir },
    source: "test",
    state: "running",
    budget_tokens: budgetTokens,
  });
  const approvals = new ApprovalService(db, { inlineWaitMs: 5, pollMs: 1 });
  const executor = new GovernedExecutor(db, { snapshotsRoot: join(dir, "snapshots"), approvalService: approvals });
  const browser = new FakeExecutionAdapter("logged_browser");
  executor.registerAdapter(browser);
  return {
    dir, db, task, executor, browser,
    cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("六档关键边界与执行性语法", () => {
  assert.equal(judgeTier({ tool: "read", action: "read", args: { path: "a" } }).tier, 1);
  assert.equal(judgeTier({ tool: "write", action: "write", args: { path: "a" }, workspace: "/tmp" }).tier, 2);
  assert.equal(judgeTier({ tool: "logged_browser", action: "navigate" }).tier, 3);
  assert.equal(judgeTier({ tool: "logged_browser", action: "submit", reversible: false }).tier, 4);
  assert.equal(judgeTier({ tool: "browser", action: "password" }).tier, 5);
  assert.equal(judgeTier({ tool: "exec", action: "exec", command: "rm -rf /tmp/x" }).tier, 6);
  for (const command of ["node -c x", "node --eval x", "node -Command x", "node x | cat", "node x && cat y", "node `x`"]) {
    assert.notEqual(judgeTier({ tool: "exec", action: "exec", command, workspace: "/tmp" }).tier, 2, command);
  }
});

test("审批双击只条件更新一次，批准后同一调用执行一次", async () => {
  const f = fixture();
  try {
    const call = {
      taskId: f.task.id, tool: "logged_browser", action: "submit",
      args: { action: "submit" }, workspace: f.dir, approvalWaitMs: 0,
    };
    const pending = await f.executor.execute(call);
    assert.equal(pending.decision, "pending");
    const id = pending.approvalId;
    assert.ok(id);
    assert.equal(f.executor.approvals.decide(id, "approved"), true);
    assert.equal(f.executor.approvals.decide(id, "approved"), false);
    const task = getTask(f.db, f.task.id);
    assert.ok(task);
    const executed = await f.executor.execute({ ...call, runEpoch: task.run_epoch });
    assert.equal(executed.ok, true, executed.text);
    assert.equal(f.browser.callCount, 1);
  } finally { f.cleanup(); }
});

test("预算 80% 提醒一次、100% 只记一笔不再暂停（2026-12-09 不设预算），花费照落账", () => {
  const f = fixture(1000);
  try {
    recordSpend(f.db, { task_id: f.task.id, input_tokens: 300, output_tokens: 100 });
    recordSpend(f.db, { task_id: f.task.id, input_tokens: 300, output_tokens: 100 });
    const notified = f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='budget_80_notified'").get() as { n: number };
    assert.equal(notified.n, 1);
    recordSpend(f.db, { task_id: f.task.id, input_tokens: 200, output_tokens: 0 });
    assert.equal(sumSpend(f.db, f.task.id), 1000);
    const task = getTask(f.db, f.task.id);
    assert.ok(task);
    assert.equal(task.state, "running", "预算到顶不许掐停任务");
    assert.notEqual(task.state_reason, "budget_exhausted");
    const noted = f.db.prepare("SELECT COUNT(*) n FROM events WHERE type='budget_over_100_noted'").get() as { n: number };
    assert.equal(noted.n, 1);
  } finally { f.cleanup(); }
});

test("steps.parent_id 可持久化并进入行快照", () => {
  const f = fixture();
  try {
    const step = beginStep(f.db, {
      task_id: f.task.id, run_epoch: 0, kind: "tool", tool: "files",
      parent_id: "parent-call-1", subject_key: "child:1", side_effect: "safe", tier: 1,
    });
    const saved = getStep(f.db, step.id);
    assert.ok(saved);
    assert.equal(saved.parent_id, "parent-call-1");
    const event = f.db.prepare("SELECT payload_json FROM events WHERE type='step_started' AND task_id=? ORDER BY seq DESC LIMIT 1").get(f.task.id) as { payload_json: string };
    assert.ok(event);
    assert.match(event.payload_json, /parent_id/);
  } finally { f.cleanup(); }
});

test("孤儿 failed 审批（orphaned_execution:）允许同 subject_key 重新出单", async () => {
  const f = fixture();
  try {
    const args = { action: "submit" };
    const subjectKey = computeSubjectKey(f.task.id, "logged_browser", { action: "submit", args });
    const oldRow = createApproval(f.db, {
      task_id: f.task.id, subject_key: subjectKey, tier: 4,
      title: "旧单", detail: {},
    });
    const old = oldRow.approval.id;
    f.db.prepare(
      "UPDATE approvals SET status = 'failed', decision_note = ? WHERE id = ?",
    ).run("orphaned_execution:unknown", old);

    const call = {
      taskId: f.task.id, tool: "logged_browser", action: "submit",
      args, workspace: f.dir, approvalWaitMs: 0,
    };
    const result = await f.executor.execute(call);
    assert.notEqual(result.decision, "rejected", "不该被终态审批挡回");
    assert.ok(result.approvalId, "应产生新审批单");
    assert.notEqual(result.approvalId, old, "必须是一张新单");
    const rows = listApprovals(f.db, { task_id: f.task.id });
    const fresh = rows.find((r) => r.id === result.approvalId);
    assert.equal(fresh?.subject_key, subjectKey);
    assert.equal(fresh?.status, "pending");
  } finally { f.cleanup(); }
});

test("孤儿 sweep 关单后，同 subject_key 能重新出卡（走真 db，非手工 UPDATE）", async () => {
  const f = fixture();
  try {
    const args = { action: "submit" };
    const subjectKey = computeSubjectKey(f.task.id, "logged_browser", { action: "submit", args });
    const { approval } = createApproval(f.db, {
      task_id: f.task.id, subject_key: subjectKey, tier: 4,
      title: "崩溃前的旧卡", detail: {}, now: new Date(Date.now() - 40 * 60_000),
    });
    const old = approval.id;
    decideApproval(f.db, old, { decision: "approved", decidedBy: "cli" });
    assert.equal(markApprovalExecuting(f.db, old), true);
    // 把 executing_at 退回 40 分钟前，模拟进程崩在半路；锁表里没有 task:<id> 锁。
    f.db.prepare("UPDATE approvals SET executing_at = ? WHERE id = ?").run(
      new Date(Date.now() - 40 * 60_000).toISOString(), old,
    );
    const closed = closeOrphanedExecutingApprovals(f.db, new Date());
    assert.deepEqual(closed, [old]);
    assert.equal(listApprovals(f.db, { task_id: f.task.id }).find((r) => r.id === old)?.status, "failed");

    const call = {
      taskId: f.task.id, tool: "logged_browser", action: "submit",
      args, workspace: f.dir, approvalWaitMs: 0,
    };
    const result = await f.executor.execute(call);
    assert.notEqual(result.decision, "rejected", "孤儿单已关，不该永久挡住同动作");
    assert.ok(result.approvalId, "应产生新审批单");
    assert.notEqual(result.approvalId, old, "必须是新单，不能复用旧 executing 单");
    const fresh = listApprovals(f.db, { task_id: f.task.id }).find((r) => r.id === result.approvalId);
    assert.equal(fresh?.subject_key, subjectKey);
    assert.equal(fresh?.status, "pending");
  } finally { f.cleanup(); }
});

test("普通终态 failed 审批仍挡回同一动作", async () => {
  const f = fixture();
  try {
    const args = { action: "submit" };
    const subjectKey = computeSubjectKey(f.task.id, "logged_browser", { action: "submit", args });
    const oldRow = createApproval(f.db, {
      task_id: f.task.id, subject_key: subjectKey, tier: 4,
      title: "旧单", detail: {},
    });
    const old = oldRow.approval.id;
    f.db.prepare("UPDATE approvals SET status = 'failed', decision_note = ? WHERE id = ?").run("用户拒绝", old);
    const call = {
      taskId: f.task.id, tool: "logged_browser", action: "submit",
      args, workspace: f.dir, approvalWaitMs: 0,
    };
    const result = await f.executor.execute(call);
    assert.equal(result.decision, "rejected");
    assert.equal(result.approvalId, old);
  } finally { f.cleanup(); }
});
