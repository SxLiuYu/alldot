/**
 * src/dispatch/task-tools.test.ts —— 任务声明 allowed_tools / aux_calls 在工人循环里的验收（2026-12-16 优化）。
 *
 * 钉住三件事：
 * 1. declared_json.allowed_tools 写了就只把这几只工具交给模型（工具表裁剪）；
 * 2. 模型硬调名单外的工具：就地拒掉、回给模型换做法、账本补一条 skipped 步骤，任务不失败；
 * 3. wecom/email/wechat/feishu 的同一个只读动作跨轮复用上次结果（不再重复执行手）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beginStep, endStep, listSteps, migrate, putArtifact, type LedgerDb } from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig } from "../config.ts";
import { getSentinel } from "../sentinel/index.ts";
import { createLocalWorkerRuntime, type ModelComplete, type ModelTurn, type WorkerMessage } from "./local-worker.ts";

/** 隔离 HOME：记忆注入/提炼绝不碰真实 ~/.allbot。 */
const MEMORY_HOME = mkdtempSync(join(tmpdir(), "dot-task-tools-"));
const ORIGINAL_USERPROFILE = process.env.USERPROFILE;
process.env.USERPROFILE = MEMORY_HOME;
test.after(() => {
  if (ORIGINAL_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = ORIGINAL_USERPROFILE;
  try {
    rmSync(MEMORY_HOME, { recursive: true, force: true });
  } catch {
    /* 清理失败不影响 */
  }
});

function fixture(): { db: LedgerDb; config: ReturnType<typeof defaultConfig>; cleanup: () => void } {
  const t = makeTempDb();
  migrate(t.db);
  const practiceRoot = mkdtempSync(join(tmpdir(), "dot-tt-"));
  const config = defaultConfig();
  config.practice.root = practiceRoot;
  return {
    db: t.db,
    config,
    cleanup: () => {
      try {
        rmSync(practiceRoot, { recursive: true, force: true });
      } catch {
        /* 清理失败不影响 */
      }
      t.cleanup();
    },
  };
}

const ALLOW_JUDGE = () => ({
  tier: 1 as const,
  reason: "测试放行",
  rule: "test.allow",
  handling: "allow" as const,
  sideEffect: "safe" as const,
  judgeNeeded: false,
});

function fakeHand(name: string, calls: Array<Record<string, unknown>>): never {
  return {
    name,
    description: `假 ${name} 手`,
    parameters: { type: "object", required: ["action"], properties: { action: { type: "string" } } },
    async run(req: { action?: string; taskId?: string; params?: Record<string, unknown> }) {
      calls.push({ action: req.action, params: req.params ?? {} });
      return {
        ok: true,
        code: "ok",
        text: `${name} 结果：真跑了`,
        taskId: req.taskId ?? "",
        stepId: null,
        approvalId: null,
        tier: 1,
        rule: `test.${name}`,
        sideEffect: "safe",
        resultRef: null,
        snapshotRef: null,
      };
    },
  } as never;
}

function scripted(turns: ModelTurn[]): {
  complete: ModelComplete;
  seenTools: string[][];
  seenMessages: WorkerMessage[][];
} {
  const seenTools: string[][] = [];
  const seenMessages: WorkerMessage[][] = [];
  let i = 0;
  return {
    seenTools,
    seenMessages,
    complete: async ({ messages, tools }) => {
      seenMessages.push([...messages]);
      seenTools.push((tools as Array<{ function?: { name?: string } }>).map((t) => t.function?.name ?? ""));
      const turn = turns[i];
      i += 1;
      return turn ?? { text: "做完了", toolCalls: [] };
    },
  };
}

function setDeclared(db: LedgerDb, taskId: string, decl: Record<string, unknown>): void {
  db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(JSON.stringify(decl), taskId);
}

test("allowed_tools：工具表只留声明的工具（wecom/bash 不交给模型）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "只读巡检", state: "running" });
    setDeclared(f.db, taskId, { allowed_tools: ["practice"] });
    const calls: Array<Record<string, unknown>> = [];
    const { complete, seenTools } = scripted([{ text: "收工", toolCalls: [] }]);
    const rt = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [fakeHand("wecom", calls), fakeHand("bash", calls)],
      maxSteps: 3,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "巡检" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", result.error ?? "");
    assert.deepEqual(seenTools[0], ["practice"], "工具表只剩声明里允许的那只");
  } finally {
    f.cleanup();
  }
});

