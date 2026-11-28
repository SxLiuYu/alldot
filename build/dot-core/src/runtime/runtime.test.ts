import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  beginStep,
  createTask,
  getStep,
  getTask,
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

test("预算 80% 提醒一次、100% 暂停且花费落账", () => {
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
    assert.equal(task.state, "paused");
    assert.equal(task.state_reason, "budget_exhausted");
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
