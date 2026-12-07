import test from "node:test";
import assert from "node:assert/strict";
import { createApproval, createTask, getTask, listSpend, listTasks, migrate, putArtifact, queryEvents, setTaskState, type LedgerDb } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";
import { runCoordinator, approvalFieldsOf, createAgendaHandler, isNoSideEffectFailure, preCreateCheckPolicy, AGENT_EVENT_TYPES, extractionFallbackId, EXTRACTION_FALLBACK_MATTER_KEY, type CoordinatorDeps } from "./coordinator.ts";
import { resumeAfterDecision } from "../dispatch/resume.ts";
import { retryStateOf, clearExtractionRetry } from "./budget.ts";
import { createDescription, fetchEventsForDedupe } from "./dedupe.ts";
import { recoverAgendaSideEffects } from "./recovery.ts";
import { AgendaStore } from "./store.ts";
import { ingestAgendaSource } from "./ingest.ts";
import type { PlannerConfig } from "./planner.ts";
import type { FeishuHandLike } from "./feishu-calendar.ts";

const config: PlannerConfig = {
  calendarId: "charlie", timezone: "Asia/Shanghai", defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"], ignoreCategories: ["promotion", "notification"], autoCreate: false,
};

const NOW = Date.parse("2026-12-01T08:00:00.000Z");

/** handler 测试默认使用已配置日历；空日历解析另有专项测试。 */
function handlerDeps(db: LedgerDb, feishu: FeishuHandLike): CoordinatorDeps {
  return makeDeps(db, MATTER_JSON, feishu);
}

async function runHandler(
  t: { db: LedgerDb },
  taskId: string,
  deps: CoordinatorDeps,
  feishu: FeishuHandLike,
): Promise<Awaited<ReturnType<ReturnType<typeof createAgendaHandler>>>> {
  const handler = createAgendaHandler({ deps, feishu, identity: { remember() {} } });
  setTaskState(t.db, taskId, "running");
  const task = getTask(t.db, taskId);
  assert.ok(task !== null);
  return handler({
    task,
    taskId,
    workerId: "worker_test",
    runEpoch: Number(task.run_epoch),
    sessionKey: `task:${taskId}`,
  });
}

function emptyEventsHand(hand: FeishuHandLike): FeishuHandLike {
  return {
    async run(req) {
      if (req.action === "events") return { ok: true, data: { items: [] } };
      return hand.run(req);
    },
  };
}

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
  assert.match(fields.find((f) => f.label === "来源")?.value ?? "", /sev_9/);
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

test("handler：建前查重失败时不创建日程，停在等待审批转人工", async () => {
  const { t, taskId } = setup();
  const calls: string[] = [];
  let eventsCalls = 0;
  const feishu: FeishuHandLike = {
    async run(req) {
      calls.push(req.action);
      if (req.action === "events") {
        eventsCalls += 1;
        // 第 1 次是规划阶段忙闲查询（要成功），第 2 次是建前查重（失败）。
        if (eventsCalls >= 2) return { ok: false, code: "scope_missing", text: "缺权限" };
        return { ok: true, data: { items: [] } };
      }
      return { ok: true, data: {} };
    },
  };
  try {
    const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
    assert.equal(report?.state, "paused");
    assert.match(report?.detail ?? "", /查重失败|人工确认/);
    assert.deepEqual(calls, ["events", "events"], "只查重两次（忙闲+建前），绝不 create");
  } finally {
    t.cleanup();
  }
});

test("handler：查重发现同一来源已建过，补 proposal scheduled + event_id", async () => {
  const { t, taskId, sourceId } = setup();
  ingestAgendaSource(t.db, {
    kind: "email", triggerId: "trg1", sourceKey: "email:INBOX:1",
    occurredAt: "2026-12-01T08:00:00.000Z", subject: "周会", body: "后天下午两点开项目周会",
  });
  const deps = makeDeps(t.db, MATTER_JSON);
  const proposal = (await runCoordinator(taskId, deps)).proposal;
  const createdCalls: string[] = [];
  const feishu: FeishuHandLike = {
    async run(req) {
      if (req.action === "calendars") {
        return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
      }
      if (req.action === "events") {
        return {
          ok: true,
          data: {
            items: [{
              event_id: "fs_existing", summary: "项目周会",
              description: `alldot:source=${sourceId}\nalldot:proposal=${proposal.id}`,
              start_time: { timestamp: String(Math.floor(Date.parse("2026-12-03T06:00:00.000Z") / 1000)) },
              end_time: { timestamp: String(Math.floor(Date.parse("2026-12-03T06:30:00.000Z") / 1000)) },
            }],
          },
        };
      }
      createdCalls.push(req.action);
      return { ok: true, data: {} };
    }
  };
  try {
    const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
    assert.equal(report?.state, "done");
    assert.deepEqual(createdCalls, [], "已建过就不再 create");
    const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
    const proposalId = String(declared["proposal_id"] ?? "");
    const row = new AgendaStore(t.db).getProposal(proposalId);
    assert.equal(row?.status, "scheduled");
    assert.equal(row?.eventId, "fs_existing");
    assert.equal(new AgendaStore(t.db).getSource(sourceId)?.status, "scheduled");
  } finally {
    t.cleanup();
  }
});

