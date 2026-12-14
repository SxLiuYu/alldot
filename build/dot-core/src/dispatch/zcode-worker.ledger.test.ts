/**
 * src/dispatch/zcode-worker.ledger.test.ts —— 组 3：账本映射 + 崩溃恢复 + 守门保留。
 *
 * 三块（施工单 20261210 组 3）：
 * 1. stream-json → 账本映射测试：runner.ts 既有写入路径补齐测试，不发明新表——
 *    流事件 → events(type=zcode_stream_event / zcode_subagent_event)、
 *    会话/子代理 → workers、usage → spend_ledger(zcode-usage:)、
 *    工具结果 → artifacts + steps.result_ref、崩溃/超时 → workers 终态。
 * 2. 崩溃恢复（决策包必修项）：buildResumePrompt 从账本 artifacts 回补真实内容/
 *    文件路径（不再是「步骤 N: 摘要」占位）+ kill -9 验收：硬杀工人进程 →
 *    重派续跑 → done 且产物内容完整。
 * 3. settle 守门保留：引擎自带完成判定只作辅助信号——明说要交文件却零动手照样 no_steps 打回、
 *    checkContract 交付物没交齐不得判 done。
 *
 * 全程 fixture/假引擎，不打真模型、不起真 ZCode、不发飞书。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createZCodeWorkerRuntime,
  ProgressWatchdog,
  type ZCodeWorkerDeps,
  type ZCodeWorkerRuntime,
} from "./zcode-worker.ts";
import { settleTask, NEEDS_INPUT_PREFIX, WORKER_CRASH_PREFIX } from "./settle.ts";
import { Dispatcher } from "./scheduler.ts";
import { defaultConfig } from "../config.ts";
import {
  LongTaskManager,
  feedFromArtifactContent,
  getLongTaskManager,
  resetLongTaskManager,
} from "../longtask/index.ts";
import {
  beginStep,
  createMilestone,
  createTask,
  endStep,
  getArtifact,
  getTask,
  listSpend,
  listSteps,
  listWorkers,
  migrate,
  openLedger,
  putArtifact,
  queryEvents,
  requeueTask,
  setTaskState,
  type LedgerDb,
  type TaskRow,
} from "../ledger/index.ts";
import type { ZCodeCapability } from "../agents/zcode/types.ts";
import type { ZCodeRunResult } from "../agents/zcode/runner.ts";

const HOOK_SCRIPT = fileURLToPath(new URL("../../../tools/zcode-hook.mjs", import.meta.url));

function fixtureCapability(): ZCodeCapability {
  return {
    available: true,
    status: "available",
    version: "zcode-fixture/1.0.0",
    runtime: "fixture",
    command: process.execPath,
    args: [],
    zcodeCjs: null,
    zcodeExe: null,
    reason: "test fixture",
    probedAt: new Date().toISOString(),
    attempts: [],
  };
}

/** 一份最小真配置形状（照 ~/.zcode/v2/provider_config.json 实测 shape）。 */
function writeSourceProviderConfig(path: string): void {
  writeFileSync(
    path,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        providerOrder: ["new-provider-2"],
        providerConfigRules: {
          providerRules: [
            {
              providerId: "new-provider-2",
              providerName: "test-pool",
              config: {
                group: "standard-personal",
                access: { type: "api-key", apiKey: "test-key-plain" },
                api: { type: "openai-chat-completions", baseUrl: "http://127.0.0.1:3065/v1" },
                personalModelIds: ["deepseek-v4.1-flash", "mimo-v2.6-pro"],
                modelOrder: ["deepseek-v4.1-flash", "mimo-v2.6-pro"],
              },
            },
          ],
        },
        modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
      },
    }),
    "utf8",
  );
}

/** 删测试临时目录：Windows 上被硬杀的工人进程要等句柄释放，rmSync 会 EPERM
 *  （2026-12-11 全量跑：kill -9 用例收尾删 zcode-ledger-kill9-* 报 Permission denied，
 *  断言全过却把测试标挂）。先按线性退避重试，仍删不掉就放过——清理不许翻测试结论。 */
function rmTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  } catch {
    /* 句柄迟迟不放（被杀进程/杀软扫描）：断言已经过了，目录留给系统清 */
  }
}

interface World {
  dir: string;
  workspace: string;
  db: LedgerDb;
  task: TaskRow;
  sourceConfig: string;
  builtinConfig: string;
  runtime: ZCodeWorkerRuntime;
  results: Map<string, ZCodeRunResult>;
  logs: string[];
  ltMgr: LongTaskManager;
  close: () => Promise<void>;
}