test("手机定向任务：没写 allowed_tools 也只给 phone/phone_task，系统提示词跟着收窄；跨服务任务不收窄（2026-12-17）", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "帮我把手机上的设置打开", state: "running" });
    const calls: Array<Record<string, unknown>> = [];
    const { complete, seenTools, seenMessages } = scripted([{ text: "已打开设置", toolCalls: [] }]);
    const rt = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [
        fakeHand("phone", calls),
        fakeHand("phone_task", calls),
        fakeHand("files", calls),
        fakeHand("wecom", calls),
      ],
      maxSteps: 3,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "打开手机设置" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", result.error ?? "");
    assert.deepEqual(seenTools[0], ["phone", "phone_task"], "手机定向任务只把两只手机手交给模型");
    const sys = seenMessages[0]?.find((m) => m.role === "system")?.content ?? "";
    assert.match(sys, /让手机去做事/);
    assert.doesNotMatch(sys, /在真实位置（桌面/);

    const crossId = createTask(f.db, { intent: "把手机截图发飞书", state: "running" });
    const second = scripted([{ text: "好", toolCalls: [] }]);
    const rt2 = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete: second.complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [fakeHand("phone_task", calls), fakeHand("feishu", calls), fakeHand("files", calls)],
      maxSteps: 3,
    });
    const { runId: runId2 } = await rt2.run({ sessionKey: `task:${crossId}`, message: "发飞书" });
    const result2 = await rt2.waitForRun({ runId: runId2, timeoutMs: 5000 });
    assert.equal(result2.status, "ok", result2.error ?? "");
    assert.ok(second.seenTools[0]?.includes("phone_task"), "点名飞书时仍保留 phone_task");
    assert.ok(second.seenTools[0]?.includes("feishu"), "点名飞书时保留飞书手");
    assert.ok(second.seenTools[0]?.includes("files"), "点名飞书时保留文件手");
  } finally {
    f.cleanup();
  }
});

test("allowed_tools：模型硬调名单外的工具 → 拒掉并回给模型、记 skipped 步骤、不执行手", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "只读巡检", state: "running" });
    setDeclared(f.db, taskId, { allowed_tools: ["practice"] });
    const calls: Array<Record<string, unknown>> = [];
    const { complete, seenMessages } = scripted([
      { text: "查企微", toolCalls: [{ id: "c1", name: "wecom", arguments: JSON.stringify({ action: "status" }) }] },
      { text: "改不了，收工", toolCalls: [] },
    ]);
    const rt = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [fakeHand("wecom", calls)],
      maxSteps: 5,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "巡检" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", result.error ?? "");
    assert.equal(calls.length, 0, "名单外的工具一次都不许执行");
    const steps = listSteps(f.db, taskId);
    assert.equal(steps.length, 1, "越权调用要补一条步骤，账本里看得见");
    assert.equal(steps[0]?.status, "skipped");
    assert.equal(steps[0]?.tool, "wecom");
    const secondRound = seenMessages[1] ?? [];
    assert.ok(
      secondRound.some((m) => m.content.includes("本任务不允许使用 wecom") && m.content.includes("practice")),
      "要把拒绝原因和允许的工具回给模型",
    );
  } finally {
    f.cleanup();
  }
});

