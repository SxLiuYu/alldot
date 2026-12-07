import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../config.ts";
import { Dispatcher } from "./scheduler.ts";
import {
  createApproval,
  createTask,
  getLock,
  getTask,
  listWorkers,
  migrate,
  queryEvents,
  putArtifact,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { createAgendaHandler, type CoordinatorDeps, AGENT_EVENT_TYPES, AGENT_EXTRACTION_RETRY_MARKER, AGENT_PROPOSAL_RETRY_MARKER, extractionFallbackId } from "../agenda/coordinator.ts";
import { AgendaStore } from "../agenda/store.ts";
import { recordExtractionFailure, retryStateOf } from "../agenda/budget.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import type { PlannerConfig } from "../agenda/planner.ts";
import type { FeishuHandLike } from "../agenda/feishu-calendar.ts";
import type { PluginRuntimeLike } from "../plugin-api.ts";
import { agendaUncertainError, type AgendaHandlerResult } from "./types.ts";

const CONFIG: PlannerConfig = {
  calendarId: "charlie",
  timezone: "Asia/Shanghai",
  defaultDurationMinutes: 30,
  workingHours: ["09:00", "18:00"],
  ignoreCategories: ["promotion", "notification"],
  autoCreate: false,
};

const NOW = Date.parse("2026-12-01T08:00:00.000Z");
const SOURCE_ID = "sev_agenda_finalize_test";
const MATTER_JSON = JSON.stringify({
  matters: [{
    title: "项目周会", category: "meeting", start: "2026-12-03T06:00:00.000Z",
    end: null, durationMinutes: 30, attendees: [], confidence: "high",
    evidence: ["后天下午两点开项目周会"], needsUserConfirmation: [],
  }],
});

interface IntegrationSetup {
  t: ReturnType<typeof makeTempDb>;
  taskId: string;
  deps: CoordinatorDeps;
}

function setup(body = MATTER_JSON, feishu?: FeishuHandLike): IntegrationSetup {
  const t = makeTempDb();
  migrate(t.db);
  const store = new SourceEventStore(t.db);
  const recorded = store.record({
    kind: "email", triggerId: "trg1", sourceKey: "email:INBOX:1",
    occurredAt: new Date(NOW).toISOString(), subject: "周会", from: "boss@x.com", body,
  });
  const task = createTask(t.db, {
    intent: "处理周会邮件",
    source: "proactive",
    declared: { kind: "agenda", source_event_id: recorded.event.id },
  });
  new AgendaStore(t.db).advanceSource(recorded.event.id, "recorded", "dispatched", task.id);
  const deps: CoordinatorDeps = {
    db: t.db,
    config: CONFIG,
    complete: async () => ({ text: body, toolCalls: [] }),
    feishu,
    now: () => NOW,
  };
  return { t, taskId: task.id, deps };
}

type SettleInput = { taskId: string; outcome: "done" | "failed" | "paused" | "left" };

function dispatcher(
  db: IntegrationSetup["t"]["db"],
  handler: NonNullable<ConstructorParameters<typeof Dispatcher>[0]["agendaHandler"]>,
  afterSettle?: (input: SettleInput) => Promise<unknown>,
  now?: () => number,
): Dispatcher {
  // agenda 路径不进 subagent.run；给一个空壳只为通过 tickOnce 的运行时门。
  const runtime = { subagent: { async run() { throw new Error("agenda 任务不应进通用工人"); } } } as unknown as PluginRuntimeLike;
  return new Dispatcher({
    db,
    config: defaultConfig(),
    runtime,
    sleep: async () => {},
    waitSliceMs: 10,
    verify: () => ({ ok: true, detail: "测试跳过完整性校验" }),
    agendaHandler: handler,
    ...(afterSettle === undefined ? {} : { afterSettle }),
    ...(now === undefined ? {} : { now }),
  });
}

test("Dispatcher + createAgendaHandler：结束后由原 worker 放锁，只有原 worker 行", async () => {
  const s = setup(MATTER_JSON);
  const feishu = approvalFeishu(s.t.db, s.taskId);
  s.deps.feishu = feishu;
  const seen: Array<{ workerId: string; runEpoch: number; sessionKey: string }> = [];
  try {
    const workerRowsBefore = s.t.db.prepare("SELECT COUNT(*) AS n FROM workers").get() as { n: number };
    assert.equal(workerRowsBefore.n, 0);

    const d = dispatcher(s.t.db, async (ctx) => {
      seen.push({ workerId: ctx.workerId, runEpoch: ctx.runEpoch, sessionKey: ctx.sessionKey });
      assert.equal(ctx.task.id, s.taskId);
      assert.equal(ctx.sessionKey, `task:${s.taskId}`);
      assert.equal(ctx.runEpoch, getTask(s.t.db, s.taskId)?.run_epoch);
      return createAgendaHandler({ deps: s.deps, feishu, identity: { remember() {} } })(ctx);
    });
    const report = await d.tickOnce();
    d.stop();

    assert.equal(report.status, "dispatching");
    assert.equal(report.results[0]?.outcome, "left");
    assert.equal(report.results[0]?.state, "awaiting_approval");
    assert.equal(getTask(s.t.db, s.taskId)?.state, "awaiting_approval");
    assert.equal(getLock(s.t.db, `task:${s.taskId}`), null, "锁必须由 claim 的原 worker 释放");
    const workers = listWorkers(s.t.db, s.taskId);
    assert.deepEqual(workers.map((w) => w.id), [seen[0]!.workerId], "不能出现第二个 agenda worker");
    assert.equal(workers[0]?.status, "awaiting_approval");
    assert.equal(workers[0]?.run_epoch, seen[0]!.runEpoch);
    assert.ok(seen[0]!.workerId.startsWith("worker_"), "handler 必须拿到调度器原始 workerId");
    const released = queryEvents(s.t.db, { type: "lock_released", limit: 100 })
      .filter((e) => JSON.parse(e.payload_json)["resource"] === `task:${s.taskId}`);
    assert.equal(released.length, 1);
    assert.equal(JSON.parse(released[0]!.payload_json)["worker_id"], seen[0]!.workerId);
  } finally {
    s.t.cleanup();
  }
});

test("Dispatcher + createAgendaHandler：handler 抛错走统一收尾，不遗留 running", async () => {
  const s = setup();
  try {
    const d = dispatcher(s.t.db, async (ctx) => {
      assert.ok(ctx.workerId.startsWith("worker_"));
      assert.equal(ctx.taskId, s.taskId);
      assert.equal(ctx.task.id, s.taskId);
      throw new Error("handler 炸了");
    });
    const report = await d.tickOnce();
    d.stop();
    assert.equal(report.results[0]?.outcome, "failed");
    assert.equal(getTask(s.t.db, s.taskId)?.state, "failed");
    assert.match(getTask(s.t.db, s.taskId)?.state_reason ?? "", /agenda handler 抛错/);
    assert.equal(getLock(s.t.db, `task:${s.taskId}`), null);
    assert.equal(listWorkers(s.t.db, s.taskId)[0]?.status, "failed");
    assert.equal(listWorkers(s.t.db, s.taskId).length, 1);
  } finally {
    s.t.cleanup();
  }
});

test("Dispatcher + createAgendaHandler：副作用不确定抛错转 paused + blocked_on=human", async () => {
  const s = setup();
  try {
    const d = dispatcher(s.t.db, async () => {
      throw agendaUncertainError("创建响应丢失");
    });
    const report = await d.tickOnce();
    d.stop();
    assert.equal(report.results[0]?.outcome, "left", "paused 不是阶段 A 终态，outcome 应为 left");
    assert.equal(report.results[0]?.state, "paused");
    const task = getTask(s.t.db, s.taskId);
    assert.equal(task?.state, "paused");
    assert.equal(task?.blocked_on_json !== null, true);
    assert.match(task?.blocked_on_json ?? "", /"type":"human"/);
    assert.equal(getLock(s.t.db, `task:${s.taskId}`), null);
    assert.equal(listWorkers(s.t.db, s.taskId)[0]?.status, "paused");
  } finally {
    s.t.cleanup();
  }
});

test("Dispatcher + createAgendaHandler：awaiting_approval 不重复改状态，只对齐报告", async () => {
  const s = setup(MATTER_JSON);
  const feishu = approvalFeishu(s.t.db, s.taskId);
  s.deps.feishu = feishu;
  try {
    const seen: SettleInput[] = [];
    const d = dispatcher(
      s.t.db,
      async (ctx) => createAgendaHandler({ deps: s.deps, feishu, identity: { remember() {} } })(ctx),
      async (input) => { seen.push(input); return {}; },
    );
    const report = await d.tickOnce();
    d.stop();
    const stateChanges = queryEvents(s.t.db, { type: "task_state_changed", limit: 1000 })
      .filter((e) => e.task_id === s.taskId && JSON.parse(e.payload_json)["to"] === "awaiting_approval");
    assert.equal(stateChanges.length, 1, "飞书手已经改过状态，调度器不能再写一次");
    assert.equal(getTask(s.t.db, s.taskId)?.state, "awaiting_approval");
    assert.equal(getLock(s.t.db, `task:${s.taskId}`), null);
    assert.equal(report.results[0]?.state, "awaiting_approval");
    assert.deepEqual(seen, [], "awaiting_approval 不是终态，不能跑 afterSettle");
  } finally {
    s.t.cleanup();
  }
});

test("阶段 A 终态口径：paused / awaiting_approval 不跑 afterSettle，done / failed 才跑", async () => {
  const s = setup(MATTER_JSON);
  const pausedApproval = approvalFeishu(s.t.db, s.taskId);
  s.deps.feishu = pausedApproval;
  try {
    const seen: SettleInput[] = [];
    const awaiting = dispatcher(
      s.t.db,
      async (ctx) => createAgendaHandler({ deps: s.deps, feishu: pausedApproval, identity: { remember() {} } })(ctx),
      async (input) => { seen.push(input); return {}; },
    );
    const awaitingReport = await awaiting.tickOnce();
    awaiting.stop();
    assert.equal(awaitingReport.results[0]?.state, "awaiting_approval");
    assert.deepEqual(seen, [], "awaiting_approval 不是终态，不能跑 afterSettle");

    const terminal = setup();
    try {
      const terminalSeen: SettleInput[] = [];
      const d = dispatcher(
        terminal.t.db,
        async (ctx) => createAgendaHandler({
          deps: terminal.deps,
          feishu: { async run() { return { ok: false, text: "不建" }; } },
          identity: { remember() {} },
        })(ctx),
        async (input) => { terminalSeen.push(input); return {}; },
      );
      const report = await d.tickOnce();
      d.stop();
      assert.equal(report.results[0]?.outcome, "left", "paused 不是终态，outcome 不能是 paused");
      assert.equal(getTask(terminal.t.db, terminal.taskId)?.state, "paused");
      assert.deepEqual(terminalSeen, [], "paused 不是终态，不能跑 afterSettle");

      const failed = setup();
      try {
        const failedSeen: SettleInput[] = [];
        const f = dispatcher(failed.t.db, async () => { throw new Error("明确失败"); }, async (input) => {
          failedSeen.push(input);
          return {};
        });
        const failedReport = await f.tickOnce();
        f.stop();
        assert.equal(failedReport.results[0]?.state, "failed");
        assert.deepEqual(failedSeen, [{ taskId: failed.taskId, outcome: "failed" }], "failed 是终态，要跑 afterSettle");
      } finally {
        failed.t.cleanup();
      }
    } finally {
      terminal.t.cleanup();
    }
  } finally {
    s.t.cleanup();
  }
});

// ── 独立复核修复 1：锁属主不匹配，旧 worker 什么都不许写 ───────────────────

test("锁属主不匹配：旧 worker 不写任务、不写 worker、不放别人的锁、不跑 afterSettle", async () => {
  const s = setup();
  try {
    const seen: SettleInput[] = [];
    let workersBefore = "";
    let taskBefore = "";
    const d = dispatcher(s.t.db, async (ctx) => {
      // claim 已完成：任务 running、原 worker 行和锁都已落账。记录快照，
      // 再模拟并发期间锁被新 worker 接管；此时旧 worker 的 finalize 必须认输。
      taskBefore = JSON.stringify(getTask(s.t.db, ctx.taskId));
      workersBefore = JSON.stringify(listWorkers(s.t.db, ctx.taskId));
      s.t.db.prepare("UPDATE locks SET worker_id = ? WHERE resource = ?").run("new_worker", `task:${ctx.taskId}`);
      return {
        taskId: ctx.taskId, workerId: ctx.workerId, sessionKey: ctx.sessionKey,
        runId: null, outcome: "done" as const, state: "done" as const,
        detail: "旧 worker 的完成报告",
        taskState: { state: "done" as const, reason: "旧 worker 的完成报告" },
      };
    }, async (input) => { seen.push(input); return {}; });
    const report = await d.tickOnce();
    d.stop();

    assert.equal(report.results[0]?.outcome, "failed");
    assert.match(report.results[0]?.detail ?? "", /锁属主不匹配/);
    assert.equal(JSON.stringify(getTask(s.t.db, s.taskId)), taskBefore, "任务行不能被旧 worker 改写");
    assert.equal(getLock(s.t.db, `task:${s.taskId}`)?.worker_id, "new_worker", "不能释放别人的锁");
    assert.equal(JSON.stringify(listWorkers(s.t.db, s.taskId)), workersBefore, "worker 行不能被旧 worker 改写");
    assert.deepEqual(seen, [], "属主不匹配不能跑 afterSettle");
    assert.notEqual(getTask(s.t.db, s.taskId)?.state, "failed", "旧 worker 不能把任务改写成 failed");
  } finally {
    s.t.cleanup();
  }
});

// ── 独立复核修复 2：report.state 与 taskState.state 严格一致 ───────────────

test("报告 awaiting_approval 但请求 done：落账前拒绝，任务转 failed 并走统一收尾", async () => {
  const s = setup();
  try {
    const seen: SettleInput[] = [];
    const d = dispatcher(s.t.db, async (ctx) => ({
      taskId: ctx.taskId, workerId: ctx.workerId, sessionKey: ctx.sessionKey,
      runId: null, outcome: "left" as const, state: "awaiting_approval" as const,
      detail: "报告与请求不一致",
      taskState: { state: "done" as const, reason: "不该写 done" },
    }), async (input) => { seen.push(input); return {}; });
    const report = await d.tickOnce();
    d.stop();
    assert.equal(report.results[0]?.outcome, "failed");
    assert.match(report.results[0]?.detail ?? "", /报告状态 awaiting_approval 与请求状态 done 不一致/);
    const task = getTask(s.t.db, s.taskId);
    assert.equal(task?.state, "failed", "不一致时不能把任务写成 done");
    assert.match(task?.state_reason ?? "", /报告状态 .* 不一致/);
    assert.equal(getLock(s.t.db, `task:${s.taskId}`), null);
    assert.equal(listWorkers(s.t.db, s.taskId)[0]?.status, "failed");
    assert.deepEqual(seen, [{ taskId: s.taskId, outcome: "failed" }]);
    const toDone = queryEvents(s.t.db, { type: "task_state_changed", limit: 1000 })
      .filter((e) => e.task_id === s.taskId && JSON.parse(e.payload_json)["to"] === "done");
    assert.equal(toDone.length, 0, "不一致时绝不能落 done");
  } finally {
    s.t.cleanup();
  }
});

// ── 独立复核修复 3：运行时拒绝非法状态 ─────────────────────────────────────

for (const illegal of ["running", "queued"] as const) {
  test(`运行时拒绝非法 taskState.state=${illegal}，不放锁后遗留 running`, async () => {
    const s = setup();
    try {
      // 故意绕过 TS 类型：handler 运行时返回非法状态，调度器必须自己挡住。
      const d = dispatcher(s.t.db, async (ctx) => ({
        taskId: ctx.taskId, workerId: ctx.workerId, sessionKey: ctx.sessionKey,
        runId: null, outcome: "done", state: illegal,
        detail: "非法状态",
        taskState: { state: illegal, reason: "非法状态" },
      } as unknown as AgendaHandlerResult));
      const report = await d.tickOnce();
      d.stop();
      assert.equal(report.results[0]?.outcome, "failed");
      assert.match(report.results[0]?.detail ?? "", /非法任务状态/);
      const task = getTask(s.t.db, s.taskId);
      assert.equal(task?.state, "failed", "非法输入必须收口为 failed");
      assert.equal(getLock(s.t.db, `task:${s.taskId}`), null);
      assert.equal(listWorkers(s.t.db, s.taskId)[0]?.status, "failed");
    } finally {
      s.t.cleanup();
    }
  });
}

// ── 独立复核修复 4：非 Error 异常归一化 ────────────────────────────────────

for (const thrown of ["boom", null] as const) {
  test(`handler throw ${JSON.stringify(thrown)} 也能完成状态、锁、worker 收尾`, async () => {
    const s = setup();
    try {
      const d = dispatcher(s.t.db, async () => { throw thrown; });
      const report = await d.tickOnce();
      d.stop();
      assert.equal(report.results[0]?.outcome, "failed");
      const task = getTask(s.t.db, s.taskId);
      assert.equal(task?.state, "failed");
      assert.match(task?.state_reason ?? "", thrown === null ? /null/ : /boom/);
      assert.equal(getLock(s.t.db, `task:${s.taskId}`), null);
      assert.equal(listWorkers(s.t.db, s.taskId)[0]?.status, "failed");
    } finally {
      s.t.cleanup();
    }
  });
}

// ── 独立复核修复 5：放锁 / worker 更新失败各自隔离 ─────────────────────────

test("releaseLock 抛错：状态照常落账，不遗留 running，也不误放别人的锁", async () => {
  const s = setup();
  try {
    const realPrepare = s.t.db.prepare.bind(s.t.db);
    let failDelete = true;
    // 用 statement 包装让 locks 的 DELETE 抛错，其他 SQL 照常走。
    const dbProxy = new Proxy(s.t.db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") {
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const stmt = realPrepare(sql);
          if (failDelete && /^\s*DELETE FROM locks WHERE resource = \?/.test(sql)) {
            return {
              run: () => { throw new Error("注入：放锁失败"); },
            } as unknown as ReturnType<typeof realPrepare>;
          }
          return stmt;
        };
      },
    }) as LedgerDb;
    const d = dispatcher(dbProxy, async (ctx) => ({
      taskId: ctx.taskId, workerId: ctx.workerId, sessionKey: ctx.sessionKey,
      runId: null, outcome: "done" as const, state: "done" as const,
      detail: "写 done", taskState: { state: "done" as const, reason: "写 done" },
    }));
    const report = await d.tickOnce();
    d.stop();
    failDelete = false;
    assert.equal(report.results[0]?.outcome, "done");
    const task = getTask(s.t.db, s.taskId);
    assert.equal(task?.state, "done", "放锁失败不能把任务改回 running");
    // 锁仍在原 worker 名下（模拟失败），别人不会误释放。
    assert.equal(getLock(s.t.db, `task:${s.taskId}`)?.worker_id, report.results[0]?.workerId);
  } finally {
    s.t.cleanup();
  }
});

