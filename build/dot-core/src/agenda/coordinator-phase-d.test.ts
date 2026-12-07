/**
 * src/agenda/coordinator-phase-d.test.ts —— 阶段 D 真实多事项链路验收。
 *
 * 一封邮件只调一次模型、建齐两条独立提案；执行每次只推进一条；
 * 拒绝/人工事项不影响其他事项；旧 matter_index 不建 child；重启复用缓存。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  createApproval,
  createTask,
  getTask,
  migrate,
  queryEvents,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import { ingestAgendaSource } from "./ingest.ts";
import { AgendaStore } from "./store.ts";
import {
  createAgendaHandler,
  markProposalScheduled,
  markProposalWaiting,
  runCoordinator,
  AGENT_EVENT_TYPES,
  type CoordinatorDeps,
} from "./coordinator.ts";
import { resumeAfterDecision } from "../dispatch/resume.ts";
import { Dispatcher } from "../dispatch/scheduler.ts";
import { defaultConfig } from "../config.ts";
import type { PlannerConfig } from "./planner.ts";
import type { Matter } from "./matter-extractor.ts";
import type { FeishuHandLike } from "./feishu-calendar.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";
import type { AgendaHandlerContext } from "../dispatch/types.ts";

const CONFIG: PlannerConfig = {
  calendarId: "charlie", timezone: "Asia/Shanghai", defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"], ignoreCategories: ["promotion", "notification"], autoCreate: false,
};
const NOW = Date.parse("2026-12-01T08:00:00.000Z");

const BODY = "后天下午两点开项目周会，随后三点开设计评审";
const TWO_MATTERS = JSON.stringify({
  matters: [
    {
      title: "项目周会", category: "meeting", start: "2026-12-03T06:00:00.000Z",
      end: null, durationMinutes: 30, attendees: [], confidence: "high",
      evidence: ["后天下午两点开项目周会"], needsUserConfirmation: [],
    },
    {
      title: "设计评审", category: "meeting", start: "2026-12-03T07:00:00.000Z",
      end: null, durationMinutes: 30, attendees: [], confidence: "high",
      evidence: ["后天下午三点开设计评审"], needsUserConfirmation: [],
    },
  ],
});

interface Harness {
  t: ReturnType<typeof makeTempDb>;
  sourceId: string;
  taskId: string;
  deps: CoordinatorDeps;
}

function setup(complete?: ModelComplete): Harness {
  const t = makeTempDb();
  migrate(t.db);
  const saved = SourceEventStore.prototype.record.call(new SourceEventStore(t.db), {
    kind: "email", triggerId: "trg_mail", sourceKey: "email:INBOX:1",
    occurredAt: "2026-12-01T08:00:00.000Z", subject: "两个会", from: "boss@example.com",
    body: BODY,
  });
  const task = createTask(t.db, {
    intent: "处理两个会议的邮件", source: "proactive",
    declared: { kind: "agenda", source_event_id: saved.event.id, proposal_id: "" },
  });
  new AgendaStore(t.db).putSource({
    id: saved.event.id, triggerId: "trg_mail", sourceKey: "email:INBOX:1",
    contentHash: saved.event.contentHash, kind: "email", bodyHash: saved.event.bodyHash,
    status: "dispatched", taskId: task.id,
  });
  return {
    t,
    sourceId: saved.event.id,
    taskId: task.id,
    deps: {
      db: t.db, config: CONFIG,
      complete: complete ?? (async () => ({ text: TWO_MATTERS, toolCalls: [] })),
      now: () => NOW,
    },
  };
}

function declaredOf(db: LedgerDb, taskId: string): Record<string, unknown> {
  return JSON.parse(getTask(db, taskId)?.declared_json || "{}") as Record<string, unknown>;
}

function handlerDeps(h: Harness, feishu: FeishuHandLike): { deps: CoordinatorDeps; feishu: FeishuHandLike } {
  return { deps: { ...h.deps, feishu }, feishu };
}

function contextOf(db: LedgerDb, taskId: string): AgendaHandlerContext {
  const task = getTask(db, taskId)!;
  return {
    task,
    taskId,
    workerId: "worker_phase_d",
    runEpoch: Number(task.run_epoch),
    sessionKey: `task:${taskId}`,
  };
}

function emptyEventsFeishu(onCreate?: (req: Parameters<FeishuHandLike["run"]>[0]) => void): FeishuHandLike {
  return {
    async run(req) {
      if (req.action === "events") return { ok: true, data: { items: [] } };
      onCreate?.(req);
      return { ok: true, data: { event_id: "evt_unexpected" } };
    },
  };
}

test("阶段 D：一封邮件两个会议只调模型一次，落两条提案且各自独立查重字段", async () => {
  let calls = 0;
  const h = setup(async () => { calls += 1; return { text: TWO_MATTERS, toolCalls: [] }; });
  try {
    const started = await runCoordinator(h.taskId, h.deps);
    const first = await runCoordinator(h.taskId, h.deps);
    assert.equal(calls, 1, "一次提取只调一次模型");
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((p) => p.matterKey)).size, 2, "每个 matterKey 独立提案");
    assert.equal(new Set(rows.map((p) => p.id)).size, 2);
    assert.equal(rows.filter((p) => p.status === "draft").length, 2);
    assert.equal(first.proposal.id, rows[0]!.id, "当前声明指向第一条 draft");
    assert.equal(declaredOf(h.t.db, h.taskId)["proposal_id"], first.proposal.id);
    assert.equal(queryEvents(h.t.db, { type: AGENT_EVENT_TYPES.proposed }).length, 2);
    assert.equal(queryEvents(h.t.db, { type: AGENT_EVENT_TYPES.extracted }).length, 1);
  } finally {
    h.t.cleanup();
  }
});

test("阶段 D：第一次 scheduled 后切换到第二条；两条都 scheduled 后任务 done", async () => {
  const h = setup();
  const createIds: string[] = [];
  const feishu = emptyEventsFeishu((req) => {
    if (req.action === "create") createIds.push(req.params.summary as string);
  });
  const { deps } = handlerDeps(h, feishu);
  try {
    const started = await runCoordinator(h.taskId, h.deps);
    const first = await runCoordinator(h.taskId, h.deps);
    const rowsBefore = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    assert.equal(rowsBefore.length, 2);

    markProposalScheduled(h.t.db, first.proposal.id, h.taskId, "evt_first");
    const handler = createAgendaHandler({ deps, feishu, identity: { remember() {} } });
    const firstRun = await handler(contextOf(h.t.db, h.taskId));
    assert.equal(firstRun?.state, "queued", "还有第二条时必须回 queued，不能 done");
    assert.equal(createIds.length, 0, "已 scheduled 的事项不能再调 create");
    const declared = declaredOf(h.t.db, h.taskId);
    assert.equal(declared["proposal_id"], rowsBefore[1]!.id, "declared 原子切到下一条 draft");
    assert.equal(declared["retry_version"], undefined);
    assert.equal(declared["previous_proposal_id"], undefined);

    const secondRun = await handler(contextOf(h.t.db, h.taskId));
    assert.equal(secondRun?.state, "done", "两条都完成后才能 done");
    assert.deepEqual(createIds, ["设计评审"], "只对第二条事项执行 create，仍保留双标记审批门禁");
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    assert.equal(rows.every((p) => p.status === "scheduled"), true);
    assert.equal(new AgendaStore(h.t.db).getSource(h.sourceId)?.status, "scheduled");
  } finally {
    h.t.cleanup();
  }
});

test("阶段 D：拒绝一个事项后重排到下一条，第二条仍可审批", async () => {
  const h = setup();
  try {
    const first = await runCoordinator(h.taskId, h.deps);
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    const approval = createApproval(h.t.db, {
      task_id: h.taskId, kind: "tool_call", tier: 4, title: "第一项建日程",
      detail: { question: "同意吗", options: ["同意", "拒绝"] },
      subject_key: `agenda:${h.taskId}:${first.proposal.id}`,
      ttlMs: 3600_000,
    });
    new AgendaStore(h.t.db).setProposalExecution(first.proposal.id, "draft", { approvalId: approval.approval.id });
    markProposalWaiting(h.t.db, first.proposal.id, h.taskId, approval.approval.id);
    setTaskState(h.t.db, h.taskId, "awaiting_approval", { reason: "等第一项审批" });
    h.t.db.prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(approval.approval.id);

    const resumed = resumeAfterDecision(h.t.db, approval.approval.id);
    assert.equal(resumed.action, "requeued", "拒绝一个事项不能取消整条来源任务");
    assert.equal(getTask(h.t.db, h.taskId)?.state, "queued");
    assert.equal(declaredOf(h.t.db, h.taskId)["proposal_id"], rows[1]!.id);
    const afterReject = await runCoordinator(h.taskId, h.deps);
    assert.equal(new AgendaStore(h.t.db).getProposal(afterReject.proposal.id)?.status, "draft");

    const secondRun = await runCoordinator(h.taskId, h.deps);
    assert.equal(secondRun.proposal.id, rows[1]!.id);
    assert.equal(new AgendaStore(h.t.db).getProposal(rows[1]!.id)?.status, "draft");
    assert.equal(queryEvents(h.t.db, { type: AGENT_EVENT_TYPES.dismissed }).length >= 1, true);
  } finally {
    h.t.cleanup();
  }
});

test("阶段 D：needs_review 事项不跳过，下一条必须 paused", async () => {
  const h = setup();
  const feishu: FeishuHandLike = {
    async run(req) {
      if (req.action === "events") return { ok: true, data: { items: [] } };
      return { ok: true, data: {} };
    },
  };
  const { deps } = handlerDeps(h, feishu);
  try {
    const first = await runCoordinator(h.taskId, h.deps);
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    markProposalScheduled(h.t.db, first.proposal.id, h.taskId, "evt_first");
    h.t.db.prepare("UPDATE agenda_proposals SET status = 'needs_review', execution_state = 'uncertain' WHERE id = ?")
      .run(rows[1]!.id);

    const handler = createAgendaHandler({ deps, feishu, identity: { remember() {} } });
    const runtime = { subagent: { async run() { throw new Error("agenda 不应进入通用工人"); } } };
    const dispatcher = new Dispatcher({
      db: h.t.db,
      config: defaultConfig(),
      runtime: runtime as unknown as ConstructorParameters<typeof Dispatcher>[0]["runtime"],
      agendaHandler: handler,
      verify: () => ({ ok: true, detail: "测试跳过完整性校验" }),
    });
    const tick = await dispatcher.tickOnce();
    dispatcher.stop();
    assert.equal(tick.results[0]?.state, "paused", "needs_review 不能跳过直接 done");
    assert.equal(getTask(h.t.db, h.taskId)?.state, "paused");
    assert.equal(new AgendaStore(h.t.db).getProposal(rows[1]!.id)?.status, "needs_review");
  } finally {
    h.t.cleanup();
  }
});

test("阶段 D：旧 matter_index 只读兼容，不建 child task", async () => {
  const h = setup();
  h.t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
    kind: "agenda", source_event_id: h.sourceId, proposal_id: "", matter_index: 1,
  }), h.taskId);
  try {
    await runCoordinator(h.taskId, h.deps);
    const children = h.t.db.prepare("SELECT declared_json FROM tasks WHERE id != ?").all(h.taskId) as Array<{ declared_json: string }>;
    const withIndex = children.filter((c) => {
      const d = JSON.parse(c.declared_json || "{}") as Record<string, unknown>;
      return typeof d["matter_index"] === "number";
    });
    assert.equal(withIndex.length, 0, "旧 matter_index 不建子任务");
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    assert.equal(rows.length, 2, "旧 matter_index 不影响全量建提案");
  } finally {
    h.t.cleanup();
  }
});

test("阶段 D：重启复用 extraction_hash 缓存，不再调模型也不重复建提案", async () => {
  let calls = 0;
  const h = setup(async () => { calls += 1; return { text: TWO_MATTERS, toolCalls: [] }; });
  try {
    const first = await runCoordinator(h.taskId, h.deps);
    markProposalScheduled(h.t.db, first.proposal.id, h.taskId, "evt_first");
    const before = queryEvents(h.t.db, { type: AGENT_EVENT_TYPES.extracted }).length;
    const restarted = await runCoordinator(h.taskId, h.deps);
    assert.equal(calls, 1, "重启后不应重新调模型");
    assert.equal(queryEvents(h.t.db, { type: AGENT_EVENT_TYPES.extracted }).length, before);
    assert.notEqual(restarted.proposal.id, first.proposal.id, "重启后推进到下一条缓存提案");
    assert.equal(new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId).length, 2, "不重复建提案");
  } finally {
    h.t.cleanup();
  }
});

test("阶段 D：confirm_time / ignore 事项也落独立提案，不静默丢弃", async () => {
  const h = setup(async () => ({ text: JSON.stringify({
    matters: [
      {
        title: "广告", category: "promotion", start: "2026-12-03T06:00:00.000Z",
        end: undefined, durationMinutes: 30, attendees: [], confidence: "high",
        evidence: ["后天促销广告"], needsUserConfirmation: [],
      } satisfies Matter,
      {
        title: "待定会议", category: "meeting", start: "2026-12-03T07:00:00.000Z",
        end: undefined, durationMinutes: 30, attendees: [], confidence: "high",
        evidence: ["后天下午三点开会"], needsUserConfirmation: ["参会人未确认"],
      } satisfies Matter,
    ],
  }), toolCalls: [] }));
  try {
    await ingestAgendaSource(h.t.db, {
      kind: "email", triggerId: "trg_mail2", sourceKey: "email:INBOX:2",
      occurredAt: new Date(NOW).toISOString(), subject: "广告和待定会", body: BODY,
    });
    await runCoordinator(h.taskId, h.deps);
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    assert.equal(rows.length, 2, "ignore / confirm_time 都必须落提案");
    assert.equal(rows.some((p) => p.status === "draft" || p.status === "needs_review"), true);
  } finally {
    h.t.cleanup();
  }
});