test("handler：source-only 旧标记不误判已建，仍转人工", async () => {
  const { t, taskId, sourceId } = setup();
  const deps = makeDeps(t.db, MATTER_JSON);
  const proposal = (await runCoordinator(taskId, deps)).proposal;
  const createdCalls: string[] = [];
  const feishu: FeishuHandLike = {
    async run(req) {
      if (req.action === "calendars") {
        return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
      }
      if (req.action === "events") {
        return {
          ok: true,
          data: {
            items: [{
              event_id: "fs_source_only", summary: "项目周会",
              description: `alldot:source=${sourceId}`,
              start_time: { timestamp: String(Math.floor(Date.parse("2026-12-03T06:00:00.000Z") / 1000)) },
              end_time: { timestamp: String(Math.floor(Date.parse("2026-12-03T06:30:00.000Z") / 1000)) },
            }],
          },
        };
      }
      createdCalls.push(req.action);
      return { ok: true, data: {} };
    }
  };
  try {
    const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
    assert.equal(report?.state, "paused");
    assert.deepEqual(createdCalls, [], "source-only 不能当命中，也不应继续 create");
    const row = new AgendaStore(t.db).getProposal(proposal.id);
    assert.equal(row?.status, "needs_review");
    assert.equal(row?.executionState, "uncertain");
  } finally {
    t.cleanup();
  }
});

test("handler：审批卡回传 approval_id 要写回 proposal", async () => {
  for (const approvalId of ["apv_1", "apv_1"]) {
    const { t, taskId } = setup();
    const createCalls: string[] = [];
    const feishu: FeishuHandLike = {
      async run(req) {
        if (req.action === "events") return { ok: true, data: { items: [] } };
        if (req.action === "calendars") {
          return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
        }
        createCalls.push(req.action);
        return { ok: false, code: "awaiting_approval", text: "已出请示卡", approvalId };
      },
    };
    try {
      const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
      assert.equal(report?.state, "awaiting_approval");
      assert.deepEqual(createCalls, ["create"]);
      const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
      const row = new AgendaStore(t.db).getProposal(String(declared["proposal_id"]));
      assert.equal(row?.approvalId, approvalId);
      assert.equal(row?.status, "waiting_approval");
      // A1：不成功的 awaiting_approval 把 executing 收敛为 approved，不清审批 id。
      assert.equal(row?.executionState, "approved");
      assert.equal(
        queryEvents(t.db, { type: "agenda_proposal_approval_pending" }).length, 1,
        "awaiting_approval 记 agenda_proposal_approval_pending",
      );
    } finally {
      // 每次循环都是独立任务与临时账本，互不污染。
      t.cleanup();
    }
  }
});

test("handler：飞书 create 返回 event_id 时写 scheduled（兼容旧/嵌套形状）", async () => {
  for (const legacy of [false, true]) {
    const { t, taskId, sourceId } = setup();
    ingestAgendaSource(t.db, {
      kind: "email", triggerId: "trg1", sourceKey: "email:INBOX:1",
      occurredAt: "2026-12-01T08:00:00.000Z", subject: "周会", body: "后天下午两点开项目周会",
    });
    const feishu: FeishuHandLike = {
      async run(req) {
        if (req.action === "events") return { ok: true, data: { items: [] } };
        if (legacy) return { ok: true, data: { calendar_id: "charlie", event: { event_id: "evt_nested" } } };
        return { ok: true, data: { event_id: "evt_legacy" } };
      },
    };
    try {
      const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
      assert.equal(report?.state, "done");
      const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
      const row = new AgendaStore(t.db).getProposal(String(declared["proposal_id"]));
      assert.equal(row?.eventId, legacy ? "evt_nested" : "evt_legacy");
      assert.equal(row?.status, "scheduled");
      assert.equal(new AgendaStore(t.db).getSource(sourceId)?.status, "scheduled");
    } finally {
      t.cleanup();
    }
  }
});

test("handler：run.ok 但缺 event_id，写 uncertain + paused，不写 scheduled", async () => {
  const { t, taskId } = setup();
  const feishu: FeishuHandLike = {
    async run(req) {
      if (req.action === "events") return { ok: true, data: { items: [] } };
      return { ok: true, data: {} };
    },
  };
  try {
    const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
    assert.equal(report?.state, "paused");
    const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
    const row = new AgendaStore(t.db).getProposal(String(declared["proposal_id"]));
    assert.equal(row?.executionState, "uncertain");
    assert.equal(row?.status, "needs_review");
    assert.match(row?.lastError ?? "", /event_id/);
  } finally {
    t.cleanup();
  }
});