test("渠道只读动作跨轮短路：同一 wecom history 复用上次结果，不重复执行手", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db, { intent: "企微巡检", state: "running" });
    setDeclared(f.db, taskId, { allowed_tools: ["wecom"] });
    const argsArt = putArtifact(
      f.db,
      JSON.stringify({
        worker: "local",
        tool: "wecom",
        tool_call_id: "c0",
        step_no: 1,
        args: { action: "history", chat: "客服群", limit: 20 },
      }),
    );
    const resArt = putArtifact(f.db, "上次读到的企微历史正文：你好");
    const st = beginStep(f.db, {
      task_id: taskId,
      milestone_id: null,
      run_epoch: 0,
      kind: "tool",
      tool: "wecom",
      subject_key: "prior-wecom-1",
      side_effect: "safe",
      tier: 1,
      args_ref: argsArt.hash,
      session_key: `task:${taskId}`,
    });
    endStep(f.db, st.id, { status: "succeeded", result_ref: resArt.hash });

    const calls: Array<Record<string, unknown>> = [];
    const { complete, seenMessages } = scripted([
      {
        text: "再看一遍历史",
        toolCalls: [{ id: "c1", name: "wecom", arguments: JSON.stringify({ action: "history", chat: "客服群", limit: 50 }) }],
      },
      { text: "读过了，收工", toolCalls: [] },
    ]);
    const rt = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [fakeHand("wecom", calls)],
      maxSteps: 5,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "巡检" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", result.error ?? "");
    assert.equal(calls.length, 0, "跨轮已读的这个 wecom 读不该再执行一次手");
    const secondRound = seenMessages[1] ?? [];
    const hit = secondRound.find((m) => m.content.includes("这次不再重复执行") && m.content.includes("wecom history"));
    assert.ok(
      hit !== undefined,
      "要告诉模型这次没重复执行、用的是上次结果；第二轮消息：" +
        JSON.stringify(secondRound.map((m) => ({ role: m.role, content: m.content.slice(0, 160) }))),
    );
    assert.ok(hit?.content.includes("上次读到的企微历史正文：你好"), "短路要把上次的结果正文带回去");
  } finally {
    f.cleanup();
  }
});

test("Sentinel 拒绝：落 skipped 步骤、回给模型、手不执行；同一错误连击 5 次停下问人（2026-12-16 评估补测试）", async () => {
  const f = fixture();
  const sentinel = getSentinel();
  try {
    sentinel.reset();
    sentinel.setPermission("wecom", { read: false, write: false, exec: false });

    const taskId = createTask(f.db, { intent: "企微巡检", state: "running" });
    const calls: Array<Record<string, unknown>> = [];
    const { complete, seenMessages } = scripted([
      { text: "查一下", toolCalls: [{ id: "c1", name: "wecom", arguments: JSON.stringify({ action: "status" }) }] },
      { text: "换不了，先这样", toolCalls: [] },
    ]);
    const rt = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [fakeHand("wecom", calls)],
      maxSteps: 5,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "巡检" });
    const result = await rt.waitForRun({ runId, timeoutMs: 5000 });
    assert.equal(result.status, "ok", result.error ?? "");
    assert.equal(calls.length, 0, "被 Sentinel 拒的手不该执行");
    const steps = listSteps(f.db, taskId);
    assert.equal(steps.length, 1, "Sentinel 拒绝要补一条 skipped 步骤");
    assert.equal(steps[0]?.status, "skipped");
    assert.match(steps[0]?.error ?? "", /Sentinel 权限拒绝/);
    const second = seenMessages[1] ?? [];
    assert.ok(
      second.some((m) => m.content.includes("Sentinel 权限拒绝")),
      "拒绝原因要回给模型让它换做法",
    );

    // 换参数避免打转短路；同一错误码连续 5 次 → 停下问人（[needs-input]）
    const task2 = createTask(f.db, { intent: "企微巡检2", state: "running" });
    const turns: ModelTurn[] = [];
    for (let i = 0; i < 5; i += 1) {
      turns.push({
        text: "",
        toolCalls: [{ id: `d${i}`, name: "wecom", arguments: JSON.stringify({ action: "status", note: `n${i}` }) }],
      });
    }
    turns.push({ text: "收尾", toolCalls: [] });
    const { complete: complete2 } = scripted(turns);
    const rt2 = createLocalWorkerRuntime({
      db: f.db,
      config: f.config,
      complete: complete2,
      handDeps: { judge: ALLOW_JUDGE },
      extraHands: [fakeHand("wecom", calls)],
      maxSteps: 10,
    });
    const { runId: runId2 } = await rt2.run({ sessionKey: `task:${task2}`, message: "巡检" });
    const result2 = await rt2.waitForRun({ runId: runId2, timeoutMs: 5000 });
    assert.equal(result2.status, "error");
    assert.match(result2.error ?? "", /同一个错误连续 5 次/);
    assert.match(result2.error ?? "", /sentinel_denied/);
    assert.equal(calls.length, 0);
  } finally {
    sentinel.reset();
    f.cleanup();
  }
});