async function makeWorld(
  label: string,
  opts: { overrides?: Partial<ZCodeWorkerDeps>; declared?: unknown; state?: "running" | "queued"; intent?: string } = {},
): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), `zcode-ledger-${label}-`));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const sourceConfig = join(dir, "provider-config-source.json");
  writeSourceProviderConfig(sourceConfig);
  const builtinConfig = join(dir, "zcode-builtin.json");
  writeFileSync(builtinConfig, '{"stub":true}\n', "utf8");
  const task = createTask(db, {
    intent: opts.intent ?? "测试任务：在工作区写 hello",
    // 声明里可带 contract 等额外字段；workspace/scope 由本函数补齐真实值。
    declared: { workspace, scope: ["."], ...(opts.declared ?? {}) },
    source: "test",
    state: opts.state ?? "running",
    profile: "balanced",
  });
  const milestone = createMilestone(db, {
    task_id: task.id,
    seq: 1,
    title: "写文件",
    done_when: "hello 落盘",
    state: "active",
  });
  setTaskState(db, task.id, opts.state ?? "running", { milestone_id: milestone.id });

  // 检查点单例指到本测试目录：zcode-worker 的续跑注入/收口走 getLongTaskManager()。
  resetLongTaskManager();
  const ltMgr = getLongTaskManager(join(dir, "checkpoints"));

  const results = new Map<string, ZCodeRunResult>();
  const logs: string[] = [];
  const runtime = createZCodeWorkerRuntime({
    db,
    snapshotsRoot: join(dir, "snapshots"),
    hookScript: HOOK_SCRIPT,
    runtimeDir: join(dir, "runtime"),
    realHome: join(dir, "user-home"),
    capability: fixtureCapability(),
    approvalWaitMs: 50,
    runTimeoutMs: 30_000,
    personalConfigPath: sourceConfig,
    builtinConfigPath: builtinConfig,
    onRunResult: (runId, result) => results.set(runId, result),
    logger: (_level, message) => {
      logs.push(message);
    },
    ...opts.overrides,
  });
  return {
    dir,
    workspace,
    db,
    task,
    sourceConfig,
    builtinConfig,
    runtime,
    results,
    logs,
    ltMgr,
    close: async () => {
      await runtime.close().catch(() => undefined);
      try {
        db.close();
      } catch { /* 已关 */ }
      resetLongTaskManager();
      rmTempDir(dir);
    },
  };
}

async function runAllowWrite(world: World, message = "写 hello"): Promise<{ runId: string; result: ZCodeRunResult }> {
  const started = await world.runtime.run({
    sessionKey: `task:${world.task.id}`,
    message: `任务 ${world.task.id}\n${message}`,
  });
  const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 25_000 });
  assert.equal(wait.status, "ok", wait.error);
  const result = world.results.get(started.runId);
  assert.ok(result, "onRunResult 应收到整包结果");
  return { runId: started.runId, result };
}

function payloadOf(row: { payload_json: string }): Record<string, unknown> {
  return JSON.parse(row.payload_json) as Record<string, unknown>;
}

async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`等待超时（${timeoutMs}ms）：${label}`);
}

// ── 1. stream-json → events / workers / spend_ledger 映射 ─────────────────────

test("账本映射：流事件 → events(zcode_stream_event)，首个会话 → workers + zcode_session_bound", async () => {
  const world = await makeWorld("events");
  try {
    const { result } = await runAllowWrite(world);
    const sessionId = result.sessionId;
    assert.ok(sessionId !== null, "应解析出 sessionId");

    // 流事件审计旁路：session.started / tool.updated / result 都进 events（runner.ts appendStreamLedger）。
    const streamEvents = queryEvents(world.db, { type: "zcode_stream_event", taskId: world.task.id });
    const eventTypes = streamEvents.map((row) => String(payloadOf(row)["event_type"]));
    assert.ok(eventTypes.includes("session.started"), `缺 session.started：${eventTypes.join(",")}`);
    assert.ok(eventTypes.includes("result"), `缺 result：${eventTypes.join(",")}`);
    const toolRows = streamEvents.filter((row) => payloadOf(row)["event_type"] === "tool.updated");
    assert.ok(toolRows.length > 0, "tool.updated 应进 events");
    const toolPayload = payloadOf(toolRows[0]);
    assert.equal(toolPayload["tool_name"], "Write");
    assert.equal(toolPayload["tool_call_id"], "fixture-call-0");

    // 会话绑定：workers upsert zcode:<sessionId> role=zcode_foreman；终态 stopped。
    const workers = listWorkers(world.db, world.task.id);
    const foreman = workers.find((row) => row.id === `zcode:${sessionId}`);
    assert.ok(foreman, `workers 缺 zcode:<sessionId>：${JSON.stringify(workers.map((w) => w.id))}`);
    assert.equal(foreman.role, "zcode_foreman");
    assert.equal(foreman.status, "stopped");

    const bound = queryEvents(world.db, { type: "zcode_session_bound", taskId: world.task.id });
    assert.equal(bound.length, 1);
    const boundPayload = payloadOf(bound[0]);
    assert.equal(boundPayload["session_id"], sessionId);
    assert.equal(boundPayload["resume"], false);
  } finally {
    await world.close();
  }
});

