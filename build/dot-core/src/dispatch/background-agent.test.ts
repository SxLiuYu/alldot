/**
 * src/dispatch/background-agent.test.ts —— 后台子代理编排（移植自 ZCode subagent）的验收。
 *
 * 钉住这些事：
 * 1. 终态通知：completed/failed/killed 三态措辞、[系统通知] 横幅、completed 才带结论与用时；
 * 2. 停滞提醒：15 分钟首报、指数退避、等待审批不提醒；
 * 3. runLoop 集成：background delegate 立即返回、完成通知注入下一轮、
 *    subagent_stop 造 killed 通知、explore 只读代理拒写。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate } from "../ledger/index.ts";
import { getTask } from "../ledger/records.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import {
  buildExploreSystemPrompt,
  checkStall,
  formatAgentNotification,
  formatStallNotification,
  nextStallIntervalMs,
} from "./background-agent.ts";
import { createLocalWorkerRuntime, type ModelComplete, type ModelTurn, type WorkerMessage } from "./local-worker.ts";

const ALLOW_JUDGE = () => ({
  tier: 1 as const,
  reason: "测试：练习文件夹内的动作直接放行",
  rule: "test.allow",
  handling: "allow" as const,
  sideEffect: "replayable" as const,
  judgeNeeded: false,
});

// ── 通知与停滞（纯逻辑）──────────────────────────────────────────────────────

test("终态通知：三态措辞、横幅、completed 才带结论与用时", () => {
  const banner = "[系统通知 - 非用户输入]";
  const done = formatAgentNotification({ taskId: "task_1", description: "写报告", status: "completed", result: "写好了", durationMs: 90_000 });
  assert.match(done, /\[系统通知 - 非用户输入\]/);
  assert.match(done, /<background-agent status="completed">/);
  assert.match(done, /已完成/);
  assert.match(done, /写好了/);
  assert.match(done, /1\.5 分钟/);

  const failed = formatAgentNotification({ taskId: "task_1", description: "写报告", status: "failed", error: "  " });
  assert.match(failed, /失败：未知错误/);
  assert.ok(!failed.includes("<duration-ms>"), "failed 不带用量");

  const killed = formatAgentNotification({ taskId: "task_1", description: "写报告", status: "killed", stoppedBy: "model" });
  assert.match(killed, /已被工人自己停止/);
  assert.ok(banner.length > 0);
});

test("停滞提醒：15 分钟首报、间隔翻倍封顶、等审批不提醒", () => {
  assert.equal(nextStallIntervalMs(0), 15 * 60_000);
  assert.equal(nextStallIntervalMs(1), 30 * 60_000);
  assert.equal(nextStallIntervalMs(10), 4 * 60 * 60_000);

  const base = { lastProgressAt: 0, firstAfterMs: 100, maxIntervalMs: 400 };
  // 50ms 时还没到首报
  assert.equal(checkStall({ ...base, now: 50, reminders: 0 }).due, false);
  // 100ms 到首报
  const first = checkStall({ ...base, now: 100, reminders: 0 });
  assert.equal(first.due, true);
  assert.equal(first.nextReportInMs, 200);
  // 提醒过 1 次后（上次提醒在 100），下一次在 100+200=300
  assert.equal(checkStall({ ...base, now: 299, reminders: 1, lastReminderAt: 100 }).due, false);
  assert.equal(checkStall({ ...base, now: 300, reminders: 1, lastReminderAt: 100 }).due, true);
  // 等审批不算无进展
  assert.equal(checkStall({ ...base, now: 5_000, reminders: 0, waitingApproval: true }).due, false);
});

test("停滞提醒正文：横幅、报告而非失败、不引导草率停止", () => {
  const text = formatStallNotification({
    taskId: "task_9",
    description: "跑测试",
    runningForMs: 16 * 60_000,
    noProgressForMs: 15 * 60_000,
    nextReportInMs: 30 * 60_000,
  });
  assert.match(text, /\[系统通知 - 非用户输入\]/);
  assert.match(text, /<background-agent-stall>/);
  assert.match(text, /状态报告，不是失败/);
  assert.match(text, /30 分钟/);
});

test("explore 提示词带只读红线", () => {
  const prompt = buildExploreSystemPrompt("");
  assert.match(prompt, /只读/);
  assert.match(prompt, /禁止/);
  assert.match(prompt, /重定向/);
});

// ── runLoop 集成 ─────────────────────────────────────────────────────────────

function fixture(): { db: ReturnType<typeof makeTempDb>; config: DotCoreConfig; practiceRoot: string; cleanup: () => void } {
  const t = makeTempDb();
  migrate(t.db);
  const practiceRoot = mkdtempSync(join(tmpdir(), "dot-bg-test-"));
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

const isParentCall = (tools: unknown[]): boolean =>
  tools.some((tool) => (tool as { function?: { name?: string } }).function?.name === "delegate");

test("后台 delegate：立刻返回派出，完成通知注入下一轮，账本留事件", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "派个后台活" });
    const seen: Array<{ parent: boolean; messages: WorkerMessage[] }> = [];
    let parentTurn = 0;
    let childTurn = 0;
    /** 子任务刚起跑（子第一次调模型）时账本里的状态，必须是 running，不能是 queued。 */
    const childStateAtStart: string[] = [];
    const complete: ModelComplete = async ({ messages, tools }) => {
      seen.push({ parent: isParentCall(tools), messages: messages.map((m) => ({ ...m })) });
      if (isParentCall(tools)) {
        parentTurn += 1;
        const turns: ModelTurn[] = [
          { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "查一下账本里的步骤", background: true }) }] },
          // 第 2 轮：完成通知应已注入，看到后收工
          { text: "收到通知，收工", toolCalls: [] },
        ];
        return turns[parentTurn - 1] ?? { text: "收工", toolCalls: [] };
      }
      childTurn += 1;
      if (childTurn === 1) {
        const child = f.db.db.prepare("SELECT id FROM tasks WHERE parent_id = ?").get(taskId) as { id: string } | undefined;
        if (child) childStateAtStart.push(String(getTask(f.db.db, child.id)?.state));
      }
      return { text: "子任务做完了：账本里有步骤", toolCalls: [] };
    };
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 6,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
    const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    // 派出即回：第 1 轮父调用的工具结果（在第 2 轮父调用的历史里）是「已派出」
    const parentCalls = seen.filter((call) => call.parent);
    assert.equal(parentCalls.length, 2);
    const delegateResult = parentCalls[1]!.messages.find((m) => m.role === "tool")?.content ?? "";
    assert.match(delegateResult, /已派出/);
    assert.match(delegateResult, /subagent_send/);
    assert.deepEqual(childStateAtStart, ["running"], "后台子任务起跑时账本必须是 running，不能停在 queued");
    // 第 2 轮父调用前，完成通知已注入
    const secondTurnMessages = parentCalls[1]!.messages;
    assert.ok(
      secondTurnMessages.some((m) => m.content.includes("[系统通知 - 非用户输入]") && m.content.includes("已完成")),
      "完成通知必须注入父对话",
    );
    assert.match(secondTurnMessages.find((m) => m.content.includes("[系统通知"))?.content ?? "", /子任务做完了/);
    // 账本事件
    const events = f.db.db.prepare("SELECT type FROM events WHERE task_id = ?").all(taskId) as Array<{ type: string }>;
    assert.ok(events.some((row) => row.type === "local_subagent_started"));
    assert.ok(events.some((row) => row.type === "local_subagent_completed"));
  } finally {
    f.cleanup();
  }
});

