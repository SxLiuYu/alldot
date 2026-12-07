import test from "node:test";
import assert from "node:assert/strict";
import { defaultConfig } from "../config.ts";
import { Dispatcher } from "./scheduler.ts";
import { createTask, migrate, type LedgerDb } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import type { WorkerRunReport } from "./types.ts";
import type { PluginRuntimeLike } from "../plugin-api.ts";

function makeRuntime(calls: string[]): PluginRuntimeLike {
  return {
    subagent: {
      async run() {
        calls.push("worker");
        return { runId: "run_worker" };
      },
      async waitForRun() {
        return { status: "ok", text: "done" };
      },
    },
  } as unknown as PluginRuntimeLike;
}

function setup(): { t: ReturnType<typeof makeTempDb>; db: LedgerDb } {
  const t = makeTempDb();
  migrate(t.db);
  return { t, db: t.db };
}

test("scheduler：declared.kind=agenda 的任务走 handler，不进通用工人", async () => {
  const { t, db } = setup();
  const workerCalls: string[] = [];
  const handlerCalls: string[] = [];
  const config = defaultConfig();
  const task = createTask(db, {
    intent: "agenda", source: "proactive",
    declared: { kind: "agenda", source_event_id: "sev_1" },
  });
  try {
    const d = new Dispatcher({
      db, config,
      runtime: makeRuntime(workerCalls),
      sleep: async () => {},
      waitSliceMs: 10,
      verify: () => ({ ok: true, detail: "测试跳过" }),
      agendaHandler: async (ctx) => {
        handlerCalls.push(ctx.taskId);
        return {
          taskId: ctx.taskId, workerId: "agenda", sessionKey: `task:${ctx.taskId}`,
          runId: null, outcome: "left", state: "awaiting_approval", detail: "提案已出",
        } satisfies WorkerRunReport;
      },
    });
    await d.tickOnce();
    assert.deepEqual(handlerCalls, [task.id]);
    assert.equal(workerCalls.length, 0, "agenda 任务不能进通用工人");
    d.stop();
  } finally {
    t.cleanup();
  }
});

test("scheduler：没有 agenda 声明的任务仍走通用工人", async () => {
  const { t, db } = setup();
  const workerCalls: string[] = [];
  const handlerCalls: string[] = [];
  createTask(db, { intent: "normal", source: "test", declared: {} });
  try {
    const d = new Dispatcher({
      db, config: defaultConfig(),
      runtime: makeRuntime(workerCalls),
      sleep: async () => {},
      waitSliceMs: 10,
      verify: () => ({ ok: true, detail: "测试跳过" }),
      agendaHandler: async (ctx) => {
        handlerCalls.push(ctx.taskId);
        return null;
      },
    });
    await d.tickOnce();
    assert.equal(handlerCalls.length, 0, "普通任务不该调 agenda handler");
    assert.ok(workerCalls.length >= 1, "普通任务仍走通用工人");
    d.stop();
  } finally {
    t.cleanup();
  }
});
