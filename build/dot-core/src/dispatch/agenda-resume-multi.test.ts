import test from "node:test";
import assert from "node:assert/strict";

import { createApproval, createTask, getTask, migrate, setTaskState } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { AgendaStore } from "../agenda/store.ts";
import { resumeAfterDecision } from "./resume.ts";

function taskWithProposals(db: ReturnType<typeof makeTempDb>["db"], withSecond: boolean) {
  migrate(db);
  const task = createTask(db, {
    intent: "多事项 agenda", source: "proactive", state: "awaiting_approval",
    declared: { kind: "agenda", source_event_id: "sev_multi", proposal_id: "spp_first" },
  });
  const store = new AgendaStore(db);
  store.putSource({
    id: "sev_multi", triggerId: "trg", sourceKey: "email:INBOX:1", contentHash: "h",
    kind: "email", bodyHash: "b", status: "dispatched", taskId: task.id,
  });
  store.putProposal({
    id: "spp_first", sourceId: "sev_multi", matterKey: "m1", status: "waiting_approval",
    artifactHash: "art1", taskId: task.id, startMinute: "2026-12-03T06:00",
  });
  if (withSecond) {
    store.putProposal({
      id: "spp_second", sourceId: "sev_multi", matterKey: "m2", status: "draft",
      artifactHash: "art2", taskId: task.id, startMinute: "2026-12-03T07:00",
    });
  }
  const approval = createApproval(db, {
    task_id: task.id, kind: "tool_call", tier: 4, title: "第一项建日程",
    detail: { question: "同意吗", options: ["同意", "拒绝"] },
    subject_key: `agenda:${task.id}:spp_first`, ttlMs: 3600_000,
  });
  return { task, approval: approval.approval, store };
}

test("resume：agenda 多事项第一项拒绝后继续下一条，不取消任务", () => {
  const t = makeTempDb();
  try {
    const { task, approval, store } = taskWithProposals(t.db, true);
    t.db.prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(approval.id);

    const result = resumeAfterDecision(t.db, approval.id);
    assert.equal(result.action, "requeued");
    assert.equal(getTask(t.db, task.id)?.state, "queued");
    const declared = JSON.parse(getTask(t.db, task.id)!.declared_json) as Record<string, unknown>;
    assert.equal(declared["proposal_id"], "spp_second");
    assert.equal(store.getProposal("spp_first")?.status, "dismissed");
  } finally {
    t.cleanup();
  }
});

test("resume：agenda 全部提案终结后拒绝收敛任务与来源，不取消整任务", () => {
  const t = makeTempDb();
  try {
    const { task, approval } = taskWithProposals(t.db, false);
    t.db.prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(approval.id);

    const result = resumeAfterDecision(t.db, approval.id);
    assert.equal(result.action, "requeued");
    assert.equal(getTask(t.db, task.id)?.state, "queued");
  } finally {
    t.cleanup();
  }
});
