import test from "node:test";
import assert from "node:assert/strict";
import { createApproval, createTask, getTask, migrate, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { resumeAfterDecision } from "./resume.ts";

test("resume：agenda 任务审批被拒，写 agenda_dismissed 并终止任务", () => {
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
    assert.equal(result.action, "cancelled");
    assert.equal(getTask(t.db, task.id)?.state, "cancelled");
    const dismissed = queryEvents(t.db, { type: "agenda_dismissed" });
    assert.equal(dismissed.length, 1);
    assert.equal(JSON.parse(dismissed[0]!.payload_json)["reason"], "rejected");
  } finally {
    t.cleanup();
  }
});