test("账本映射：usage → spend_ledger(zcode-usage:)，工具结果 → artifacts + steps.result_ref", async () => {
  const world = await makeWorld("spend");
  try {
    const { result } = await runAllowWrite(world);
    const sessionId = result.sessionId;
    assert.ok(sessionId !== null);

    // spend_ledger：result.usage 落账，确定性 id 前缀 zcode-usage:，归因到 zcode:<sessionId>。
    const spend = listSpend(world.db, world.task.id);
    assert.ok(spend.length >= 1, "spend_ledger 应有记录");
    const row = spend.find((s) => String(s.id).startsWith("zcode-usage:"));
    assert.ok(row, `spend 缺 zcode-usage: 行：${JSON.stringify(spend.map((s) => s.id))}`);
    assert.ok(String(row.id).startsWith("zcode-usage:fixture-result-"), `id 应带 result.usage.eventId：${row.id}`);
    assert.equal(row.worker_id, `zcode:${sessionId}`);
    assert.equal(row.model, "zcode");
    assert.ok((row.input_tokens ?? 0) > 0, `input_tokens 应有量：${JSON.stringify(row)}`);

    // 工具结果内容 → artifacts（内容寻址）+ steps.result_ref/hash 指回去。
    const steps = listSteps(world.db, world.task.id);
    assert.equal(steps.length, 1, `应有 1 条工具步骤：${JSON.stringify(steps.map((s) => s.tool))}`);
    const step = steps[0];
    assert.equal(step.tool, "files");
    assert.equal(step.status, "succeeded");
    assert.ok(step.result_ref !== null, "步骤应带 result_ref");
    const art = getArtifact(world.db, step.result_ref);
    assert.ok(art.found, "result_ref 指向的 artifact 应可取回");
    assert.ok(art.content.includes("wrote"), `artifact 应含结果正文：${art.content.slice(0, 200)}`);
  } finally {
    await world.close();
  }
});

test("账本映射：子代理流事件 → zcode_subagent_event + workers(zcode-sub:)", async () => {
  const world = await makeWorld("subagent", { overrides: { fixtureScenario: "subagent" } });
  try {
    const started = await world.runtime.run({
      sessionKey: `task:${world.task.id}`,
      message: "派子代理",
    });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 25_000 });
    assert.equal(wait.status, "ok", wait.error);

    const subEvents = queryEvents(world.db, { type: "zcode_subagent_event", taskId: world.task.id });
    assert.ok(subEvents.length > 0, "events 应有 zcode_subagent_event");
    assert.ok(
      subEvents.some((row) => payloadOf(row)["event_type"] === "subagent.started"),
      `缺 subagent.started：${subEvents.map((row) => payloadOf(row)["event_type"]).join(",")}`,
    );
    const workers = listWorkers(world.db, world.task.id);
    const sub = workers.find((row) => row.id === "zcode-sub:fixture-child-session");
    assert.ok(sub, `workers 缺 zcode-sub: 行：${JSON.stringify(workers.map((w) => w.id))}`);
    assert.equal(sub.role, "zcode_subagent");
    // 查 4：子会话不得记成工头、绑定只写一次、zcode-sub 终态收口（不许漏在 running）。
    assert.ok(
      !workers.some((row) => row.id === "zcode:fixture-child-session"),
      `子会话被记成工头：${JSON.stringify(workers.map((w) => ({ id: w.id, role: w.role })))}`,
    );
    assert.notEqual(sub.status, "running", `zcode-sub 行终态泄漏：${sub.status}`);
    const bound = queryEvents(world.db, { type: "zcode_session_bound", taskId: world.task.id });
    assert.equal(bound.length, 1, `zcode_session_bound 应只写一次（父子交替不重复绑）：${bound.length}`);
    assert.equal(payloadOf(bound[0])["session_id"], "fixture-parent-session");
  } finally {
    await world.close();
  }
});

test("账本映射：PostToolUseFailure → steps  failed 带 error，不许记成 succeeded（审查 3）", async () => {
  const world = await makeWorld("post-fail", { overrides: { fixtureScenario: "fail-once" } });
  try {
    const started = await world.runtime.run({
      sessionKey: `task:${world.task.id}`,
      message: "一个成功一个失败",
    });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 25_000 });
    assert.equal(wait.status, "ok", wait.error);
    const steps = listSteps(world.db, world.task.id);
    assert.equal(steps.length, 2, `应有 2 条工具步骤：${JSON.stringify(steps.map((s) => s.status))}`);
    const failed = steps.find((s) => s.status === "failed");
    assert.ok(failed, `失败步没记成 failed：${JSON.stringify(steps.map((s) => ({ t: s.tool, s: s.status, e: s.error })))}`);
    assert.match(failed.error ?? "", /ENOENT/);
    const okStep = steps.find((s) => s.status === "succeeded");
    assert.ok(okStep, "成功步该照常 succeeded");
    // settle 口径：写类失败是致命——不许被 PostToolUseFailure 混成 done。
    const report = settleTask(world.db, world.task.id);
    assert.equal(report.outcome, "failed", `失败步在账，settle 不得判 done：${report.reason ?? ""}`);
    assert.match(report.reason ?? "", /ENOENT/);
  } finally {
    await world.close();
  }
});