test("handler：失败码语义按安全契约分流：unknown 保守，明确无副作用才 none", async () => {
  assert.equal(isNoSideEffectFailure({ ok: false, code: "failed", text: "飞书接口失败" }), false);
  for (const code of ["bad_request", "scope_missing"]) {
    assert.equal(isNoSideEffectFailure({ ok: false, code, text: code }), true);
  }
  assert.equal(preCreateCheckPolicy("executing"), "recover_or_pause");
  assert.equal(preCreateCheckPolicy("uncertain"), "recover_or_pause");
  assert.equal(preCreateCheckPolicy("none"), "normal");
  for (const code of ["failed", "bad_request", "scope_missing"]) {
    const { t, taskId } = setup();
    const feishu: FeishuHandLike = emptyEventsHand({
      async run(req) {
        if (req.action === "calendars") {
          return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
        }
        return { ok: false, code, text: `飞书 ${code}` };
      },
    });
    try {
      const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
      assert.equal(report?.state, "paused");
      const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
      const row = new AgendaStore(t.db).getProposal(String(declared["proposal_id"]));
      assert.match(row?.lastError ?? "", new RegExp(code));
      if (code === "failed") {
        assert.equal(row?.executionState, "uncertain", "unknown failed 必须保守当副作用未知");
        assert.equal(row?.status, "needs_review");
      } else {
        assert.equal(row?.executionState, "none", `${code} 明确无副作用`);
        // A4：无副作用失败把审批态提案降回 draft 并清 approval_id，下一轮能真正重试。
        assert.equal(row?.status, "draft");
        assert.equal(row?.approvalId, null);
        assert.equal(
          queryEvents(t.db, { type: "agenda_proposal_failed_retryable" }).length, 1,
          "无副作用失败记 agenda_proposal_failed_retryable",
        );
      }
    } finally {
      t.cleanup();
    }
  }
});

test("coordinator：retry_create 生成新提案，旧提案保留且新标记不重", async () => {
  const { t, taskId } = setup();
  try {
    const first = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    const oldRow = new AgendaStore(t.db).getProposal(first.proposal.id)!;
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
      kind: "agenda", source_event_id: first.proposal.sourceEventId,
      proposal_id: first.proposal.id, retry_version: oldRow.version + 1,
    }), taskId);
    const retry = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    assert.notEqual(retry.proposal.id, first.proposal.id, "重试必须新建提案，不能复用旧 id");
    assert.match(retry.proposal.description ?? "", new RegExp(`alldot:proposal=${retry.proposal.id}`));
    assert.equal(retry.toolCall?.action, "create");
    const store = new AgendaStore(t.db);
    assert.equal(store.getProposal(first.proposal.id)?.status, oldRow.status, "旧提案只读保留");
    assert.equal(store.getProposal(retry.proposal.id)?.status, "draft");
    assert.equal(queryEvents(t.db, { type: "agenda_retry_proposal_created" }).length, 1);
  } finally {
    t.cleanup();
  }
});

test("coordinator：retry_version 下已存在 v2 提案时直接复用，不建 v3 且审批绑定 v2", async () => {
  const { t, taskId } = setup();
  try {
    const first = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    const oldRow = new AgendaStore(t.db).getProposal(first.proposal.id)!;
    const v2 = { ...first.proposal, id: "spp_v2", description: createDescription(first.proposal.description, first.proposal.sourceEventId, "spp_v2") };
    const v2Hash = putArtifact(t.db, JSON.stringify(v2)).hash;
    const store = new AgendaStore(t.db);
    store.putProposal({
      id: "spp_v2", sourceId: first.proposal.sourceEventId, matterKey: "m_v2", status: "waiting_approval",
      artifactHash: v2Hash, taskId, calendarId: "charlie", approvalId: "apv_v2", executionState: "none",
      startMinute: v2.start?.slice(0, 16) ?? "",
    });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({
      kind: "agenda", source_event_id: first.proposal.sourceEventId,
      proposal_id: "spp_v2", previous_proposal_id: first.proposal.id, retry_version: 2,
    }), taskId);

    const retry = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    assert.equal(retry.proposal.id, "spp_v2", "桥已建 v2 时必须复用，不能再建 v3");
    assert.equal(retry.toolCall, null, "v2 已有审批，不能再丢 create 动作绕过审批");
    assert.match(retry.reason ?? "", /reused_awaiting_approval/);
    assert.equal(store.getProposal("spp_v2")?.approvalId, "apv_v2", "requireNewApproval 绑定 v2 审批");
    assert.equal(queryEvents(t.db, { type: "agenda_retry_proposal_created" }).length, 0, "不能生成 v3 事件");
    assert.equal(store.listProposalsOfSource(first.proposal.sourceEventId).length, 2);
  } finally {
    t.cleanup();
  }
});

