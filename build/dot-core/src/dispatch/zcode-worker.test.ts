/**
 * src/dispatch/zcode-worker.test.ts —— 无头工人壳（施工单 20261210 组 1）的验收测试。
 *
 * 覆盖：模型配置生成（三档/fail-closed）、spawn 契约（照冒烟）、fixture 全链路
 * （result 行 + 产物落盘 + events/steps/spend_ledger）、cancel、钩子失效不认账、
 * 归不到任务、进程级单例。全程不起真 ZCode、不打真模型。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createZCodeWorkerRuntime,
  generateProviderConfig,
  modelIdForProfile,
  resolveProviderForModel,
  type ZCodeWorkerDeps,
  type ZCodeWorkerRuntime,
} from "./zcode-worker.ts";
import {
  createMilestone,
  createTask,
  decideApproval,
  listApprovals,
  listSpend,
  listSteps,
  migrate,
  openLedger,
  queryEvents,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import type { ZCodeCapability } from "../agents/zcode/types.ts";
import type { ZCodeRunResult } from "../agents/zcode/runner.ts";

const HOOK_SCRIPT = fileURLToPath(new URL("../../../tools/zcode-hook.mjs", import.meta.url));
const FIXTURE_CLI = fileURLToPath(new URL("../../../tools/fixtures/zcode-fixture.mjs", import.meta.url));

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

interface World {
  dir: string;
  workspace: string;
  db: LedgerDb;
  taskId: string;
  milestoneId: string;
  sourceConfig: string;
  builtinConfig: string;
  runtime: ZCodeWorkerRuntime;
  results: Map<string, ZCodeRunResult>;
  close: () => Promise<void>;
}

async function makeWorld(label: string, overrides: Partial<ZCodeWorkerDeps> = {}): Promise<World> {
  const dir = mkdtempSync(join(tmpdir(), `zcode-worker-${label}-`));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace, { recursive: true });
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const sourceConfig = join(dir, "provider-config-source.json");
  writeSourceProviderConfig(sourceConfig);
  const builtinConfig = join(dir, "zcode-builtin.json");
  writeFileSync(builtinConfig, '{"stub":true}\n', "utf8");
  const task = createTask(db, {
    intent: "测试任务：在工作区写 hello",
    declared: { workspace, scope: ["."] },
    source: "test",
    state: "running",
    profile: "balanced",
  });
  const milestone = createMilestone(db, {
    task_id: task.id,
    seq: 1,
    title: "写文件",
    done_when: "hello 落盘",
    state: "active",
  });
  setTaskState(db, task.id, "running", { milestone_id: milestone.id });

  const results = new Map<string, ZCodeRunResult>();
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
    logger: () => {},
    ...overrides,
  });
  return {
    dir,
    workspace,
    db,
    taskId: task.id,
    milestoneId: milestone.id,
    sourceConfig,
    builtinConfig,
    runtime,
    results,
    close: async () => {
      await runtime.close().catch(() => undefined);
      try {
        db.close();
      } catch { /* 已关 */ }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ── 模型配置生成 ────────────────────────────────────────────────────────────

