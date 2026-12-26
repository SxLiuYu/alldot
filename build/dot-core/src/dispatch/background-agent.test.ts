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

import { migrate, setTaskState } from "../ledger/index.ts";
import { getTask } from "../ledger/records.ts";
import { createApproval, createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import {
  buildExploreSystemPrompt,
  checkStall,
  formatAgentNotification,
  formatStallNotification,
  nextStallIntervalMs,
} from "./background-agent.ts";
import { createLocalWorkerRuntime, type ModelComplete, type ModelTurn, type WorkerMessage } from "./local-worker.ts";
import { formatFailedChildSummary, SUBTASK_APPROVAL_REVOKE_REASON } from "./local-worker-loop.ts";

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

// 记忆库指到临时文件（2026-12-10）：getMemoryStore() 默认落在真实 ~/.allbot/dot/memory.jsonl，
// runLoop 收工时 autoExtract 会把「成功完成：派个后台活…」写进真实记忆，下一轮测试的系统
// 提示词又把它们读回来——test 121 曾因记忆文本带 [系统通知] 误命中系统提示词（隔离跑假红）。
const memoryDir = mkdtempSync(join(tmpdir(), "dot-bg-mem-"));
process.env.DOT_MEMORY_PATH = join(memoryDir, "memory.jsonl");
test.after(() => {
  rmSync(memoryDir, { recursive: true, force: true });
});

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
    // 第 2 轮父调用前，完成通知已注入。只在对话消息里找：系统提示词可能带记忆文本，
    // 记忆里恰好有「[系统通知…]」时 find 会误命中系统提示词（2026-12-10 隔离跑实测假红）。
    const secondTurnMessages = parentCalls[1]!.messages;
    const inDialog = (m: WorkerMessage) => m.role !== "system";
    assert.ok(
      secondTurnMessages.some((m) => inDialog(m) && m.content.includes("[系统通知 - 非用户输入]") && m.content.includes("已完成")),
      "完成通知必须注入父对话",
    );
    assert.match(secondTurnMessages.find((m) => inDialog(m) && m.content.includes("[系统通知"))?.content ?? "", /子任务做完了/);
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
    // 子任务的模型回合卡在闸上，父 run 落定后才放行：父收工窗口结束时子任务必定还在跑，
    // 丢弃分支必进。以前靠 400ms 睡眠赌子任务比窗口慢——2026-12-09 收工守门给零动手打回
    // 加了 intentExpectsDeliverable 门槛后，「慢慢查」这类回复型子任务一次就完（约 0.5s），
    // 总能赶上并入收尾，全量 3 轮 + 隔离 5 轮连挂。现在不赌真实耗时，用闸门钉死顺序。
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
    const realNow = Date.now;
    let jumped = false;
    let clock = realNow();
    // 把 15 分钟窗口快进跳过，避免测试真等 15 分钟：每次取钟跳 3 分钟，
    // 五六次取钟后必超时（约 1-1.5 秒真实时间），到点子任务还卡在闸上，走丢弃分支。
    Date.now = () => jumped ? (clock += 3 * 60_000) : realNow();
    const complete: ModelComplete = async ({ tools }) => {
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "慢慢查", background: true }) }] };
        }
        jumped = true;
        return { text: "收工", toolCalls: [] };
      }
      jumped = true;
      await childGate;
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
      // D5d（正确性 §6-2）：收工 tail 放弃子任务时要落 local_subagent_abandoned 标记，
      // 推送侧拿它当 cutoff，「tail 放弃后、父终态前」完成的子任务才不会被漏推。
      const abandoned = f.db.db
        .prepare("SELECT payload_json FROM events WHERE task_id = ? AND type = 'local_subagent_abandoned'")
        .all(taskId) as Array<{ payload_json: string }>;
      assert.equal(abandoned.length, 1, "放弃子任务要落一条 local_subagent_abandoned");
      assert.equal(
        (JSON.parse(abandoned[0]!.payload_json) as { child_task_id?: string }).child_task_id,
        child!.id,
        "标记要指到被放弃的子任务",
      );
    } finally {
      Date.now = realNow;
    }
    // 放行子任务：孤儿子任务随后自己落终态。run.promise 的 finally 必须自己写终态。
    releaseChild();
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

