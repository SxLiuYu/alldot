/**
 * src/ledger/ledger-records.test.ts —— 其余九张表的写入口（后面五个模块全靠这一层）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  acquireLock,
  beginStep,
  cancelTask,
  claimTask,
  closeOrphanedExecutingApprovals,
  computeSubjectKey,
  createApproval,
  createMilestone,
  createPlan,
  createSnapshot,
  createTask,
  decideApproval,
  deleteArtifacts,
  expireDueApprovals,
  getArtifact,
  getTask,
  getLock,
  isApprovalStatus,
  LedgerError,
  latestPlan,
  listApprovals,
  listArtifacts,
  listDecisions,
  listMilestones,
  listOpenApprovals,
  listSnapshots,
  listSpend,
  listTasks,
  listWorkers,
  makeBlockedOn,
  markApprovalExecuted,
  markApprovalExecuting,
  migrate,
  openLedger,
  parseBlockedOn,
  putArtifact,
  queryEvents,
  recordDecision,
  recordSpend,
  revokeApproval,
  setTaskState,
  sumSpend,
  updateMilestone,
  upsertSpend,
  upsertWorker,
  verifyChain,
  verifyStepsChain,
} from "./index.ts";
import { countRows, makeTempDb } from "./test-helpers.ts";

test("subject_key：参数键序不影响结果，换任务就换键", () => {
  const a = computeSubjectKey("T1", "desktop", { z: 1, a: 2 });
  const b = computeSubjectKey("T1", "desktop", { a: 2, z: 1 });
  const c = computeSubjectKey("T2", "desktop", { a: 2, z: 1 });
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test("blocked_on：写进去能原样解析回来，坏内容返回 null", () => {
  const text = makeBlockedOn({
    type: "human",
    reason: "unknown_side_effect",
    approval_ids: ["apv_1"],
    step_ids: ["step_1"],
  });
  const parsed = parseBlockedOn(text);
  assert.equal(parsed?.type, "human");
  assert.deepEqual(parsed?.approval_ids, ["apv_1"]);
  assert.equal(parseBlockedOn("not json"), null);
  assert.equal(parseBlockedOn(JSON.stringify({ type: "weird" })), null);
});

test("tasks：建、查、列、改状态、取消都走账本入口并上链", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const task = createTask(t.db, {
      intent: "整理桌面截图",
      declared: { scope: ["C:/Users/user/Desktop/截图"] },
      source: "dsbot",
      source_ref: { bot: "chief", chat: "c1" },
      budget_tokens: 2_000_000,
    });
    assert.equal(task.state, "queued");
    assert.equal(task.run_epoch, 0);

    assert.equal(getTask(t.db, task.id)?.intent, "整理桌面截图");
    assert.equal(listTasks(t.db, { state: "queued" }).length, 1);
    assert.equal(listTasks(t.db, { state: ["running", "done"] }).length, 0);

    const running = setTaskState(t.db, task.id, "running", {
      reason: "started",
      expect: ["queued"],
    });
    assert.equal(running?.state, "running");

    // 条件不满足时不改也不抛
    assert.equal(setTaskState(t.db, task.id, "done", { expect: ["queued"] }), null);
    assert.equal(getTask(t.db, task.id)?.state, "running");

    const cancelled = cancelTask(t.db, task.id);
    assert.equal(cancelled?.state, "cancelled");

    assert.equal(verifyChain(t.db).ok, true);
    const types = (
      t.db.prepare("SELECT type FROM events ORDER BY seq ASC").all() as Array<{ type?: string }>
    ).map((r) => String(r.type));
    assert.deepEqual(types, ["task_created", "task_state_changed", "task_state_changed"]);
  } finally {
    t.cleanup();
  }
});

test("claimTask：delegate 后台子任务永不领，返回 delegate_child 且不动锁", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { declared: {}, id: "parent_1", intent: "父任务", source: "dsbot" });
    const child = createTask(t.db, {
      declared: {},
      id: "child_delegate",
      parent_id: parent.id,
      intent: "后台调研",
      source: "delegate",
    });
    const claim = claimTask(t.db, child.id, {
      workerId: "w1",
      sessionKey: `task:${child.id}`,
    });
    assert.equal(claim.claimed, false);
    assert.equal(claim.reason, "delegate_child");
    assert.equal(claim.task?.state, "queued");
    assert.equal(claim.worker, null);
    assert.equal(claim.lock, null);
    assert.equal(claim.heldBy, null);
    assert.equal(getLock(t.db, `task:${child.id}`), null, "兜底闸在抢锁前，不该留下锁");
    assert.equal(getTask(t.db, child.id)?.state, "queued");

    // 对照：普通任务照常领得到。
    const normal = createTask(t.db, { declared: {}, id: "normal_1", intent: "普通任务", source: "dsbot", parent_id: parent.id });
    const ok = claimTask(t.db, normal.id, { workerId: "w2", sessionKey: `task:${normal.id}` });
    assert.equal(ok.claimed, true);
    assert.equal(ok.reason, "claimed");
    assert.equal(getTask(t.db, normal.id)?.state, "running");
  } finally {
    t.cleanup();
  }
});

test("listTasks：excludeSources 在 SQL 层排除 source，且不受 limit 欠采样影响", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    createTask(t.db, { declared: {}, id: "delegate_1", intent: "子任务一", source: "delegate" });
    createTask(t.db, { declared: {}, id: "dsbot_1", intent: "普通一", source: "dsbot" });
    createTask(t.db, { declared: {}, id: "delegate_2", intent: "子任务二", source: "delegate" });
    createTask(t.db, { declared: {}, id: "dsbot_2", intent: "普通二", source: "dsbot" });

    const all = listTasks(t.db, { state: "queued" }).map((r) => r.id);
    assert.deepEqual(all.sort(), ["delegate_1", "delegate_2", "dsbot_1", "dsbot_2"]);
    const filtered = listTasks(t.db, { state: "queued", excludeSources: ["delegate"], newestFirst: false, limit: 2 }).map((r) => r.id);
    assert.deepEqual(filtered, ["dsbot_1", "dsbot_2"], "两个普通任务都在 limit=2 内返回");
    const bySource = listTasks(t.db, { state: "queued", source: "delegate", excludeSources: ["delegate"] });
    assert.equal(bySource.length, 0);
  } finally {
    t.cleanup();
  }
});

test("approvals：同 subject_key 复用活动单；条件更新只成功一次；一次性消耗", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "建文件夹", declared: {}, source: "dsbot" }).id;
    const subject = computeSubjectKey(taskId, "desktop", { action: "mkdir", name: "test" });

    const first = createApproval(t.db, {
      task_id: taskId,
      kind: "tool_call",
      tier: 4,
      title: "在桌面建文件夹 test",
      detail: { action: "mkdir", name: "test" },
      subject_key: subject,
    });
    assert.equal(first.reused, false);

    // 重发同一动作：复用，不新建（A.6 幂等）
    const again = createApproval(t.db, {
      task_id: taskId,
      kind: "tool_call",
      tier: 4,
      title: "在桌面建文件夹 test",
      detail: { action: "mkdir", name: "test" },
      subject_key: subject,
    });
    assert.equal(again.reused, true);
    assert.equal(again.approval.id, first.approval.id);
    assert.equal(countRows(t.db, "approvals"), 1);

    assert.equal(listOpenApprovals(t.db, taskId).length, 1);

    // 第一次决定成功，第二次是幂等的失败（已被别人决过）
    assert.equal(decideApproval(t.db, first.approval.id, { decision: "approved", decidedBy: "dsbot" }), true);
    assert.equal(decideApproval(t.db, first.approval.id, { decision: "rejected", decidedBy: "cli" }), false);

    assert.equal(markApprovalExecuting(t.db, first.approval.id), true);
    assert.equal(markApprovalExecuting(t.db, first.approval.id), false);
    assert.equal(markApprovalExecuted(t.db, first.approval.id, true), true);
    assert.equal(markApprovalExecuted(t.db, first.approval.id, true), false);

    const row = t.db.prepare("SELECT * FROM approvals WHERE id = ?").get(first.approval.id) as {
      status?: string;
      decided_by?: string;
      executed_at?: string | null;
    };
    assert.equal(row.status, "executed");
    assert.equal(row.decided_by, "dsbot");
    assert.ok(row.executed_at !== null);

    assert.equal(listOpenApprovals(t.db, taskId).length, 0);
    assert.equal(listApprovals(t.db, { status: "executed" }).length, 1);
    assert.equal(isApprovalStatus("executed"), true);
    assert.equal(isApprovalStatus("nonsense"), false);
    assert.equal(verifyChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("approvals：TTL 到期转 expired；撤销从任何态生效", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "问一句", declared: {}, source: "dsbot" }).id;

    const expiredOne = createApproval(t.db, {
      task_id: taskId,
      kind: "question",
      tier: 4,
      title: "过期这张",
      detail: {},
      subject_key: "q:1",
      ttlMs: 1000,
      now: new Date(Date.now() - 10_000),
    });

    assert.equal(expireDueApprovals(t.db), 1);
    const row = t.db.prepare("SELECT status FROM approvals WHERE id = ?").get(expiredOne.approval.id) as {
      status?: string;
    };
    assert.equal(row.status, "expired");

    const fresh = createApproval(t.db, {
      task_id: taskId,
      kind: "question",
      tier: 4,
      title: "撤这张",
      detail: {},
      subject_key: "q:2",
    });
    assert.equal(revokeApproval(t.db, fresh.approval.id, "用户改主意"), true);
    assert.equal(revokeApproval(t.db, fresh.approval.id), false);
    const revoked = t.db.prepare("SELECT status FROM approvals WHERE id = ?").get(fresh.approval.id) as {
      status?: string;
    };
    assert.equal(revoked.status, "revoked");
  } finally {
    t.cleanup();
  }
});

test("milestones / plans：建、更新小结、取最新版本", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "做记账网站", declared: {}, source: "dsbot" }).id;

    const ms = createMilestone(t.db, {
      task_id: taskId,
      seq: 1,
      title: "搭骨架",
      done_when: "能跑起来",
      state: "active",
    });
    assert.deepEqual(
      listMilestones(t.db, taskId).map((m) => m.seq),
      [1],
    );

    const updated = updateMilestone(t.db, ms.id, {
      state: "done",
      summary: "骨架搭好，能跑 hello。",
      ended_at: new Date().toISOString(),
    });
    assert.equal(updated?.state, "done");
    assert.equal(updated?.summary, "骨架搭好，能跑 hello。");

    createPlan(t.db, { task_id: taskId, version: 1, content: { steps: [1] }, why: "先骨架" });
    createPlan(t.db, { task_id: taskId, version: 2, content: { steps: [2] }, why: "你要求先登录页" });
    const latest = latestPlan(t.db, taskId);
    assert.equal(latest?.version, 2);
    assert.equal(latest?.why, "你要求先登录页");
    assert.equal(verifyChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("decisions / workers / snapshots：写进去读得出来", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "整理", declared: {}, source: "dsbot" }).id;

    recordDecision(t.db, {
      task_id: taskId,
      question: "要不要连子文件夹一起分？",
      answer: "连子文件夹一起",
      decided_by: "dsbot",
    });
    assert.equal(listDecisions(t.db, taskId).length, 1);

    upsertWorker(t.db, {
      id: "w1",
      task_id: taskId,
      role: "worker",
      session_key: `task:${taskId}`,
      status: "running",
      run_epoch: 0,
    });
    upsertWorker(t.db, {
      id: "w1",
      task_id: taskId,
      role: "worker",
      session_key: `task:${taskId}`,
      status: "idle",
      run_epoch: 1,
    });
    const workers = listWorkers(t.db, taskId);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].status, "idle");
    assert.equal(workers[0].run_epoch, 1);

    const snap = createSnapshot(t.db, {
      task_id: taskId,
      milestone_id: "m1",
      kind: "copy",
      ref: "C:/dot/snapshots/T1/m1",
      restore: { from: "C:/Users/user/Desktop/截图" },
    });
    assert.equal(snap.kind, "copy");
    assert.equal(listSnapshots(t.db, taskId).length, 1);
    assert.equal(verifyChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("artifacts：同一份内容同一个 hash；取不到就是「已回收」", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const text = "第 1 行\n第 2 行\n" + "x".repeat(100);
    const a = putArtifact(t.db, text);
    const b = putArtifact(t.db, text);
    assert.equal(a.hash, b.hash);
    assert.equal(countRows(t.db, "artifacts"), 1);

    const got = getArtifact(t.db, a.hash);
    assert.equal(got.found, true);
    if (got.found) assert.equal(got.content, text);

    assert.equal(listArtifacts(t.db).length, 1);

    assert.equal(deleteArtifacts(t.db, [a.hash]), 1);
    const gone = getArtifact(t.db, a.hash);
    assert.equal(gone.found, false);
    if (!gone.found) assert.equal(gone.collected, true);

    // 二进制内容也能存
    const bin = putArtifact(t.db, new Uint8Array([0x00, 0x01, 0xff]));
    assert.match(bin.hash, /^[0-9a-f]{64}$/);
  } finally {
    t.cleanup();
  }
});

test("spend_ledger：记账同时累加 tasks.spent_tokens", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, {
      intent: "写点代码",
      declared: {},
      source: "dsbot",
      budget_tokens: 1000,
    }).id;

    recordSpend(t.db, { task_id: taskId, model: "deepseek-v4.1-flash", input_tokens: 100, output_tokens: 20 });
    recordSpend(t.db, { task_id: taskId, model: "glm-5.3", input_tokens: 50, output_tokens: 10 });

    assert.equal(sumSpend(t.db, taskId), 180);
    assert.equal(listSpend(t.db, taskId).length, 2);
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 180);
    assert.equal(verifyChain(t.db).ok, true);
    // 没有 steps 时 steps 链检查也应通过（空表对空链）
    assert.equal(verifyStepsChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("spend_ledger：预算到顶不再暂停（2026-12-09 用户拍板不设预算），只记一次提醒事件", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, {
      intent: "预算闸测试",
      declared: {},
      source: "dsbot",
      state: "running",
      budget_tokens: 100,
    }).id;
    const epoch0 = getTask(t.db, taskId)?.run_epoch;

    // 记 80：触发 80% 通知，state 与 epoch 不变。
    recordSpend(t.db, { task_id: taskId, id: "spend-80", input_tokens: 80, output_tokens: 0 });
    assert.equal(getTask(t.db, taskId)?.state, "running");
    assert.equal(getTask(t.db, taskId)?.run_epoch, epoch0);
    assert.equal(queryEvents(t.db, { type: "budget_80_notified", taskId }).length, 1);

    // 再记 60 越线：任务照旧 running、epoch 不动，只多一条 budget_over_100_noted。
    recordSpend(t.db, { task_id: taskId, id: "spend-cross", input_tokens: 60, output_tokens: 0 });
    const afterCross = getTask(t.db, taskId);
    assert.equal(afterCross?.state, "running", "预算到顶不许再掐停任务");
    assert.equal(afterCross?.run_epoch, epoch0, "不 bump epoch，旧工人的步骤照旧能写");
    assert.equal(afterCross?.spent_tokens, 140);
    assert.equal(queryEvents(t.db, { type: "budget_exhausted", taskId }).length, 0, "不再有 budget_exhausted");
    const noted = queryEvents(t.db, { type: "budget_over_100_noted", taskId });
    assert.equal(noted.length, 1);
    const payload = JSON.parse(String(noted[0].payload_json)) as Record<string, unknown>;
    assert.equal(payload["spent_tokens"], 140);
    assert.equal(payload["budget_tokens"], 100);

    // 同一确定性 id 重放：INSERT OR IGNORE changes=0 直接 return，什么都不变。
    recordSpend(t.db, { task_id: taskId, id: "spend-cross", input_tokens: 60, output_tokens: 0 });
    assert.equal(getTask(t.db, taskId)?.run_epoch, epoch0);
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 140);

    // 越线后继续记账，事件不重复。
    recordSpend(t.db, { task_id: taskId, id: "spend-after", input_tokens: 7, output_tokens: 0 });
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 147);
    assert.equal(getTask(t.db, taskId)?.state, "running");
    assert.equal(getTask(t.db, taskId)?.run_epoch, epoch0);
    assert.equal(queryEvents(t.db, { type: "budget_over_100_noted", taskId }).length, 1);
  } finally {
    t.cleanup();
  }
});

// ── D7：upsertSpend（live 行改写 + 权威行 resume 更新）──────────────────────

test("upsertSpend：同 id 改写时按 delta 修正 tasks.spent_tokens，sumSpend 跟着变", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "live 行", declared: {}, source: "dsbot" }).id;
    upsertSpend(t.db, { id: "zcode-usage-live:r1", task_id: taskId, model: "zcode", input_tokens: 10, output_tokens: 20 });
    assert.equal(sumSpend(t.db, taskId), 30);
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 30);

    // 覆盖式：总量变成 300，spent_tokens 只补 delta（270），不是再 +300。
    upsertSpend(t.db, { id: "zcode-usage-live:r1", task_id: taskId, model: "zcode", input_tokens: 100, output_tokens: 200 });
    assert.equal(sumSpend(t.db, taskId), 300);
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 300);
    assert.equal(listSpend(t.db, taskId).length, 1, "同一个 id 不新增行");
    assert.equal(verifyChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("upsertSpend：同值快照幂等，不刷 spend_updated 事件", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "幂等", declared: {}, source: "dsbot" }).id;
    upsertSpend(t.db, { id: "live-x", task_id: taskId, input_tokens: 50, output_tokens: 50 });
    const before = queryEvents(t.db, { type: "spend_updated", taskId }).length;
    upsertSpend(t.db, { id: "live-x", task_id: taskId, input_tokens: 50, output_tokens: 50 });
    assert.equal(queryEvents(t.db, { type: "spend_updated", taskId }).length, before, "同值不刷事件");
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 100);
  } finally {
    t.cleanup();
  }
});

test("upsertSpend：eventThreshold 下不刷事件，够大才落一条 spend_updated", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "阈值", declared: {}, source: "dsbot" }).id;
    upsertSpend(t.db, { id: "live-t", task_id: taskId, input_tokens: 100, output_tokens: 0 }, { eventThreshold: 1000 });
    const base = queryEvents(t.db, { type: "spend_updated", taskId }).length;
    // delta = 500 < 1000：不刷事件，但钱照记。
    upsertSpend(t.db, { id: "live-t", task_id: taskId, input_tokens: 600, output_tokens: 0 }, { eventThreshold: 1000 });
    assert.equal(queryEvents(t.db, { type: "spend_updated", taskId }).length, base, "阈值下不刷事件");
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 600);
    // delta = 1000：落一条。
    upsertSpend(t.db, { id: "live-t", task_id: taskId, input_tokens: 1600, output_tokens: 0 }, { eventThreshold: 1000 });
    assert.equal(queryEvents(t.db, { type: "spend_updated", taskId }).length, base + 1);
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 1600);
  } finally {
    t.cleanup();
  }
});

test("upsertSpend：多次改写后 sumSpend 与 tasks.spent_tokens 一致（并发/连续写）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "一致性", declared: {}, source: "dsbot" }).id;
    recordSpend(t.db, { id: "authority", task_id: taskId, input_tokens: 40, output_tokens: 0 });
    for (const total of [100, 250, 900, 1200]) {
      upsertSpend(t.db, { id: "live-c", task_id: taskId, input_tokens: total, output_tokens: 0 }, { eventThreshold: 1000 });
    }
    // 退役为 0（finish 的第二步）。
    upsertSpend(t.db, { id: "live-c", task_id: taskId, input_tokens: 0, output_tokens: 0 });
    assert.equal(sumSpend(t.db, taskId), 40);
    assert.equal(getTask(t.db, taskId)?.spent_tokens, 40, "sumSpend 与 spent_tokens 必须一致");
    assert.equal(verifyChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("records 不写 steps：账本只有入口能写，SQL 直写会被链路核对抓到", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "x", declared: {}, source: "dsbot" }).id;
    // 绕过入口直接塞一行 step（模拟别的模块偷写 SQL）
    t.db
      .prepare(
        `INSERT INTO steps (id, task_id, seq, plan_version, run_epoch, kind, subject_key, side_effect, status)
         VALUES ('sneaky', ?, 1, 1, 0, 'tool', 'k', 'safe', 'started')`,
      )
      .run(taskId);

    const check = verifyStepsChain(t.db);
    assert.equal(check.ok, false);
    assert.equal(check.issues[0].kind, "orphan_row");
  } finally {
    t.cleanup();
  }
});

// ─── 孤儿 executing 单 ──────────────────────────────────────────────────────

function orphanFixture() {
  const t = makeTempDb();
  migrate(t.db);
  const taskId = createTask(t.db, { intent: "孤儿单复现", declared: {}, source: "dsbot" }).id;
  const { approval } = createApproval(t.db, {
    task_id: taskId,
    tier: 4,
    title: "建日程",
    detail: {},
    subject_key: "subject:orphan",
    now: new Date(Date.now() - 60 * 60_000),
  });
  decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "cli" });
  assert.equal(markApprovalExecuting(t.db, approval.id), true);
  return { t, taskId, approvalId: approval.id };
}

test("markApprovalExecuting 写 executing_at", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "x", declared: {}, source: "dsbot" }).id;
    const { approval } = createApproval(t.db, {
      task_id: taskId, tier: 4, title: "x", detail: {}, subject_key: "subject:ts",
    });
    decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "cli" });
    assert.equal(markApprovalExecuting(t.db, approval.id), true);
    const row = getApprovalRow(t.db, approval.id);
    assert.ok(row?.executing_at, "executing_at 必须非空");
  } finally {
    t.cleanup();
  }
});

// 本地取行（getApproval 在 index 里导出，这里绕一圈只为类型清楚）。
function getApprovalRow(db: ReturnType<typeof makeTempDb>["db"], id: string) {
  return db.prepare("SELECT * FROM approvals WHERE id = ?").get(id) as {
    status: string;
    executing_at: string | null;
    decision_note: string | null;
    executed_at: string | null;
  } | undefined;
}

test("closeOrphanedExecutingApprovals：minAge 内不动；过期且无锁转 failed 并写一条事件；幂等", () => {
  const f = orphanFixture();
  try {
    const now = new Date();
    // 刚进 executing，未过 15 分钟
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, now), []);

    const later = new Date(now.getTime() + 20 * 60_000);
    const closed = closeOrphanedExecutingApprovals(f.t.db, later);
    assert.deepEqual(closed, [f.approvalId]);
    const row = getApprovalRow(f.t.db, f.approvalId);
    assert.equal(row?.status, "failed");
    assert.ok(row?.executed_at);
    assert.equal(row?.decision_note, "orphaned_execution:unknown");
    const events = queryEvents(f.t.db, { type: "approval_execution_orphaned" });
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0]!.payload_json)["approval_id"], f.approvalId);

    // 重复调用返回空（行已不是 executing）
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, later), []);
    assert.equal(queryEvents(f.t.db, { type: "approval_execution_orphaned" }).length, 1);

    // 旧单已 failed，同 subject_key 重新出单不复用
    const again = createApproval(f.t.db, {
      task_id: f.taskId, tier: 4, title: "x", detail: {}, subject_key: "subject:orphan", now: later,
    });
    assert.equal(again.reused, false);
    assert.notEqual(again.approval.id, f.approvalId);
  } finally {
    f.t.cleanup();
  }
});

test("closeOrphanedExecutingApprovals：有未过期 task 锁时不关", () => {
  const f = orphanFixture();
  try {
    const now = new Date();
    acquireLock(f.t.db, `task:${f.taskId}`, {
      taskId: f.taskId, workerId: "worker-1", ttlMs: 60 * 60_000,
    });
    const later = new Date(now.getTime() + 20 * 60_000);
    // 锁的 expires_at 是 now+1h，later 时仍有效
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, later), []);
    assert.equal(getApprovalRow(f.t.db, f.approvalId)?.status, "executing");
  } finally {
    f.t.cleanup();
  }
});

test("closeOrphanedExecutingApprovals：executing_at 为 NULL 时按 decided_at/created_at 兜底", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "旧库行", declared: {}, source: "dsbot" }).id;
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    const { approval } = createApproval(t.db, {
      task_id: taskId, tier: 4, title: "x", detail: {}, subject_key: "subject:legacy", now: old,
    });
    decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "cli" });
    // 模拟旧库：直接 SQL 改状态、清掉 executing_at，并把 decided_at 退回两小时前
    t.db.prepare(
      "UPDATE approvals SET status = 'executing', executing_at = NULL, decided_at = ? WHERE id = ?",
    ).run(old.toISOString(), approval.id);
    assert.equal(getApprovalRow(t.db, approval.id)?.executing_at, null);
    const closed = closeOrphanedExecutingApprovals(t.db, new Date());
    assert.deepEqual(closed, [approval.id]);
    assert.equal(getApprovalRow(t.db, approval.id)?.status, "failed");
  } finally {
    t.cleanup();
  }
});

test("closeOrphanedExecutingApprovals：进程崩溃后重启，旧 executing 单被关成 failed 并记事件", () => {
  const t = makeTempDb();
  let reopened: ReturnType<typeof openLedger> | null = null;
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "崩溃重启", declared: {}, source: "dsbot" }).id;
    // 模拟真实崩溃现场：批准已落，但进程在 markApprovalExecuting 之后、落终态之前死了，
    // 留一张 executing 单在库里。时间退回 40 分钟。
    const crashedAt = new Date(Date.now() - 40 * 60_000);
    const { approval } = createApproval(t.db, {
      task_id: taskId, tier: 4, title: "崩溃前批准的动作", detail: {},
      subject_key: "subject:crash-restart", now: crashedAt,
    });
    decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "cli" });
    assert.equal(markApprovalExecuting(t.db, approval.id), true);
    t.db.prepare("UPDATE approvals SET executing_at = ? WHERE id = ?").run(crashedAt.toISOString(), approval.id);
    const eventsBefore = queryEvents(t.db, { type: "approval_execution_orphaned" }).length;
    assert.equal(eventsBefore, 0);

    // 崩溃 → 进程重启：关掉旧连接，从同一个 db 文件重新开。
    t.db.close();
    reopened = openLedger(t.path);
    const row = reopened.prepare("SELECT status, executing_at FROM approvals WHERE id = ?").get(approval.id) as
      | { status: string; executing_at: string | null }
      | undefined;
    assert.equal(row?.status, "executing");
    assert.ok(row?.executing_at);

    const closed = closeOrphanedExecutingApprovals(reopened, new Date());
    assert.deepEqual(closed, [approval.id]);
    const after = reopened.prepare("SELECT * FROM approvals WHERE id = ?").get(approval.id) as {
      status: string;
      decision_note: string | null;
      executed_at: string | null;
    };
    assert.equal(after.status, "failed");
    assert.equal(after.decision_note, "orphaned_execution:unknown");
    assert.ok(after.executed_at);
    const events = queryEvents(reopened, { type: "approval_execution_orphaned" });
    assert.equal(events.length, 1);
    assert.equal(JSON.parse(events[0]!.payload_json)["approval_id"], approval.id);
  } finally {
    if (reopened !== null) reopened.close();
    t.cleanup();
  }
});

test("closeOrphanedExecutingApprovals：task 锁过期前不动，锁过期后才关", () => {
  const f = orphanFixture();
  try {
    const now = new Date();
    // 锁在 now+1h 过期。孤儿阈值 15 分钟：20 分钟时锁仍有效 → 不关。
    acquireLock(f.t.db, `task:${f.taskId}`, {
      taskId: f.taskId, workerId: "worker-1", ttlMs: 60 * 60_000,
    });
    const beforeExpiry = new Date(now.getTime() + 20 * 60_000);
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, beforeExpiry), []);
    assert.equal(getApprovalRow(f.t.db, f.approvalId)?.status, "executing");

    // 推到 70 分钟后锁已过期（expires_at = now+1h < now+70min），同一张单此时才关。
    const afterExpiry = new Date(now.getTime() + 70 * 60_000);
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, afterExpiry), [f.approvalId]);
    assert.equal(getApprovalRow(f.t.db, f.approvalId)?.status, "failed");
    assert.equal(queryEvents(f.t.db, { type: "approval_execution_orphaned" }).length, 1);
  } finally {
    f.t.cleanup();
  }
});

test("closeOrphanedExecutingApprovals：连续两次 sweep 幂等，不重复写事件", () => {
  const f = orphanFixture();
  try {
    const later = new Date(Date.now() + 20 * 60_000);
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, later), [f.approvalId]);
    // 同一时刻再扫两次：都是空返回，事件仍只有一条。
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, later), []);
    assert.deepEqual(closeOrphanedExecutingApprovals(f.t.db, new Date(later.getTime() + 60_000)), []);
    assert.equal(getApprovalRow(f.t.db, f.approvalId)?.status, "failed");
    assert.equal(queryEvents(f.t.db, { type: "approval_execution_orphaned" }).length, 1);
    assert.equal(verifyChain(f.t.db).ok, true);
  } finally {
    f.t.cleanup();
  }
});

// ─── B7：task_id 为 NULL 的审批 → 事件里 task_id 必须是 SQL NULL 不是 'null' 字符串 ──

test("approvals：task_id 为 NULL 时四种事件都写 SQL NULL（不是字符串 'null'）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 造一张 task_id=NULL 的审批：createApproval 入口不支持，直接 SQL 插
    t.db.prepare(
      `INSERT INTO approvals (id, task_id, kind, tier, title, detail_json, subject_key,
         status, pending_until, created_at)
       VALUES (?, NULL, 'tool_call', 4, 'x', '{}', 'subject:no-task', 'pending', ?, ?)`,
    ).run("apv_null", "2999-01-01T00:00:00Z", new Date().toISOString());

    // 1) decideApproval → approval_decided
    assert.equal(decideApproval(t.db, "apv_null", { decision: "approved", decidedBy: "cli" }), true);
    let ev = t.db.prepare("SELECT task_id FROM events WHERE type = 'approval_decided'").get() as
      | { task_id: unknown }
      | undefined;
    assert.ok(ev);
    assert.strictEqual(ev!.task_id, null, `approval_decided 的 task_id 应是 SQL null，实际是 ${JSON.stringify(ev!.task_id)} (typeof ${typeof ev!.task_id})`);
    assert.notStrictEqual(typeof ev!.task_id, "string", "task_id 绝不能是字符串 'null'");

    // 2) markApprovalExecuting → approval_executing
    assert.equal(markApprovalExecuting(t.db, "apv_null"), true);
    ev = t.db.prepare("SELECT task_id FROM events WHERE type = 'approval_executing'").get() as
      | { task_id: unknown }
      | undefined;
    assert.ok(ev);
    assert.strictEqual(ev!.task_id, null);

    // 3) markApprovalExecuted(ok) → approval_executed
    assert.equal(markApprovalExecuted(t.db, "apv_null", true), true);
    ev = t.db.prepare("SELECT task_id FROM events WHERE type = 'approval_executed'").get() as
      | { task_id: unknown }
      | undefined;
    assert.ok(ev);
    assert.strictEqual(ev!.task_id, null);

    // 再造一张新的 NULL 审批走 revokeApproval
    t.db.prepare(
      `INSERT INTO approvals (id, task_id, kind, tier, title, detail_json, subject_key,
         status, pending_until, created_at)
       VALUES (?, NULL, 'tool_call', 4, 'x', '{}', 'subject:null-revoke', 'pending', ?, ?)`,
    ).run("apv_null_revoke", "2999-01-01T00:00:00Z", new Date().toISOString());
    assert.equal(revokeApproval(t.db, "apv_null_revoke", "test"), true);
    ev = t.db.prepare("SELECT task_id FROM events WHERE type = 'approval_revoked'").get() as
      | { task_id: unknown }
      | undefined;
    assert.ok(ev);
    assert.strictEqual(ev!.task_id, null);
  } finally {
    t.cleanup();
  }
});

test("approvals：task_id 正常的审批，四种事件仍正确写出 task_id（不能改坏）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "x", declared: {}, source: "dsbot" }).id;
    const { approval } = createApproval(t.db, {
      task_id: taskId, tier: 4, title: "x", detail: {}, subject_key: "subject:ok-task",
    });
    assert.equal(decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "cli" }), true);
    assert.equal(markApprovalExecuting(t.db, approval.id), true);
    assert.equal(markApprovalExecuted(t.db, approval.id, true), true);

    const types = ["approval_decided", "approval_executing", "approval_executed"] as const;
    for (const type of types) {
      const ev = t.db.prepare("SELECT task_id FROM events WHERE type = ?").get(type) as
        | { task_id: unknown }
        | undefined;
      assert.ok(ev);
      assert.strictEqual(ev!.task_id, taskId, `${type} 应写出正确 task_id`);
    }

    // revoke 另造一张
    const { approval: rev } = createApproval(t.db, {
      task_id: taskId, tier: 4, title: "y", detail: {}, subject_key: "subject:ok-revoke",
    });
    assert.equal(revokeApproval(t.db, rev.id, "x"), true);
    const revEv = t.db.prepare("SELECT task_id FROM events WHERE type = 'approval_revoked'").get() as
      | { task_id: unknown }
      | undefined;
    assert.ok(revEv);
    assert.strictEqual(revEv!.task_id, taskId);
  } finally {
    t.cleanup();
  }
});

test("closeOrphanedExecutingApprovals：intent 单不归孤儿扫描关（D10），普通 tool_call 单照关", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const old = new Date(Date.now() - 60 * 60_000);
    const { approval: intentCard } = createApproval(t.db, {
      kind: "intent", tier: 1, title: "再跟进一下", detail: { intent: "再跟进一次" },
      subject_key: "suggest:orphan-check", now: old,
    });
    decideApproval(t.db, intentCard.id, { decision: "approved", decidedBy: "cli" });
    assert.equal(markApprovalExecuting(t.db, intentCard.id), true);
    const { approval: toolCard } = createApproval(t.db, {
      task_id: null, kind: "tool_call", tier: 2, title: "执行一条命令", detail: {},
      subject_key: "tool:orphan-check", now: old,
    });
    decideApproval(t.db, toolCard.id, { decision: "approved", decidedBy: "cli" });
    assert.equal(markApprovalExecuting(t.db, toolCard.id), true);
    t.db.prepare("UPDATE approvals SET executing_at = ? WHERE id IN (?, ?)")
      .run(old.toISOString(), intentCard.id, toolCard.id);

    const closed = closeOrphanedExecutingApprovals(t.db, new Date());
    assert.deepEqual(closed, [toolCard.id], "只有普通 tool_call 单被关");
    assert.equal(getApprovalRow(t.db, intentCard.id)?.status, "executing", "intent 单要留给 sweepApprovedIntents 收口");
    assert.equal(getApprovalRow(t.db, toolCard.id)?.status, "failed");
  } finally {
    t.cleanup();
  }
});