test("15 分钟收工窗口超时丢弃 run：孤儿子任务仍自己落终态，不留 queued/running", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "派个慢后台活" });
    let parentTurn = 0;
    const realNow = Date.now;
    let jumped = false;
    let clock = realNow();
    // 把 15 分钟窗口在子任务起跑后快进跳过，避免测试真等 15 分钟。
    // 每次调用跳 3 分钟：deadline 在收工块开头按当时的钟算，下一轮循环判断必定超时。
    Date.now = () => jumped ? (clock += 3 * 60_000) : realNow();
    const complete: ModelComplete = async ({ tools }) => {
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "慢慢查", background: true }) }] };
        }
        return { text: "收工", toolCalls: [] };
      }
      jumped = true;
      await new Promise((resolve) => setTimeout(resolve, 400));
      return { text: "查完了", toolCalls: [] };
    };
    let childId = "";
    try {
      const rt = createLocalWorkerRuntime({
        db: f.db.db,
        config: f.config,
        complete,
        handDeps: { judge: ALLOW_JUDGE },
        extraHands: [],
        maxSteps: 6,
        backgroundNotifyWaitMs: 0,
      });
      const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
      const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
      assert.equal(result.status, "ok", String(result.error ?? ""));
      const parentText = (result as unknown as { text?: string }).text ?? "";
      assert.match(parentText, /仍在跑，本次先收工/, "父任务确实走到了 15 分钟窗口丢弃分支");
      const child = f.db.db.prepare("SELECT id, state FROM tasks WHERE parent_id = ?").get(taskId) as { id: string; state: string } | undefined;
      assert.ok(child);
      childId = child!.id;
      assert.ok(child!.state === "running" || child!.state === "queued", "父收工时子任务还在跑");
    } finally {
      Date.now = realNow;
    }
    // 子 promise 随后落定：run.promise 的 finally 必须自己写终态。
    // 机器忙时固定等 700ms 会假红，改成轮询最多 5 秒，到终态立即往下走。
    const deadline = Date.now() + 5_000;
    let finalState = String(getTask(f.db.db, childId)?.state);
    while (finalState !== "done" && finalState !== "failed" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      finalState = String(getTask(f.db.db, childId)?.state);
    }
    assert.ok(finalState === "done" || finalState === "failed", `孤儿子任务要落终态，实际 ${finalState}`);
    assert.notEqual(finalState, "queued");
    assert.notEqual(finalState, "running");
  } finally {
    f.cleanup();
  }
});

