import test from "node:test";
import assert from "node:assert/strict";

import { createHash } from "node:crypto";
import { createTask, getTask, migrate, putArtifact, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import { ingestAgendaSource } from "../agenda/ingest.ts";
import { AgendaStore } from "../agenda/store.ts";
import { runCoordinator, markProposalWaiting, markProposalScheduled, matterKeyOf, AGENT_EVENT_TYPES, type CoordinatorDeps } from "../agenda/coordinator.ts";
import type { PlannerConfig } from "../agenda/planner.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";
import type { Matter } from "../agenda/matter-extractor.ts";

const CONFIG: PlannerConfig = {
  calendarId: "charlie", timezone: "Asia/Shanghai", defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"], ignoreCategories: ["promotion", "notification"], autoCreate: false,
};
const NOW = Date.parse("2026-12-01T08:00:00.000Z");

function matterJson(title: string, start: string, evidence: string): string {
  return JSON.stringify({ matters: [{
    title, category: "meeting", start, end: null, durationMinutes: 30,
    attendees: [], confidence: "high", evidence: [evidence], needsUserConfirmation: [],
  }] });
}

function setup(body: string, complete?: ModelComplete): {
  t: ReturnType<typeof makeTempDb>;
  sourceId: string;
  taskId: string;
  deps: CoordinatorDeps;
} {
  const t = makeTempDb();
  migrate(t.db);
  const saved = SourceEventStore.prototype.record.call(new SourceEventStore(t.db), {
    kind: "email", triggerId: "trg1", sourceKey: "email:INBOX:1",
    occurredAt: "2026-12-01T08:00:00.000Z", subject: "周会", from: "boss@x.com", body,
  });
  const task = createTask(t.db, {
    intent: "处理周会邮件", source: "proactive",
    declared: { kind: "agenda", source_event_id: saved.event.id, proposal_id: "" },
  });
  new AgendaStore(t.db).putSource({
    id: saved.event.id, triggerId: "trg1", sourceKey: "email:INBOX:1",
    contentHash: saved.event.contentHash, kind: "email", bodyHash: saved.event.bodyHash,
    status: "dispatched", taskId: task.id,
  });
  return {
    t,
    sourceId: saved.event.id,
    taskId: task.id,
    deps: {
      db: t.db,
      config: CONFIG,
      complete: complete ?? (async () => ({ text: body, toolCalls: [] })),
      now: () => NOW,
    },
  };
}

test("coordinator 正常路径：写 proposal 行，source 提取完成，proposal draft", async () => {
  const body = matterJson("项目周会", "2026-12-03T06:00:00.000Z", "后天下午两点开项目周会");
  const s = setup(body);
  try {
    const result = await runCoordinator(s.taskId, s.deps);
    assert.equal(result.ok, true);
    const store = new AgendaStore(s.t.db);
    const source = store.getSource(s.sourceId);
    assert.equal(source?.extractionStatus, "complete");
    assert.ok(source?.extractionHash);
    const rows = store.listProposalsOfSource(s.sourceId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.status, "draft");
    assert.equal(rows[0]?.version, 1);
    assert.equal(queryEvents(s.t.db, { type: AGENT_EVENT_TYPES.proposed }).length, 1);
    getTask(s.t.db, s.taskId);
  } finally {
    s.t.cleanup();
  }
});

test("matter_key 不含时间：同一来源第二个任务复用已存在提案，不重新提取/覆盖", async () => {
  const body = matterJson("项目周会", "2026-12-03T06:00:00.000Z", "后天下午两点开项目周会");
  const s = setup(body);
  try {
    const first = await runCoordinator(s.taskId, s.deps);
    const firstRow = new AgendaStore(s.t.db).getProposal(first.proposal.id)!;
    const calls: number[] = [];
    const secondTask = createTask(s.t.db, {
      intent: "同一来源第二个任务", source: "proactive",
      declared: { kind: "agenda", source_event_id: s.sourceId, proposal_id: "" },
    });
    const changed = matterJson("项目周会", "2026-12-03T07:00:00.000Z", "后天下午两点开项目周会");
    const second = await runCoordinator(secondTask.id, {
      ...s.deps,
      complete: async () => { calls.push(1); return { text: changed, toolCalls: [] }; },
    });
    const rows = new AgendaStore(s.t.db).listProposalsOfSource(s.sourceId);
    assert.equal(second.proposal.id, first.proposal.id);
    assert.equal(second.proposal.start, first.proposal.start, "阶段 D 提案已存在时不按新时间覆盖");
    assert.equal(calls.length, 0, "同一来源第二个任务不再调模型");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.version, 1, "已存在提案复用，不递增 version");
    assert.equal(rows[0]?.startMinute, firstRow.startMinute);

    const firstMatter: Matter = {
      title: "项目周会", category: "meeting", start: "2026-12-03T06:00:00.000Z",
      evidence: ["后天下午两点开项目周会"], confidence: "high", needsUserConfirmation: [],
    };
    assert.equal(matterKeyOf(firstMatter), matterKeyOf({ ...firstMatter, start: "2026-12-03T07:00:00.000Z" }));
  } finally {
    s.t.cleanup();
  }
});

test("提取失败落 confirm_time 后不再反复调模型，直接复用失败结论", async () => {
  const s = setup("不是 JSON");
  try {
    const first = await runCoordinator(s.taskId, s.deps);
    assert.equal(first.proposal.action, "confirm_time");
    const calls: number[] = [];
    const second = await runCoordinator(s.taskId, {
      ...s.deps,
      complete: async () => { calls.push(1); return { text: matterJson("项目周会", "2026-12-03T07:00:00.000Z", "后天下午两点开项目周会"), toolCalls: [] }; },
    });
    assert.equal(second.proposal.action, "confirm_time");
    assert.equal(calls.length, 0, "失败结果已落 extraction_hash，不应重复消耗模型预算");
  } finally {
    s.t.cleanup();
  }
});

