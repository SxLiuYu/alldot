/**
 * execution.test.ts —— GovernedExecutor 的自动同意与请示卡文案。
 *
 * 背景（2026-12-10 晚真机投诉）：无头 ZCode 工人跑晨报任务，每步弹一张卡，卡上只有
 * 「允许这一步吗：需要人工决定」，事由全空；而且 tier ≤ auto_approve_max_tier 也照弹。
 * 这里钉住：4 档 + 上限 4 直接放行不建卡（tool_decision=auto_approved）；上限 3 照常
 * 建卡；5 档交还人手不受自动同意影响；卡片 title 说人话、question 带判档事由；四类
 * 敏感数据不吃自动同意；getter 越界按 clamp 0..4。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createTask, listApprovals, migrate, openLedger } from "../ledger/index.ts";
import { judgeTier } from "../gate/judge.ts";
import type { TierVerdict } from "../gate/types.ts";
import { approvalDetail, ApprovalService } from "./approval-service.ts";
import { GovernedExecutor, humanAskTitle } from "./execution.ts";
import { FakeExecutionAdapter } from "./fake-adapters.ts";

function fixture(autoApproveMaxTier?: () => number) {
  const dir = mkdtempSync(join(tmpdir(), "dot-exec-test-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const task = createTask(db, {
    intent: "execution test",
    declared: { workspace: dir },
    source: "test",
    state: "running",
  });
  const approvals = new ApprovalService(db, { inlineWaitMs: 5, pollMs: 1 });
  const executor = new GovernedExecutor(db, {
    snapshotsRoot: join(dir, "snapshots"),
    approvalService: approvals,
    ...(autoApproveMaxTier === undefined ? {} : { autoApproveMaxTier }),
  });
  const browser = new FakeExecutionAdapter("logged_browser");
  executor.registerAdapter(browser);
  return {
    dir, db, task, executor, browser,
    cleanup: () => { db.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}

/** 4 档 ask 的固定形状（runtime.test.ts 同款：submit 落不可逆 → 4 档）。 */
function tier4Call(f: ReturnType<typeof fixture>) {
  return {
    taskId: f.task.id, tool: "logged_browser", action: "submit",
    args: { action: "submit" }, workspace: f.dir, approvalWaitMs: 0,
  };
}

test("tier4 + 自动同意上限 4：直接放行不建卡，tool_decision=auto_approved", async () => {
  const f = fixture(() => 4);
  try {
    const result = await f.executor.execute(tier4Call(f));
    assert.equal(result.ok, true, result.text);
    assert.equal(result.decision, "auto_approved");
    assert.equal(result.approvalId, null);
    assert.notEqual(result.stepId, null, "步骤记账不能少");
    assert.equal(listApprovals(f.db, { task_id: f.task.id }).length, 0, "自动放行不该建审批卡");
    const ev = f.db.prepare(
      "SELECT payload_json FROM events WHERE type='tool_decision' AND task_id=? ORDER BY seq DESC LIMIT 1",
    ).get(f.task.id) as { payload_json: string };
    assert.match(ev.payload_json, /"decision":"auto_approved"/);
    assert.equal(f.browser.callCount, 1);
  } finally { f.cleanup(); }
});

test("自动同意上限 3：4 档照常出卡", async () => {
  const f = fixture(() => 3);
  try {
    const result = await f.executor.execute(tier4Call(f));
    assert.equal(result.decision, "pending");
    assert.ok(result.approvalId);
    assert.equal(listApprovals(f.db, { task_id: f.task.id }).length, 1);
    assert.equal(f.browser.callCount, 0);
  } finally { f.cleanup(); }
});

test("5 档交还人手不受自动同意影响", async () => {
  const f = fixture(() => 4);
  try {
    const result = await f.executor.execute({
      taskId: f.task.id, tool: "browser", action: "password",
      args: {}, workspace: f.dir, approvalWaitMs: 0,
    });
    assert.equal(result.decision, "human");
    assert.equal(f.browser.callCount, 0);
    const rows = listApprovals(f.db, { task_id: f.task.id });
    assert.equal(rows.length, 1);
    assert.equal(approvalDetail(rows[0]).question, "这一步你来");
  } finally { f.cleanup(); }
});

test("ask 卡片 title 说人话，question 带判档事由", async () => {
  const f = fixture(() => 0);
  try {
    // 用非安全模块的内联 python：纯 print(1) 已在档位处判低危放行、不再出卡。
    const command = "python -c \"import os; print(os.getcwd())\"";
    // 自我验证判档，别猜
    const verdict = judgeTier({ tool: "exec", action: "exec", command, workspace: f.dir });
    assert.equal(verdict.tier, 4);
    const r1 = await f.executor.execute({
      taskId: f.task.id, tool: "exec", action: "exec", command,
      args: { command }, workspace: f.dir, approvalWaitMs: 0,
    });
    assert.equal(r1.decision, "pending");
    assert.ok(r1.approvalId);
    const row1 = f.executor.getApproval(r1.approvalId);
    assert.ok(row1);
    const card1 = approvalDetail(row1);
    assert.equal(card1.title, "要执行：python -c \"import os; print(os.getcwd())\"");
    assert.equal(card1.question, `允许这一步吗：${verdict.reason}`);
    assert.notEqual(card1.question, "允许这一步吗：需要人工决定");

    const r2 = await f.executor.execute({
      taskId: f.task.id, tool: "files", action: "write",
      args: { path: "report.md", content: "x" }, workspace: f.dir, inWorkspace: false, approvalWaitMs: 0,
    });
    assert.equal(r2.decision, "pending");
    assert.ok(r2.approvalId);
    const row2 = f.executor.getApproval(r2.approvalId);
    assert.ok(row2);
    const card2 = approvalDetail(row2);
    assert.equal(card2.title, "要写文件：report.md");
  } finally { f.cleanup(); }
});

test("humanAskTitle：命令取前 80 字，路径说成要写文件", () => {
  assert.equal(
    humanAskTitle({ taskId: "t", tool: "exec", action: "exec", command: "npm run build" }, {}),
    "要执行：npm run build",
  );
  assert.equal(
    humanAskTitle({ taskId: "t", tool: "files", action: "write" }, { path: "a/b.md" }),
    "要写文件：a/b.md",
  );
  const long = "x".repeat(120);
  assert.equal(humanAskTitle({ taskId: "t", tool: "exec", action: "exec", command: long }, {}).length, "要执行：".length + 80);
});

test("四类敏感数据不吃自动同意（与本地工人 forcedAlways 同口径）", async () => {
  const f = fixture(() => 4);
  try {
    const verdictOverride: TierVerdict = {
      tier: 4,
      reason: "敏感数据类别 chat_db：改写之前先批准",
      rule: "sensitive_data_class",
      handling: "ask",
      sideEffect: "unknown",
      judgeNeeded: true,
      dataClass: "chat_db",
    };
    const result = await f.executor.execute({
      taskId: f.task.id, tool: "files", action: "write",
      args: { path: "Msg/Chat.db", content: "x" }, workspace: f.dir,
      verdictOverride, approvalWaitMs: 0,
    });
    assert.equal(result.decision, "pending", "敏感数据必须出卡，不许自动同意");
    assert.ok(result.approvalId);
  } finally { f.cleanup(); }
});

test("自动同意上限 getter 越界按 clamp 0..4：9 当 4 用", async () => {
  const f = fixture(() => 9);
  try {
    const result = await f.executor.execute(tier4Call(f));
    assert.equal(result.decision, "auto_approved");
    assert.equal(f.browser.callCount, 1);
  } finally { f.cleanup(); }
});