test("upsertWorker 抛错：状态已落账且锁正常释放，不会重新进入 handler 异常路径", async () => {
  const s = setup();
  try {
    let handlerCalls = 0;
    const realPrepare = s.t.db.prepare.bind(s.t.db);
    let failUpsert = false;
    const dbProxy = new Proxy(s.t.db, {
      get(target, prop, receiver) {
        if (prop !== "prepare") {
          const value = Reflect.get(target, prop, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
        return (sql: string) => {
          const stmt = realPrepare(sql);
          if (failUpsert && /INSERT INTO workers/.test(sql)) {
            return {
              run: () => { throw new Error("注入：worker 行写失败"); },
            } as unknown as ReturnType<typeof realPrepare>;
          }
          return stmt;
        };
      },
    }) as LedgerDb;
    const d = dispatcher(dbProxy, async (ctx) => {
      handlerCalls += 1;
      failUpsert = true;
      return {
        taskId: ctx.taskId, workerId: ctx.workerId, sessionKey: ctx.sessionKey,
        runId: null, outcome: "done" as const, state: "done" as const,
        detail: "写 done", taskState: { state: "done" as const, reason: "写 done" },
      };
    });
    const report = await d.tickOnce();
    d.stop();
    failUpsert = false;
    assert.equal(handlerCalls, 1, "worker 行写失败不能重新进入 handler 异常路径");
    assert.equal(report.results[0]?.outcome, "done");
    assert.equal(getTask(s.t.db, s.taskId)?.state, "done");
    assert.equal(getLock(s.t.db, `task:${s.taskId}`), null, "worker 行写失败不能影响放锁");
  } finally {
    s.t.cleanup();
  }
});

function approvalFeishu(db: IntegrationSetup["t"]["db"], taskId: string): FeishuHandLike {
  return {
    async run(req) {
      if (req.action === "events") return { ok: true, data: { items: [] } };
      setTaskState(db, taskId, "awaiting_approval", {
        expect: ["running"],
        reason: "飞书手请示中",
      });
      createApproval(db, {
        task_id: taskId,
        tier: 2,
        title: "建日程请示",
        subject_key: `agenda:${taskId}`,
        detail: { action: req.action },
      });
      return { ok: false, text: "飞书动作待批准" };
    },
  };
}

// ── B6：提取重试暂停的任务由 tickOnce 有条件重排 ────────────────────────────────

function retryPausedSetup(): { s: IntegrationSetup; sourceId: string } {
  const s = setup();
  const declared = JSON.parse(getTask(s.t.db, s.taskId)!.declared_json) as Record<string, unknown>;
  const sourceId = String(declared["source_event_id"] ?? SOURCE_ID);
  if (s.t.db.prepare("SELECT 1 FROM agenda_sources WHERE id = ?").get(sourceId) === undefined) {
    const body = MATTER_JSON;
    new AgendaStore(s.t.db).putSource({
      id: sourceId, triggerId: "trg1", sourceKey: "email:INBOX:1",
      contentHash: "hash_finalize_test", kind: "email",
      bodyHash: putArtifact(s.t.db, body).hash, status: "dispatched", taskId: s.taskId,
    });
  }
  return { s, sourceId };
}

function markRetryPaused(s: IntegrationSetup, sourceId: string, reason: string): void {
  setTaskState(s.t.db, s.taskId, "paused", {
    reason,
    blocked_on: { type: "human", reason },
  });
  s.t.db.prepare("INSERT OR IGNORE INTO agenda_extraction_budget (day, source_id, reserved) VALUES (?, ?, 0)")
    .run("2026-12-01", sourceId);
}

test("B6：paused + agenda_extraction_retry + 退避到期 + 预算有余时 tickOnce 重排", async () => {
  const { s, sourceId } = retryPausedSetup();
  try {
    markRetryPaused(s, sourceId, `${AGENT_EXTRACTION_RETRY_MARKER}：提取失败后退避中`);
    let handlerCalls = 0;
    const d = dispatcher(s.t.db, async () => {
      handlerCalls += 1;
      return {
        taskId: s.taskId, workerId: "w", sessionKey: `task:${s.taskId}`, runId: null,
        outcome: "done" as const, state: "done" as const, detail: "重排后继续",
        taskState: { state: "done" as const, reason: "重排后继续" },
      };
    }, undefined, () => NOW);
    const report = await d.tickOnce();
    d.stop();
    assert.ok(report.claimed.includes(s.taskId), "退避到期且预算有余应重排");
    assert.equal(handlerCalls, 1);
  } finally {
    s.t.cleanup();
  }
});

test("B6：退避未到时 paused 任务保持暂停", async () => {
  const { s, sourceId } = retryPausedSetup();
  try {
    markRetryPaused(s, sourceId, `${AGENT_EXTRACTION_RETRY_MARKER}：退避中`);
    recordExtractionFailure(s.t.db, sourceId, "boom", {
      maxExtractionsPerSource: 2, maxDailyExtractions: 50, retryBaseDelayMs: 60_000,
    }, () => NOW);
    const d = dispatcher(s.t.db, async () => ({
      taskId: s.taskId, workerId: "w", sessionKey: `task:${s.taskId}`, runId: null,
      outcome: "done" as const, state: "done" as const, detail: "不应执行",
      taskState: { state: "done" as const, reason: "不应执行" },
    }), undefined, () => NOW);
    await d.tickOnce();
    d.stop();
    assert.equal(getTask(s.t.db, s.taskId)?.state, "paused", "退避未到不能重排");
    assert.ok(retryStateOf(s.t.db, sourceId).nextAt !== null);
  } finally {
    s.t.cleanup();
  }
});

test("B6：当天来源预算用尽时 paused 任务保持暂停", async () => {
  const { s, sourceId } = retryPausedSetup();
  try {
    markRetryPaused(s, sourceId, `${AGENT_EXTRACTION_RETRY_MARKER}：退避中`);
    s.t.db.prepare("UPDATE agenda_extraction_budget SET reserved = ? WHERE day = ? AND source_id = ?")
      .run(2, "2026-12-01", sourceId);
    const d = dispatcher(s.t.db, async () => ({
      taskId: s.taskId, workerId: "w", sessionKey: `task:${s.taskId}`, runId: null,
      outcome: "done" as const, state: "done" as const, detail: "不应执行",
      taskState: { state: "done" as const, reason: "不应执行" },
    }), undefined, () => NOW);
    await d.tickOnce();
    d.stop();
    assert.equal(getTask(s.t.db, s.taskId)?.state, "paused", "预算用尽不能重排");
    assert.ok(extractionFallbackId(sourceId).startsWith("spp_"));
  } finally {
    s.t.cleanup();
  }
});

// ── A4：无副作用失败暂停的任务由 tickOnce 自动重排 ───────────────────────────────

test("A4：paused + agenda_proposal_retry 标记时 tickOnce 重新排队并交给 coordinator 重试", async () => {
  const { s } = retryPausedSetup();
  try {
    markRetryPaused(s, s.taskId, `${AGENT_PROPOSAL_RETRY_MARKER}：飞书 bad_request`);
    let handlerCalls = 0;
    const d = dispatcher(s.t.db, async () => {
      handlerCalls += 1;
      return {
        taskId: s.taskId, workerId: "w", sessionKey: `task:${s.taskId}`, runId: null,
        outcome: "done" as const, state: "done" as const, detail: "重排后继续",
        taskState: { state: "done" as const, reason: "重排后继续" },
      };
    }, undefined, () => NOW);
    const report = await d.tickOnce();
    d.stop();
    assert.ok(report.claimed.includes(s.taskId), "无副作用失败暂停应重排");
    assert.equal(handlerCalls, 1, "重排后 coordinator 应被再调一次");
  } finally {
    s.t.cleanup();
  }
});

test("A4：无副作用失败重排次数用完后停在 paused 等人工", async () => {
  const { s } = retryPausedSetup();
  try {
    const detail = `${AGENT_PROPOSAL_RETRY_MARKER}：飞书 bad_request`;
    markRetryPaused(s, s.taskId, detail);
    let handlerCalls = 0;
    const d = dispatcher(s.t.db, async () => {
      handlerCalls += 1;
      // 模拟真实 A4：再次无副作用失败，又把自己暂停并带上标记（由 handler 的 taskState 落账）。
      return {
        taskId: s.taskId, workerId: "w", sessionKey: `task:${s.taskId}`, runId: null,
        outcome: "paused" as const, state: "paused" as const, detail,
        taskState: {
          state: "paused" as const, reason: detail,
          blockedOn: { type: "human" as const, reason: detail },
        },
      };
    }, undefined, () => NOW);
    // 前两次 tick 各重排一次并再次失败；第三次 tick 次数用完，不再重排。
    await d.tickOnce();
    await d.tickOnce();
    await d.tickOnce();
    d.stop();
    assert.equal(handlerCalls, 2, "最多自动重排两次");
    assert.equal(getTask(s.t.db, s.taskId)?.state, "paused", "次数用完应留 paused 等人工");
  } finally {
    s.t.cleanup();
  }
});