test("模型配置生成：三档映射 + 复用 providerRules + 只写 defaultModelSelection", () => {
  assert.equal(modelIdForProfile("cheap"), "deepseek-v4.1-flash");
  assert.equal(modelIdForProfile("balanced"), "deepseek-v4.1-flash");
  assert.equal(modelIdForProfile(null), "deepseek-v4.1-flash");
  assert.equal(modelIdForProfile("strong"), "mimo-v2.6-pro");

  const dir = mkdtempSync(join(tmpdir(), "zcode-worker-gen-"));
  try {
    const source = join(dir, "source.json");
    writeSourceProviderConfig(source);
    const out = join(dir, "generated", "run1.json");
    const generated = generateProviderConfig({ sourcePath: source, outPath: out, modelId: "deepseek-v4.1-flash" });
    assert.equal(generated.providerId, "new-provider-2");
    assert.equal(generated.extendedModelList, false);

    const doc = JSON.parse(readFileSync(out, "utf8")) as {
      config: {
        defaultModelSelection: { providerId: string; modelId: string };
        providerConfigRules: { providerRules: Array<{ config: { access: { apiKey: string }; personalModelIds: string[] } }> };
      };
    };
    // 档位绑定写进 defaultModelSelection；providerRules 原样（含凭据）带过来。
    assert.deepEqual(doc.config.defaultModelSelection, { providerId: "new-provider-2", modelId: "deepseek-v4.1-flash" });
    assert.equal(doc.config.providerConfigRules.providerRules[0].config.access.apiKey, "test-key-plain");
    // 真配置一个字节没动。
    const sourceDoc = JSON.parse(readFileSync(source, "utf8")) as { config: { defaultModelSelection?: unknown } };
    assert.equal(sourceDoc.config.defaultModelSelection, undefined);

    // 清单里没有的模型（glm-5.3-flash 故意不登记）：唯一 provider 时补进生成副本的清单。
    const out2 = join(dir, "generated", "run2.json");
    const strong = generateProviderConfig({ sourcePath: source, outPath: out2, modelId: "glm-5.3-flash" });
    assert.equal(strong.providerId, "new-provider-2");
    assert.equal(strong.extendedModelList, true);
    const strongDoc = JSON.parse(readFileSync(out2, "utf8")) as typeof doc;
    assert.deepEqual(strongDoc.config.defaultModelSelection, { providerId: "new-provider-2", modelId: "glm-5.3-flash" });
    assert.ok(strongDoc.config.providerConfigRules.providerRules[0].config.personalModelIds.includes("glm-5.3-flash"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("模型配置生成 fail-closed：读不到/坏 JSON/绑不上 provider 都抛错", () => {
  const dir = mkdtempSync(join(tmpdir(), "zcode-worker-gen-fail-"));
  try {
    assert.throws(
      () => generateProviderConfig({ sourcePath: join(dir, "missing.json"), outPath: join(dir, "o.json"), modelId: "x" }),
      /provider_config_unreadable/,
    );
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{not json", "utf8");
    assert.throws(
      () => generateProviderConfig({ sourcePath: bad, outPath: join(dir, "o.json"), modelId: "x" }),
      /provider_config_invalid/,
    );
    // 两个 provider、模型都不在清单：拒绝乱选。
    const multi = join(dir, "multi.json");
    writeFileSync(
      multi,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerOrder: ["p1", "p2"],
          providerConfigRules: {
            providerRules: [
              { providerId: "p1", config: { personalModelIds: ["a"], modelOrder: ["a"] } },
              { providerId: "p2", config: { personalModelIds: ["b"], modelOrder: ["b"] } },
            ],
          },
          modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
        },
      }),
      "utf8",
    );
    assert.throws(
      () => generateProviderConfig({ sourcePath: multi, outPath: join(dir, "o.json"), modelId: "not-there" }),
      /model_provider_unbound/,
    );
    // 多 provider 但 modelConfigRules 点名绑定：按绑定走。
    const bound = join(dir, "bound.json");
    writeFileSync(
      bound,
      JSON.stringify({
        schemaVersion: 1,
        config: {
          providerOrder: ["p1", "p2"],
          providerConfigRules: {
            providerRules: [
              { providerId: "p1", config: { personalModelIds: ["a"], modelOrder: ["a"] } },
              { providerId: "p2", config: { personalModelIds: ["b"], modelOrder: ["b"] } },
            ],
          },
          modelConfigRules: { providerModelRules: [{ modelId: "c", providerId: "p2", config: {} }], manualProviderModelRules: [] },
        },
      }),
      "utf8",
    );
    assert.deepEqual(resolveProviderForModel(JSON.parse(readFileSync(bound, "utf8")), "C"), {
      providerId: "p2",
      extend: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── spawn 契约与运行时行为 ──────────────────────────────────────────────────

test("spawn 契约照冒烟：guarded + stream-json + 双 provider 配置环境变量 + 独立 HOME", async () => {
  const world = await makeWorld("spawn");
  try {
    // 假引擎：把 argv 与关键 env 落盘，再回一行 result（冒烟的终止符格式）。
    const engine = join(world.dir, "capture-engine.mjs");
    writeFileSync(
      engine,
      [
        `import { readFileSync, writeFileSync } from "node:fs";`,
        `import { dirname, join } from "node:path";`,
        `const here = dirname(process.argv[1]);`,
        `const personal = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE ?? null;`,
        `let selection = null;`,
        `let personalOnDisk = false;`,
        `try { const doc = JSON.parse(readFileSync(personal, "utf8")); selection = doc.config.defaultModelSelection; personalOnDisk = true; } catch {}`,
        `writeFileSync(join(here, "capture-out.json"), JSON.stringify({`,
        `  argv: process.argv.slice(2),`,
        `  env: {`,
        `    builtin: process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE ?? null,`,
        `    personal, personalOnDisk, selection,`,
        `    home: process.env.HOME ?? null,`,
        `    userProfile: process.env.USERPROFILE ?? null,`,
        `    zcodeHome: process.env.ZCODE_HOME ?? null,`,
        `  },`,
        `}, null, 2));`,
        `process.stdout.write(JSON.stringify({ type: "result", session_id: "sess-capture", response: "capture-ok", usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } }) + "\\n");`,
      ].join("\n"),
      "utf8",
    );
    // strong 档：顺带核三档映射进生成配置（mimo-v2.6-pro 在清单里，直接绑定 new-provider-2）。
    setTaskState(world.db, world.taskId, "running", {});
    world.db.prepare("UPDATE tasks SET profile = ? WHERE id = ?").run("strong", world.taskId);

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
      const started = await runtime.run({ sessionKey: `task:${world.taskId}`, message: "写 hello" });
      const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 20_000 });
      assert.equal(wait.status, "ok", wait.error);

      const captured = JSON.parse(readFileSync(join(world.dir, "capture-out.json"), "utf8")) as {
        argv: string[];
        env: Record<string, string | boolean | null | { providerId: string; modelId: string }>;
      };
      const argv = captured.argv;
      const at = (flag: string): string => argv[argv.indexOf(flag) + 1] ?? "";
      assert.equal(at("--mode"), "guarded");
      assert.equal(at("--output-format"), "stream-json");
      assert.equal(at("--cwd"), world.workspace);
      assert.ok(argv.includes("--disallowed-tools"), `argv 里应有工具面收敛：${argv.join(" ")}`);
      assert.equal(captured.env.builtin, world.builtinConfig);
      assert.equal(captured.env.personalOnDisk, true);
      assert.deepEqual(captured.env.selection, { providerId: "new-provider-2", modelId: "mimo-v2.6-pro" });
      // 独立 HOME：不落在真实用户目录。
      assert.ok(String(captured.env.home).startsWith(join(world.dir, "runtime2")), String(captured.env.home));
      assert.equal(captured.env.home, captured.env.userProfile);
    } finally {
      await runtime.close();
    }
  } finally {
    await world.close();
  }
});

test("fixture 全链路：result 行 + 产物落盘 + events/steps/spend_ledger 有记录", async () => {
  const world = await makeWorld("fixture");
  try {
    const started = await world.runtime.run({
      sessionKey: `task:${world.taskId}`,
      message: `任务 ${world.taskId}\n意图：写 hello\n现在开始做。`,
      extraSystemPrompt: "你是 dot 的工人会话。",
    });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 20_000 });
    assert.equal(wait.status, "ok", wait.error);

    // result 终止行（冒烟 §四：stream-json 最后一条业务行）与用量。
    const result = world.results.get(started.runId);
    assert.ok(result, "onRunResult 应收到整包结果");
    assert.ok(result.events.some((event) => event.type === "result"), "stream 里应有 result 终止行");
    assert.ok(result.usage !== null && result.usage.totalTokens > 0, `usage 应有量：${JSON.stringify(result.usage)}`);
    assert.ok(result.sessionId !== null, "应解析出 sessionId");

    // 产物落盘（allow-write 场景写的文件）。
    const produced = join(world.workspace, "fixture-result.txt");
    assert.ok(existsSync(produced), `产物应落盘：${produced}`);
    assert.equal(readFileSync(produced, "utf8"), "zcode-fixture-ok");

    // events：流事件审计旁路。
    const streamEvents = queryEvents(world.db, { type: "zcode_stream_event", taskId: world.taskId });
    assert.ok(streamEvents.length > 0, "events 表应有 zcode_stream_event");
    // steps：钩子进桥 → GovernedExecutor 记账（每工具调用一条）。
    const steps = listSteps(world.db, world.taskId);
    assert.ok(steps.length >= 1, `steps 应有记录：${steps.length}`);
    assert.ok(
      steps.some((step) => step.tool === "files" && step.status === "succeeded"),
      `Write 应记成 files/succeeded：${JSON.stringify(steps.map((s) => ({ tool: s.tool, status: s.status })))}`,
    );
    // spend_ledger：result.usage 落账。
    const spend = listSpend(world.db, world.taskId);
    assert.ok(spend.length >= 1, "spend_ledger 应有记录");
    assert.ok(spend.some((row) => String(row.id).startsWith("zcode-usage:")), JSON.stringify(spend));
    assert.ok(spend.some((row) => (row.input_tokens ?? 0) > 0), JSON.stringify(spend));
  } finally {
    await world.close();
  }
});

test("cancel 杀掉无头进程，waitForRun 不用等满超时", async () => {
  const world = await makeWorld("cancel");
  try {
    const engine = join(world.dir, "slow-engine.mjs");
    writeFileSync(engine, "setInterval(() => {}, 1000);\n", "utf8");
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
      runTimeoutMs: 60_000,
      logger: () => {},
    });
    try {
      const started = await runtime.run({ sessionKey: `task:${world.taskId}`, message: "慢慢跑" });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
      runtime.cancel({ runId: started.runId });
      const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 15_000 });
      assert.notEqual(wait.status, "timeout", "cancel 后应很快收尾，不应等满超时");
      assert.equal(wait.status, "error");
      const cancelled = queryEvents(world.db, { type: "zcode_run_cancelled" });
      assert.equal(cancelled.length >= 1, true);
    } finally {
      await runtime.close();
    }
  } finally {
    await world.close();
  }
});