test("15 分钟收工窗口内子任务完成：结论并入收尾文本，不留孤儿", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "派个快后台活" });
    let parentTurn = 0;
    // 子任务同样卡在闸上，但父第 2 轮（宣布收工）那一刻放行：任务落定只可能被收工块
    // 看到并并入收尾文本（通知注入只发生在模型回合之间的治理段，收工后没有下一回合）。
    let releaseChild!: () => void;
    const childGate = new Promise<void>((resolve) => { releaseChild = resolve; });
    const realNow = Date.now;
    let jumped = false;
    let clock = realNow();
    // 假钟每次取钟只跳 1 分钟：窗口要十几次取钟才到期（≥4 秒真实时间），
    // 子任务放行后毫秒级落定，必在窗口内并入；万一没落定也是到期假红，不会真等 15 分钟。
    Date.now = () => jumped ? (clock += 60_000) : realNow();
    const complete: ModelComplete = async ({ tools }) => {
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "马上查", background: true }) }] };
        }
        jumped = true;
        releaseChild();
        return { text: "收工", toolCalls: [] };
      }
      await childGate;
      return { text: "查完了", toolCalls: [] };
    };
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
      assert.match(parentText, /已完成/, "子任务在窗口内落定要并入收尾文本");
      assert.match(parentText, /查完了/);
      assert.doesNotMatch(parentText, /仍在跑，本次先收工/);
      const child = f.db.db.prepare("SELECT id, state FROM tasks WHERE parent_id = ?").get(taskId) as { id: string; state: string } | undefined;
      assert.ok(child);
      assert.equal(child!.state, "done", "并入收尾时子任务已收口为终态");
    } finally {
      Date.now = realNow;
    }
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

test("失败子任务清单纯逻辑：空列表返回空串，最多 3 条、去重、标出剩余数量", () => {
  assert.equal(formatFailedChildSummary([]), "");
  const many = Array.from({ length: 5 }, (_, i) => ({ id: `task_c${i}`, brief: `简报${i}`, reason: "炸了" }));
  const text = formatFailedChildSummary([...many, many[0]!]);
  assert.match(text, /本次有 5 个子任务失败/);
  assert.match(text, /另有 2 个/);
  assert.equal((text.match(/task_c\d（简报\d）/g) ?? []).length, 3);
});

test("失败子任务清单：父收口时同步+后台失败都单列，无失败不加", async () => {
  const judge = (input: { action?: string }) =>
    input.action === "write"
      ? { tier: 2 as const, reason: "写练习夹", rule: "test.write", handling: "allow" as const, sideEffect: "replayable" as const, judgeNeeded: false }
      : { tier: 1 as const, reason: "读放行", rule: "test.read", handling: "allow" as const, sideEffect: "safe" as const, judgeNeeded: false };

  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "派两个会失败的子任务" });
    let parentTurn = 0;
    const complete: ModelComplete = async ({ tools }) => {
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "后台调研一段", background: true, agent: "explore" }) }] };
        }
        if (parentTurn === 2) {
          return { text: "", toolCalls: [{ id: "p2", name: "delegate", arguments: JSON.stringify({ brief: "同步调研一段", background: false, agent: "explore" }) }] };
        }
        return { text: "都处理完了，收工", toolCalls: [] };
      }
      return { text: "", toolCalls: [{ id: "c1", name: "practice", arguments: JSON.stringify({ action: "write", path: "x.txt", content: "x" }) }] };
    };
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete,
      handDeps: { judge },
      extraHands: [],
      maxSteps: 10,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
    const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));
    const text = (result as unknown as { text?: string }).text ?? "";
    assert.match(text, /都处理完了，收工/);
    assert.match(text, /本次有 2 个子任务失败/);
    assert.match(text, /后台调研一段/);
    assert.match(text, /同步调研一段/);
  } finally {
    f.cleanup();
  }

  const f2 = fixture();
  try {
    const taskId = createTask(f2.db.db, { intent: "派个成功的" });
    let parentTurn = 0;
    const complete: ModelComplete = async ({ tools }) => {
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return { text: "", toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "查一下", background: true }) }] };
        }
        return { text: "收工", toolCalls: [] };
      }
      return { text: "查完了", toolCalls: [] };
    };
    const rt = createLocalWorkerRuntime({
      db: f2.db.db,
      config: f2.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [],
      maxSteps: 6,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
    const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));
    const text = (result as unknown as { text?: string }).text ?? "";
    assert.doesNotMatch(text, /本次有 \d+ 个子任务失败/);
  } finally {
    f2.cleanup();
  }
});