test("账本映射：引擎崩溃退出 → workers 状态 crashed，流事件留痕", async () => {
  const world = await makeWorld("crash");
  try {
    const engine = join(world.dir, "crash-engine.mjs");
    writeFileSync(
      engine,
      [
        `process.stdout.write(JSON.stringify({ type: "session.started", session_id: "sess-crash-1" }) + "\\n");`,
        `process.exitCode = 3;`,
      ].join("\n"),
      "utf8",
    );
    const runtime = createZCodeWorkerRuntime({
      db: world.db,
      snapshotsRoot: join(world.dir, "snapshots2"),
      hookScript: HOOK_SCRIPT,
      runtimeDir: join(world.dir, "runtime2"),
      realHome: join(world.dir, "user-home"),
      capability: fixtureCapability(),
      personalConfigPath: world.sourceConfig,
      builtinConfigPath: world.builtinConfig,
      fixturePath: engine,
      runTimeoutMs: 20_000,
      logger: () => {},
    });
    try {
      const started = await runtime.run({ sessionKey: `task:${world.task.id}`, message: "崩掉" });
      const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 20_000 });
      assert.equal(wait.status, "error", "崩溃退出应报 error");
      const workers = listWorkers(world.db, world.task.id);
      const row = workers.find((w) => w.id === "zcode:sess-crash-1");
      assert.ok(row, `workers 缺 zcode:sess-crash-1：${JSON.stringify(workers.map((w) => w.id))}`);
      assert.equal(row.status, "crashed");
      const streamEvents = queryEvents(world.db, { type: "zcode_stream_event", taskId: world.task.id });
      assert.ok(
        streamEvents.some((r) => payloadOf(r)["event_type"] === "session.started"),
        "崩溃前的流事件应留痕",
      );
    } finally {
      await runtime.close();
    }
  } finally {
    await world.close();
  }
});

test("账本映射：会话超时 kill 进程组 → workers 状态 timed_out", async () => {
  const world = await makeWorld("timeout");
  try {
    const engine = join(world.dir, "hang-engine.mjs");
    writeFileSync(
      engine,
      [
        `process.stdout.write(JSON.stringify({ type: "session.started", session_id: "sess-timeout-1" }) + "\\n");`,
        `setInterval(() => {}, 1000);`,
      ].join("\n"),
      "utf8",
    );
    const runtime = createZCodeWorkerRuntime({
      db: world.db,
      snapshotsRoot: join(world.dir, "snapshots2"),
      hookScript: HOOK_SCRIPT,
      runtimeDir: join(world.dir, "runtime2"),
      realHome: join(world.dir, "user-home"),
      capability: fixtureCapability(),
      personalConfigPath: world.sourceConfig,
      builtinConfigPath: world.builtinConfig,
      fixturePath: engine,
      // 给足 node 启动 + 一行 stdout 的时间，到点由 runner kill 进程组。
      runTimeoutMs: 5_000,
      logger: () => {},
    });
    try {
      const started = await runtime.run({ sessionKey: `task:${world.task.id}`, message: "挂住" });
      const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 25_000 });
      assert.equal(wait.status, "error", "超时应报 error");
      assert.match(wait.error ?? "", /超时/);
      const workers = listWorkers(world.db, world.task.id);
      const row = workers.find((w) => w.id === "zcode:sess-timeout-1");
      assert.ok(row, `workers 缺 zcode:sess-timeout-1：${JSON.stringify(workers.map((w) => w.id))}`);
      assert.equal(row.status, "timed_out");
    } finally {
      await runtime.close();
    }
  } finally {
    await world.close();
  }
});

// ── 2. 崩溃恢复：buildResumePrompt 回补 + kill -9 验收 ─────────────────────────