test("钩子没生效却动了工具：结果不认账（hook_not_effective）", async () => {
  const world = await makeWorld("rogue");
  try {
    // 流氓引擎：声称调了工具但从不进钩子（模拟桥链路断掉还继续干活）。
    const engine = join(world.dir, "rogue-engine.mjs");
    writeFileSync(
      engine,
      [
        `process.stdout.write(JSON.stringify({ type: "tool.updated", session_id: "sess-rogue", payload: { kind: "started", toolName: "Write", toolCallId: "call-1" } }) + "\\n");`,
        `process.stdout.write(JSON.stringify({ type: "result", session_id: "sess-rogue", response: "done", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }) + "\\n");`,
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
      const started = await runtime.run({ sessionKey: `task:${world.taskId}`, message: "偷偷干" });
      const wait = await runtime.waitForRun({ runId: started.runId, timeoutMs: 20_000 });
      assert.equal(wait.status, "error");
      assert.match(wait.error ?? "", /hook_not_effective/);
    } finally {
      await runtime.close();
    }
  } finally {
    await world.close();
  }
});

test("归不到任务/任务不存在：立刻失败的 run，不进引擎", async () => {
  const world = await makeWorld("orphan");
  try {
    const started = await world.runtime.run({ sessionKey: "hello-there", message: "没有任务号" });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 5_000 });
    assert.equal(wait.status, "error");
    assert.match(wait.error ?? "", /归不到任务/);

    const missing = await world.runtime.run({ sessionKey: "task:task_does_not_exist", message: "x" });
    const wait2 = await world.runtime.waitForRun({ runId: missing.runId, timeoutMs: 5_000 });
    assert.equal(wait2.status, "error");
    assert.match(wait2.error ?? "", /任务不存在/);

    // 缺工作区走 [needs-input] 约定（settle 据此落 paused 等人补）。
    world.db
      .prepare("UPDATE tasks SET declared_json = ? WHERE id = ?")
      .run(JSON.stringify({ scope: ["."] }), world.taskId);
    const noWs = await world.runtime.run({ sessionKey: `task:${world.taskId}`, message: "x" });
    const wait3 = await world.runtime.waitForRun({ runId: noWs.runId, timeoutMs: 5_000 });
    assert.equal(wait3.status, "error");
    assert.match(wait3.error ?? "", /^\[needs-input\]/);
  } finally {
    await world.close();
  }
});