test("coordinator：解析目标日历后原子回写 proposal.calendar_id，卡片与动作同值", async () => {
  const { t, taskId } = setup();
  const seen: Array<{ action: string; params?: Record<string, unknown>; detail?: string }> = [];
  const feishu: FeishuHandLike = {
    async run(req) {
      seen.push({ action: req.action, params: req.params, detail: req.approval_detail?.fields?.find((f) => f.label === "时间")?.value });
      if (req.action === "calendars") {
        return { ok: true, data: { calendars: [{ calendar_id: "cal_resolved" }] } };
      }
      if (req.action === "events") return { ok: true, data: { items: [] } };
      return { ok: false, code: "awaiting_approval", text: "已出请示卡", approvalId: "apv_cal" };
    },
  };
  try {
    const configWithEmptyCalendar = { ...config, calendarId: "" };
    const deps = { ...makeDeps(t.db, MATTER_JSON, feishu), config: configWithEmptyCalendar };
    const result = await runCoordinator(taskId, deps);
    assert.equal(result.proposal.calendarId, "cal_resolved");
    const store = new AgendaStore(t.db);
    const row = store.getProposal(result.proposal.id);
    assert.equal(row?.calendarId, "cal_resolved", "出审批前必须原子回写业务行");

    const report = await runHandler(t, taskId, { ...deps, config: configWithEmptyCalendar }, feishu);
    assert.equal(report?.state, "awaiting_approval");
    const eventsCall = seen.find((s) => s.action === "events");
    assert.equal(eventsCall?.params?.calendar_id, "cal_resolved", "查重必须用回写后的日历");
    const createCall = seen.find((s) => s.action === "create");
    assert.equal(createCall?.params?.calendar_id, "cal_resolved", "create 必须用回写后的日历");
    assert.match(createCall?.detail ?? "", /cal_resolved/, "审批卡时间项必须显示同一日历");
    assert.equal(new AgendaStore(t.db).getProposal(result.proposal.id)?.calendarId, "cal_resolved", "handler 后仍保持同一值");
  } finally {
    t.cleanup();
  }
});

test("dedupe：分页 token 异常返回失败，不让 handler 误判为空结果", async () => {
  const cases = [
    { data: { items: [], has_more: true }, reason: /has_more=true 但没有 page_token/ },
    { data: { items: [], has_more: true, page_token: "tok" }, reason: /token 不前进/ },
    { data: { items: [], page_token: "tok" }, reason: /token 不前进/ },
  ];
  for (const item of cases) {
    const hand: FeishuHandLike = {
      async run() {
        return { ok: true, data: item.data };
      },
    };
    const out = await fetchEventsForDedupe({
      hand, taskId: "task_paging", calendarId: "charlie", toolCallId: "check",
      window: { start: "2026-12-03T06:00:00.000Z", end: "2026-12-03T06:30:00.000Z" },
    });
    assert.equal(out.ok, false);
    assert.match(out.ok === false ? out.reason : "", item.reason);
  }
});

test("handler：forceManualApproval 强制 5/6 档人工审批", async () => {
  const { t, taskId } = setup();
  const seen: Array<{ manual?: boolean }> = [];
  const feishu: FeishuHandLike = {
    async run(req) {
      if (req.action === "calendars") {
        return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
      }
      if (req.action === "events") return { ok: true, data: { items: [] } };
      seen.push({ manual: req.forceManualApproval });
      return { ok: false, code: "awaiting_approval", text: "已出请示卡", approvalId: "apv_manual" };
    }
  };
  try {
    const report = await runHandler(t, taskId, handlerDeps(t.db, feishu), feishu);
    assert.equal(report?.state, "awaiting_approval");
    assert.deepEqual(seen, [{ manual: true }]);
  } finally {
    t.cleanup();
  }
});