test("buildResumePrompt：账本 artifacts 真实内容/文件路径回补，不是摘要占位（决策包必修项）", () => {
  const dir = mkdtempSync(join(tmpdir(), "resume-feed-"));
  try {
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    const workspace = join(dir, "workspace");
    mkdirSync(workspace, { recursive: true });
    const task = createTask(db, {
      intent: "续跑喂数据",
      declared: { workspace, scope: ["."] },
      source: "test",
      state: "running",
      profile: "balanced",
    });
    const epoch = Number(getTask(db, task.id)?.run_epoch ?? 0);

    // 步骤 1：结果 artifact 是 JSON，含文件路径（data.path）与正文（text）。
    const art1 = putArtifact(
      db,
      JSON.stringify({
        ok: true,
        text: "wrote resume-first.txt",
        data: { path: "resume-first.txt", output: "wrote resume-first.txt" },
        error: null,
      }),
    );
    const step1 = beginStep(db, {
      task_id: task.id,
      run_epoch: epoch,
      kind: "tool",
      tool: "files",
      subject_key: "resume-1",
      side_effect: "replayable",
    });
    endStep(db, step1.id, { status: "succeeded", result_ref: art1.hash });

    // 步骤 2：结果 artifact 是纯文本，整段回带。
    const art2 = putArtifact(db, "查询结果：白支带 命中 3 条（原文回带）");
    const step2 = beginStep(db, {
      task_id: task.id,
      run_epoch: epoch,
      kind: "tool",
      tool: "recall",
      subject_key: "resume-2",
      side_effect: "safe",
    });
    endStep(db, step2.id, { status: "succeeded", result_ref: art2.hash });

    // 步骤 3：没有 artifact，只留检查点摘要（兜底路径）。
    const step3 = beginStep(db, {
      task_id: task.id,
      run_epoch: epoch,
      kind: "tool",
      tool: "files",
      subject_key: "resume-3",
      side_effect: "safe",
    });
    endStep(db, step3.id, { status: "succeeded" });

    const mgr = new LongTaskManager(join(dir, "checkpoints"));
    mgr.checkpoint(task.id, {
      status: "timeout",
      stage: "执行第 4/10 步",
      completedSteps: [1, 2, 3],
      artifacts: { "3": "旧摘要占位" },
      lastError: "工人进程被杀（kill -9）",
    });

    const prompt = mgr.buildResumePrompt(task.id, { db });
    assert.ok(prompt !== null);
    // 真实内容/文件路径，不是「步骤 N: 摘要」占位。
    assert.ok(prompt.includes("产物文件：resume-first.txt"), `应有产物文件路径行：\n${prompt}`);
    assert.ok(prompt.includes("wrote resume-first.txt"), `应有产物原文：\n${prompt}`);
    assert.ok(prompt.includes("查询结果：白支带 命中 3 条（原文回带）"), `纯文本 artifact 应整段回带：\n${prompt}`);
    assert.ok(prompt.includes("步骤 3（无原文，摘要）：旧摘要占位"), `无原文条目才退回摘要：\n${prompt}`);
    assert.ok(prompt.includes("不要重复"));

    // 不给 db：退回摘要占位（旧口径兼容）。
    const legacy = mgr.buildResumePrompt(task.id);
    assert.ok(legacy !== null);
    assert.ok(legacy.includes("旧摘要占位"));
    assert.ok(!legacy.includes("产物原文"), "没 db 时不该出现原文段");

    // feedFromArtifactContent 的 files[] 数组也进路径。
    const feed = feedFromArtifactContent(JSON.stringify({ ok: true, files: ["a.md", "b.md"], summary: "写完两份" }));
    assert.deepEqual(feed.paths, ["a.md", "b.md"]);
    assert.equal(feed.content, "写完两份");
    db.close();
  } finally {
    rmTempDir(dir);
  }
});

// ── 2b. 进度外置 + 同调用判打转（组 3·审查 2）────────────────────────────────

test("判打转：同一个动作重复到 REPEAT_LIMIT 拒，run 以「严格打转」收口", async () => {
  const world = await makeWorld("spin", { overrides: { fixtureScenario: "spin" } });
  try {
    const started = await world.runtime.run({
      sessionKey: `task:${world.task.id}`,
      message: "原地转",
    });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 25_000 });
    assert.equal(wait.status, "error", "打转应报 error");
    assert.match(wait.error ?? "", /严格打转·重复动作/);
    // 在第 REPEAT_LIMIT（4）次拒掉：真执行的步数 < 4。
    const steps = listSteps(world.db, world.task.id);
    assert.ok(steps.length >= 1 && steps.length < 4, `第 4 次同调用不该再执行：${steps.length} 步`);
    const denied = queryEvents(world.db, { type: "zcode_spin_denied", taskId: world.task.id });
    assert.equal(denied.length, 1, "拒掉的那次该留 zcode_spin_denied 计");
    // settle：errorReason 带打转文案 → failed（判打转，不当 done）。
    const report = settleTask(world.db, world.task.id, { errorReason: wait.error ?? "" });
    assert.equal(report.outcome, "failed");
    assert.match(report.reason ?? "", /严格打转/);
  } finally {
    await world.close();
  }
});

test("进度外置：干过一拍后纯静默 → [needs-input] 截停 → settle paused", async () => {
  const world = await makeWorld("stall-idle", {
    overrides: {
      runTimeoutMs: 30_000,
      progressPollMs: 40,
      stallIdlePolls: 2,
    },
  });
  const pidFile = join(world.dir, "stall.pid");
  const savedEnv: Record<string, string | undefined> = {
    ZCODE_FIXTURE_HANG_AFTER: process.env.ZCODE_FIXTURE_HANG_AFTER,
    ZCODE_FIXTURE_PID_FILE: process.env.ZCODE_FIXTURE_PID_FILE,
  };
  try {
    // 干完第 1 个动作就挂住：有过活动，然后钩子事件/账本步骤再也不涨。
    process.env.ZCODE_FIXTURE_HANG_AFTER = "1";
    process.env.ZCODE_FIXTURE_PID_FILE = pidFile;
    const started = await world.runtime.run({
      sessionKey: `task:${world.task.id}`,
      message: "干一拍就卡住",
    });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 20_000 });
    assert.equal(wait.status, "error", "停滞应报 error");
    assert.ok(
      (wait.error ?? "").startsWith(NEEDS_INPUT_PREFIX),
      `停滞该走 [needs-input]：${wait.error ?? ""}`,
    );
    assert.match(wait.error ?? "", /没在推进/);
    // 停滞照旧走 [needs-input]→paused（施工单组 3 末条）。
    const report = settleTask(world.db, world.task.id, { errorReason: wait.error ?? "" });
    assert.equal(report.outcome, "paused", `停滞该 paused：${report.reason ?? ""}`);
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await world.close();
  }
});