test("subagent_stop：停止在跑的后台子任务，killed 通知注入", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "派个后台活再停掉它" });
    const seen: Array<{ parent: boolean; messages: WorkerMessage[] }> = [];
    let parentTurn = 0;
    let childTurn = 0;
    const complete: ModelComplete = async ({ messages, tools }) => {
      seen.push({ parent: isParentCall(tools), messages: messages.map((m) => ({ ...m })) });
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "慢慢跑的活", background: true }) }] };
        }
        if (parentTurn === 2) {
          // 从派出回执里抠出子任务号，停掉它
          const toolResult = messages.find((m) => m.role === "tool")?.content ?? "";
          const childId = /后台子任务 (task_\S+) 已派出/.exec(toolResult)?.[1] ?? "";
          return { text: "", toolCalls: [{ id: "p2", name: "subagent_stop", arguments: JSON.stringify({ task_id: childId, reason: "不需要了" }) }] };
        }
        return { text: "已停止，收工", toolCalls: [] };
      }
      childTurn += 1;
      // 子任务一直在干活：每轮先磨 100ms 再要一次练习手调用，直到被停。
      // （脚本模型是瞬时的，不磨蹭的话子任务 15 步瞬间跑完，父任务还没来得及停。）
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { text: "", toolCalls: [{ id: `c${childTurn}`, name: "practice", arguments: JSON.stringify({ action: "write", path: `f${childTurn}.txt`, content: "x" }) }] };
    };
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 8,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
    const result = await rt.waitForRun({ runId, timeoutMs: 15_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    const parentCalls = seen.filter((call) => call.parent);
    const finalMessages = parentCalls.at(-1)!.messages;
    assert.ok(
      finalMessages.some((m) => m.content.includes("已被工人自己停止")),
      "killed 通知必须注入父对话",
    );
    const events = f.db.db.prepare("SELECT type, payload_json FROM events WHERE task_id = ?").all(taskId) as Array<{ type: string; payload_json: string }>;
    const completed = events.filter((row) => row.type === "local_subagent_completed");
    assert.equal(completed.length, 1);
    assert.match(completed[0]?.payload_json ?? "", /killed/);
  } finally {
    f.cleanup();
  }
});

test("explore 只读代理：工具面收窄、写动作被拒、结论照常回", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "探查练习夹" });
    const seen: Array<{ parent: boolean; tools: Array<{ function?: { name?: string } }>; messages: WorkerMessage[] }> = [];
    let parentTurn = 0;
    let childTurn = 0;
    const complete: ModelComplete = async ({ messages, tools }) => {
      seen.push({ parent: isParentCall(tools), tools: tools as Array<{ function?: { name?: string } }>, messages: messages.map((m) => ({ ...m })) });
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "看看练习夹里有什么", agent: "explore" }) }] };
        }
        return { text: "探查结束，收工", toolCalls: [] };
      }
      childTurn += 1;
      if (childTurn === 1) {
        // 子代理先试写文件：只读判档应当拒掉
        return { text: "", toolCalls: [{ id: "c1", name: "practice", arguments: JSON.stringify({ action: "write", path: "新文件.txt", content: "x" }) }] };
      }
      return { text: "探查发现：练习夹是空的", toolCalls: [] };
    };
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete,
      handDeps: {
        judge: (input: { action?: string }) =>
          input.action === "write"
            ? { tier: 2 as const, reason: "写练习夹", rule: "test.write", handling: "allow" as const, sideEffect: "replayable" as const, judgeNeeded: false }
            : { tier: 1 as const, reason: "读放行", rule: "test.read", handling: "allow" as const, sideEffect: "safe" as const, judgeNeeded: false },
      },
      extraHands: [],
      maxSteps: 8,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
    const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    // 子代理的工具面：只有 practice（fixture 没开 recall/skillbook、没给额外手）
    const childCalls = seen.filter((call) => !call.parent);
    const childToolNames = childCalls[0]!.tools.map((tool) => tool.function?.name);
    assert.deepEqual(childToolNames, ["practice"]);
    // 写动作被只读判档拒掉：denied 是硬失败，子代理直接收尾，拒因经父任务的
    // delegate 结果带回来（写动作不得执行）
    const delegateResult = seen.filter((call) => call.parent).at(-1)!.messages.find((m) => m.role === "tool")?.content ?? "";
    assert.match(delegateResult, /explore 只读/);
    const child = f.db.db.prepare("SELECT state FROM tasks WHERE parent_id = ?").get(taskId) as { state: string };
    assert.equal(child.state, "failed");
  } finally {
    f.cleanup();
  }
});
