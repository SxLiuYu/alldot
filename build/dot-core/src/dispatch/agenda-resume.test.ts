import test from "node:test";
import assert from "node:assert/strict";
import { createApproval, createTask, getTask, migrate, putArtifact, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { AgendaStore } from "../agenda/store.ts";
import { resumeAfterDecision } from "./resume.ts";

test("resume：审批 failed/executing 副作用不确定，agenda 任务转人工不自动重发", () => {
  for (const status of ["failed", "executing"] as const) {
    const t = makeTempDb();
    try {
      migrate(t.db);
      const task = createTask(t.db, {
        intent: "agenda", source: "proactive", state: "awaiting_approval",
        declared: { kind: "agenda", source_event_id: "sev_1" },
      });
      const approval = createApproval(t.db, {
        task_id: task.id,
        kind: "tool_call",
        tier: 4,
        title: "建日程",
        detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
        subject_key: `agenda:${task.id}`,
        ttlMs: 3600_000,
      });
      t.db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, approval.approval.id);

      const result = resumeAfterDecision(t.db, approval.approval.id);
      assert.equal(result.action, "paused");
      assert.equal(getTask(t.db, task.id)?.state, "paused");
      const reviews = queryEvents(t.db, { type: "agenda_needs_review" });
      assert.equal(reviews.length, 1);
      assert.equal(JSON.parse(reviews[0]!.payload_json)["approval_status"], status);
    } finally {
      t.cleanup();
    }
  }
});

test("resume：agenda 任务审批被拒，写 agenda_dismissed 并收敛任务", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const task = createTask(t.db, {
      intent: "agenda", source: "proactive", state: "awaiting_approval",
      declared: { kind: "agenda", source_event_id: "sev_1", proposal_id: "spp_1" },
    });
    const approval = createApproval(t.db, {
      task_id: task.id,
      kind: "tool_call",
      tier: 4,
      title: "建日程",
      detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
      subject_key: `agenda:${task.id}`,
      ttlMs: 3600_000,
    });
    t.db.prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(approval.approval.id);

    const result = resumeAfterDecision(t.db, approval.approval.id);
    assert.equal(result.action, "requeued");
    assert.equal(getTask(t.db, task.id)?.state, "queued");
    const dismissed = queryEvents(t.db, { type: "agenda_dismissed" });
    assert.equal(dismissed.length, 1);
    assert.equal(JSON.parse(dismissed[0]!.payload_json)["reason"], "rejected");
  } finally {
    t.cleanup();
  }
});

test("resume：拒绝/过期时提案 execution_state=executing，不直接 dismiss，转人工核对（A3 口径）", () => {
  for (const status of ["rejected", "expired"] as const) {
    const t = makeTempDb();
    try {
      migrate(t.db);
      const hash = putArtifact(t.db, JSON.stringify({ id: "spp_exec", sourceEventId: "sev_1", matterId: "m", action: "create", summary: "会" })).hash;
      const store = new AgendaStore(t.db);
      store.putProposal({
        id: "spp_exec", sourceId: "sev_1", matterKey: "m", status: "waiting_approval",
        artifactHash: hash, taskId: "t_exec", approvalId: "apv_exec", executionState: "executing",
        startMinute: "",
      });
      const task = createTask(t.db, {
        intent: "agenda", source: "proactive", state: "awaiting_approval",
        declared: { kind: "agenda", source_event_id: "sev_1", proposal_id: "spp_exec" },
      });
      const approval = createApproval(t.db, {
        task_id: task.id, kind: "tool_call", tier: 4, title: "建日程",
        detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
        subject_key: `agenda:${task.id}`,
        ttlMs: 3600_000,
      });
      t.db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, approval.approval.id);
      t.db.prepare("UPDATE agenda_proposals SET approval_id = ?, task_id = ? WHERE id = ?")
        .run(approval.approval.id, task.id, "spp_exec");

      const result = resumeAfterDecision(t.db, approval.approval.id);
      assert.equal(result.action, "paused", `status=${status}，实际 ${JSON.stringify(result)}`);
      assert.equal(getTask(t.db, task.id)?.state, "paused");
      assert.equal(store.getProposal("spp_exec")?.status, "waiting_approval", "副作用未确认的提案不能被 dismissed");
      assert.equal(queryEvents(t.db, { type: "agenda_dismissed" }).length, 0, "不该记 dismissed 事件");
      const blocked = JSON.parse(getTask(t.db, task.id)?.blocked_on_json ?? "{}") as { type?: string };
      assert.equal(blocked.type, "human");
    } finally {
      t.cleanup();
    }
  }
});