test("进度外置：账本窗口反复同一产物 → 停滞 [needs-input]（查账本判据）", () => {
  const dir = mkdtempSync(join(tmpdir(), "watchdog-"));
  try {
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    const task = createTask(db, {
      intent: "停滞判定",
      declared: { workspace: dir, scope: ["."] },
      source: "test",
      state: "running",
      profile: "balanced",
    });
    const epoch = Number(getTask(db, task.id)?.run_epoch ?? 0);
    const ref = putArtifact(db, "same result every time").hash;
    const stats = { eventCount: 0, activeCalls: 0, spin: null as null | { count: number; tool: string; argsPreview: string } };
    const wd = new ProgressWatchdog({
      db,
      taskId: task.id,
      stats: () => stats,
      idlePollsLimit: 2,
    });
    const addStep = (): void => {
      const step = beginStep(db, {
        task_id: task.id,
        run_epoch: epoch,
        kind: "tool",
        tool: "files",
        subject_key: `s-${Math.random().toString(36).slice(2)}`,
        side_effect: "safe",
      });
      endStep(db, step.id, { status: "succeeded", result_ref: ref });
    };
    // 口 1：同一产物第一次见 → advancing。
    addStep();
    addStep();
    addStep();
    assert.equal(wd.pulse(), null, "首次见产物应算推进");
    // 续 3 个窗口：产物内容再没变过 → stalled ×3 达 PROGRESS_STALL_LIMIT → 停。
    let stop: string | null = null;
    for (let round = 0; round < 3 && stop === null; round += 1) {
      addStep();
      addStep();
      addStep();
      stop = wd.pulse();
    }
    assert.ok(stop !== null && stop.startsWith(NEEDS_INPUT_PREFIX), `停滞该 [needs-input]：${stop ?? ""}`);
    assert.match(stop ?? "", /没有新产物/);
    const checks = queryEvents(db, { type: "progress_check", taskId: task.id });
    assert.ok(checks.length >= 3, `progress_check 审计应留痕：${checks.length}`);
    db.close();
  } finally {
    rmTempDir(dir);
  }
});

test("settle 守门：同一调用重复到 REPEAT_LIMIT 次 → 账本口径判打转（三道守门第三道）", () => {
  const dir = mkdtempSync(join(tmpdir(), "settle-spin-"));
  try {
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    const task = createTask(db, {
      intent: "重复动作",
      declared: { workspace: dir, scope: ["."] },
      source: "test",
      state: "running",
      profile: "balanced",
    });
    const epoch = Number(getTask(db, task.id)?.run_epoch ?? 0);
    for (let i = 0; i < 4; i += 1) {
      const step = beginStep(db, {
        task_id: task.id,
        run_epoch: epoch,
        kind: "tool",
        tool: "exec",
        subject_key: "same-call",
        side_effect: "safe",
      });
      endStep(db, step.id, { status: "succeeded" });
    }
    const report = settleTask(db, task.id);
    assert.equal(report.outcome, "failed", `重复 4 次同调用不得判 done：${report.reason ?? ""}`);
    assert.match(report.reason ?? "", /严格打转·重复动作/);
    db.close();
  } finally {
    rmTempDir(dir);
  }
});

test("settle 守门：同 epoch 4 次委派同技能（zcode-skill 记录步）不判打转（补审 blocking 1 探针）", () => {
  const dir = mkdtempSync(join(tmpdir(), "settle-skill-spin-"));
  try {
    const db = openLedger(join(dir, "dot.db"));
    migrate(db);
    const task = createTask(db, {
      intent: "反复用同一个技能干活",
      declared: { workspace: dir, scope: ["."] },
      source: "test",
      state: "running",
      profile: "balanced",
    });
    const epoch = Number(getTask(db, task.id)?.run_epoch ?? 0);
    // 复现探针：delegation.recordSkills 每派一次子代理写一条 zcode-skill:<name>
    // succeeded 步，同一任务内 run_epoch 不递增——4 次委派同技能凑满 REPEAT_LIMIT，
    // 原来会被 findSpinRepeat 判 failed。技能选中记录不是重复动作，不该计打转。
    for (let i = 0; i < 4; i += 1) {
      const step = beginStep(db, {
        task_id: task.id,
        run_epoch: epoch,
        kind: "tool",
        tool: "zcode.skill",
        subject_key: "zcode-skill:research",
        side_effect: "safe",
      });
      endStep(db, step.id, { status: "succeeded" });
    }
    const report = settleTask(db, task.id);
    assert.equal(report.outcome, "done", `技能选中记录不计打转，正常收口：${report.reason ?? ""}`);
    assert.doesNotMatch(report.reason ?? "", /严格打转/);
    db.close();
  } finally {
    rmTempDir(dir);
  }
});