test("后台子任务出现 open approval → 撤回卡并按 failed 收口，不落成功结论", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "派一个后台要审批的活" });
    let approvalId = "";
    let childTaskId = "";
    const approvalHand = {
      name: "desktop",
      description: "要审批的手",
      parameters: { type: "object", properties: { action: { type: "string" } } },
      async run(req: { taskId?: string }) {
        const target = req.taskId ?? "";
        childTaskId = target;
        approvalId = createApproval(f.db.db, { taskId: target, title: "危险动作", subjectKey: `bg-${target}` });
        setTaskState(f.db.db, target, "awaiting_approval", {
          reason: `等审批 #${approvalId}`,
          blocked_on: { type: "human", reason: `等审批 #${approvalId}`, approval_ids: [approvalId] },
        });
        return {
          ok: false,
          code: "awaiting_approval" as const,
          errorCode: "awaiting_approval",
          text: `已出请示卡 #${approvalId}（pending），批准后重新调用即可执行，任务还在等你批准。`,
          taskId: target,
          stepId: null,
          approvalId,
          tier: 4,
          rule: "test.write",
          sideEffect: "safe",
          resultRef: null,
          snapshotRef: null,
        } as never;
      },
    };
    let parentTurn = 0;
    let parentSecondTurnMessages: WorkerMessage[] = [];
    const complete: ModelComplete = async ({ messages, tools }) => {
      if (isParentCall(tools)) {
        parentTurn += 1;
        if (parentTurn === 1) {
          return {
            text: "",
            toolCalls: [{ id: "p1", name: "delegate", arguments: JSON.stringify({ brief: "后台要审批的活", background: true, agent: "general" }) }],
          };
        }
        parentSecondTurnMessages = messages;
        return { text: "收工", toolCalls: [] };
      }
      return { text: "", toolCalls: [{ id: "c1", name: "desktop", arguments: "{}" }] };
    };
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [approvalHand as never],
      maxSteps: 6,
      backgroundNotifyWaitMs: 2000,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "派后台" });
    const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && getTask(f.db.db, childTaskId)?.state !== "failed") {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const child = getTask(f.db.db, childTaskId);
    assert.equal(child?.state, "failed", "后台子任务按 failed 收口，不能 done");
    assert.match(String(child?.state_reason), /不能等审批/);
    const approval = f.db.db.prepare("SELECT status, decision_note FROM approvals WHERE id = ?").get(approvalId) as {
      status: string; decision_note: string | null;
    };
    assert.equal(approval.status, "revoked", "请示卡要撤回");
    assert.equal(approval.decision_note, SUBTASK_APPROVAL_REVOKE_REASON);
    const conclusions = f.db.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND type = 'worker_conclusion'")
      .get(childTaskId) as { n: number };
    assert.equal(conclusions.n, 0, "等审批的后台子任务不能落成功结论");
    const notices = parentSecondTurnMessages.filter((m) => m.role === "user" && m.content.includes("background-agent"));
    assert.ok(notices.some((m) => m.content.includes('status="failed"') && /不能等审批/.test(m.content)), "父对话收到的通知要标失败并写清原因");
  } finally {
    f.cleanup();
  }
});

