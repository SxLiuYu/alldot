/**
 * src/dispatch/dispatch.test.ts —— 派发器的验收。
 *
 * 钉住这些容易漂的事：
 * 1. 认领的原子性：同一任务两个连接抢，只有一个拿到；锁被占就不领；
 * 2. 认领同时写 workers 行、抢 task 锁、run_epoch 对齐任务当前值；
 * 3. 派发参数：sessionKey=task:<id>、idempotencyKey=task:<id>:<run_epoch>、系统提示写清「只能用 practice 手」；
 * 4. 会话抛错/报错 → failed，不留 running；超时 → paused + blocked_on；全成功才 done；
 * 5. 先来先做（created_at 升序）；
 * 6. 开关：dispatch.enabled=false 一个都不领、一次都不调 runtime；
 * 7. 闸门：工人会话里的动作真被拦下（建审批、任务转 awaiting_approval），派发器不自己批、也不把任务标 done；
 *    （唯一例外：到期的审批单由派发器收口，见 scheduler.sweepExpiredApprovals）；
 * 8. 超时之后有人接管（有界重排一次）、审批有结论后任务回队列、拒绝终止；
 * 9. 完整性校验每轮都跑（不缓存）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerDotCore } from "../../index.ts";
import {
  beginStep,
  claimTask,
  createMilestone,
  decideApproval,
  endStep,
  getLock,
  getTask,
  listApprovals,
  listWorkers,
  markApprovalExecuting,
  migrate,
  openLedger,
  recordSpend,
  requeueAttempts,
  requeueTask,
  setTaskState,
  acquireLock,
  releaseLock,
  verifyLedger,
  type LedgerDb,
} from "../ledger/index.ts";
import { createApproval as createApprovalRow, createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import { Dispatcher } from "./scheduler.ts";
import { signalDispatcherWake } from "./wake.ts";
import { settleTask, type SettleOutcome } from "./settle.ts";
import { resumeAfterDecision } from "./resume.ts";
import { taskIdFromSessionKey } from "../hands/identity.ts";
import { createBuiltinGovernor } from "../hands/builtin.ts";
import { getLongTaskManager, resetLongTaskManager } from "../longtask/index.ts";
import type { TaskCheckpoint } from "../longtask/index.ts";
import type { PluginRuntimeLike, SubagentRunParamsLike } from "../plugin-api.ts";

interface FakeRuntime {
  runtime: PluginRuntimeLike;
  calls: SubagentRunParamsLike[];
  waits: Array<{ runId: string; timeoutMs?: number }>;
  cancels: string[];
}

function fakeRuntime(opts: {
  onRun?: (params: SubagentRunParamsLike) => Promise<{ runId: string }>;
  wait?: () => Promise<{ status: "ok" | "error" | "timeout"; error?: string }>;
} = {}): FakeRuntime {
  const calls: SubagentRunParamsLike[] = [];
  const waits: Array<{ runId: string; timeoutMs?: number }> = [];
  const cancels: string[] = [];
  return {
    calls,
    waits,
    cancels,
    runtime: {
      subagent: {
        async run(params) {
          calls.push(params);
          if (opts.onRun !== undefined) return opts.onRun(params);
          return { runId: `run_${calls.length}` };
        },
        async waitForRun(params) {
          waits.push(params);
          if (opts.wait !== undefined) return opts.wait();
          return { status: "ok" };
        },
        cancel(params) {
          cancels.push(params.runId);
        },
      },
    },
  };
}

function testConfig(patch: Partial<DotCoreConfig["dispatch"]> = {}): DotCoreConfig {
  const config = defaultConfig();
  config.dispatch = { ...config.dispatch, ...patch };
  return config;
}

function makeDispatcher(
  db: LedgerDb,
  config: DotCoreConfig,
  fake: FakeRuntime | undefined,
  extra: {
    verify?: () => { ok: boolean; detail: string };
    afterSettle?: (input: { taskId: string; outcome: SettleOutcome }) => Promise<unknown>;
    now?: () => number;
    lockKey?: string;
  } = {},
): Dispatcher {
  return new Dispatcher({
    db,
    config,
    runtime: fake?.runtime,
    sleep: async () => {},
    waitSliceMs: 10,
    now: extra.now,
    verify: extra.verify ?? (() => ({ ok: true, detail: "测试里跳过完整性校验" })),
    ...(extra.afterSettle === undefined ? {} : { afterSettle: extra.afterSettle }),
    ...(extra.lockKey === undefined ? {} : { lockKey: extra.lockKey }),
  });
}

function succeededStep(db: LedgerDb, taskId: string, epoch: number, seq?: number): void {
  const step = beginStep(db, {
    task_id: taskId,
    run_epoch: epoch,
    kind: "tool",
    tool: "practice",
    subject_key: `k_${taskId}_${seq ?? "x"}`,
    side_effect: "replayable",
    tier: 2,
    session_key: `task:${taskId}`,
  });
  endStep(db, step.id, { status: "succeeded" });
}

// ── 1. 认领的原子性 ────────────────────────────────────────────────────────

test("认领：同一任务两个连接抢，只有一次成功；workers 行、锁、epoch 都对齐", () => {
  const t = makeTempDb();
  const other = openLedger(t.path);
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "把截图按月归档" });

    const first = claimTask(t.db, taskId, { workerId: "worker_a", sessionKey: `task:${taskId}` });
    assert.equal(first.claimed, true);
    assert.equal(first.reason, "claimed");
    assert.equal(first.task?.state, "running");
    assert.equal(first.worker?.run_epoch, first.task?.run_epoch);
    assert.equal(first.worker?.session_key, `task:${taskId}`);

    // 另一个连接：行已经 running，条件更新 0 行，不抢锁、不改状态。
    const second = claimTask(other, taskId, { workerId: "worker_b", sessionKey: `task:${taskId}` });
    assert.equal(second.claimed, false);
    assert.equal(second.reason, "not_queued");

    const lock = getLock(t.db, `task:${taskId}`);
    assert.equal(lock?.worker_id, "worker_a");
    assert.equal(getTask(t.db, taskId)?.state, "running");
    assert.equal(listWorkers(t.db, taskId).length, 1);
  } finally {
    try {
      other.close();
    } catch {
      // 已经关了
    }
    t.cleanup();
  }
});

test("认领：任务锁被别的工人拿着时不领，状态保持 queued", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "锁冲突" });
    acquireLock(t.db, `task:${taskId}`, { taskId, workerId: "worker_other" });

    const result = claimTask(t.db, taskId, { workerId: "worker_new", sessionKey: `task:${taskId}` });
    assert.equal(result.claimed, false);
    assert.equal(result.reason, "lock_held");
    assert.equal(result.heldBy?.workerId, "worker_other");
    assert.equal(getTask(t.db, taskId)?.state, "queued");
    assert.equal(listWorkers(t.db, taskId).length, 0);
  } finally {
    t.cleanup();
  }
});

// ── 2. 一次完整的派发 ──────────────────────────────────────────────────────

test("工作区互斥：同 workspace 写任务同时只跑一个，完成后放锁下一个才领（P0.3）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const wsResource = "workspace:c:/users/test/ws-lease";
    const first = createTask(t.db, { intent: "改项目文件 A", source: "test" });
    const second = createTask(t.db, { intent: "改项目文件 B", source: "test" });
    for (const id of [first, second]) {
      t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: "C:/Users/test/ws-lease" }), id);
    }
    const held = acquireLock(t.db, wsResource, { taskId: "task_other", workerId: "w-other", ttlMs: 60_000 });
    assert.equal(held.acquired, true);

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 3 }), fake);
    const blocked = await dispatcher.tickOnce();
    assert.equal(blocked.claimed.length, 0, "工作区被别人占着，先不领");
    assert.equal(getTask(t.db, first)?.state, "queued");
    assert.equal(fake.calls.length, 0);

    releaseLock(t.db, wsResource, { taskId: "task_other", workerId: "w-other" });
    const run = await dispatcher.tickOnce();
    assert.equal(run.claimed.length, 1, "同 workspace 只领一个");
    assert.equal(getLock(t.db, wsResource), null, "任务结束后工作区锁要释放");
    const rest = await dispatcher.tickOnce();
    assert.equal(rest.claimed.length, 1, "剩下的那个下一轮被领");
    assert.equal(fake.calls.length, 2);
  } finally {
    t.cleanup();
  }
});

test("工作区互斥：declared.readonly=true 的只读任务不受工作区锁拦（P0.3）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const wsResource = "workspace:c:/users/test/ws-ro";
    const ro = createTask(t.db, { intent: "只读巡检这个工作区", source: "test" });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: "C:/Users/test/ws-ro", readonly: true }), ro);
    acquireLock(t.db, wsResource, { taskId: "task_other", workerId: "w-other", ttlMs: 60_000 });

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 3 }), fake);
    const report = await dispatcher.tickOnce();
    assert.deepEqual(report.claimed, [ro]);
    assert.equal(fake.calls.length, 1);
  } finally {
    t.cleanup();
  }
});

test("工作区互斥：过期的 workspace 锁行不挡路，接手成功后照常放锁（P0.3）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const wsResource = "workspace:c:/users/test/ws-expired";
    const id = createTask(t.db, { intent: "改项目文件 A", source: "test" });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: "C:/Users/test/ws-expired" }), id);
    acquireLock(t.db, wsResource, { taskId: "task_dead", workerId: "w-dead", ttlMs: 60_000 });
    t.db.prepare("UPDATE locks SET expires_at = ? WHERE resource = ?").run("2000-01-01T00:00:00.000Z", wsResource);

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 3 }), fake);
    const report = await dispatcher.tickOnce();
    assert.deepEqual(report.claimed, [id], "过期行不能把工作区永久挡住");
    assert.equal(fake.calls.length, 1);
    assert.equal(getLock(t.db, wsResource), null, "完成后要放锁");
  } finally {
    t.cleanup();
  }
});

test("工作区互斥：同一任务上一轮的幽灵锁（旧 workerId）能被本轮回收并接着跑（P0.3）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const wsResource = "workspace:c:/users/test/ws-ghost";
    const id = createTask(t.db, { intent: "改项目文件 A", source: "test" });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify({ workspace: "C:/Users/test/ws-ghost" }), id);
    acquireLock(t.db, wsResource, { taskId: id, workerId: "w-old", ttlMs: 60_000 });

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 3 }), fake);
    const report = await dispatcher.tickOnce();
    assert.deepEqual(report.claimed, [id], "同任务旧 workerId 的锁不能把任务锁死 15 分钟");
    assert.equal(fake.calls.length, 1);
    assert.equal(getLock(t.db, wsResource), null, "完成后要放锁");
  } finally {
    t.cleanup();
  }
});

test("工作区互斥：agenda 任务提前返回也要把 workspace 锁放掉（P0.3）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const wsResource = "workspace:c:/users/test/ws-agenda";
    const id = createTask(t.db, { intent: "处理周会邮件", source: "proactive" });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(
      JSON.stringify({ kind: "agenda", workspace: "C:/Users/test/ws-agenda" }),
      id,
    );
    const runtime = { subagent: { async run() { throw new Error("agenda 任务不应进通用工人"); } } } as unknown as PluginRuntimeLike;
    const dispatcher = new Dispatcher({
      db: t.db,
      config: testConfig({ max_concurrent: 3 }),
      runtime,
      sleep: async () => {},
      waitSliceMs: 10,
      verify: () => ({ ok: true, detail: "测试跳过完整性校验" }),
      agendaHandler: async (ctx) => ({
        taskId: ctx.taskId,
        workerId: ctx.workerId,
        sessionKey: ctx.sessionKey,
        runId: null,
        outcome: "done",
        state: "done",
        detail: "agenda 收口",
        taskState: { state: "done", reason: "agenda 收口" },
      }),
    });
    const report = await dispatcher.tickOnce();
    dispatcher.stop();
    assert.equal(report.status, "dispatching");
    assert.equal(getTask(t.db, id)?.state, "done");
    assert.equal(getLock(t.db, `task:${id}`), null, "agenda 收尾要放 task 锁");
    assert.equal(getLock(t.db, wsResource), null, "agenda 收尾也要放 workspace 锁");
  } finally {
    t.cleanup();
  }
});

test("派发：参数正确、全成功才 done、放锁、worker 行收尾", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "在练习夹里建一个说明文件", source: "test" });
    succeededStep(t.db, taskId, 0, 1);
    succeededStep(t.db, taskId, 0, 2);

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig(), fake);
    const report = await dispatcher.tickOnce();

    assert.equal(report.status, "dispatching");
    assert.deepEqual(report.claimed, [taskId]);
    assert.equal(report.results[0]?.outcome, "done");
    assert.equal(fake.calls.length, 1);

    const call = fake.calls[0];
    assert.equal(call?.sessionKey, `task:${taskId}`);
    assert.equal(call?.idempotencyKey, `task:${taskId}:0`);
    assert.equal(call?.deliver, false);
    assert.ok(call?.message.includes(taskId));
    assert.ok(call?.message.includes("在练习夹里建一个说明文件"));
    // prompt.ts 已按「按任务挑对手」重写（2026-11-25 真机事故）：
    // 追加段只对这一个任务、且明确禁止拿 practice 糊弄，不再写死「只能用 practice 手」。
    assert.ok(call?.extraSystemPrompt?.includes(`只负责任务 ${taskId} 这一件事`));
    assert.ok(call?.extraSystemPrompt?.includes("不许用 practice 假装做完"));
    assert.ok(call?.extraSystemPrompt?.includes("practice"));

    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "done");
    assert.equal(getLock(t.db, `task:${taskId}`), null, "会话结束要放锁");
    assert.equal(listWorkers(t.db, taskId)[0]?.status, "done");
  } finally {
    t.cleanup();
  }
});

test("派发：delegate 子任务一律不领、不起会话；带 parent_id 的 dsbot 照常领", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const parent = createTask(t.db, { intent: "父任务", state: "running" });
    const child = createTask(t.db, { intent: "后台子任务", source: "delegate", state: "queued" });
    t.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parent, child);
    const normal = createTask(t.db, { intent: "带父任务的普通任务", source: "dsbot", state: "queued" });
    t.db.prepare("UPDATE tasks SET parent_id = ? WHERE id = ?").run(parent, normal);
    succeededStep(t.db, normal, 0, 1);

    const fake = fakeRuntime();
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    assert.equal(report.status, "dispatching");
    assert.deepEqual(report.claimed, [normal]);
    assert.equal(fake.calls.length, 1, "delegate 子任务不该起 subagent 会话");
    assert.ok(fake.calls[0]?.message.includes(normal));
    assert.equal(getTask(t.db, child)?.state, "queued", "子任务仍由父 runLoop 自己管理");
    assert.equal(getTask(t.db, normal)?.state, "done");
  } finally {
    t.cleanup();
  }
});

test("重排计数按理由分开：里程碑推进不算「派发失败」次数", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "分两段做的活" });
    // 前一段做完、任务被放回队列（after-settle 干的就是这件事）。
    requeueTask(t.db, taskId, { reason: "里程碑 m1 完成，接着做 2. 第二步", expect: ["queued"] });
    assert.equal(requeueAttempts(t.db, taskId), 1);
    assert.equal(requeueAttempts(t.db, taskId, "派发通道没就绪"), 0, "按前缀数只数派发失败那类");

    const fake = fakeRuntime({
      onRun: async () => {
        throw new Error("subagent 起不来");
      },
    });
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();
    assert.equal(report.results[0]?.outcome, "left", "第 1 次派发失败只回队列，不该被上一次里程碑重排凑成 failed");
    assert.equal(getTask(t.db, taskId)?.state, "queued");
  } finally {
    t.cleanup();
  }
});

test("派发：结算之后跑收尾钩子，拿到的是结算后的结论", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "做完就跑收尾", source: "test" });
    succeededStep(t.db, taskId, 0, 1);

    const seen: Array<{ taskId: string; outcome: SettleOutcome }> = [];
    const dispatcher = makeDispatcher(t.db, testConfig(), fakeRuntime(), {
      afterSettle: async (input) => {
        // 钩子跑的时候状态必须已经定完、锁已经放开（否则就是「收尾拖住任务」）。
        seen.push(input);
        assert.equal(getTask(t.db, taskId)?.state, "done");
        assert.equal(getLock(t.db, `task:${taskId}`), null);
      },
    });
    await dispatcher.tickOnce();
    await dispatcher.waitForBackground();

    assert.deepEqual(seen, [{ taskId, outcome: "done" }]);
  } finally {
    t.cleanup();
  }
});

test("派发：afterSettle 慢不阻塞 tick 返回，也不阻塞下一个排队任务（2026-12-17 提速）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const first = createTask(t.db, { intent: "第一条", source: "test" });
    succeededStep(t.db, first, 0, 1);
    const second = createTask(t.db, { intent: "第二条", source: "test" });
    succeededStep(t.db, second, 0, 1);

    let afterStarted = 0;
    const releases: Array<() => void> = [];
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 1 }), fakeRuntime(), {
      afterSettle: async () => {
        afterStarted += 1;
        await new Promise<void>((resolve) => { releases.push(resolve); });
      },
    });

    const raced = await Promise.race([
      dispatcher.tickOnce().then((report) => ({ kind: "tick" as const, report })),
      new Promise<{ kind: "timeout" }>((resolve) => setTimeout(() => resolve({ kind: "timeout" }), 300)),
    ]);
    assert.equal(raced.kind, "tick", "tick 不该等 afterSettle 跑完才返回");
    if (raced.kind === "tick") assert.equal(raced.report.results[0]?.taskId, first);

    const secondReport = await dispatcher.tickOnce();
    assert.equal(secondReport.results[0]?.taskId, second, "afterSettle 没跑完也能派下一个任务");
    assert.equal(afterStarted >= 1, true);
    for (const release of releases) release();
    await dispatcher.waitForBackground();
  } finally {
    t.cleanup();
  }
});

test("派发：收尾钩子抛错不影响结算结论", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "收尾炸了也要 done", source: "test" });
    succeededStep(t.db, taskId, 0, 1);

    const dispatcher = makeDispatcher(t.db, testConfig(), fakeRuntime(), {
      afterSettle: async () => {
        throw new Error("小结模型挂了");
      },
    });
    const report = await dispatcher.tickOnce();

    assert.equal(report.results[0]?.outcome, "done");
    assert.equal(getTask(t.db, taskId)?.state, "done");
  } finally {
    t.cleanup();
  }
});

test("派发：起会话抛错先放回队列重试，连续 3 次才 failed（不留 running）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "会抛错的任务" });
    const fake = fakeRuntime({
      onRun: async () => {
        throw new Error("subagent 起不来");
      },
    });
    const dispatcher = makeDispatcher(t.db, testConfig(), fake);

    // 第 1 次：起会话本身失败（可能是派发通道没就绪），任务回 queued，不许留 running、也不许判死。
    const first = await dispatcher.tickOnce();
    assert.equal(first.results[0]?.outcome, "left");
    let task = getTask(t.db, taskId);
    assert.equal(task?.state, "queued");
    assert.equal(task?.run_epoch, 0, "没起会话就不 bump epoch（幂等键不能白换）");
    assert.equal(getLock(t.db, `task:${taskId}`), null, "重排要放锁");

    // 第 2 次：还是起不来，仍然回队列。
    const second = await dispatcher.tickOnce();
    assert.equal(second.results[0]?.outcome, "left");
    assert.equal(getTask(t.db, taskId)?.state, "queued");

    // 第 3 次：到上限，判 failed 并写清原因。
    const third = await dispatcher.tickOnce();
    assert.equal(third.results[0]?.outcome, "failed");
    task = getTask(t.db, taskId);
    assert.equal(task?.state, "failed");
    assert.ok((task?.state_reason ?? "").includes("subagent 起不来"));
    assert.equal(fake.calls.length, 3);
  } finally {
    t.cleanup();
  }
});

test("派发：会话返回 error → failed", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "会话报错" });
    const fake = fakeRuntime({ wait: async () => ({ status: "error", error: "模型 500" }) });
    await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "failed");
    assert.ok((task?.state_reason ?? "").includes("模型 500"));
  } finally {
    t.cleanup();
  }
});

test("派发：工人花钱越过预算也不再被暂停，任务照常收口（2026-12-09 不设预算）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "工人超预算" });
    // 派发器会立刻认领，预算要在认领前写进任务行。
    t.db.prepare("UPDATE tasks SET budget_tokens = 50 WHERE id = ?").run(taskId);
    const fake = fakeRuntime({
      onRun: async () => {
        recordSpend(t.db, {
          task_id: taskId,
          id: "dispatch-budget-spend",
          input_tokens: 100,
          output_tokens: 0,
        });
        return { runId: "run_budget" };
      },
      wait: async () => ({ status: "ok" }),
    });
    await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    const task = getTask(t.db, taskId);
    assert.notEqual(task?.state, "paused", "越过预算不许暂停");
    assert.notEqual(task?.state_reason, "budget_exhausted");
    assert.equal(task?.spent_tokens, 100, "钱照记");
  } finally {
    t.cleanup();
  }
});

test("派发：会话超时 → paused + blocked_on 说明卡在哪", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "永远不结束" });
    succeededStep(t.db, taskId, 0, 1);
    const fake = fakeRuntime({ wait: async () => ({ status: "timeout" }) });
    const report = await makeDispatcher(t.db, testConfig({ session_timeout_ms: 60 }), fake).tickOnce();

    assert.equal(report.results[0]?.outcome, "paused");
    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "paused");
    assert.ok((task?.blocked_on_json ?? "").includes("超时"), "blocked_on 要写清卡在超时");
    assert.equal(getLock(t.db, `task:${taskId}`), null);
  } finally {
    t.cleanup();
  }
});

test("派发：会话超时把检查点标为 timeout 并落盘（断点续跑入口能用）", async () => {
  const t = makeTempDb();
  const cpDir = mkdtempSync(join(tmpdir(), "dispatch-longtask-"));
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "超时要留检查点" });
    succeededStep(t.db, taskId, 0, 1);
    resetLongTaskManager();
    getLongTaskManager(cpDir, { defaultTimeoutMs: 10_000 });
    const fake = fakeRuntime({ wait: async () => ({ status: "timeout" }) });
    const report = await makeDispatcher(t.db, testConfig({ session_timeout_ms: 60 }), fake).tickOnce();

    assert.equal(report.results[0]?.outcome, "paused");
    const path = join(cpDir, `${taskId}.json`);
    assert.equal(existsSync(path), true, "超时后磁盘上必须有检查点");
    const cp = JSON.parse(readFileSync(path, "utf8")) as TaskCheckpoint;
    assert.equal(cp.status, "timeout");
    assert.equal(cp.timeoutMs, 60);
    assert.ok((cp.lastError ?? "").includes("工人会话超时"));
    assert.equal(getLongTaskManager().canResume(taskId), true);
  } finally {
    resetLongTaskManager();
    rmSync(cpDir, { recursive: true, force: true });
    t.cleanup();
  }
});

test("派发：USER_CONTROL 暂停不写 timeout 检查点", async () => {
  const t = makeTempDb();
  const cpDir = mkdtempSync(join(tmpdir(), "dispatch-longtask-"));
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "人在用电脑" });
    resetLongTaskManager();
    getLongTaskManager(cpDir, { defaultTimeoutMs: 10_000 });
    const fake = fakeRuntime({
      wait: async () => ({ status: "error", error: "[user_control] 你正在用电脑，任务先停下等你说继续" }),
    });
    const report = await makeDispatcher(t.db, testConfig({ session_timeout_ms: 60 }), fake).tickOnce();

    assert.equal(report.results[0]?.outcome, "paused");
    assert.equal(existsSync(join(cpDir, `${taskId}.json`)), false, "USER_CONTROL 不该写超时检查点");
    assert.equal(getLongTaskManager().canResume(taskId), false);
  } finally {
    resetLongTaskManager();
    rmSync(cpDir, { recursive: true, force: true });
    t.cleanup();
  }
});

test("派发：工人 [needs-input] → paused + blocked_on(needs_workspace)，不判 failed（补审·端到端走 Dispatcher）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "缺工作区等补充" });
    succeededStep(t.db, taskId, 0, 1);
    // 行为变更回归网（补审 blocking 3）：scheduler 把 [needs-input] 从 failed 改成了
    // paused，但此前只有直调 settleTask 的测试。这里走 Dispatcher 真路径（tickOnce →
    // finish → settle），防止调度层又把它当普通 error 判 failed。
    const fake = fakeRuntime({
      wait: async () => ({ status: "error", error: "[needs-input] 缺工作区（needs_workspace）：把项目文件夹路径发我" }),
    });
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    assert.equal(report.results[0]?.outcome, "paused");
    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "paused", "[needs-input] 走 Dispatcher 也必须落 paused，不判 failed");
    assert.ok((task?.blocked_on_json ?? "").includes("needs_workspace"), "blocked_on 要带 needs_workspace 认领键");
    assert.ok((task?.state_reason ?? "").includes("需要你补充信息"), "state_reason 用统一措辞");
  } finally {
    t.cleanup();
  }
});

// ── 3. 先来先做 ────────────────────────────────────────────────────────────

test("派发：按 created_at 先来先做", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const early = createTask(t.db, { intent: "先来的" });
    const late = createTask(t.db, { intent: "后到的" });
    t.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-11-25T00:00:00.000Z", early);
    t.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-11-25T00:00:01.000Z", late);

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 1 }), fake);
    const first = await dispatcher.tickOnce();
    assert.deepEqual(first.claimed, [early]);

    const second = await dispatcher.tickOnce();
    assert.deepEqual(second.claimed, [late]);
    assert.equal(fake.calls[0]?.message.includes("先来的"), true);
    assert.equal(fake.calls[1]?.message.includes("后到的"), true);
  } finally {
    t.cleanup();
  }
});

// ── 4. 开关与拒绝 ──────────────────────────────────────────────────────────

test("开关：dispatch.enabled=false 一个都不领、一次都不调 runtime", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "停用期间不许动" });
    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ enabled: false }), fake);
    dispatcher.start(); // 停用时不启动

    const report = await dispatcher.tickOnce();
    assert.equal(report.status, "disabled");
    assert.deepEqual(report.claimed, []);
    assert.equal(fake.calls.length, 0);
    assert.equal(getTask(t.db, taskId)?.state, "queued");
  } finally {
    t.cleanup();
  }
});

test("完整性校验不过：不派发，任务留在 queued", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "断链时不派发" });
    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig(), fake, {
      verify: () => ({ ok: false, detail: "指纹链在第 3 条断了" }),
    });
    const report = await dispatcher.tickOnce();
    assert.equal(report.status, "refused");
    assert.equal(fake.calls.length, 0);
    assert.equal(getTask(t.db, taskId)?.state, "queued");
  } finally {
    t.cleanup();
  }
});

test("没有 api.runtime.subagent：只报错不派发", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "没有运行时" });
    const dispatcher = makeDispatcher(t.db, testConfig(), undefined);
    const report = await dispatcher.tickOnce();
    assert.equal(report.status, "no_runtime");
    assert.equal(getTask(t.db, taskId)?.state, "queued");
  } finally {
    t.cleanup();
  }
});

// ── 5. settle 的判定 ───────────────────────────────────────────────────────

test("settle：有失败步 → failed 并写 state_reason", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "一步失败" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    succeededStep(t.db, taskId, 0, 1);
    const bad = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "practice",
      subject_key: "k_bad",
      side_effect: "replayable",
    });
    endStep(t.db, bad.id, { status: "failed", error: "写失败" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    assert.equal(getTask(t.db, taskId)?.state, "failed");
    assert.ok((getTask(t.db, taskId)?.state_reason ?? "").includes("failed=1"));
  } finally {
    t.cleanup();
  }
});

test("settle：只读探测失败不算致命，写成功仍 done 并留痕", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "列父目录失败但文件写成了" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    succeededStep(t.db, taskId, 0, 1);
    const probe = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "files",
      subject_key: "k_probe",
      side_effect: "safe",
    });
    endStep(t.db, probe.id, { status: "failed", error: "bad_path: 父目录在工作区外" });
    succeededStep(t.db, taskId, 0, 2);

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "done");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /只读探测失败/);
    assert.match(reason, /1 步/);
  } finally {
    t.cleanup();
  }
});

test("settle：写类动作「还没动手就拒了」不算致命（exists 重试不该判死）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "写 recheck.txt" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    succeededStep(t.db, taskId, 0, 1);
    // 第 3 步真写了（成功，replayable）
    const wrote = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "files",
      subject_key: "k_write",
      side_effect: "replayable",
    });
    endStep(t.db, wrote.id, { status: "succeeded" });
    // 第 4 步又写一次，被「已存在」拒：磁盘一个字节没变
    const retry = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "files",
      subject_key: "k_write_again",
      side_effect: "replayable",
    });
    endStep(t.db, retry.id, { status: "failed", error: "exists: 文件已存在（recheck.txt）：要覆盖请显式传 overwrite=true" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "done", "重试被拒不该把整条任务判成 failed");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /只读探测失败/);
  } finally {
    t.cleanup();
  }
});

test("settle：真的写失败（write_failed）照样致命", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "写文件时盘满了" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    succeededStep(t.db, taskId, 0, 1);
    const boom = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "files",
      subject_key: "k_write_fail",
      side_effect: "replayable",
    });
    endStep(t.db, boom.id, { status: "failed", error: "write_failed: ENOSPC" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
  } finally {
    t.cleanup();
  }
});

test("settle：interrupted 即使 side_effect=safe 也致命", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "会话中断" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    succeededStep(t.db, taskId, 0, 1);
    const bad = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "files",
      subject_key: "k_interrupted",
      side_effect: "safe",
    });
    endStep(t.db, bad.id, { status: "interrupted", error: "会话崩了" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
  } finally {
    t.cleanup();
  }
});

test("settle：有契约但交付物没交 → paused，不判 done", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "把结论写进 docs/x.md" });
    const declared = {
      workspace: "D:/tmp/x",
      contract: {
        version: 1,
        goal: "写文档",
        constraints: [],
        deliverables: [
          { id: "doc", description: "结论文档", type: "file", path: "docs/x.md", done_when: "文件存在" },
        ],
      },
    };
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(declared), taskId);
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    // 只有读类步骤：真机上次就是这样——读了 20 个文件、一个字没写，却判了完成。
    succeededStep(t.db, taskId, 0, 1);

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "paused");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /契约没完成/);
    assert.match(reason, /doc/);
  } finally {
    t.cleanup();
  }
});

test("settle：零步骤 + 明说要产出文件 → failed（有/无工作区都一样）", () => {
  for (const [label, declared] of [
    ["有工作区", JSON.stringify({ workspace: "D:/tmp/ws" })],
    ["无工作区", "{}"],
  ]) {
    const t = makeTempDb();
    try {
      migrate(t.db);
      const taskId = createTask(t.db, { intent: "把结论写进 docs/result.md" });
      t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(declared, taskId);
      setTaskState(t.db, taskId, "running", { expect: ["queued"] });

      const report = settleTask(t.db, taskId);
      assert.equal(report.outcome, "failed", label);
      assert.equal(report.stepCount, 0, label);
      assert.equal(getTask(t.db, taskId)?.state, "failed", label);
      assert.match(report.reason ?? "", /no_steps/, label);
    } finally {
      t.cleanup();
    }
  }
});

test("settle：零步骤 + 没明说要产出文件 → done（有/无工作区都一样，返回同现有 done）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 参照组：走老路径的一步成功任务，用来对齐返回的键、账本状态和 blocked_on。
    const refId = createTask(t.db, { intent: "写 result.txt" });
    setTaskState(t.db, refId, "running", { expect: ["queued"] });
    succeededStep(t.db, refId, 0, 1);
    const ref = settleTask(t.db, refId);

    for (const [label, declared] of [
      ["有工作区", JSON.stringify({ workspace: "D:/tmp/ws" })],
      ["无工作区", "{}"],
    ]) {
      const taskId = createTask(t.db, { intent: "这几条口径记下了" });
      t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(declared, taskId);
      setTaskState(t.db, taskId, "running", { expect: ["queued"] });

      const report = settleTask(t.db, taskId);
      assert.equal(report.outcome, "done", label);
      assert.equal(report.state, "done", label);
      assert.equal(report.stepCount, 0, label);
      assert.deepEqual(Object.keys(report).sort(), Object.keys(ref).sort(), label);
      assert.match(report.reason ?? "", /没调工具就给了结论/, label);
      const row = getTask(t.db, taskId);
      assert.equal(row?.state, ref.state, label);
      assert.equal(row?.state_reason, report.reason, label);
      assert.equal(row?.blocked_on_json, getTask(t.db, refId)?.blocked_on_json, label);
      const doneEvents = t.db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'task_state_changed' AND task_id = ? AND json_extract(payload_json, '$.to') = 'done'")
        .get(taskId) as { n?: number };
      assert.equal(Number(doneEvents?.n ?? 0), 1, `${label}：只写一条 done 结论事件`);
    }
  } finally {
    t.cleanup();
  }
});

test("settle：零步骤 + 意图不提文件但契约声明交付物（file/check）→ failed", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "这几条口径记下了" });
    const declared = {
      workspace: "D:/tmp/ws",
      contract: {
        version: 1,
        goal: "交付口径清单",
        constraints: [],
        deliverables: [
          {
            id: "notes",
            description: "口径清单",
            type: "file",
            path: "docs/notes.txt",
            min_bytes: 20,
            content_forbid: "待补",
            done_when: "文件存在且不是占位",
          },
          { id: "verify", description: "跑一遍校验", type: "check", tool: "exec", cmd: "node --test", done_when: "退出码 0" },
        ],
      },
    };
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(declared), taskId);
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    assert.equal(report.stepCount, 0);
    assert.equal(getTask(t.db, taskId)?.state, "failed");
    assert.match(report.reason ?? "", /no_steps/);
  } finally {
    t.cleanup();
  }
});

test("settle：零步骤 + 没契约或契约解析失败 → done", () => {
  for (const [label, declared] of [
    ["无契约", JSON.stringify({ workspace: "D:/tmp/ws" })],
    ["坏 declared_json", "{不是 JSON"],
  ]) {
    const t = makeTempDb();
    try {
      migrate(t.db);
      const taskId = createTask(t.db, { intent: "这几条口径记下了" });
      t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(declared, taskId);
      setTaskState(t.db, taskId, "running", { expect: ["queued"] });

      const report = settleTask(t.db, taskId);
      assert.equal(report.outcome, "done", label);
      assert.equal(report.stepCount, 0, label);
      assert.equal(getTask(t.db, taskId)?.state, "done", label);
    } finally {
      t.cleanup();
    }
  }
});

test("settle：零步骤按当前里程碑圈定契约交付物（milestone_seq）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const declared = (seq: number) => ({
      workspace: "D:/tmp/ws",
      contract: {
        version: 1,
        goal: "分段交付",
        constraints: [],
        deliverables: [
          {
            id: `d${seq}`,
            description: "这一段的交付物",
            type: "file",
            path: `docs/part${seq}.md`,
            done_when: "文件存在",
            milestone_seq: seq,
          },
        ],
      },
    });
    for (const [label, seq, expected] of [
      ["未来里程碑", 2, "done"],
      ["当前里程碑", 1, "failed"],
    ] as const) {
      const taskId = createTask(t.db, { intent: "这几条口径记下了" });
      const milestone = createMilestone(t.db, {
        task_id: taskId,
        seq: 1,
        title: "第一段",
        done_when: "记下口径",
        state: "active",
      });
      t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(declared(seq)), taskId);
      setTaskState(t.db, taskId, "running", { milestone_id: milestone.id, expect: ["queued"] });

      const report = settleTask(t.db, taskId);
      assert.equal(report.outcome, expected, label);
      assert.equal(report.stepCount, 0, label);
      if (expected === "failed") assert.match(report.reason ?? "", /no_steps/, label);
    }
  } finally {
    t.cleanup();
  }
});

test("settle：零步骤 + 契约只有硬约束没有交付物 → paused（行为不变，钉住）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "这几条口径记下了" });
    const declared = {
      workspace: "D:/tmp/ws",
      contract: {
        version: 1,
        goal: "检查口径",
        constraints: [
          { id: "c1", description: "结果包含交付口径", check: "contains", value: "交付口径", severity: "hard" },
        ],
        deliverables: [],
      },
    };
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(declared), taskId);
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "paused");
    assert.equal(report.stepCount, 0);
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /契约没完成/);
    assert.match(reason, /c1/);
    assert.doesNotMatch(reason, /no_steps/);
  } finally {
    t.cleanup();
  }
});

test("settle：全部步骤都被拒（一个都没成功）→ failed，不判完成", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "把结论写进 result.txt" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    // 写类动作在动手之前就被拦下：账上记 skipped + denied（手拦的不是失败）
    const denied = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "files", subject_key: "k1", side_effect: "replayable",
    });
    endStep(t.db, denied.id, { status: "skipped", error: "denied: 这张请示卡被拒了" });

    const report = settleTask(t.db, taskId);
    // 修复前：skipped 不算致命 → 一路走到 done（「写类步骤都成功或跳过」），什么也没写出来
    assert.equal(report.outcome, "failed");
    assert.match(getTask(t.db, taskId)?.state_reason ?? "", /一步都没成功/);
  } finally {
    t.cleanup();
  }
});

// ── 5b. B17/C1：失败原因带原文、缺信息转暂停（04-施工单 2.1/2.2/C1）──────────

test("settle：致命失败 reason 带第一步错误原文与计数，不带模板头", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "写盘满了的文件" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    const boom = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "files", subject_key: "k17", side_effect: "replayable",
    });
    endStep(t.db, boom.id, { status: "failed", error: "write_failed: ENOSPC no space left on device" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /write_failed: ENOSPC no space left on device/, "失败原因要带第一步的错误原文");
    assert.match(reason, /计数：failed=1/);
    assert.doesNotMatch(reason, /^有 \d+ 步致命失败/, "不保留模板头");
  } finally {
    t.cleanup();
  }
});

test("settle：首个致命是 mcp_error 兜底动作时，reason 先写最早「读不到数据」的只读失败", () => {
  // 2026-12-09 真机 task_c8b90563：邮箱只读 6 步 timeout/imap_fetch_failed（良性），
  // 模型转头开浏览器兜底，mcp_error 成了唯一致命步，state_reason 只剩浏览器超时。
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "读公司邮箱历史邮件" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    const read = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "email", subject_key: "k_read", side_effect: "safe",
    });
    endStep(t.db, read.id, { status: "failed", error: "timeout: 邮箱 helper 超过 20000 毫秒没结束，已中止" });
    const read2 = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "email", subject_key: "k_read2", side_effect: "safe",
    });
    endStep(t.db, read2.id, { status: "failed", error: "imap_fetch_failed: IMAP 取邮件失败（uid 1051）" });
    const fallback = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "logged_browser", subject_key: "k_nav", side_effect: "replayable",
    });
    endStep(t.db, fallback.id, { status: "failed", error: "mcp_error: browser_navigate 调用失败：MCP 请求超时" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /^timeout: 邮箱 helper 超过 20000 毫秒没结束/, "根因写最早那条只读失败的原文");
    assert.match(reason, /兜底动作也失败：mcp_error: browser_navigate/, "兜底动作附在后面，不丢");
    assert.match(reason, /另有 2 步只读探测失败不算致命/);
  } finally {
    t.cleanup();
  }
});

test("settle：致命是 mcp_error 但没有读不到数据的只读失败时，reason 仍写 mcp_error 原文", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "开网页查个东西" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    const probe = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "files", subject_key: "k_probe2", side_effect: "safe",
    });
    endStep(t.db, probe.id, { status: "failed", error: "bad_path: 父目录在工作区外" });
    const nav = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "logged_browser", subject_key: "k_nav2", side_effect: "replayable",
    });
    endStep(t.db, nav.id, { status: "failed", error: "mcp_error: browser_navigate 调用失败：MCP 请求超时" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /^mcp_error: browser_navigate/, "bad_path 不是读不到数据，不当根因");
    assert.doesNotMatch(reason, /兜底动作也失败/);
  } finally {
    t.cleanup();
  }
});

test("settle：no_steps reason 带任务意图与声明的 workspace，不用 errorReason", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "帮我改桌面上的报告.md" });
    t.db
      .prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace: "D:/tmp/report-ws" }), taskId);
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /帮我改桌面上的报告/);
    assert.match(reason, /D:\/tmp\/report-ws/);
    assert.match(reason, /no_steps/);
    assert.doesNotMatch(reason, /^会话结束但一步都没做/, "不保留模板头");
  } finally {
    t.cleanup();
  }
});

test("settle：no_steps 的说明可行动（纯问答 / 没工作区各有下一步）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const qa = createTask(t.db, { intent: "写一份 docs/report.md，今天星期几？" });
    setTaskState(t.db, qa, "running", { expect: ["queued"] });
    settleTask(t.db, qa);
    assert.match(getTask(t.db, qa)?.state_reason ?? "", /纯问答/);

    const noWs = createTask(t.db, { intent: "把报告整理成 PDF 文件" });
    setTaskState(t.db, noWs, "running", { expect: ["queued"] });
    settleTask(t.db, noWs);
    assert.match(getTask(t.db, noWs)?.state_reason ?? "", /先在设置里填工作区/);
  } finally {
    t.cleanup();
  }
});

test("settle：一步都没成功 reason 带意图与第一条没做成的记录，不带模板头", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "把结论写进 result.txt" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    const denied = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "files", subject_key: "k17b", side_effect: "replayable",
    });
    endStep(t.db, denied.id, { status: "skipped", error: "denied: 这张请示卡被拒了" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "failed");
    const reason = getTask(t.db, taskId)?.state_reason ?? "";
    assert.match(reason, /把结论写进 result\.txt/);
    assert.match(reason, /denied: 这张请示卡被拒了/);
    assert.match(reason, /计数：succeeded=0/);
    assert.doesNotMatch(reason, /^一步都没成功\(/, "不保留旧模板头");
  } finally {
    t.cleanup();
  }
});

test("settle：stall 的人话 error 走 needs-input → paused，文案中性不问「补充文件夹」", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "空转的任务" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    const errorReason =
      "[needs-input] 连续 3 次审查（共 15 步）没有新产物：最后 5 步的产物内容与之前完全一样（feishu events / files read；重复产物 a1b2c3d4e5f6）。这一段没在推进，停下来问你。";

    const report = settleTask(t.db, taskId, { errorReason });
    assert.equal(report.outcome, "paused");
    const row = t.db
      .prepare("SELECT state, state_reason, blocked_on_json FROM tasks WHERE id = ?")
      .get(taskId) as { state?: string; state_reason?: string; blocked_on_json?: string };
    assert.equal(row.state, "paused");
    const blocked = JSON.parse(row.blocked_on_json ?? "null") as { type?: string; reason?: string };
    assert.equal(blocked.type, "human");
    assert.match(blocked.reason ?? "", /^needs_workspace:连续 3 次审查/);
    assert.match(row.state_reason ?? "", /^需要你补充信息：连续 3 次审查/);
    assert.match(row.state_reason ?? "", /没在推进/);
    assert.doesNotMatch(row.state_reason ?? "", /需要你补充文件夹/);
  } finally {
    t.cleanup();
  }
});

test("settle：四个缺信息码的 state_reason 是「需要你补充信息：<带码名的 detail>」，不出现「补充文件夹」", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const cases: Array<[string, string, string]> = [
      ["workspace_missing", "缺工作区", "这个任务没说往哪个文件夹做"],
      ["scope_missing", "缺权限范围", "飞书应用没开通日历权限"],
      ["auth_failed", "缺认证", "认证失败，令牌过期"],
      ["practice_root_missing", "缺练习目录", "练习目录不存在"],
    ];
    for (const [code, label, text] of cases) {
      const taskId = createTask(t.db, { intent: `缺信息：${code}` });
      setTaskState(t.db, taskId, "running", { expect: ["queued"] });
      const errorReason = `[needs-input] ${label}（${code}）：${text}`;
      const report = settleTask(t.db, taskId, { errorReason });
      assert.equal(report.outcome, "paused", code);
      const row = t.db
        .prepare("SELECT state, state_reason, blocked_on_json FROM tasks WHERE id = ?")
        .get(taskId) as { state?: string; state_reason?: string; blocked_on_json?: string };
      assert.equal(row.state, "paused", code);
      assert.equal(row.state_reason, `需要你补充信息：${label}（${code}）：${text}`, code);
      assert.match(row.state_reason ?? "", new RegExp(code), "文案里要带码名");
      assert.doesNotMatch(row.state_reason ?? "", /补充文件夹/, code);
      const blocked = JSON.parse(row.blocked_on_json ?? "null") as { reason?: string };
      assert.ok((blocked.reason ?? "").startsWith("needs_workspace:"), code);
    }
  } finally {
    t.cleanup();
  }
});

test("settle：一步成功 + 一步被拒 → 仍判 done（被拒的那步不留死账）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "写 result.txt，顺手清理" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    succeededStep(t.db, taskId, 0, 1);
    const denied = beginStep(t.db, {
      task_id: taskId, run_epoch: 0, kind: "tool", tool: "files", subject_key: "k2", side_effect: "replayable",
    });
    endStep(t.db, denied.id, { status: "skipped", error: "denied: 用户拒绝了这一步" });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "done");
  } finally {
    t.cleanup();
  }
});

test("settle：等审批中的任务不被改成 done/failed", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "等人批" });
    setTaskState(t.db, taskId, "awaiting_approval", { reason: "等审批 #1", expect: ["queued"] });

    const report = settleTask(t.db, taskId);
    assert.equal(report.outcome, "left");
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");
  } finally {
    t.cleanup();
  }
});

// ── 6. 闸门真的拦得住 ──────────────────────────────────────────────────────

test("闸门：工人会话里的名单外工具被拦下 → 建审批、任务转 awaiting_approval，派发器不自己批", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const config = testConfig();
    const taskId = createTask(t.db, { intent: "推一下远端", source: "test" });
    const governor = createBuiltinGovernor({ db: t.db, config });

    // exec 已是 dotd 自己的手（DOT_HAND_TOOL_NAMES），钩子按设计跳过，由手内部的七步闸门拦。
    // 钩子这层用名单外的工具名验证：judgeTier 判 4 档 → ask → 出单 → 任务转 awaiting_approval。
    let blocked: { block?: boolean; blockReason?: string } | undefined;
    const fake = fakeRuntime({
      onRun: async (params) => {
        blocked = await governor.beforeToolCall(
          { toolName: "custom_tool", params: { command: "git push origin main" }, toolCallId: "call-1" },
          { toolName: "custom_tool", sessionKey: params.sessionKey },
        );
        return { runId: "run_gate" };
      },
    });

    const report = await makeDispatcher(t.db, config, fake).tickOnce();
    assert.equal(blocked?.block, true, "闸门必须拦下");
    assert.ok((blocked?.blockReason ?? "").includes("批准"));

    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "awaiting_approval");
    assert.notEqual(report.results[0]?.outcome, "done", "派发器不许把等审批的任务标完成");

    const approvals = listApprovals(t.db, { task_id: taskId });
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]?.status, "pending", "派发器不许自己批");
  } finally {
    t.cleanup();
  }
});

// ── 7. sessionKey 改写兼容 ─────────────────────────────────────────────────

test("sessionKey：裸键与网关改写后的 agent:<id>:task:<id> 都认", () => {
  assert.equal(taskIdFromSessionKey("task:task_ab12cd"), "task_ab12cd");
  assert.equal(taskIdFromSessionKey("agent:main:task:task_ab12cd"), "task_ab12cd");
  assert.equal(taskIdFromSessionKey("AGENT:Main:Task:task_ab12cd"), "task_ab12cd");
  assert.equal(taskIdFromSessionKey("main"), null);
  assert.equal(taskIdFromSessionKey("agent:main:chat:1"), null);
  assert.equal(taskIdFromSessionKey(undefined), null);
});

// ── 8. 入口接线：派发器挂在 gateway_start / gateway_stop 上 ────────────────

test("入口：gateway_start 起派发器、gateway_stop 停，handle.stop 也停", () => {
  const dir = mkdtempSync(join(tmpdir(), "dot-core-dispatch-entry-"));
  const dotDir = join(dir, ".allbot", "dot");
  const hooks: Array<{
    events: string | string[];
    handler: (event: unknown, ctx: unknown) => unknown;
    opts?: { name?: string };
  }> = [];
  const fake = fakeRuntime();
  const api = {
    id: "dot-core",
    config: { tasks: { enabled: false }, agents: { defaults: { compaction: { mode: "safeguard" } } } },
    runtime: fake.runtime,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    registerTool: () => {},
    registerHook: (
      events: string | string[],
      handler: (event: unknown, ctx: unknown) => unknown,
      opts?: { name?: string },
    ) => {
      hooks.push({ events, handler, opts });
    },
    on: (
      hookName: string,
      handler: (event: unknown, ctx: unknown) => unknown,
      opts?: { name?: string },
    ) => {
      hooks.push({ events: hookName, handler, opts });
    },
    registerHttpRoute: () => {},
  };

  let handle: ReturnType<typeof registerDotCore> | null = null;
  try {
    handle = registerDotCore(api as never, {
      home: dir,
      dotDir,
      heartbeatIntervalMs: 0,
      config: testConfig(),
    });
    // 同一个事件名挂了两个钩子（恢复协议 + 派发器），按 opts.name 取，别按顺序猜。
    const hookFor = (name: string) => {
      const found = hooks.find((h) => h.opts?.name === name);
      assert.ok(found !== undefined, `没注册 ${name} 钩子`);
      return found as { handler: (event: unknown, ctx: unknown) => unknown };
    };
    hookFor("dot-core.gateway.recover").handler({ port: 18789 }, {});
    hookFor("dot-core.dispatch.start").handler({ port: 18789 }, {});

    assert.equal(handle.dispatch.isStarted, true);
    hookFor("dot-core.dispatch.stop").handler({ port: 18789 }, {});
    assert.equal(handle.dispatch.isStarted, false);

    hookFor("dot-core.dispatch.start").handler({ port: 18789 }, {});
    handle.stop();
    assert.equal(handle.dispatch.isStarted, false, "handle.stop 也要停派发器");
  } finally {
    try {
      handle?.stop();
    } catch {
      // 已经停了
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── 9. 超时之后有人接管（有界重排）────────────────────────────────────────

test("超时 → paused → 自动重排一次；第二次超时不再重排", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "每次都超时的活" });
    const fake = fakeRuntime({ wait: async () => ({ status: "timeout" }) });
    const dispatcher = makeDispatcher(t.db, testConfig({ session_timeout_ms: 40 }), fake);

    const first = await dispatcher.tickOnce();
    assert.equal(first.results[0]?.outcome, "paused");
    assert.equal(getTask(t.db, taskId)?.state, "paused");
    assert.equal(getTask(t.db, taskId)?.run_epoch, 0);
    assert.deepEqual(fake.cancels, ["run_1"], "超时收口前先取消旧 run");

    const second = await dispatcher.tickOnce();
    assert.equal(fake.calls.length, 2, "超时任务要有人接管：第二轮重新派发");
    assert.equal(getTask(t.db, taskId)?.run_epoch, 1, "重排 bump epoch；旧会话已被取消，hand 侧还有 fencing 兜底");
    assert.equal(second.results[0]?.outcome, "paused");
    assert.deepEqual(fake.cancels, ["run_1", "run_2"]);

    const third = await dispatcher.tickOnce();
    assert.equal(fake.calls.length, 2, "补救次数用完不再自动重排");
    assert.equal(third.status, "idle");
    assert.equal(getTask(t.db, taskId)?.state, "paused", "留在 paused 等真人");
    assert.deepEqual(fake.cancels, ["run_1", "run_2"], "第三次没有新 run 可取消");
  } finally {
    t.cleanup();
  }
});

// ── 10. 审批有结论 → 任务回队列（原来停在 awaiting_approval 就死路）──────

test("桥上批完（只写账本、不重排）：派发这一轮把任务补回 queued", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "手机上点了同意但没人重排" });
    const config = testConfig();
    // 前置由 helper 直接构造：审批单待决 + 任务 awaiting_approval。
    // 审批单怎么产生（钩子还是手内部闸门）不是本例的验证点，本例只验派发器补重排。
    createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    const [approval] = listApprovals(t.db, { task_id: taskId });
    assert.ok(approval !== undefined);
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");

    // 只记结论，不调 resumeAfterDecision —— 这正是桥 /api/approvals/answer 的做法。
    assert.equal(decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "dsbot" }), true);
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval", "只记账时任务还挂着（复现原状）");

    const fake = fakeRuntime();
    const report = await makeDispatcher(t.db, config, fake).tickOnce();
    assert.deepEqual(report.claimed, [taskId], "派发器这一轮要把它补回队列并领走");
    const after = getTask(t.db, taskId);
    assert.equal(after?.run_epoch, 1, "补重排要 bump epoch");
  } finally {
    t.cleanup();
  }
});

test("审批通过：任务回 queued、epoch+1，下一轮 tick 能领到", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "被拦下等批的活" });
    const config = testConfig();
    // 前置由 helper 直接构造：审批单待决 + 任务 awaiting_approval。
    createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    const [approval] = listApprovals(t.db, { task_id: taskId });
    assert.ok(approval !== undefined);
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");

    assert.equal(decideApproval(t.db, approval.id, { decision: "approved", decidedBy: "cli" }), true);
    const resume = resumeAfterDecision(t.db, approval.id);
    assert.equal(resume.action, "requeued");
    const queuedTask = getTask(t.db, taskId);
    assert.equal(queuedTask?.state, "queued");
    assert.equal(queuedTask?.run_epoch, 1, "重排要 bump epoch");

    const fake = fakeRuntime();
    const report = await makeDispatcher(t.db, config, fake).tickOnce();
    assert.deepEqual(report.claimed, [taskId], "重排之后下一轮派发要能领到");
    assert.equal(fake.calls[0]?.idempotencyKey, `task:${taskId}:1`);
  } finally {
    t.cleanup();
  }
});

test("审批被拒：任务终止，不会再来一轮出同一张单", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "被拒的活" });
    const approvalId = createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    assert.equal(decideApproval(t.db, approvalId, { decision: "rejected", decidedBy: "cli" }), true);

    const resume = resumeAfterDecision(t.db, approvalId);
    assert.equal(resume.action, "cancelled");
    assert.equal(getTask(t.db, taskId)?.state, "cancelled");
  } finally {
    t.cleanup();
  }
});

test("审批过期没人点：派发这一轮收口，任务终止（不留死锁）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "等批等到过期" });
    // 真实踩到的死锁：单子 22:00 建、第二天还是 pending，任务一直停在 awaiting_approval。
    createApprovalRow(t.db, { taskId, pendingUntil: new Date(Date.now() - 60_000).toISOString() });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });

    const fake = fakeRuntime();
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    assert.equal(fake.calls.length, 0, "过期不是同意：不该再派一次让工人重试同一个动作");
    assert.equal(getTask(t.db, taskId)?.state, "cancelled");
    assert.equal(listApprovals(t.db, { task_id: taskId })[0]?.status, "expired");
    assert.equal(report.status, "idle");
  } finally {
    t.cleanup();
  }
});

test("还有别的未决单：先不重排", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "两张单的活" });
    const first = createApprovalRow(t.db, { taskId });
    createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    decideApproval(t.db, first, { decision: "approved", decidedBy: "cli" });

    const resume = resumeAfterDecision(t.db, first);
    assert.equal(resume.action, "left");
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");
  } finally {
    t.cleanup();
  }
});

// ── 10b. 桥写下的 rejected/revoked 由派发器这一轮补偿收口（P0 第 1 项） ─────

test("桥写 rejected 后没人点：派发这一轮补偿收口，任务转 cancelled", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "被桥拒的活" });
    const approvalId = createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    // 模拟桥 /api/approvals/answer 只写 approvals/decisions，不碰任务。
    assert.equal(decideApproval(t.db, approvalId, { decision: "rejected", decidedBy: "dsbot" }), true);
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");

    const fake = fakeRuntime();
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    assert.equal(fake.calls.length, 0, "拒绝不是同意：不该再派一次让工人重试同一个动作");
    assert.equal(getTask(t.db, taskId)?.state, "cancelled");
    assert.equal(report.status, "idle");
  } finally {
    t.cleanup();
  }
});

test("revoked 同样在派发这一轮收口（rejected/revoked 都要兜住）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "被撤回的活" });
    const approvalId = createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    // 账本的 status CHECK 允许 revoked；直接写库模拟撤回。
    t.db.prepare("UPDATE approvals SET status = 'revoked' WHERE id = ?").run(approvalId);

    await makeDispatcher(t.db, testConfig(), fakeRuntime()).tickOnce();
    assert.equal(getTask(t.db, taskId)?.state, "cancelled");
  } finally {
    t.cleanup();
  }
});

test("补偿扫描幂等：重复 tick 不重复写取消事件", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "重复扫的活" });
    const approvalId = createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    decideApproval(t.db, approvalId, { decision: "rejected", decidedBy: "dsbot" });

    const dispatcher = makeDispatcher(t.db, testConfig(), fakeRuntime());
    await dispatcher.tickOnce();
    assert.equal(getTask(t.db, taskId)?.state, "cancelled");
    const countCancels = () =>
      Number(
        (
          t.db
            .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'task_state_changed' AND task_id = ? AND json_extract(payload_json, '$.to') = 'cancelled'")
            .get(taskId) as { n?: number }
        )?.n ?? 0,
      );
    const afterFirst = countCancels();
    assert.equal(afterFirst, 1);

    // 已收口的任务不在 awaiting_approval/paused，下一轮扫不到。
    await dispatcher.tickOnce();
    assert.equal(countCancels(), afterFirst, "重复扫描不重复写取消事件");
    assert.equal(verifyLedger(t.db).ok, true, "事件哈希链仍完整");
  } finally {
    t.cleanup();
  }
});

test("补偿扫描遇到别的 pending 单：先不取消任务（继续等待）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "两张单的活" });
    const rejected = createApprovalRow(t.db, { taskId, subjectKey: "subj-rejected-sibling" });
    createApprovalRow(t.db, { taskId, subjectKey: "subj-pending-sibling" });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    decideApproval(t.db, rejected, { decision: "rejected", decidedBy: "dsbot" });

    await makeDispatcher(t.db, testConfig(), fakeRuntime()).tickOnce();
    assert.equal(
      getTask(t.db, taskId)?.state,
      "awaiting_approval",
      "还有别的 pending 单时不能取消，等所有单都决了再一次收口",
    );
  } finally {
    t.cleanup();
  }
});

test("补偿扫描保留 approved 路径：任务回 queued 且 epoch+1（不回归）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "桥批准的活" });
    const approvalId = createApprovalRow(t.db, { taskId });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    decideApproval(t.db, approvalId, { decision: "approved", decidedBy: "dsbot" });

    // fake runtime 会立刻把 requeue 后的 queued 任务认领并结算；这个回复型意图零步骤时会收口 done，
    // 所以状态不再停在 queued。用事件证明 approved 分支走过：requeue + epoch 没有重复 bump。
    await makeDispatcher(t.db, testConfig(), fakeRuntime()).tickOnce();
    const task = getTask(t.db, taskId);
    assert.equal(task?.run_epoch, 1, "approved 仍走 requeue，epoch +1");
    const requeues = t.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'task_requeued' AND task_id = ?")
      .get(taskId) as { n?: number };
    assert.equal(Number(requeues?.n ?? 0), 1, "approved 只 requeue 一次，不被 rejected 分支干扰");
  } finally {
    t.cleanup();
  }
});

// ── 11. 完整性校验不缓存 ───────────────────────────────────────────────────

test("完整性校验每轮都跑：启动后中途断链就停手", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const first = createTask(t.db, { intent: "先来" });
    const second = createTask(t.db, { intent: "后到" });
    t.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-11-25T00:00:00.000Z", first);
    t.db.prepare("UPDATE tasks SET created_at = ? WHERE id = ?").run("2026-11-25T00:00:01.000Z", second);

    let calls = 0;
    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 1 }), fake, {
      verify: () => {
        calls += 1;
        return calls === 1
          ? { ok: true, detail: "第一次校验通过" }
          : { ok: false, detail: "指纹链在第 9 条断了" };
      },
    });

    const one = await dispatcher.tickOnce();
    assert.equal(one.status, "dispatching");
    assert.deepEqual(one.claimed, [first]);

    const two = await dispatcher.tickOnce();
    assert.equal(two.status, "refused", "第二次要重新校验并停手，不能吃第一次的缓存");
    assert.equal(fake.calls.length, 1);
    assert.equal(getTask(t.db, second)?.state, "queued");
    assert.equal(calls, 2);
  } finally {
    t.cleanup();
  }
});

test("派发：工人报 [user_control]（人在用电脑）→ paused 等人，不判失败", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "点一下桌面上的按钮" });
    const fake = fakeRuntime({
      wait: async () => ({
        status: "error",
        error: "[user_control] Screenshot 调用被 Windows-MCP 挡下：你现在在用电脑（USER_CONTROL）。我先停手，你说「继续」我再接着做。",
      }),
    });
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    assert.equal(report.results[0]?.outcome, "paused");
    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "paused", "人在用电脑不是任务的错，不该判 failed");
    assert.match(task?.state_reason ?? "", /在用电脑/);
    assert.doesNotMatch(task?.state_reason ?? "", /\[user_control\]/, "前缀是内部标记，别给用户看");
  } finally {
    t.cleanup();
  }
});

test("派发：工人报 [needs-input]（等人补一句）→ paused，不是 failed（2026-12-09）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "读历史邮件建日程" });
    const fake = fakeRuntime({
      wait: async () => ({
        status: "error",
        error: "[needs-input] 同一个错误连续 5 次（bad_action）：read 要 uid（先 list 拿到 uid，例如 1057；数字或字符串都行）",
      }),
    });
    const report = await makeDispatcher(t.db, testConfig(), fake).tickOnce();

    assert.equal(report.results[0]?.outcome, "paused");
    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "paused", "等人补一句话的要能 resume，判 failed 就没法继续了");
    assert.match(task?.state_reason ?? "", /同一个错误连续 5 次/);
    assert.doesNotMatch(task?.state_reason ?? "", /\[needs-input\]/, "前缀是内部标记，别给用户看");
  } finally {
    t.cleanup();
  }
});

// ── 孤儿 executing 单：tickOnce 先关单再收口 ────────────────────────────────

test("tickOnce：孤儿 executing 单关成 failed，任务转 paused + blocked_on human", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "崩溃后没人管" });
    const approvalId = createApprovalRow(t.db, { taskId, subjectKey: "k:orphan-tick" });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    assert.equal(decideApproval(t.db, approvalId, { decision: "approved", decidedBy: "cli" }), true);
    assert.equal(markApprovalExecuting(t.db, approvalId), true);

    // 把时钟推进 20 分钟，超过 15 分钟阈值；无锁 → 判孤儿
    const shifted = Date.now() + 20 * 60_000;
    await makeDispatcher(t.db, testConfig(), fakeRuntime(), { now: () => shifted }).tickOnce();

    const row = listApprovals(t.db, { task_id: taskId })[0];
    assert.equal(row?.status, "failed");
    assert.equal(row?.decision_note, "orphaned_execution:unknown");
    const task = getTask(t.db, taskId);
    assert.equal(task?.state, "paused");
    const blocked = JSON.parse(task?.blocked_on_json ?? "{}") as { type?: string };
    assert.equal(blocked.type, "human");
  } finally {
    t.cleanup();
  }
});

test("tickOnce：sweep 关掉孤儿单后，队列里其他任务能继续推进（不被旧 executing 单卡死）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 任务 A：崩溃留下的 executing 孤儿单，卡在 awaiting_approval。
    const orphanTask = createTask(t.db, { intent: "崩溃后没人管", source: "test" });
    const orphanApproval = createApprovalRow(t.db, { taskId: orphanTask, subjectKey: "k:sweep-orphan" });
    setTaskState(t.db, orphanTask, "awaiting_approval", { expect: ["queued"] });
    assert.equal(decideApproval(t.db, orphanApproval, { decision: "approved", decidedBy: "cli" }), true);
    assert.equal(markApprovalExecuting(t.db, orphanApproval), true);

    // 任务 B：正常排队，工人会跑成功。
    const liveTask = createTask(t.db, { intent: "队列里的下一个任务", source: "test" });
    succeededStep(t.db, liveTask, 0, 1);

    const fake = fakeRuntime();
    const shifted = Date.now() + 20 * 60_000;
    const report = await makeDispatcher(t.db, testConfig(), fake, { now: () => shifted }).tickOnce();

    // 一轮 sweep：A 的旧单被关，任务转人工。
    assert.equal(listApprovals(t.db, { task_id: orphanTask })[0]?.status, "failed");
    assert.equal(listApprovals(t.db, { task_id: orphanTask })[0]?.decision_note, "orphaned_execution:unknown");
    assert.equal(getTask(t.db, orphanTask)?.state, "paused");
    // B 没被 A 卡住，同一轮被认领并跑完。
    assert.deepEqual(report.claimed, [liveTask]);
    assert.equal(report.results[0]?.outcome, "done");
    assert.equal(fake.calls.length, 1);
    assert.equal(fake.calls[0]?.sessionKey, `task:${liveTask}`);
    assert.equal(getTask(t.db, liveTask)?.state, "done");
  } finally {
    t.cleanup();
  }
});

test("tickOnce：task 锁还活着时不关孤儿单，任务仍 awaiting_approval", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "worker 还活着" });
    const approvalId = createApprovalRow(t.db, { taskId, subjectKey: "k:orphan-locked" });
    setTaskState(t.db, taskId, "awaiting_approval", { expect: ["queued"] });
    assert.equal(decideApproval(t.db, approvalId, { decision: "approved", decidedBy: "cli" }), true);
    assert.equal(markApprovalExecuting(t.db, approvalId), true);
    // 锁 1 小时后过期；注入时钟只推进 20 分钟，锁仍有效
    acquireLock(t.db, `task:${taskId}`, { taskId, workerId: "worker-live", ttlMs: 60 * 60_000 });

    const shifted = Date.now() + 20 * 60_000;
    await makeDispatcher(t.db, testConfig(), fakeRuntime(), { now: () => shifted }).tickOnce();

    assert.equal(listApprovals(t.db, { task_id: taskId })[0]?.status, "executing");
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");
  } finally {
    t.cleanup();
  }
});

// ── 12. 事件驱动唤醒（2026-12-17 提速）─────────────────────────────────────

test("派发：一个任务收尾后自唤醒立刻派下一个，不等 interval（2026-12-17 提速）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const first = createTask(t.db, { intent: "第一条", source: "test" });
    succeededStep(t.db, first, 0, 1);
    const second = createTask(t.db, { intent: "第二条", source: "test" });
    succeededStep(t.db, second, 0, 1);

    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ max_concurrent: 1, interval_ms: 60_000 }), fake);
    try {
      dispatcher.start();
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline && fake.calls.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fake.calls.length, 2, "第一条做完就该立刻领第二条，不该等 60 秒 interval");
      assert.equal(getTask(t.db, second)?.state, "done");
    } finally {
      dispatcher.stop();
    }
  } finally {
    t.cleanup();
  }
});

test("派发：跨进程 wake 文件能立刻叫醒 idle 派发器（2026-12-17 提速）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const fake = fakeRuntime();
    const dispatcher = makeDispatcher(t.db, testConfig({ interval_ms: 60_000 }), fake, { lockKey: t.path });
    try {
      dispatcher.start();
      // 先让启动时那次立即 tick 空转完，再建任务并发跨进程唤醒信号。
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(fake.calls.length, 0);
      const taskId = createTask(t.db, { intent: "被唤醒的任务", source: "test" });
      succeededStep(t.db, taskId, 0, 1);
      signalDispatcherWake(t.path);
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && fake.calls.length < 1) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(fake.calls.length, 1, "写 wake 文件后派发器应在 250ms 级内醒来，不等 60 秒");
    } finally {
      dispatcher.stop();
    }
  } finally {
    t.cleanup();
  }
});

test("派发：未启动的同进程副本 wake 会转发给 owner，立刻派任务（2026-12-17 提速）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const fake = fakeRuntime();
    // 模拟网关加载两份插件：owner 启动，副本没启动，但路由闭包落在副本上。
    const owner = makeDispatcher(t.db, testConfig({ interval_ms: 60_000 }), fake, { lockKey: t.path });
    const duplicate = makeDispatcher(t.db, testConfig({ interval_ms: 60_000 }), fake, { lockKey: t.path });
    try {
      owner.start();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(fake.calls.length, 0);
      const taskId = createTask(t.db, { intent: "指向未启动副本的唤醒", source: "test" });
      succeededStep(t.db, taskId, 0, 1);
      duplicate.wake();
      const deadline = Date.now() + 1500;
      while (Date.now() < deadline && fake.calls.length < 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(fake.calls.length, 1, "未启动副本的 wake 应转给已启动 owner，不等 60 秒 interval");
    } finally {
      owner.stop();
    }
  } finally {
    t.cleanup();
  }
});