test("recoverAgendaSideEffects：命中补记 scheduled，未命中留 uncertain 不 POST", async () => {
  const cases = [
    {
      name: "hit", eventId: "fs_recovered", expected: "hit", state: "scheduled",
      status: "scheduled" as const, execution: "uncertain" as const, taskState: "done",
    },
    {
      name: "not_found", eventId: "", expected: "not_found", state: "needs_review",
      status: "needs_review" as const, execution: "uncertain" as const, taskState: "paused",
    },
  ];
  for (const item of cases) {
    const { t, taskId } = setup();
    try {
      const result = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
      const store = new AgendaStore(t.db);
      store.setProposalExecution(result.proposal.id, "draft", { executionState: "executing" });
      const posts: string[] = [];
      const feishu: FeishuHandLike = {
        async run(req) {
          if (req.action !== "events") posts.push(req.action);
          return {
            ok: true,
            data: {
              items: item.eventId === "" ? [] : [{
                event_id: item.eventId,
                description: `alldot:source=${result.proposal.sourceEventId}\nalldot:proposal=${result.proposal.id}`,
              }],
            },
          };
        },
      };
      const recovered = await recoverAgendaSideEffects(t.db, { feishu });
      assert.equal(recovered[item.expected === "hit" ? "recovered" : "notFound"].length, 1);
      assert.deepEqual(posts, [], "恢复扫描只查日历，绝不 POST create");
      const row = store.getProposal(result.proposal.id);
      assert.equal(row?.status, item.status);
      assert.equal(getTask(t.db, taskId)?.state, item.taskState);
    } finally {
      t.cleanup();
    }
  }
});

test("coordinator：模型 usage 入 spend_ledger，预算耗尽时不再调模型也不建任务", async () => {
  const { t, taskId, sourceId } = setup();
  let calls = 0;
  const complete: ModelComplete = async () => {
    calls += 1;
    return {
      text: MATTER_JSON,
      toolCalls: [],
      usage: { input_tokens: 120, output_tokens: 40 },
    };
  };
  try {
    const deps = { ...makeDeps(t.db, MATTER_JSON), complete, config: { ...config, maxDailyExtractions: 1 } };
    await runCoordinator(taskId, deps);
    assert.equal(calls, 1);
    const spend = listSpend(t.db, taskId);
    assert.ok(spend.length >= 1, "usage 必须入账");
    assert.equal(spend[0]?.input_tokens, 120);
    assert.equal(spend[0]?.output_tokens, 40);

    // 第二个任务：不同 source_id / 不同来源；今日预算已耗尽，不调模型，出 confirm_time 等人工。
    const savedSecond = new SourceEventStore(t.db).record({
      kind: "email", triggerId: "trg2", sourceKey: "email:INBOX:2",
      occurredAt: "2026-12-01T08:00:00.000Z", subject: "另一个会", from: "peer@example.com",
      body: "后天上午十点开另一个会",
    });
    assert.notEqual(savedSecond.event.id, sourceId);
    const second = createTask(t.db, {
      intent: "第二个来源", source: "proactive",
      declared: { kind: "agenda", source_event_id: savedSecond.event.id },
    });
    const result = await runCoordinator(second.id, deps);
    assert.equal(calls, 1, "预算耗尽不能再调模型");
    assert.equal(result.proposal.action, "confirm_time");
    assert.match(result.proposal.reason, /预算耗尽/);
    assert.equal(result.proposal.sourceEventId, savedSecond.event.id);
  } finally {
    t.cleanup();
  }
});

test("coordinator：一条来源提取出多个事项时，只主任务建一次子任务", async () => {
  const { t, taskId } = setup();
  const two = JSON.stringify({
    matters: [
      { title: "周会", category: "meeting", start: "2026-12-03T06:00:00.000Z", end: null, durationMinutes: 30, attendees: [], confidence: "high", evidence: ["后天下午两点开周会"], needsUserConfirmation: [] },
      { title: "交报告", category: "deadline", start: "2026-12-04T06:00:00.000Z", end: null, durationMinutes: 30, attendees: [], confidence: "high", evidence: ["大后天交报告"], needsUserConfirmation: [] },
    ],
  });
  try {
    await runCoordinator(taskId, makeDeps(t.db, two));
    const children = t.db.prepare("SELECT id, declared_json FROM tasks WHERE id != ?").all(taskId) as Array<{ id: string; declared_json: string }>;
    const agendaChildren = children.filter((c) => {
      const d = JSON.parse(c.declared_json || "{}") as Record<string, unknown>;
      return d["kind"] === "agenda" && typeof d["matter_index"] === "number";
    });
    assert.equal(agendaChildren.length, 0, "阶段 B 不新建 child task；多事项编排留到阶段 D");
  } finally {
    t.cleanup();
  }
});

// ── A 组：审批收敛 / 副作用闸门 / 无副作用失败重试 ─────────────────────────────