test("kill -9 验收（走派发器真路径）：硬杀工人进程 → 重派续跑 → done 且产物内容完整", async () => {
  const statePath = join(tmpdir(), `zcode-kill9-state-${Date.now()}.json`);
  const world = await makeWorld("kill9", {
    state: "queued",
    overrides: {
      runTimeoutMs: 120_000,
      // resume 场景两个动作（写 resume-first.txt / resume-second.txt），状态跨 run 保留。
      fixtureScenario: "resume",
      fixtureStatePath: statePath,
    },
  });
  const pidFile = join(world.dir, "fixture.pid");
  const savedEnv: Record<string, string | undefined> = {
    ZCODE_FIXTURE_HANG_AFTER: process.env.ZCODE_FIXTURE_HANG_AFTER,
    ZCODE_FIXTURE_PID_FILE: process.env.ZCODE_FIXTURE_PID_FILE,
    ZCODE_FIXTURE_CRASH: process.env.ZCODE_FIXTURE_CRASH,
  };
  try {
    // ── 第一段：派发器派单，工人进程干完第 1 个动作后挂住（fixture resume 动作 0：写 resume-first.txt）──
    process.env.ZCODE_FIXTURE_HANG_AFTER = "1";
    process.env.ZCODE_FIXTURE_PID_FILE = pidFile;
    delete process.env.ZCODE_FIXTURE_CRASH;

    const config = defaultConfig();
    config.dispatch = { ...config.dispatch, max_concurrent: 1, session_timeout_ms: 120_000 };
    const dispatcher = new Dispatcher({
      db: world.db,
      config,
      // 发器拿 SubagentRuntimeLike 状（与 dispatch.test.ts 的 fake 同法）。
      runtime: { subagent: world.runtime } as unknown as ConstructorParameters<typeof Dispatcher>[0]["runtime"],
      sleep: async () => {},
      waitSliceMs: 50,
      verify: () => ({ ok: true, detail: "测试里跳过完整性校验" }),
    });
    const tickPromise = dispatcher.tickOnce();
    await waitFor(() => existsSync(pidFile), 20_000, "工人进程挂起并落 pid");
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0, `pid 文件应是数字：${pid}`);

    // 第 1 个动作的活已经干完：文件落盘、步骤记账、结果 artifact 进账本。
    const firstFile = join(world.workspace, "resume-first.txt");
    assert.ok(existsSync(firstFile), "第 1 个产物应落盘");
    const stepsAfterKill = listSteps(world.db, world.task.id);
    assert.equal(stepsAfterKill.length, 1, `挂起前应有 1 成功步骤：${JSON.stringify(stepsAfterKill.map((s) => s.status))}`);
    assert.equal(stepsAfterKill[0].status, "succeeded");

    // 审查 1 的「周期检查点」：工具事件已把进度记进检查点（onEvent 驱动，不是测试手写）。
    // 检查点由工具事件异步写入，负载下会比 pid 文件晚到；按条件等它带齐步骤，超时与上面等 pid 一致。
    await waitFor(
      () => (world.ltMgr.get(world.task.id)?.completedSteps ?? []).length >= 1,
      20_000,
      "工具事件驱动的检查点带已完成步骤",
    );
    const cpBefore = world.ltMgr.get(world.task.id);
    assert.ok(cpBefore !== undefined, "周期检查点应已落（工具事件驱动）");
    assert.ok(
      (cpBefore.completedSteps ?? []).length >= 1,
      `检查点应带已完成步骤：${JSON.stringify(cpBefore.completedSteps)}`,
    );

    // ── kill -9（Windows 上 SIGKILL 映射到 TerminateProcess 硬杀）──
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
    }
    const report1 = await tickPromise;

    // 调度器按 WORKER_CRASH_PREFIX 转 paused（不判 failed）——resume 只接 paused。
    const taskAfter = getTask(world.db, world.task.id);
    assert.equal(
      taskAfter?.state,
      "paused",
      `被杀后应 paused 恢复协议：${taskAfter?.state_reason ?? ""}（tick：${report1.detail}）`,
    );
    // 检查点由 zcode-worker 崩溃收口成 timeout（可续跑）；本测试没有手写过任何检查点。
    assert.equal(world.ltMgr.get(world.task.id)?.status, "timeout", "崩溃收口应留 timeout 检查点");
    assert.equal(world.ltMgr.canResume(world.task.id), true, "应可续跑");
    assert.equal(readFileSync(firstFile, "utf8"), "first");
    const workers = listWorkers(world.db, world.task.id);
    assert.ok(
      workers.some((w) => w.id.startsWith("zcode:") && w.status === "crashed"),
      `被杀会话应记 crashed：${JSON.stringify(workers.map((w) => ({ id: w.id, status: w.status })))}`,
    );

    // 恢复提示词喂真实内容/文件路径（决策包必修项的证据）。
    const resumePrompt = world.ltMgr.buildResumePrompt(world.task.id, { db: world.db });
    assert.ok(resumePrompt !== null);
    assert.ok(resumePrompt.includes("resume-first.txt"), `恢复提示词应带产物文件：\n${resumePrompt}`);
    assert.ok(resumePrompt.includes("first"), `恢复提示词应带产物真实内容：\n${resumePrompt}`);
    assert.ok(resumePrompt.includes("产物原文"), `不是摘要占位：\n${resumePrompt}`);

    // ── 重派：/tasks/<id>/resume 同口径 requeue（expect paused）→ 派发器再派，续跑到 done ──
    delete process.env.ZCODE_FIXTURE_HANG_AFTER;
    delete process.env.ZCODE_FIXTURE_PID_FILE;
    process.env.ZCODE_FIXTURE_CRASH = "0";
    const requeued = requeueTask(world.db, world.task.id, {
      reason: "用户说继续：kill -9 验收",
      expect: ["paused"],
    });
    assert.ok(requeued !== null, "paused 任务应能 requeue（resume 路径同口径）");
    const report2 = await dispatcher.tickOnce();

    assert.equal(report2.status, "dispatching", report2.detail);
    assert.equal(report2.results[0]?.outcome, "done", `续跑后应 done：${report2.results[0]?.detail ?? ""}`);
    assert.ok(
      world.logs.some((line) => line.includes("断点续跑")),
      `应有续跑注入日志：${world.logs.join(" | ")}`,
    );

    // done 且产物内容完整：两个文件都在、内容一字不差。
    assert.equal(readFileSync(join(world.workspace, "resume-first.txt"), "utf8"), "first");
    assert.equal(readFileSync(join(world.workspace, "resume-second.txt"), "utf8"), "second");
    const allSteps = listSteps(world.db, world.task.id);
    assert.equal(allSteps.length, 2, `续跑不重做：仍是 2 条步骤：${JSON.stringify(allSteps.map((s) => s.seq))}`);
    assert.ok(allSteps.every((s) => s.status === "succeeded"), `步骤应全部成功：${JSON.stringify(allSteps.map((s) => s.status))}`);
    assert.equal(getTask(world.db, world.task.id)?.state, "done", report2.results[0]?.detail ?? "");
    // 成功后检查点收口删除（与 local-worker 同口径）。
    assert.equal(world.ltMgr.get(world.task.id), undefined, "成功后检查点应删除");
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try {
      rmSync(statePath, { force: true });
    } catch { /* 尽力清理 */ }
    await world.close();
  }
});

