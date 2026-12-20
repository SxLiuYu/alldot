/**
 * src/dispatch/zcode-delegate.test.ts —— delegate 与 ZCode 工头的接线。
 *
 * 钉住三件事：
 * 1. 契约齐全、ZCode 可用 → 交给工头，子任务/里程碑/父步骤都按同一本账收尾；
 * 2. 工头报告不可用 → 回落本机子工人，里程碑跟着本地结果收尾，不留 active；
 * 3. 模型没给 done_when/acceptance_commands → 根本不碰工头（行为与老路径一致）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { listMilestones, listSteps, migrate, queryEvents } from "../ledger/index.ts";
import type { DelegationResult } from "../agents/zcode/types.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import { createLocalWorkerRuntime, type ModelComplete, type ModelTurn } from "./local-worker.ts";
import type { ZCodeForeman, ZCodeForemanRequest } from "./zcode-foreman.ts";

function fixture(): { db: ReturnType<typeof makeTempDb>; config: DotCoreConfig; practiceRoot: string; cleanup: () => void } {
  const t = makeTempDb();
  migrate(t.db);
  const practiceRoot = mkdtempSync(join(tmpdir(), "dot-zcode-delegate-"));
  const config = defaultConfig();
  config.practice.root = practiceRoot;
  return {
    db: t,
    config,
    practiceRoot,
    cleanup: () => {
      rmSync(practiceRoot, { recursive: true, force: true });
      t.cleanup();
    },
  };
}

function scripted(turns: ModelTurn[]): ModelComplete {
  let i = 0;
  return async () => {
    const turn = turns[i];
    i += 1;
    return turn ?? { text: "做完了", toolCalls: [] };
  };
}

const ALLOW_JUDGE = () => ({
  tier: 1 as const,
  reason: "测试：练习文件夹内的动作直接放行",
  rule: "test.allow",
  handling: "allow" as const,
  sideEffect: "replayable" as const,
  judgeNeeded: false,
});

function fakeForeman(
  handler: (request: ZCodeForemanRequest) => Promise<Awaited<ReturnType<ZCodeForeman["delegate"]>>>,
): ZCodeForeman & { calls: ZCodeForemanRequest[] } {
  const calls: ZCodeForemanRequest[] = [];
  return {
    calls,
    available: () => true,
    async delegate(request) {
      calls.push(request);
      return handler(request);
    },
    async close() {},
  };
}

function doneResult(request: ZCodeForemanRequest): { status: "done"; result: DelegationResult } {
  return {
    status: "done",
    result: {
      ok: true,
      path: "zcode",
      taskId: request.taskId,
      milestoneId: request.milestoneId,
      sessionId: "session-1",
      runId: "run-1",
      summary: "写好了 out.txt",
      files: ["out.txt"],
      tests: [{ command: "node out.test.mjs", ok: true }],
      cost: { tokens: 120, amount: 0 },
      stepIds: ["step_zcode_1"],
      timedOut: false,
      error: null,
    },
  };
}

test("delegate：契约齐全时交给 ZCode 工头，子任务与里程碑按账本收尾", async () => {
  const f = fixture();
  try {
    const parentId = createTask(f.db.db, { intent: "把结论写进 out.txt" });
    // 子任务沿用父任务声明的 workspace（delegate 的产物在练习夹里）。
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace: f.practiceRoot }), parentId);
    const foreman = fakeForeman(async (request) => doneResult(request));
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete: scripted([
        {
          text: "",
          toolCalls: [{
            id: "p1",
            name: "delegate",
            arguments: JSON.stringify({
              brief: "写 out.txt 并跑一次测试",
              done_when: ["out.txt 存在", "测试退出 0"],
              acceptance_commands: ["node out.test.mjs"],
              allowed_paths: ["out.txt"],
              budget_minutes: 2,
              budget_tokens: 5000,
              skills: ["demo-skill"],
            }),
          }],
        },
        { text: "工头做完了", toolCalls: [] },
      ]),
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 4,
      zcode: foreman,
    });

    const { runId } = await rt.run({ sessionKey: `task:${parentId}`, message: "派活" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    assert.equal(foreman.calls.length, 1, "契约齐全应交给工头一次");
    const request = foreman.calls[0]!;
    assert.deepEqual(request.doneWhen, ["out.txt 存在", "测试退出 0"]);
    assert.deepEqual(request.acceptanceCommands, ["node out.test.mjs"]);
    assert.deepEqual(request.allowedPaths, ["out.txt"]);
    assert.deepEqual(request.skills, ["demo-skill"]);
    assert.equal(request.budget.timeMs, 120_000);
    assert.equal(request.budget.tokens, 5000);

    const child = f.db.db.prepare("SELECT id, state FROM tasks WHERE parent_id = ?").get(parentId) as { id: string; state: string };
    assert.equal(child.state, "done");
    const milestones = listMilestones(f.db.db, child.id);
    assert.equal(milestones.length, 1);
    assert.equal(milestones[0]?.state, "done");
    assert.match(String(milestones[0]?.summary), /写好了 out\.txt/);
    const parentSteps = listSteps(f.db.db, parentId);
    assert.equal(parentSteps[0]?.tool, "delegate");
    assert.equal(parentSteps[0]?.status, "succeeded");
  } finally {
    f.cleanup();
  }
});

test("delegate：工头不可用时回落本机子工人，里程碑跟着本地结果收尾", async () => {
  const f = fixture();
  try {
    const parentId = createTask(f.db.db, { intent: "把结论写进 out.txt" });
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace: f.practiceRoot }), parentId);
    const foreman = fakeForeman(async () => ({ status: "unavailable", reason: "ZCode 未安装" }));
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete: scripted([
        {
          text: "",
          toolCalls: [{
            id: "p1",
            name: "delegate",
            arguments: JSON.stringify({ brief: "写 out.txt", done_when: ["out.txt 存在"], acceptance_commands: ["node -e 0"] }),
          }],
        },
        { text: "本机子工人做完了", toolCalls: [] },
        { text: "好", toolCalls: [] },
      ]),
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 6,
      zcode: foreman,
    });

    const { runId } = await rt.run({ sessionKey: `task:${parentId}`, message: "派活" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    assert.equal(foreman.calls.length, 1, "先试一次工头");
    const child = f.db.db.prepare("SELECT id, state FROM tasks WHERE parent_id = ?").get(parentId) as { id: string; state: string };
    assert.equal(child.state, "done", "回落本机子工人后仍要收尾为 done");
    const milestones = listMilestones(f.db.db, child.id);
    assert.equal(milestones.length, 1, "工头尝试时建的那条里程碑要沿用");
    assert.equal(milestones[0]?.state, "done", "不能留一条永远 active 的里程碑");
    const events = queryEvents(f.db.db, { type: "zcode_foreman_unavailable", taskId: child.id });
    assert.equal(events.length, 1, "工头不可用时子任务账本要记一条 zcode_foreman_unavailable");
    const payload = JSON.parse(String(events[0]?.payload_json ?? "{}")) as { reason?: string; fallback?: string };
    assert.equal(payload.reason, "ZCode 未安装", "事件里带上工头给的 reason");
    assert.equal(payload.fallback, "local", "事件标明回落本机子工人");
  } finally {
    f.cleanup();
  }
});

test("delegate：没给 done_when/acceptance_commands 时不碰工头", async () => {
  const f = fixture();
  try {
    const parentId = createTask(f.db.db, { intent: "把结论写进 out.txt" });
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace: f.practiceRoot }), parentId);
    const foreman = fakeForeman(async (request) => doneResult(request));
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete: scripted([
        { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "写 out.txt" }) }] },
        { text: "本机子工人做完了", toolCalls: [] },
        { text: "好", toolCalls: [] },
      ]),
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 6,
      zcode: foreman,
    });
    const { runId } = await rt.run({ sessionKey: `task:${parentId}`, message: "派活" });
    await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(foreman.calls.length, 0, "契约不全时不该调用工头");
  } finally {
    f.cleanup();
  }
});

test("delegate：没传预算时补默认预算（tokens 取 config.budget.tokens，timeMs 默认 15 分钟）", async () => {
  const f = fixture();
  try {
    f.config.budget.tokens = 1_234_567;
    const parentId = createTask(f.db.db, { intent: "把结论写进 out.txt" });
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace: f.practiceRoot }), parentId);
    const foreman = fakeForeman(async (request) => doneResult(request));
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete: scripted([
        {
          text: "",
          toolCalls: [{
            id: "p1",
            name: "delegate",
            arguments: JSON.stringify({
              brief: "写 out.txt 并跑一次测试",
              done_when: ["out.txt 存在"],
              acceptance_commands: ["node out.test.mjs"],
              allowed_paths: ["out.txt"],
            }),
          }],
        },
        { text: "工头做完了", toolCalls: [] },
      ]),
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 4,
      zcode: foreman,
    });
    const { runId } = await rt.run({ sessionKey: `task:${parentId}`, message: "派活" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));
    assert.equal(foreman.calls.length, 1, "契约齐全应交给工头一次");
    assert.equal(foreman.calls[0]!.budget.tokens, 1_234_567, "没传 budget_tokens 时用 config.budget.tokens");
    assert.equal(foreman.calls[0]!.budget.timeMs, 15 * 60_000, "没传 budget_minutes 时默认 15 分钟");
  } finally {
    f.cleanup();
  }
});

test("delegate：只传 budget_tokens 时 timeMs 仍补默认 15 分钟", async () => {
  const f = fixture();
  try {
    const parentId = createTask(f.db.db, { intent: "把结论写进 out.txt" });
    f.db.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ workspace: f.practiceRoot }), parentId);
    const foreman = fakeForeman(async (request) => doneResult(request));
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete: scripted([
        {
          text: "",
          toolCalls: [{
            id: "p1",
            name: "delegate",
            arguments: JSON.stringify({
              brief: "写 out.txt",
              done_when: ["out.txt 存在"],
              acceptance_commands: ["node out.test.mjs"],
              budget_tokens: 8000,
            }),
          }],
        },
        { text: "工头做完了", toolCalls: [] },
      ]),
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 4,
      zcode: foreman,
    });
    const { runId } = await rt.run({ sessionKey: `task:${parentId}`, message: "派活" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));
    assert.equal(foreman.calls[0]!.budget.tokens, 8000);
    assert.equal(foreman.calls[0]!.budget.timeMs, 15 * 60_000);
  } finally {
    f.cleanup();
  }
});