test("B：setExtraction 条件迁移 pending→complete、failed→complete、failed→pending 真，complete→pending 假", async () => {
  const { t, sourceId, taskId } = setup();
  try {
    const store = new AgendaStore(t.db);
    const saved = new SourceEventStore(t.db).get(sourceId)!;
    store.putSource({
      id: sourceId, triggerId: saved.event.triggerId, sourceKey: saved.event.sourceKey,
      contentHash: saved.event.contentHash, kind: saved.event.kind,
      bodyHash: saved.event.bodyHash, status: "dispatched", taskId,
    });
    assert.equal(store.setExtraction(sourceId, "pending", "complete", { hash: "h1" }), true);
    assert.equal(store.getSource(sourceId)?.extractionStatus, "complete");
    assert.equal(store.setExtraction(sourceId, "complete", "pending", {}), false, "complete 不能回退 pending");
    assert.equal(store.setExtraction(sourceId, "complete", "failed", { error: "x" }), true);
    assert.equal(store.setExtraction(sourceId, "failed", "complete", { hash: "h2" }), true);
    assert.equal(store.getSource(sourceId)?.extractionHash, "h2");
    assert.equal(store.setExtraction(sourceId, "failed", "pending", {}), false, "已是 complete，failed→pending 不成立");
    assert.equal(store.setExtraction(sourceId, "complete", "failed", { error: "y" }), true);
    assert.equal(store.setExtraction(sourceId, "failed", "pending", {}), true);
    assert.equal(store.getSource(sourceId)?.extractionStatus, "pending");
  } finally {
    t.cleanup();
  }
});

test("B：提取失败不猜时间（回归），且没有落 needs_review 行", async () => {
  const { t, taskId } = setup();
  try {
    const result = await runCoordinator(taskId, makeDeps(t.db, "不是 JSON"));
    assert.equal(result.ok, true);
    assert.equal(result.proposal.action, "confirm_time");
    assert.equal(result.toolCall, null);
    assert.match(result.reason ?? "", /提取失败/);
    assert.equal(new AgendaStore(t.db).listProposalsByStatus("needs_review").length, 0);
  } finally {
    t.cleanup();
  }
});

test("A：批单 approved 后 resume→requeued，第二轮 create 参数逐字相同并落 scheduled+eventId", async () => {
  const { t, taskId } = setup();
  const paramsSeen: Array<Record<string, unknown>> = [];
  let createCount = 0;
  const feishu: FeishuHandLike = {
    async run(req) {
      if (req.action === "calendars") {
        return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
      }
      if (req.action === "events") return { ok: true, data: { items: [] } };
      createCount += 1;
      paramsSeen.push(JSON.parse(JSON.stringify(req.params)) as Record<string, unknown>);
      if (createCount === 1) return { ok: false, code: "awaiting_approval", text: "已出请示卡", approvalId: "apv_two_round" };
      return { ok: true, data: { event_id: "evt_two_round" } };
    },
  };
  try {
    const deps = handlerDeps(t.db, feishu);
    const first = await runHandler(t, taskId, deps, feishu);
    assert.equal(first?.state, "awaiting_approval");
    const store = new AgendaStore(t.db);
    const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
    const row = store.getProposal(String(declared["proposal_id"]))!;
    assert.equal(row.executionState, "approved", "A1：awaiting_approval 后回到 approved");

    const approval = createApproval(t.db, {
      task_id: taskId, kind: "tool_call", tier: 4, title: "建日程",
      detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
      subject_key: `agenda:${taskId}`,
      ttlMs: 3600_000,
    });
    t.db.prepare("UPDATE approvals SET status = 'approved' WHERE id = ?").run(approval.approval.id);
    setTaskState(t.db, taskId, "awaiting_approval");
    assert.equal(resumeAfterDecision(t.db, approval.approval.id).action, "requeued");
    assert.equal(getTask(t.db, taskId)?.state, "queued");

    setTaskState(t.db, taskId, "running");
    const second = await runHandler(t, taskId, deps, feishu);
    assert.equal(second?.state, "done");
    assert.equal(createCount, 2);
    assert.deepEqual(paramsSeen[1], paramsSeen[0], "第二轮 create 参数与第一轮逐字相同");
    const finalRow = store.getProposal(row.id)!;
    assert.equal(finalRow.status, "scheduled");
    assert.equal(finalRow.eventId, "evt_two_round");
  } finally {
    t.cleanup();
  }
});