// ── 3. settle 守门保留：引擎自带完成判定只作辅助信号 ───────────────────────────

test("settle 守门保留：明说要交文件、引擎自称完成但零动手 → no_steps 打回，不当 done", async () => {
  const world = await makeWorld("zero-action", { intent: "测试任务：在工作区写 hello.txt" });
  try {
    const engine = join(world.dir, "idle-engine.mjs");
    writeFileSync(
      engine,
      [
        `process.stdout.write(JSON.stringify({ type: "session.started", session_id: "sess-idle-1" }) + "\\n");`,
        `process.stdout.write(JSON.stringify({`,
        `  type: "result", session_id: "sess-idle-1", response: "做完了",`,
        `  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },`,
        `  structured_output: { summary: "做完了", files: [], tests: [], cost: { tokens: 2, amount: 0 }, sessionId: "sess-idle-1" },`,
        `}) + "\\n");`,
      ].join("\n"),
      "utf8",
    );
    const runtime = createZCodeWorkerRuntime({
      db: world.db,
      snapshotsRoot: join(world.dir, "snapshots2"),
      hookScript: HOOK_SCRIPT,
      runtimeDir: join(world.dir, "runtime2"),
      realHome: join(world.dir, "user-home"),
      capability: fixtureCapability(),
      personalConfigPath: world.sourceConfig,
      builtinConfigPath: world.builtinConfig,
      fixturePath: engine,
      runTimeoutMs: 20_000,
      logger: () => {},
    });
    try {
      const started = await runtime.run({ sessionKey: `task:${world.task.id}`, message: "纯收尾" });
      const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 20_000 });
      assert.equal(wait.status, "ok", wait.error); // 引擎自称完成、零工具调用——run 层面是 ok
      const report = settleTask(world.db, world.task.id);
      assert.equal(report.outcome, "failed", "零动手收工必须打回");
      assert.match(report.reason ?? "", /no_steps/);
    } finally {
      await runtime.close();
    }
  } finally {
    await world.close();
  }
});

test("settle 守门保留：checkContract 硬闸——交付物没交齐不得判 done（引擎完成判定只作辅助）", async () => {
  const world = await makeWorld("contract", {
    declared: {
      contract: {
        version: 1,
        goal: "交付 must-deliver.txt",
        constraints: [],
        deliverables: [
          {
            id: "d1",
            description: "交付 must-deliver.txt",
            type: "file",
            path: "must-deliver.txt",
            done_when: "文件存在",
          },
        ],
      },
    },
  });
  try {
    // allow-write fixture 只写 fixture-result.txt，契约点名的 must-deliver.txt 不会出现。
    const { result } = await runAllowWrite(world, "写 fixture-result.txt");
    assert.ok(result.ok);
    assert.ok(existsSync(join(world.workspace, "fixture-result.txt")));

    const report = settleTask(world.db, world.task.id);
    assert.equal(report.outcome, "paused", `契约没完成必须拦下：${report.reason ?? ""}`);
    assert.match(report.reason ?? "", /契约没完成/);
  } finally {
    await world.close();
  }
});