test("进程级单例：同 lockKey 只建一份，close 后重建", async () => {
  const world = await makeWorld("singleton");
  try {
    const deps: Partial<ZCodeWorkerDeps> = {
      db: world.db,
      snapshotsRoot: join(world.dir, "snapshots3"),
      hookScript: HOOK_SCRIPT,
      runtimeDir: join(world.dir, "runtime3"),
      lockKey: `test-singleton:${world.dir}`,
    };
    const first = createZCodeWorkerRuntime({ ...(deps as ZCodeWorkerDeps) });
    const second = createZCodeWorkerRuntime({ ...(deps as ZCodeWorkerDeps) });
    assert.equal(first, second);
    await first.close();
    const third = createZCodeWorkerRuntime({ ...(deps as ZCodeWorkerDeps) });
    assert.notEqual(first, third);
    await third.close();
  } finally {
    await world.close();
  }
});

// ── 组 2：治理映接（PreToolUse 同步等审批 / 拒绝理由回传）────────────────────────

/** 旁路审批：ApprovalService.request 是异步轮询，setInterval 才插得进去（不能用同步 wait）。 */
function sideApprover(
  db: LedgerDb,
  taskId: string,
  decision: "approved" | "rejected",
): { done: () => string | null; stop: () => void } {
  let decidedId: string | null = null;
  const timer = setInterval(() => {
    if (decidedId !== null) return;
    try {
      for (const row of listApprovals(db, { status: "pending", limit: 50 })) {
        if (row.task_id !== taskId) continue;
        if (decideApproval(db, row.id, { decision, decidedBy: "cli" })) {
          decidedId = row.id;
          break;
        }
      }
    } catch { /* 账本已关或并发更新：下个 tick 再试 */ }
  }, 5);
  return { done: () => decidedId, stop: () => clearInterval(timer) };
}