test("A：无副作用失败后提案回 draft/none/approval_id 空，挂 failed 审批单仍能 create", async () => {
  for (const code of ["bad_request", "validation_failed"]) {
    const { t, taskId } = setup();
    let createCount = 0;
    const feishu: FeishuHandLike = emptyEventsHand({
      async run(req) {
        if (req.action === "calendars") {
          return { ok: true, data: { calendar_list: [{ calendar_id: "charlie", summary: "charlie", role: "owner", type: "primary" }] } };
        }
        createCount += 1;
        if (createCount === 1) return { ok: false, code, text: `飞书 ${code}`, approvalId: "apv_failed" };
        return { ok: true, data: { event_id: "evt_after_failed" } };
      },
    });
    try {
      const deps = handlerDeps(t.db, feishu);
      const failed = await runHandler(t, taskId, deps, feishu);
      assert.equal(failed?.state, "paused");
      // A4 无副作用失败的暂停详情带机器可识别标记，调度器靠它自动重排。
      assert.match(failed?.detail ?? "", /agenda_proposal_retry/);
      assert.match(failed?.taskState?.reason ?? "", /agenda_proposal_retry/);
      const store = new AgendaStore(t.db);
      const declared = JSON.parse(getTask(t.db, taskId)!.declared_json) as Record<string, unknown>;
      const row = store.getProposal(String(declared["proposal_id"]))!;
      assert.equal(row.status, "draft");
      assert.equal(row.executionState, "none");
      assert.equal(row.approvalId, null);

      // 挂一张 failed 审批单：execution_state=none 时不能再把它当副作用未知。
      const approval = createApproval(t.db, {
        task_id: taskId, kind: "tool_call", tier: 4, title: "建日程",
        detail: { question: "同意吗", options: ["同意", "拒绝"], detail: "" },
        subject_key: `agenda:${taskId}`, ttlMs: 3600_000,
      });
      t.db.prepare("UPDATE approvals SET status = 'failed' WHERE id = ?").run(approval.approval.id);
      setTaskState(t.db, taskId, "running");
      const retried = await runHandler(t, taskId, deps, feishu);
      assert.notEqual(retried?.state, "paused", "failed 审批单不能再把无副作用提案卡住");
      assert.equal(createCount, 2);
    } finally {
      t.cleanup();
    }
  }
});

// ── B 组：提取失败不落库、兜底稳定 id、退避重排 ────────────────────────────────

test("B：提取失败（ok=false）不落 needs_review 行，只返回带标记的暂停，reason 带 agenda_extraction_retry", async () => {
  const { t, taskId } = setup();
  try {
    const result = await runCoordinator(taskId, makeDeps(t.db, "不是 JSON"));
    assert.equal(result.ok, true);
    assert.equal(result.pauseForReview, true);
    assert.match(result.reason ?? "", /agenda_extraction_retry/);
    assert.match(result.proposal.reason, /提取失败/);
    assert.equal(result.proposal.id, extractionFallbackId(result.proposal.sourceEventId));
    // 没有落任何 needs_review 提案行
    assert.equal(new AgendaStore(t.db).listProposalsByStatus("needs_review").length, 0);
    assert.equal(retryStateOf(t.db, result.proposal.sourceEventId).attempts, 1);
  } finally {
    t.cleanup();
  }
});

test("B：退避未到不建提案、不调模型，返回带标记暂停", async () => {
  const { t, taskId, sourceId } = setup();
  let calls = 0;
  const complete: ModelComplete = async () => {
    calls += 1;
    throw new Error("boom");
  };
  try {
    const deps = { ...makeDeps(t.db, MATTER_JSON, undefined), complete };
    const first = await runCoordinator(taskId, deps);
    assert.equal(first.pauseForReview, true);
    assert.match(first.reason ?? "", /agenda_extraction_retry/);
    assert.equal(new AgendaStore(t.db).listProposalsOfSource(sourceId).length, 0, "不落阻塞提案行");
    assert.equal(new AgendaStore(t.db).listProposalsOfSource(sourceId).length, 0, "不落阻塞提案行");
    const second = await runCoordinator(taskId, deps);
    assert.equal(second.pauseForReview, true);
    assert.match(second.reason ?? "", /退避中/);
    assert.equal(calls, 2, "extractMatter 内部两次尝试后失败；退避未到不能再调模型");
    assert.equal(new AgendaStore(t.db).listProposalsOfSource(sourceId).length, 0);
  } finally {
    t.cleanup();
  }
});

test("B：退避到期重新提取，failed→complete 不抛，来源 complete 有 extraction_hash 并产出 create 提案", async () => {
  const { t, taskId, sourceId } = setup();
  let calls = 0;
  const complete: ModelComplete = async () => {
    calls += 1;
    return { text: calls <= 2 ? "不是 JSON" : MATTER_JSON, toolCalls: [] };
  };
  try {
    const deps = { ...makeDeps(t.db, MATTER_JSON), complete };
    const first = await runCoordinator(taskId, deps);
    assert.match(first.reason ?? "", /agenda_extraction_retry/);
    const store = new AgendaStore(t.db);
    assert.equal(store.getSource(sourceId)?.extractionStatus, "failed");
    // 把退避时间拨到过去，模拟到期。
    t.db.prepare("UPDATE agenda_extraction_retry SET next_at = ? WHERE source_id = ?")
      .run(new Date(NOW - 1000).toISOString(), sourceId);
    const second = await runCoordinator(taskId, deps);
    assert.equal(second.proposal.action, "create");
    assert.equal(second.toolCall?.action, "create");
    assert.equal(calls, 3, "第一次内部两次尝试失败，退避到期后第三次成功");
    const source = store.getSource(sourceId)!;
    assert.equal(source.extractionStatus, "complete");
    assert.ok(typeof source.extractionHash === "string" && source.extractionHash !== "");
  } finally {
    t.cleanup();
  }
});

