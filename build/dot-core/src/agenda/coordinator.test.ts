import test from "node:test";
import assert from "node:assert/strict";
import { createTask, migrate, queryEvents, type LedgerDb } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";
import { runCoordinator, approvalFieldsOf, type CoordinatorDeps, AGENT_EVENT_TYPES } from "./coordinator.ts";
import type { PlannerConfig } from "./planner.ts";
import type { FeishuHandLike } from "./feishu-calendar.ts";

const config: PlannerConfig = {
  calendarId: "charlie", timezone: "Asia/Shanghai", defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"], ignoreCategories: ["promotion", "notification"], autoCreate: false,
};

const NOW = Date.parse("2026-12-01T08:00:00.000Z");

function makeDeps(db: LedgerDb, text: string, feishu?: FeishuHandLike): CoordinatorDeps {
  const complete: ModelComplete = async () => ({ text, toolCalls: [] });
  return { db, config, complete, feishu, now: () => NOW };
}

const MATTER_JSON = JSON.stringify({
  matters: [{
    title: "项目周会", category: "meeting", start: "2026-12-03T06:00:00.000Z",
    end: null, durationMinutes: 30, attendees: [], confidence: "high",
    evidence: ["后天下午两点开项目周会"], needsUserConfirmation: [],
  }],
});

function setup(): { t: ReturnType<typeof makeTempDb>; sourceId: string; taskId: string } {
  const t = makeTempDb();
  migrate(t.db);
  const store = new SourceEventStore(t.db);
  const saved = store.record({
    kind: "email", triggerId: "trg1", sourceKey: "email:INBOX:1",
    occurredAt: "2026-12-01T08:00:00.000Z", subject: "周会", from: "boss@x.com",
    body: "后天下午两点开项目周会",
  });
  const task = createTask(t.db, {
    intent: "处理周会邮件", source: "proactive",
    declared: { kind: "agenda", source_event_id: saved.event.id, proposal_id: "" },
  });
  return { t, sourceId: saved.event.id, taskId: task.id };
}

test("coordinator：主链路产出 create 提案和确定动作，不直接调飞书", async () => {
  const { t, taskId } = setup();
  try {
    const result = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    assert.equal(result.ok, true);
    assert.equal(result.proposal.action, "create");
    assert.ok(result.toolCall);
    assert.equal(result.toolCall.action, "create");
    assert.equal(result.toolCall.params.summary, "项目周会");
    assert.equal(result.toolCall.params.start, Math.floor(Date.parse("2026-12-03T06:00:00.000Z") / 1000));
    assert.equal(queryEvents(t.db, { type: AGENT_EVENT_TYPES.proposed }).length, 1);
    const task = t.db.prepare("SELECT declared_json FROM tasks WHERE id = ?").get(taskId) as { declared_json: string };
    const declared = JSON.parse(task.declared_json) as Record<string, unknown>;
    assert.equal(declared["kind"], "agenda");
    assert.ok(typeof declared["proposal_id"] === "string" && declared["proposal_id"] !== "");
  } finally {
    t.cleanup();
  }
});

test("coordinator：重复触发复用提案，不重新提取", async () => {
  const { t, taskId } = setup();
  try {
    const first = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    const calls: number[] = [];
    const complete: ModelComplete = async () => { calls.push(1); return { text: MATTER_JSON, toolCalls: [] }; };
    const second = await runCoordinator(taskId, { ...makeDeps(t.db, MATTER_JSON), complete });
    assert.equal(calls.length, 0, "第二次不应再调模型");
    assert.equal(second.proposal.id, first.proposal.id);
    assert.equal(queryEvents(t.db, { type: AGENT_EVENT_TYPES.proposed }).length, 1);
  } finally {
    t.cleanup();
  }
});

test("coordinator：提取失败落 confirm_time，不猜时间", async () => {
  const { t, taskId } = setup();
  try {
    const result = await runCoordinator(taskId, makeDeps(t.db, "不是 JSON"));
    assert.equal(result.ok, true);
    assert.equal(result.proposal.action, "confirm_time");
    assert.equal(result.toolCall, null);
    assert.match(result.reason ?? "", /提取失败/);
  } finally {
    t.cleanup();
  }
});

test("coordinator：审批卡六项字段齐全（来源/事项/时间/冲突/原文依据/操作）", () => {
  const fields = approvalFieldsOf({
    id: "spp_1", sourceEventId: "sev_9", matterId: "m1", action: "create",
    summary: "项目周会", start: "2026-12-03T06:00:00.000Z", end: "2026-12-03T06:30:00.000Z",
    description: "来源事件：sev_9\n原文依据：后天下午两点开项目周会\nalldot:source=sev_9",
    reason: "与「设计评审」冲突；不覆盖，按备选时间处理",
  }, "后天下午两点开项目周会");
  const labels = fields.map((f) => f.label);
  assert.deepEqual(labels, ["来源", "事项", "时间", "冲突", "原文依据", "操作"]);
  assert.equal(fields.find((f) => f.label === "来源")?.value, "sev_9");
  assert.match(fields.find((f) => f.label === "原文依据")?.value ?? "", /后天下午两点/);
  assert.match(fields.find((f) => f.label === "冲突")?.value ?? "", /冲突/);
});

test("coordinator：忙闲冲突时仍出 create，但理由写冲突并有备选", async () => {
  const { t, taskId } = setup();
  const feishu: FeishuHandLike = {
    async run() {
      return {
        ok: true,
        data: {
          items: [{
            summary: "设计评审", status: "confirmed",
            start_time: { timestamp: String(Math.floor(Date.parse("2026-12-03T06:00:00.000Z") / 1000)) },
            end_time: { timestamp: String(Math.floor(Date.parse("2026-12-03T06:30:00.000Z") / 1000)) },
          }],
        },
      };
    },
  };
  try {
    const result = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON, feishu));
    assert.equal(result.proposal.action, "create");
    assert.match(result.proposal.reason, /冲突/);
    assert.ok(result.proposal.alternatives && result.proposal.alternatives.length > 0);
  } finally {
    t.cleanup();
  }
});