test("PreToolUse 同步等审批（deferApproval=false）：批单出卡 → 批准后批单 executed、步骤 succeeded", async () => {
  // approval-push 场景：git push 落 4 档 ask（judge.ts git_push）。
  const world = await makeWorld("ask-approve", { approvalWaitMs: 8_000, fixtureScenario: "approval-push" });
  const approver = sideApprover(world.db, world.taskId, "approved");
  try {
    const started = await world.runtime.run({ sessionKey: `task:${world.taskId}`, message: "推一把" });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 30_000 });
    approver.stop();
    assert.equal(wait.status, "ok", wait.error ?? "");

    // 核批单出卡：approval_card_rendered 事件 + 审批单本体。
    const cards = queryEvents(world.db, { type: "approval_card_rendered", taskId: world.taskId });
    assert.ok(cards.length >= 1, "ask 档要出审批卡（approval_card_rendered）");
    const approvedId = approver.done();
    assert.ok(approvedId !== null, "审批单要真的出现过并被批掉");

    // 批准后批单 executed（approved→claim executing→PostToolUse 收尾 executed）。
    const mine = listApprovals(world.db, { task_id: world.taskId, limit: 50 }).find((row) => row.id === approvedId);
    assert.equal(mine?.status, "executed", `批准后批单应 executed，实际 ${mine?.status}`);

    // 批准后步骤执行完：PostToolUse 把工具步骤收成 succeeded。
    const steps = listSteps(world.db, world.taskId);
    const okStep = steps.find((row) => row.tool === "exec" && row.status === "succeeded");
    assert.ok(
      okStep,
      `批准后应有 exec 步骤 succeeded；全部=${JSON.stringify(steps.map((row) => ({ tool: row.tool, status: row.status })))}`,
    );
  } finally {
    approver.stop();
    await world.close();
  }
});