test("resume：approved 重排时把 execution_state=executing 的提案降回 approved，任务 queued", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const hash = putArtifact(t.db, JSON.stringify({ id: "spp_a", sourceEventId: "sev_1", matterId: "m", action: "create", summary: "会" })).hash;
    const store = new AgendaStore(t.db);
    store.putProposal({
      id: "spp_a", sourceId: "sev_1", matterKey: "m", status: "waiting_approval",
      artifactHash: hash, taskId: "t_approved", approvalId: "apv_a", executionState: "executing",
      startMinute: "",
    });
    const task = createTask(t.db, {
      intent: "agenda", source: "proactive", state: "awaiting_approval",
      declared: { kind: "agenda", source_event_id: "sev_1", proposal_id: "spp_a" },
    });
    const approval = createApproval(t.db, {
      task_id: task.id, kind: "tool_call", tier: 4, title: "建日程",
      detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
      subject_key: `agenda:${task.id}`,
      ttlMs: 3600_000,
    });
    t.db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(approval.approval.id);
    store.advanceProposal("spp_a", "waiting_approval", "waiting_approval");
    t.db.prepare("UPDATE agenda_proposals SET approval_id = ?, task_id = ? WHERE id = ?")
      .run(approval.approval.id, task.id, "spp_a");

    const result = resumeAfterDecision(t.db, approval.approval.id);
    assert.equal(result.action, "requeued");
    assert.equal(getTask(t.db, task.id)?.state, "queued");
    assert.equal(store.getProposal("spp_a")?.executionState, "approved");
    assert.equal(store.getProposal("spp_a")?.approvalId, approval.approval.id);
    assert.equal(queryEvents(t.db, { type: "agenda_proposal_approved_requeued" }).length, 1);
  } finally {
    t.cleanup();
  }
});

test("resume：failed 审批但提案 execution_state=none 时返回 requeued 而不是 paused", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const hash = putArtifact(t.db, JSON.stringify({ id: "spp_none", sourceEventId: "sev_1", matterId: "m", action: "create", summary: "会" })).hash;
    const store = new AgendaStore(t.db);
    const task = createTask(t.db, {
      intent: "agenda", source: "proactive", state: "awaiting_approval",
      declared: { kind: "agenda", source_event_id: "sev_1", proposal_id: "spp_none" },
    });
    store.putProposal({
      id: "spp_none", sourceId: "sev_1", matterKey: "m", status: "draft",
      artifactHash: hash, taskId: task.id, executionState: "none", startMinute: "",
    });
    const approval = createApproval(t.db, {
      task_id: task.id, kind: "tool_call", tier: 4, title: "建日程",
      detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
      subject_key: `agenda:${task.id}`,
      ttlMs: 3600_000,
    });
    t.db.prepare("UPDATE approvals SET status = 'failed' WHERE id = ?").run(approval.approval.id);

    const result = resumeAfterDecision(t.db, approval.approval.id);
    assert.equal(result.action, "requeued", "无副作用失败应安全重排");
    assert.equal(getTask(t.db, task.id)?.state, "queued");
    assert.equal(queryEvents(t.db, { type: "agenda_needs_review" }).length, 0);
  } finally {
    t.cleanup();
  }
});