test("B：maxExtractionsPerSource=1 时第二次落 needs_review 兜底；人工 dismiss 后来源回 pending，第三次能建提案", async () => {
  const { t, taskId, sourceId } = setup();
  const complete: ModelComplete = async () => ({ text: "不是 JSON", toolCalls: [] });
  const deps = { ...makeDeps(t.db, MATTER_JSON), complete, config: { ...config, maxExtractionsPerSource: 1 } };
  try {
    await runCoordinator(taskId, deps);
    const store = new AgendaStore(t.db);
    assert.equal(store.getSource(sourceId)?.extractionStatus, "failed");
    // 拨退避到期，但来源预算已用尽 → 落 needs_review 兜底。
    t.db.prepare("UPDATE agenda_extraction_retry SET next_at = ? WHERE source_id = ?")
      .run(new Date(NOW - 1000).toISOString(), sourceId);
    const second = await runCoordinator(taskId, deps);
    const rows = store.listProposalsOfSource(sourceId);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "needs_review");
    assert.equal(rows[0]!.matterKey, EXTRACTION_FALLBACK_MATTER_KEY);
    assert.equal(rows[0]!.id, extractionFallbackId(sourceId));

    // 人工 dismiss 兜底行：来源不能终态，退避清空，extraction_status 回 pending。
    clearExtractionRetry(t.db, sourceId);
    store.advanceSource(sourceId, store.getSource(sourceId)!.status, "needs_review");
    store.advanceProposal(rows[0]!.id, rows[0]!.status, "dismissed");
    store.setExtraction(sourceId, "failed", "pending", {});
    const source = store.getSource(sourceId)!;
    assert.notEqual(source.status, "dismissed");
    assert.equal(source.extractionStatus, "pending");
    assert.equal(retryStateOf(t.db, sourceId).attempts, 0);

    // 第三次：给好结果，提高来源预算，重新提取并建提案。
    t.db.prepare("DELETE FROM agenda_extraction_budget WHERE source_id = ?").run(sourceId);
    const goodComplete: ModelComplete = async () => ({ text: MATTER_JSON, toolCalls: [] });
    const goodDeps: CoordinatorDeps = { ...deps, complete: goodComplete };
    const third = await runCoordinator(taskId, goodDeps);
    assert.equal(third.proposal.action, "create");
    assert.equal(third.toolCall?.action, "create");
  } finally {
    t.cleanup();
  }
});

test("B：旧兜底行（needs_review + none:spp_ 前缀）退避到期且预算有余时重新提取，不永久 pause", async () => {
  const { t, taskId, sourceId } = setup();
  try {
    // 先建一条旧式兜底行，来源 extraction_status=failed + 退避已到期。
    const first = await runCoordinator(taskId, makeDeps(t.db, MATTER_JSON));
    const store = new AgendaStore(t.db);
    // 让旧兜底行成为第一条未终结提案。
    const firstRow = store.getProposal(first.proposal.id)!;
    store.advanceProposal(firstRow.id, firstRow.status, "dismissed");
    const oldId = `spp_${sourceId}_retry_backoff`;
    const hash = putArtifact(t.db, JSON.stringify({
      id: oldId, sourceEventId: sourceId, matterId: "none", action: "confirm_time", reason: "旧兜底",
    })).hash;
    store.putProposal({
      id: oldId, sourceId, matterKey: `none:${oldId}`, status: "needs_review",
      artifactHash: hash, taskId, startMinute: "",
    });
    store.setExtraction(sourceId, "complete", "failed", { error: "old" });
    t.db.prepare("UPDATE agenda_extraction_retry SET next_at = ? WHERE source_id = ?")
      .run(new Date(NOW - 1000).toISOString(), sourceId);
    t.db.prepare("DELETE FROM agenda_extraction_budget WHERE source_id = ?").run(sourceId);

    const SECOND_MATTER = JSON.stringify({
      matters: [{
        title: "项目周会二", category: "meeting", start: "2026-12-03T06:00:00.000Z",
        end: null, durationMinutes: 30, attendees: [], confidence: "high",
        evidence: ["后天下午两点开项目周会二"], needsUserConfirmation: [],
      }],
    });
    const second = await runCoordinator(taskId, makeDeps(t.db, SECOND_MATTER));
    assert.equal(second.proposal.action, "create", "退避到期应重新提取，不被旧兜底行卡住");
    assert.equal(store.getProposal(oldId)?.status, "dismissed", "旧兜底行被 superseded");
    assert.equal(queryEvents(t.db, { type: "agenda_proposal_superseded" }).length, 1);
    assert.equal(first.proposal.sourceEventId, sourceId);
  } finally {
    t.cleanup();
  }
});