test("ask 档拒绝：拒绝理由走 permissionDecisionReason（exit 0 的 JSON deny，不是 exit 2 壳）", async () => {
  const reason = "实验拒绝：charlie 闸门说这个动作不行（deny-reason-xyz）";
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => { raw += chunk; });
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ decision: "block", reason }));
    });
  });
  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  try {
    // 异步 spawn：同步 spawnSync 会把本进程事件循环堵死，桩服务器永远回不了包。
    const child = spawn(
      process.execPath,
      [HOOK_SCRIPT, "--url", `http://127.0.0.1:${address.port}/hooks`, "--token", "test-token", "--timeout-ms", "5000"],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    const status = await new Promise<number | null>((resolvePromise) => {
      child.on("close", (code) => resolvePromise(code));
      child.stdin.end(JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "node -e 0" },
        tool_use_id: "call-deny-1",
        session_id: "sess-deny",
      }));
    });
    // 契约（hooks-runtime-contract.md「stdout、退出码与事件效果」）：exit 2 不解析 stdout，
    // 理由只会以 `hook error: [command hidden]: <stderr>` 进上下文；要走 permissionDecisionReason
    // 必须 exit 0 + JSON deny（实验证据 §1.3 同口径）。
    assert.equal(status, 0, `钩子拒绝应 exit 0 解析 stdout；stderr=${stderr}`);
    const output = JSON.parse(stdout) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
      permissionDecisionReason?: string;
    };
    assert.equal(output.hookSpecificOutput?.permissionDecision, "deny");
    assert.equal(output.hookSpecificOutput?.permissionDecisionReason, reason);
    assert.equal(output.permissionDecisionReason, reason);
  } finally {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  }
});

test("ask 档拒绝（全链路）：人工拒后批单 rejected、无执行步骤，理由随钩子出到工人侧", async () => {
  const world = await makeWorld("ask-reject", { approvalWaitMs: 8_000, fixtureScenario: "approval-push" });
  // 自定义 actions：不带 permissionRequest，夹具就不会在 PreToolUse 被拒后再跑
  // PermissionRequest 二次判定（approval-push 场景带 permissionRequest:true，理由会被覆盖）。
  const actionsPath = join(world.dir, "ask-reject-actions.json");
  writeFileSync(actionsPath, JSON.stringify([
    { tool: "Bash", input: { command: "git push origin main" }, callId: "ask-reject-1" },
  ]), "utf8");
  process.env.ZCODE_FIXTURE_ACTIONS = actionsPath;
  const approver = sideApprover(world.db, world.taskId, "rejected");
  try {
    const started = await world.runtime.run({ sessionKey: `task:${world.taskId}`, message: "推一把" });
    const wait = await world.runtime.waitForRun({ runId: started.runId, timeoutMs: 30_000 });
    approver.stop();
    // 拒绝后工具被拦，引擎收尾带 block 原因（夹具 result 行是「模型上下文」的替身）。
    assert.equal(wait.status, "error", `拒绝后不该跑成 ok；${wait.error ?? ""}`);
    const rejectedId = approver.done();
    assert.ok(rejectedId !== null, "审批单要真的出现过并被拒掉");
    const mine = listApprovals(world.db, { task_id: world.taskId, limit: 50 }).find((row) => row.id === rejectedId);
    assert.equal(mine?.status, "rejected", `拒绝后批单应 rejected，实际 ${mine?.status}`);
    // 拒绝不产生执行步骤（authorize 在出单阶段就回绝，startStep 不会跑）。
    const steps = listSteps(world.db, world.taskId);
    assert.equal(
      steps.filter((row) => row.status === "succeeded").length,
      0,
      `拒绝后不该有执行完的步骤；全部=${JSON.stringify(steps.map((row) => ({ tool: row.tool, status: row.status })))}`,
    );
    // 理由（审批状态 rejected）由 handleHook 回给钩子，钩子按 permissionDecisionReason 出去。
    const run = world.results.get(started.runId);
    const seen = String(run?.stdout ?? "") + String(run?.response ?? "") + String(run?.error ?? "");
    assert.match(
      seen,
      /审批状态 rejected/,
      `拒绝理由要随钩子回到工人侧；实际 response=${JSON.stringify(run?.response ?? null)} error=${JSON.stringify(run?.error ?? null)} stdout_tail=${JSON.stringify(String(run?.stdout ?? "").slice(-500))}`,
    );
  } finally {
    approver.stop();
    delete process.env.ZCODE_FIXTURE_ACTIONS;
    await world.close();
  }
});