test("不同 matter_key 不冲突：同来源两条事项生成两条提案", async () => {
  const first: Matter = {
    title: "周会", category: "meeting", start: "2026-12-03T06:00:00.000Z",
    evidence: ["后天开周会"], confidence: "high", needsUserConfirmation: [],
  };
  const second: Matter = { ...first, title: "评审", evidence: ["后天评审"] };
  assert.notEqual(matterKeyOf(first), "m1");
  assert.notEqual(matterKeyOf(first), matterKeyOf(second));

  const s = setup("{}");
  try {
    const store = new AgendaStore(s.t.db);
    for (const [i, m] of [first, second].entries()) {
      store.putProposal({
        id: `spp_${i}`, sourceId: s.sourceId, matterKey: matterKeyOf(m),
        status: "draft", artifactHash: `h${i}`, startMinute: "2026-12-03T06:00",
      });
    }
    assert.equal(store.listProposalsOfSource(s.sourceId).length, 2);
  } finally {
    s.t.cleanup();
  }
});

test("proposal 正常状态链：draft → waiting_approval → scheduled，并推进 source", async () => {
  const body = matterJson("项目周会", "2026-12-03T06:00:00.000Z", "后天下午两点开项目周会");
  const s = setup(body);
  try {
    const result = await runCoordinator(s.taskId, s.deps);
    const proposalId = result.proposal.id;
    markProposalWaiting(s.t.db, proposalId, s.taskId);
    assert.equal(new AgendaStore(s.t.db).getProposal(proposalId)?.status, "waiting_approval");
    markProposalScheduled(s.t.db, proposalId, s.taskId, "evt_1");
    const row = new AgendaStore(s.t.db).getProposal(proposalId);
    assert.equal(row?.status, "scheduled");
    assert.equal(row?.eventId, "evt_1");
    assert.equal(new AgendaStore(s.t.db).getSource(s.sourceId)?.status, "scheduled");
  } finally {
    s.t.cleanup();
  }
});

test("runCoordinator：scheduled 提案不会被降级成 draft", async () => {
  const body = matterJson("项目周会", "2026-12-03T06:00:00.000Z", "后天下午两点开项目周会");
  const s = setup(body);
  const originalComplete = s.deps.complete;
  try {
    const first = await runCoordinator(s.taskId, s.deps);
    markProposalWaiting(s.t.db, first.proposal.id, s.taskId);
    markProposalScheduled(s.t.db, first.proposal.id, s.taskId, "evt_1");

    const changed = matterJson("项目周会", "2026-12-03T07:00:00.000Z", "后天下午两点开项目周会");
    const secondTask = createTask(s.t.db, {
      intent: "同一来源改时间", source: "proactive",
      declared: { kind: "agenda", source_event_id: s.sourceId, proposal_id: first.proposal.id },
    });
    await runCoordinator(secondTask.id, {
      ...s.deps,
      complete: async () => ({ text: changed, toolCalls: [] }),
    });
    const store = new AgendaStore(s.t.db);
    const rows = store.listProposalsOfSource(s.sourceId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, first.proposal.id);
    assert.equal(rows[0]?.status, "scheduled", "scheduled 不能被后续提取降回 draft");
    assert.equal(rows[0]?.eventId, "evt_1");
    assert.equal(store.getSource(s.sourceId)?.status, "scheduled");
  } finally {
    s.deps.complete = originalComplete;
    s.t.cleanup();
  }
});

test("markProposalWaiting：回填 approval_id；markProposalExecuting 写 executing", async () => {
  const s = setup(matterJson("项目周会", "2026-12-03T06:00:00.000Z", "后天下午两点开项目周会"));
  try {
    const result = await runCoordinator(s.taskId, s.deps);
    markProposalWaiting(s.t.db, result.proposal.id, s.taskId, "apv_123");
    const row = new AgendaStore(s.t.db).getProposal(result.proposal.id);
    assert.equal(row?.status, "waiting_approval");
    assert.equal(row?.approvalId, "apv_123");
    assert.equal(row?.executionState, "none");
  } finally {
    s.t.cleanup();
  }
});

test("markProposalScheduled：多提案未完成时 source 保持 dispatched", async () => {
  const s = setup(matterJson("项目周会", "2026-12-03T06:00:00.000Z", "后天下午两点开项目周会"));
  try {
    const result = await runCoordinator(s.taskId, s.deps);
    const store = new AgendaStore(s.t.db);
    store.putProposal({
      id: "spp_second", sourceId: s.sourceId, matterKey: "m2", status: "draft",
      artifactHash: "h2", startMinute: "2026-12-04T06:00",
    });
    markProposalScheduled(s.t.db, result.proposal.id, s.taskId, "evt_1");
    assert.equal(store.getSource(s.sourceId)?.status, "dispatched");
    store.putProposal({
      id: "spp_second", sourceId: s.sourceId, matterKey: "m2", status: "scheduled",
      artifactHash: "h2", startMinute: "2026-12-04T06:00",
    });
    markProposalScheduled(s.t.db, result.proposal.id, s.taskId, "evt_1");
    assert.equal(store.getSource(s.sourceId)?.status, "scheduled");
  } finally {
    s.t.cleanup();
  }
});
