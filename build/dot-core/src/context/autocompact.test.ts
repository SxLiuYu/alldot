/**
 * src/context/autocompact.test.ts —— 上下文预算治理（移植自 ZCode compact）的验收。
 *
 * 钉住这些事：
 * 1. 估算器：CJK 按 1 token、其余按 chars/3——直接套 chars/3 会把中文低估 4 倍；
 * 2. 触发策略：阈值、熔断、历史不够不压、开关关了不压；
 * 3. 摘要抽取：<analysis> 剥掉、<summary> 换成 Summary 前缀、无摘要不通过；
 * 4. microcompact：清旧留新（保 5 组）、省不够 256 token 不动、清过的不再清；
 * 5. runLoop 集成：超阈值真的压缩、system/锚点保留、账本留 context_compacted、
 *    任务照常收尾。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import {
  buildCompactPrompt,
  buildCompactSummaryMessage,
  buildDefaultMicrocompactThreshold,
  estimateMessageTokens,
  formatCompactSummary,
  getAutoCompactThreshold,
  getEffectiveContextWindowSize,
  hasCompactSummaryBlock,
  hasEnoughMessagesToCompact,
  maybeMicrocompactMessages,
  shouldAutoCompact,
  MICROCOMPACT_CLEARED_TOOL_RESULT,
} from "./autocompact.ts";
import { createTask } from "../ledger/test-helpers.ts";
import { createLocalWorkerRuntime, type ModelComplete, type ModelTurn, type WorkerMessage } from "../dispatch/local-worker.ts";

// ── 估算器 ───────────────────────────────────────────────────────────────────

test("估算：CJK 字符按 1 token，其余按 chars/3 向上取整", () => {
  assert.equal(estimateMessageTokens([{ role: "user", content: "你好" }]), 2);
  assert.equal(estimateMessageTokens([{ role: "user", content: "abcd" }]), 2);
  assert.equal(estimateMessageTokens([{ role: "user", content: "你好abcd" }]), 4);
  // 工具入参独立计入：assistant 的 tool_calls 会原样发给 provider
  const withCalls = estimateMessageTokens([
    { role: "assistant", content: "", tool_calls: [{ id: "1", type: "function", function: { name: "files", arguments: "{\"path\":\"abcdefgh\"}" } }] },
  ]);
  assert.equal(withCalls, Math.ceil("files{\"path\":\"abcdefgh\"}".length / 3));
});

// ── 触发策略 ─────────────────────────────────────────────────────────────────

const ROUND_HISTORY: WorkerMessage[] = [
  { role: "system", content: "系统提示" },
  { role: "user", content: "任务" },
  { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "files", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c1", content: "x".repeat(3000) },
  { role: "assistant", content: "", tool_calls: [{ id: "c2", type: "function", function: { name: "files", arguments: "{}" } }] },
  { role: "tool", tool_call_id: "c2", content: "y".repeat(3000) },
];

test("策略：历史不够两轮不压；超阈值压；开关关了不压；连续失败熔断", () => {
  // 3000 字符 ×2 = 2000 tokens；窗口 60000 → reserve 21000 → 有效 39000 → 阈值 26000
  const config = { contextWindow: 60_000 };
  assert.equal(getEffectiveContextWindowSize(config), 39_000);
  assert.equal(getAutoCompactThreshold(config), 26_000);

  const below = shouldAutoCompact({ messages: ROUND_HISTORY, config });
  assert.equal(below.reason, "below_threshold");
  assert.equal(below.shouldCompact, false);

  const above = shouldAutoCompact({ messages: ROUND_HISTORY, config: { contextWindow: 21_500 } });
  assert.equal(above.reason, "above_threshold");
  assert.equal(above.shouldCompact, true);

  const disabled = shouldAutoCompact({ messages: ROUND_HISTORY, config: { contextWindow: 21_500, enabled: false } });
  assert.equal(disabled.reason, "disabled");

  const breaker = shouldAutoCompact({
    messages: ROUND_HISTORY,
    config: { contextWindow: 21_500 },
    consecutiveFailures: 3,
  });
  assert.equal(breaker.reason, "circuit_breaker");

  const notEnough = shouldAutoCompact({
    messages: [{ role: "system", content: "s" }, { role: "user", content: "u" }],
    config: { contextWindow: 21_500 },
  });
  assert.equal(notEnough.reason, "not_enough_messages");
});

test("历史判定：与 ZCode 同口径——分组数 ≥ 2 且历史里有 assistant", () => {
  assert.equal(hasEnoughMessagesToCompact(ROUND_HISTORY), true);
  // upstream 口径：[user, assistant] 就算两个分组（一问一答即可压缩），
  // 这里钉住的是「没有 assistant 就绝不压」这条底线。
  assert.equal(
    hasEnoughMessagesToCompact([
      { role: "system", content: "s" },
      { role: "user", content: "任务" },
      { role: "assistant", content: "" },
    ]),
    true,
  );
  assert.equal(
    hasEnoughMessagesToCompact([
      { role: "system", content: "s" },
      { role: "user", content: "任务" },
    ]),
    false,
  );
});

// ── 摘要抽取 ─────────────────────────────────────────────────────────────────

test("摘要抽取：剥 analysis、换 Summary 前缀；没有 <summary> 块不通过", () => {
  const raw = "<analysis>思考过程，应该被剥掉</analysis>\n<summary>\n1. 主要请求与意图：写文件\n2. 待办：无\n</summary>";
  assert.equal(hasCompactSummaryBlock(raw), true);
  const formatted = formatCompactSummary(raw);
  assert.ok(formatted.startsWith("Summary:\n1. 主要请求与意图"), formatted.slice(0, 40));
  assert.ok(!formatted.includes("<analysis>"));

  assert.equal(hasCompactSummaryBlock("我先读一下文件。"), false);
  assert.equal(formatCompactSummary("   "), "");
});

test("压缩提示词带无工具前置与收尾；开场白默认带接续语义", () => {
  const prompt = buildCompactPrompt();
  assert.ok(prompt.includes("不要调用任何工具"));
  assert.ok(prompt.includes("全部用户消息"));
  const message = buildCompactSummaryMessage("Summary:\n内容", { suppressFollowup: true });
  assert.ok(message.includes("从上一段耗尽上下文的对话继续"));
  assert.ok(message.includes("不要复述摘要"));
});

// ── microcompact ─────────────────────────────────────────────────────────────

function toolGroup(id: string, size: number): WorkerMessage[] {
  return [
    { role: "assistant", content: "", tool_calls: [{ id, type: "function", function: { name: "files", arguments: "{}" } }] },
    { role: "tool", tool_call_id: id, content: "z".repeat(size) },
  ];
}

test("microcompact：清旧留新（保 5 组）、清过的不再清、省不够不动", () => {
  // 阈值口径：auto compact 阈值 20000 → 90%（18000）与 20000−2000（18000）取小 = 18000
  assert.equal(buildDefaultMicrocompactThreshold(20_000), 18_000);
  let messages: WorkerMessage[] = [{ role: "system", content: "s" }];
  for (let i = 1; i <= 10; i += 1) messages.push(...toolGroup(`c${i}`, 6000));
  // 6000 字符 ≈ 2000 token；10 组 ≈ 20000 token ≥ 18000 触发，保 5 组清 5 组，省 10000
  const threshold = 18_000;

  const result = maybeMicrocompactMessages({
    messages,
    config: { thresholdTokens: threshold },
    resolveToolResultName: (m) => {
      const id = m.tool_call_id ?? "";
      return id === "" ? undefined : "files";
    },
  });
  assert.equal(result.decision.reason, "applied");
  assert.equal(result.decision.clearedMessageCount, 5);
  // 省 ≈ 10000 token（占位符本身也有几个 token，不逐字扣）
  const saved = result.decision.tokensSaved ?? 0;
  assert.ok(saved >= 9_000 && saved <= 10_000, `saved=${saved}`);
  // 最早 5 组被换成占位符，最近 5 组原样
  const cleared = result.messages.filter((m) => m.role === "tool" && m.content === MICROCOMPACT_CLEARED_TOOL_RESULT);
  assert.equal(cleared.length, 5);
  assert.equal(result.messages.find((m) => m.tool_call_id === "c10")?.content.length, 6000);

  // 再跑一遍：清完已低于阈值 → not_triggered；即便到阈值，可清的组也没有了
  const again = maybeMicrocompactMessages({
    messages: result.messages,
    config: { thresholdTokens: threshold },
    resolveToolResultName: () => "files",
  });
  assert.equal(again.decision.reason, "not_triggered");
  const atThreshold = maybeMicrocompactMessages({
    messages: result.messages.map((m) => (m.role === "tool" && m.content === MICROCOMPACT_CLEARED_TOOL_RESULT ? m : m)),
    config: { thresholdTokens: 1 },
    resolveToolResultName: () => "files",
  });
  assert.equal(atThreshold.decision.reason, "nothing_to_clear");

  // 省不够 256 token 不动（每组 10 字符 ≈ 4 token，清 1 组只省 4）
  const tiny = maybeMicrocompactMessages({
    messages: [{ role: "system", content: "s" }, ...toolGroup("c1", 10), ...toolGroup("c2", 10), ...toolGroup("c3", 10), ...toolGroup("c4", 10), ...toolGroup("c5", 10), ...toolGroup("c6", 10)],
    config: { thresholdTokens: 1 },
    resolveToolResultName: () => "files",
  });
  assert.equal(tiny.decision.reason, "below_min_savings");
});

test("microcompact：feishu/wecom/wechat 的旧结果也会清（2026-12-15 真机 29 步 66 万 token 的根因）", () => {
  const names = ["feishu", "wecom", "wechat"];
  const messages: WorkerMessage[] = [{ role: "system", content: "s" }];
  for (let i = 1; i <= 10; i += 1) {
    const name = names[i % names.length]!;
    messages.push(
      { role: "assistant", content: "", tool_calls: [{ id: `c${i}`, type: "function", function: { name, arguments: "{}" } }] },
      { role: "tool", tool_call_id: `c${i}`, content: "z".repeat(6000) },
    );
  }
  const result = maybeMicrocompactMessages({
    messages,
    config: { thresholdTokens: 1 },
    resolveToolResultName: (m) => {
      const n = Number((m.tool_call_id ?? "").replace("c", ""));
      return n > 0 ? names[n % names.length] : undefined;
    },
  });
  assert.equal(result.decision.reason, "applied");
  assert.equal(result.decision.clearedMessageCount, 5, "最早的 5 组旧结果要清掉");
  for (const id of ["c1", "c2", "c3", "c4", "c5"]) {
    const msg = result.messages.find((m) => m.tool_call_id === id);
    assert.equal(msg?.content, MICROCOMPACT_CLEARED_TOOL_RESULT, `${id} 应被清理`);
  }
  for (const id of ["c6", "c7", "c8", "c9", "c10"]) {
    const msg = result.messages.find((m) => m.tool_call_id === id);
    assert.equal(msg?.content.length, 6000, `${id} 最近 5 组要保留`);
  }
});

// ── runLoop 集成 ─────────────────────────────────────────────────────────────

function fixture(): { db: ReturnType<typeof makeTempDb>; config: DotCoreConfig; practiceRoot: string; cleanup: () => void } {
  const t = makeTempDb();
  migrate(t.db);
  const practiceRoot = mkdtempSync(join(tmpdir(), "dot-compact-test-"));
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

test("runLoop 集成：超阈值自动压缩，system 保留、账本留事件、任务照常收尾", async () => {
  const f = fixture();
  try {
    const taskId = createTask(f.db.db, { intent: "写两个大文件再收工" });
    const BIG = "x".repeat(40_000);
    const fakeFiles = {
      name: "files",
      description: "工作区文件",
      parameters: { type: "object", required: ["action"], properties: { action: { type: "string" } } },
      async run() {
        return {
          ok: true, code: "ok" as const, text: BIG, taskId,
          stepId: null, approvalId: null, tier: 2, rule: "test.allow", sideEffect: "replayable" as const,
          resultRef: null, snapshotRef: null,
        } as never;
      },
    };
    // 模型脚本：无工具调用（tools=[]）= 压缩请求 → 回结构化摘要；
    // 有工具调用按序回两次 files，然后收工。
    const seen: Array<{ tools: unknown[]; messages: WorkerMessage[] }> = [];
    let workerCalls = 0;
    const complete: ModelComplete = async ({ messages, tools }) => {
      seen.push({ tools, messages: messages.map((m) => ({ ...m })) });
      if (tools.length === 0) {
        return { text: "<analysis>核对</analysis>\n<summary>\n1. 主要请求与意图：写两个大文件\n2. 当前工作：已写 a.txt\n</summary>", toolCalls: [] };
      }
      workerCalls += 1;
      const turns: ModelTurn[] = [
        { text: "", toolCalls: [{ id: "c1", name: "files", arguments: "{}" }] },
        { text: "", toolCalls: [{ id: "c2", name: "files", arguments: "{}" }] },
        { text: "做完了", toolCalls: [] },
      ];
      return turns[workerCalls - 1] ?? { text: "做完了", toolCalls: [] };
    };
    f.config.context.context_window = 30_000; // reserve 21000 → 有效 9000 → 阈值 0：两轮后必压
    const rt = createLocalWorkerRuntime({
      db: f.db.db,
      config: f.config,
      complete,
      handDeps: {
        judge: () => ({
          tier: 2 as const, reason: "测试放行", rule: "test.allow", handling: "allow" as const,
          sideEffect: "replayable" as const, judgeNeeded: false,
        }),
      },
      extraHands: [fakeFiles as never],
      maxSteps: 8,
    });
    const { runId } = await rt.run({ sessionKey: `task:${taskId}`, message: "开始" });
    const result = await rt.waitForRun({ runId, timeoutMs: 10_000 });
    assert.equal(result.status, "ok", String(result.error ?? ""));

    // 压缩请求真的发过一次：无工具、最后一条是摘要提示词
    const compactCall = seen.find((call) => call.tools.length === 0);
    assert.ok(compactCall, "应该发出一次无工具的压缩请求");
    assert.match(compactCall.messages.at(-1)?.content ?? "", /不要调用任何工具/);

    // 压缩后的下一次工人调用只剩 [system, 摘要 user]，system 原样保留
    const afterCompact = seen.filter((call) => call.tools.length > 0).at(-1)!.messages;
    assert.equal(afterCompact.length, 2);
    assert.equal(afterCompact[0]?.role, "system");
    assert.ok((afterCompact[0]?.content ?? "").includes("写两个大文件"), "system（含锚点）必须保留");
    assert.match(afterCompact[1]?.content ?? "", /Summary:/);
    assert.match(afterCompact[1]?.content ?? "", /写两个大文件/);

    // 账本留了事件
    const events = f.db.db.prepare("SELECT type FROM events WHERE task_id = ? ORDER BY seq").all(taskId) as Array<{ type: string }>;
    assert.ok(events.some((row) => row.type === "context_compacted"), "必须有 context_compacted 事件");
  } finally {
    f.cleanup();
  }
});
