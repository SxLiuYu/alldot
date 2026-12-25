/**
 * 阶段 D 终审阻塞问题回归测试：
 * 恢复多事项、拒绝同事务 dismissal、审批失败转人工、confirm_time 保持 needs_review、
 * 创建顺序选择 + draft 不插队、提取缓存强制失败回滚。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { createApproval, createTask, getTask, migrate, queryEvents, setTaskState } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { AgendaStore } from "../agenda/store.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import { recoverAgenda, recoverAgendaSideEffects } from "../agenda/recovery.ts";
import { resumeAfterDecision } from "../dispatch/resume.ts";
import { createAgendaHandler, markProposalWaiting, runCoordinator, type CoordinatorDeps } from "../agenda/coordinator.ts";
import type { PlannerConfig } from "../agenda/planner.ts";
import type { FeishuHandLike } from "../agenda/feishu-calendar.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";

const CONFIG: PlannerConfig = {
  calendarId: "charlie", timezone: "Asia/Shanghai", defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"], ignoreCategories: ["promotion", "notification"], autoCreate: false,
};
const NOW = Date.parse("2026-12-01T08:00:00.000Z");
const TWO_MATTERS = JSON.stringify({ matters: [
  {
    title: "项目周会", category: "meeting", start: "2026-12-03T06:00:00.000Z", end: null,
    durationMinutes: 30, attendees: [], confidence: "high", evidence: ["后天下午两点开项目周会"],
    needsUserConfirmation: [],
  },
  {
    title: "设计评审", category: "meeting", start: "2026-12-03T07:00:00.000Z", end: null,
    durationMinutes: 30, attendees: [], confidence: "high", evidence: ["后天下午三点开设计评审"],
    needsUserConfirmation: [],
  },
] });

type Db = ReturnType<typeof makeTempDb>["db"];

interface Harness {
  t: ReturnType<typeof makeTempDb>;
  sourceId: string;
  taskId: string;
  deps: CoordinatorDeps;
}

function setup(complete?: ModelComplete): Harness {
  const t = makeTempDb();
  migrate(t.db);
  const saved = new SourceEventStore(t.db).record({
    kind: "email", triggerId: "trg_review", sourceKey: "email:INBOX:review",
    occurredAt: "2026-12-01T08:00:00.000Z", subject: "阶段 D", from: "boss@example.com", body: TWO_MATTERS,
  });
  const sourceId = saved.event.id;
  const task = createTask(t.db, {
    intent: "阶段 D 终审", source: "proactive",
    declared: { kind: "agenda", source_event_id: sourceId, proposal_id: "" },
  });
  const store = new AgendaStore(t.db);
  store.putSource({
    id: sourceId, triggerId: "trg_review", sourceKey: "email:INBOX:review", contentHash: saved.event.contentHash,
    kind: "email", bodyHash: saved.event.bodyHash, status: "dispatched", taskId: task.id,
  });
  return {
    t, sourceId, taskId: task.id,
    deps: {
      db: t.db, config: CONFIG,
      complete: complete ?? (async () => ({ text: TWO_MATTERS, toolCalls: [] })),
      now: () => NOW,
    },
  };
}

function declaredOf(db: Db, taskId: string): Record<string, unknown> {
  return JSON.parse(getTask(db, taskId)?.declared_json || "{}") as Record<string, unknown>;
}

function proposalFeishu(eventIds: string[], calls: string[] = []): FeishuHandLike {
  return {
    async run(req) {
      calls.push(req.action);
      if (req.action === "events") {
        return { ok: true, data: { items: eventIds.map((id, i) => ({
          event_id: id,
          summary: i === 0 ? "项目周会" : "设计评审",
          start_time: { timestamp: String(Math.floor(Date.parse(`2026-12-03T0${6 + i}:00:00Z`) / 1000)) },
          end_time: { timestamp: String(Math.floor(Date.parse(`2026-12-03T0${6 + i}:30:00Z`) / 1000)) },
        })) } };
      }
      return { ok: true, data: { event_id: "unexpected" } };
    },
  };
}

test("终审 1：恢复命中多事项时仅终结当前提案，任务重排继续下一条", async () => {
  const h = setup();
  try {
    await runCoordinator(h.taskId, h.deps);
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    assert.equal(rows.length, 2);
    h.t.db.prepare("UPDATE agenda_proposals SET status = 'needs_review', execution_state = 'uncertain' WHERE id = ?")
      .run(rows[0]!.id);
    setTaskState(h.t.db, h.taskId, "paused");

    const feishu: FeishuHandLike = {
      async run(req) {
        if (req.action === "events") {
          return { ok: true, data: { items: [{
            event_id: "evt_only_first",
            description: `charlie:proposal=${rows[0]!.id}`,
          }] } };
        }
        return { ok: true, data: {} };
      },
    };
    const result = await recoverAgendaSideEffects(h.t.db, { feishu });
    assert.equal(result.recovered.length, 1);
    const store = new AgendaStore(h.t.db);
    assert.equal(store.getProposal(rows[0]!.id)?.status, "scheduled");
    assert.equal(store.getProposal(rows[1]!.id)?.status, "draft", "第二条事项不能被误终结");
    assert.equal(store.getSource(h.sourceId)?.status, "dispatched", "还有事项时来源不能提前终态");
    assert.equal(getTask(h.t.db, h.taskId)?.state, "queued", "重排后继续下一条");
  } finally {
    h.t.cleanup();
  }
});

test("终审 2b：拒绝/过期/撤销按当前审批 dismissal 并切到下一条", async () => {
  for (const status of ["rejected", "expired", "revoked"] as const) {
    const h = setup();
    try {
      await runCoordinator(h.taskId, h.deps);
      const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
      h.t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
        kind: "agenda", source_event_id: h.sourceId, proposal_id: rows[0]!.id,
      }), h.taskId);
      const approval = createApproval(h.t.db, {
        task_id: h.taskId, kind: "tool_call", tier: 4, title: "建日程",
        detail: { question: "同意吗", options: ["同意", "拒绝"] },
        subject_key: `agenda:${h.taskId}:${rows[0]!.id}`, ttlMs: 3600_000,
      });
      new AgendaStore(h.t.db).setProposalExecution(rows[0]!.id, "draft", { approvalId: approval.approval.id });
      setTaskState(h.t.db, h.taskId, "awaiting_approval");
      h.t.db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, approval.approval.id);

      const result = resumeAfterDecision(h.t.db, approval.approval.id);
      const store = new AgendaStore(h.t.db);
      assert.equal(store.getProposal(rows[0]!.id)?.status, "dismissed", `${status} 必须写 dismissed`);
      assert.equal(store.getProposal(rows[1]!.id)?.status, "draft");
      assert.equal(store.getSource(h.sourceId)?.status, "dispatched", "还有事项时来源不能终结");
      assert.equal(declaredOf(h.t.db, h.taskId)["proposal_id"], rows[1]!.id);
      assert.equal(getTask(h.t.db, h.taskId)?.state, "queued", "不取消整任务");
      assert.equal(result.action, "requeued");
    } finally {
      h.t.cleanup();
    }
  }
});

test("终审 3：failed/executing 审批只在提案 execution_state=executing/uncertain 时暂停；none 可继续建", async () => {
  for (const status of ["failed", "executing"] as const) {
    for (const blocked of [true, false] as const) {
      const h = setup();
      try {
        const first = await runCoordinator(h.taskId, h.deps);
        const approval = createApproval(h.t.db, {
          task_id: h.taskId, kind: "tool_call", tier: 4, title: "建日程",
          detail: { question: "同意吗", options: ["同意", "拒绝"] },
          subject_key: `agenda:${h.taskId}:${first.proposal.id}`, ttlMs: 3600_000,
        });
        const store = new AgendaStore(h.t.db);
        store.setProposalExecution(first.proposal.id, "draft", {
          approvalId: approval.approval.id,
          executionState: blocked ? "executing" : "none",
        });
        h.t.db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, approval.approval.id);

        const result = await runCoordinator(h.taskId, h.deps);
        if (blocked) {
          assert.equal(result.pauseForReview, true, "执行态未知时必须暂停");
          assert.notEqual(result.proposal.action, "ignore");
          assert.equal(store.getProposal(first.proposal.id)?.status, "draft");
        } else {
          assert.notEqual(result.pauseForReview, true, "无副作用失败不能再被旧审批卡住");
          assert.equal(result.proposal.action, "create", "failed 审批单不应阻止真正 create");
        }

        const handler = createAgendaHandler({
          deps: h.deps, feishu: blocked ? proposalFeishu([]) : proposalFeishu([]), identity: { remember() {} },
        });
        const task = getTask(h.t.db, h.taskId)!;
        const report = await handler({
          task, taskId: h.taskId, workerId: "worker_review", runEpoch: Number(task.run_epoch),
          sessionKey: `task:${h.taskId}`,
        });
        if (blocked) {
          assert.equal(report?.state, "paused");
          assert.equal(store.getProposal(first.proposal.id)?.status, "draft");
        } else {
          assert.notEqual(report?.state, "paused", "无副作用失败后 handler 能继续推进");
        }
      } finally {
        h.t.cleanup();
      }
    }
  }
});

test("终审 4：confirm_time 进入并保持 needs_review，任务 paused，来源不终结", async () => {
  const h = setup(async () => ({ text: JSON.stringify({ matters: [{
    title: "待定会议", category: "meeting", start: "2026-12-03T07:00:00.000Z", end: null,
    durationMinutes: 30, attendees: [], confidence: "high", evidence: ["后天下午三点开会"],
    needsUserConfirmation: ["参会人未确认"],
  }] }), toolCalls: [] }));
  try {
    await runCoordinator(h.taskId, h.deps);
    const store = new AgendaStore(h.t.db);
    const row = store.listProposalsOfSource(h.sourceId)[0]!;
    assert.equal(row.status, "needs_review");
    assert.equal(row.executionState, "none", "confirm_time 是待人工状态，不是飞书副作用未知");
    assert.equal(store.getSource(h.sourceId)?.status, "dispatched", "confirm_time 不能终结来源");

    const feishu = proposalFeishu([]);
    const handler = createAgendaHandler({ deps: h.deps, feishu, identity: { remember() {} } });
    setTaskState(h.t.db, h.taskId, "running");
    const task = getTask(h.t.db, h.taskId)!;
    const report = await handler({
      task, taskId: h.taskId, workerId: "worker_confirm", runEpoch: Number(task.run_epoch),
      sessionKey: `task:${h.taskId}`,
    });
    assert.equal(report?.state, "paused");
    assert.equal(store.getProposal(row.id)?.status, "needs_review");
    assert.equal(store.getSource(h.sourceId)?.status, "dispatched");
  } finally {
    h.t.cleanup();
  }
});

test("终审 5：前一条 needs_review 挡住后一条 draft，finishNext 不插队", async () => {
  const h = setup();
  try {
    const first = await runCoordinator(h.taskId, h.deps);
    const rows = new AgendaStore(h.t.db).listProposalsOfSource(h.sourceId);
    h.t.db.prepare("UPDATE agenda_proposals SET status = 'needs_review', execution_state = 'uncertain' WHERE id = ?")
      .run(first.proposal.id);
    setTaskState(h.t.db, h.taskId, "running");

    const handler = createAgendaHandler({
      deps: h.deps, feishu: proposalFeishu([]), identity: { remember() {} },
    });
    const task = getTask(h.t.db, h.taskId)!;
    const report = await handler({
      task, taskId: h.taskId, workerId: "worker_order", runEpoch: Number(task.run_epoch),
      sessionKey: `task:${h.taskId}`,
    });
    assert.equal(report?.state, "paused");
    assert.equal(declaredOf(h.t.db, h.taskId)["proposal_id"], first.proposal.id);
    assert.equal(new AgendaStore(h.t.db).getProposal(rows[1]!.id)?.status, "draft");
  } finally {
    h.t.cleanup();
  }
});

test("终审 6：提取缓存写入强制失败时回滚，来源状态与事件不半提交", async () => {
  const h = setup();
  try {
    let calls = 0;
    const realPrepare = h.t.db.prepare.bind(h.t.db);
    let failUpdate = false;
    const dbProxy = new Proxy(h.t.db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") {
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          if (failUpdate && /UPDATE\s+agenda_sources\s+SET\s+extraction_status/is.test(sql)) {
            return { run: () => { throw new Error("注入：提取状态写入失败"); } } as unknown as ReturnType<typeof realPrepare>;
          }
          return realPrepare(sql);
        };
      },
    }) as Db;
    failUpdate = true;
    await assert.rejects(runCoordinator(h.taskId, {
      ...h.deps, db: dbProxy,
      complete: async () => { calls += 1; return { text: TWO_MATTERS, toolCalls: [] }; },
    }), /注入：提取状态写入失败/);
    failUpdate = false;

    const store = new AgendaStore(h.t.db);
    assert.equal(store.getSource(h.sourceId)?.extractionStatus, "pending");
    assert.equal(store.getSource(h.sourceId)?.extractionHash, null);
    assert.equal(queryEvents(h.t.db, { type: "matter_extracted" }).length, 0);
    assert.equal(queryEvents(h.t.db, { type: "agenda_extraction" }).length, 0);
    assert.equal(store.listProposalsOfSource(h.sourceId).length, 0);

    // 回滚后重试不会重复消费模型之外的状态；artifact 可复用但不会被错标 complete。
    await runCoordinator(h.taskId, h.deps);
    assert.equal(calls, 1);
    assert.equal(store.getSource(h.sourceId)?.extractionStatus, "complete");
    assert.equal(store.listProposalsOfSource(h.sourceId).length, 2);
  } finally {
    h.t.cleanup();
  }
});


test("最终验收：审批登记后任务收尾前崩溃，启动恢复保留审批并重排", async () => {
  const h = setup();
  try {
    const first = await runCoordinator(h.taskId, h.deps);
    const store = new AgendaStore(h.t.db);
    const approval = createApproval(h.t.db, {
      id: "apv_crash", task_id: h.taskId, kind: "tool_call", tier: 4,
      title: "crash", detail: {}, subject_key: "agenda:crash", ttlMs: 3600_000,
    });
    store.setProposalExecution(first.proposal.id, "draft", { approvalId: approval.approval.id });
    markProposalWaiting(h.t.db, first.proposal.id, h.taskId, "apv_crash");
    // 模拟审批已落库，但任务仍停在 running（awaiting_approval 尚未写入）。
    setTaskState(h.t.db, h.taskId, "running");
    const result = recoverAgenda(h.t.db);
    assert.equal(getTask(h.t.db, h.taskId)?.state, "queued");
    assert.equal(store.getProposal(first.proposal.id)?.approvalId, "apv_crash");
  } finally {
    h.t.cleanup();
  }
});
