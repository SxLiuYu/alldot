/**
 * src/dispatch/worker-router.test.ts —— 无头工人灰度（dispatch.zcode_worker）的验收。
 *
 * 钉住四件事（施工单组 4）：
 * 1. 任务判定档：taskTierOf 用 judgeTier 同一把尺，代表性动作落对档位（1/2/3/4/5/6）；
 * 2. 开关验收：false→任务进旧工人；true+max_tier=2→tier≤2 新工人、tier3 仍旧；
 *    5/6 档（human/deny）永不派新工人；再关回 false 即回退；
 * 3. 新工人起不来回落旧工人；waitForRun/cancel 跟着 runId 走同一个工人，不串台；
 * 4. 端到端一条（用测试账本，不真发飞书）：进消息→建任务→审批→推送留痕，
 *    核 steps/events 完整性（哈希链 + 步骤账）。
 * 5. 认真度闸（K4）：只有显式 cheap 进无头工人；strong/balanced/非法值一律本机，
 *    cheap 也要过原有档位上限（用户选的档位优先于省钱路由）。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWorkerRouter, taskTierOf } from "./worker-router.ts";
import {
  beginStep,
  createTask,
  endStep,
  getTask,
  listSteps,
  migrate,
  verifyChain,
  verifyLedger,
  type LedgerDb,
} from "../ledger/index.ts";
import type { TaskRow } from "../ledger/types.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, type DotCoreConfig } from "../config.ts";
import { Dispatcher } from "./scheduler.ts";
import { createBuiltinGovernor } from "../hands/builtin.ts";
import { BRIDGE_ROUTE_BASE, createBridgeRouteHandler } from "../bridge/routes.ts";
import { pickPushEvents, startPushLoop, type PushEvent } from "../bridge/push.ts";
import type {
  SubagentRunParamsLike,
  SubagentRunResultLike,
  SubagentRuntimeLike,
  SubagentWaitResultLike,
} from "../plugin-api.ts";

const TOKEN = "router-test-token-0123456789";

function fakeWorker(
  name: string,
  onRun?: (params: SubagentRunParamsLike, nth: number) => void | Promise<void>,
  opts: { throwOnRun?: boolean } = {},
): {
  runtime: SubagentRuntimeLike;
  calls: SubagentRunParamsLike[];
  waits: string[];
  cancels: string[];
} {
  const calls: SubagentRunParamsLike[] = [];
  const waits: string[] = [];
  const cancels: string[] = [];
  const runtime: SubagentRuntimeLike = {
    async run(params): Promise<SubagentRunResultLike> {
      calls.push(params);
      if (opts.throwOnRun === true) throw new Error(`${name} 起不来`);
      await onRun?.(params, calls.length);
      return { runId: `${name}_${calls.length}` };
    },
    async waitForRun(params): Promise<SubagentWaitResultLike> {
      waits.push(params.runId);
      return { status: "ok" };
    },
    cancel(params): void {
      cancels.push(params.runId);
    },
  };
  return { runtime, calls, waits, cancels };
}

/**
 * 建一条测试任务。`profile` 不传时保持生产默认（`createTask` 落 `balanced`）；
 * 断言「派到无头工人」的用例必须显式传 `"cheap"`，否则测的就不是档位路由而是认真度闸。
 */
function dbTask(db: LedgerDb, intent: string, declared: Record<string, unknown>, profile?: string): string {
  return createTask(db, {
    intent,
    declared,
    ...(profile === undefined ? {} : { profile }),
    source: "test",
  }).id;
}

function runParams(taskId: string): SubagentRunParamsLike {
  return {
    sessionKey: `task:${taskId}`,
    message: `任务 ${taskId}\n意图：随便做做`,
    idempotencyKey: `task:${taskId}:0`,
    deliver: false,
  };
}

// ── 1. 任务判定档：judgeTier 同一把尺 ─────────────────────────────────────

test("taskTierOf：代表性动作过 judgeTier，六档落位正确（判不清一律 4 档保守）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ws = { workspace: "C:/tmp/router-ws" };
    const tier = (intent: string, declared: Record<string, unknown> | null): number =>
      taskTierOf(
        // 只喂 taskTierOf 看得见的字段（从库行取，形状与生产一致）
        getTask(t.db, dbTask(t.db, intent, declared ?? {})) as TaskRow,
      ).tier;

    assert.equal(tier("在工作区里写一个说明文件", ws), 2, "写类动词 + 声明工作区 → 2 档");
    assert.equal(tier("write a readme file in the workspace", ws), 2, "拉丁写动词同口径");
    assert.equal(tier("read the config and summarize", ws), 1, "只读 → 1 档");
    assert.equal(tier("打开网页 https://example.com 逛一圈看看", ws), 3, "浏览器可逆 → 3 档");
    assert.equal(tier("open the website and look around", ws), 3, "拉丁浏览器意图同口径");
    assert.equal(tier("在网页上提交表单", ws), 4, "浏览器 + 提交类词 → 不可逆 4 档");
    assert.equal(tier("登录邮箱查一下新邮件", ws), 5, "身份类 → 5 档交人");
    assert.equal(tier("删除临时文件夹里的旧文件", ws), 6, "删除类 → 6 档直接拒");
    assert.equal(tier("把下载目录里 12 月的发票挑出来", ws), 4, "判不清 → 4 档");
    assert.equal(tier("在工作区里写一个说明文件", null), 4, "没声明工作区的写动作核对不了 → 4 档");
  } finally {
    t.cleanup();
  }
});

// ── 2. 开关验收：false→旧；true+tier≤2→新、tier3 仍旧；关回 false 即回退 ──

test("开关验收：false→任务进旧工人；true+max_tier=2→tier≤2 新工人、tier3 仍旧；5/6 永不新；关回 false 即回退", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ws = { workspace: "C:/tmp/router-ws" };
    const t2 = dbTask(t.db, "在工作区里写一个说明文件", ws, "cheap"); // 判定档 2
    const t3 = dbTask(t.db, "打开网页 https://example.com 逛一圈", ws, "cheap"); // 判定档 3
    const t5 = dbTask(t.db, "登录邮箱查一下新邮件", ws, "cheap"); // 判定档 5
    const t6 = dbTask(t.db, "删除临时文件夹里的旧文件", ws, "cheap"); // 判定档 6

    const primary = fakeWorker("zcode");
    const fallback = fakeWorker("local");
    let enabled = false;
    let maxTier = 2;
    const router = createWorkerRouter({
      db: t.db,
      primary: primary.runtime,
      fallback: fallback.runtime,
      enabled: () => enabled,
      maxTier: () => maxTier,
    });

    // ① 开关 false：全走旧工人（新工人一次都不碰）
    for (const id of [t2, t3, t5, t6]) await router.run(runParams(id));
    assert.equal(primary.calls.length, 0, "开关 false 时新工人一次都不许派");
    assert.equal(fallback.calls.length, 4, "开关 false 时任务全进旧工人");

    // ② 开 true + max_tier=2：tier≤2 新工人、tier3 仍旧、5/6 永不新
    enabled = true;
    for (const id of [t2, t3, t5, t6]) await router.run(runParams(id));
    assert.equal(primary.calls.length, 1, "只有 tier≤2 的任务派新工人");
    assert.equal(primary.calls[0]?.sessionKey, `task:${t2}`);
    assert.equal(fallback.calls.length, 7, "tier3 与 5/6 档仍走旧工人");
    assert.ok(fallback.calls.some((c) => c.sessionKey === `task:${t3}`), "tier3 任务仍旧工人");
    assert.ok(fallback.calls.some((c) => c.sessionKey === `task:${t5}`), "5 档永不派新工人");
    assert.ok(fallback.calls.some((c) => c.sessionKey === `task:${t6}`), "6 档永不派新工人");

    // ②b max_tier 调到 4：tier3 也进新工人；5/6 仍不进（上限写死 4）
    maxTier = 4;
    await router.run(runParams(t3));
    assert.equal(primary.calls.length, 2, "max_tier=4 时 tier3 也派新工人");
    await router.run(runParams(t5));
    await router.run(runParams(t6));
    assert.equal(primary.calls.length, 2, "max_tier 写多大 5/6 档都不派新工人");

    // ③ 关回 false 即回退
    enabled = false;
    await router.run(runParams(t2));
    assert.equal(primary.calls.length, 2, "关回 false 后新工人不再接活");
    assert.equal(fallback.calls.at(-1)?.sessionKey, `task:${t2}`, "关回 false 后 t2 回旧工人");

    // waitForRun / cancel 跟着 runId 走同一个工人
    await router.waitForRun({ runId: "zcode_1" });
    assert.deepEqual(primary.waits, ["zcode_1"]);
    router.cancel?.({ runId: "local_1" });
    assert.deepEqual(fallback.cancels, ["local_1"]);
    assert.deepEqual(primary.cancels, [], "cancel 不许串台");
  } finally {
    t.cleanup();
  }
});

test("只读任务没声明工作区：不派无头工人（拒单会 paused 永久卡住），留旧工人", async () => {
  // 审查实测（2026-12-10）：真实账本最近 300 条里 tier≤2 的 183 条中有 7 条无声明
  // 工作区，全是只读调研（「列出今天收到的邮件」「汇总一下今天的新闻」这类
  // declared_json={} 判 1 档——judgeTier 第 10 条只读不需要工作区证据）。派给无头
  // 工人会被拒成 [needs-input] → paused，resume 走同一路由再拒，永久卡死；旧工人
  // 有 dispatch.default_workspace 兜底本来就能跑。这里把「没工作区 → 旧工人」钉住。
  const t = makeTempDb();
  try {
    migrate(t.db);
    const noWs = dbTask(t.db, "列出今天收到的邮件", {}, "cheap");
    const withWs = dbTask(t.db, "read the config and summarize", { workspace: "C:/tmp/router-ws" }, "cheap");
    assert.equal(taskTierOf(getTask(t.db, noWs) as TaskRow).tier, 1, "只读意图判 1 档（不需要工作区证据）");
    assert.equal(taskTierOf(getTask(t.db, withWs) as TaskRow).tier, 1);

    const primary = fakeWorker("zcode");
    const fallback = fakeWorker("local");
    const router = createWorkerRouter({
      db: t.db,
      primary: primary.runtime,
      fallback: fallback.runtime,
      maxTier: 2,
    });
    await router.run(runParams(noWs));
    assert.equal(primary.calls.length, 0, "没声明工作区的任务不许派无头工人");
    assert.equal(fallback.calls.length, 1, "留给旧工人（default_workspace 兜底，本来就能跑）");
    await router.run(runParams(withWs));
    assert.equal(primary.calls.length, 1, "声明了工作区的只读任务照旧进无头工人");
    assert.equal(primary.calls[0]?.sessionKey, `task:${withWs}`);
  } finally {
    t.cleanup();
  }
});

// ── 2b. 认真度闸（K4）：用户选的档位优先于省钱路由 ─────────────────────────

test("认真度闸：strong/balanced/非法 profile 一律不派无头，只有显式 cheap 走省钱路线", async () => {
  // 无头引擎在 Windows 上读真实家目录、不认 per-run 引导，无法保证按档位选模型；
  // 把 strong/balanced 派过去等于悄悄降级。这里把「只有显式 cheap 才进无头」钉住。
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ws = { workspace: "C:/tmp/router-ws" };
    const strong = dbTask(t.db, "read the config and summarize", ws, "strong");
    const balanced = dbTask(t.db, "read the config and summarize", ws, "balanced");
    const bogus = dbTask(t.db, "read the config and summarize", ws, "fast"); // 桥外写入的非法值
    const cheap = dbTask(t.db, "read the config and summarize", ws, "cheap");
    for (const id of [strong, balanced, bogus, cheap]) {
      assert.equal(taskTierOf(getTask(t.db, id) as TaskRow).tier, 1, "四条都是一档纯读（闸门与档位无关）");
    }

    const primary = fakeWorker("zcode");
    const fallback = fakeWorker("local");
    const router = createWorkerRouter({
      db: t.db,
      primary: primary.runtime,
      fallback: fallback.runtime,
      maxTier: 2,
    });

    await router.run(runParams(strong));
    assert.equal(primary.calls.length, 0, "strong 的一档纯读也不许派无头（不因动作简单而换便宜模型）");
    assert.equal(fallback.calls.length, 1);

    await router.run(runParams(balanced));
    assert.equal(primary.calls.length, 0, "balanced 不派无头（无头引擎不保证选档）");
    assert.equal(fallback.calls.length, 2);

    await router.run(runParams(bogus));
    assert.equal(primary.calls.length, 0, "非法 profile 一律 fail closed → 本机工人");
    assert.equal(fallback.calls.length, 3);

    await router.run(runParams(cheap));
    assert.equal(primary.calls.length, 1, "显式 cheap 的纯读小任务仍走便宜路线");
    assert.equal(primary.calls[0]?.sessionKey, `task:${cheap}`);
    assert.equal(fallback.calls.length, 3, "cheap 派进无头时不许再落本机");
  } finally {
    t.cleanup();
  }
});

test("认真度闸：cheap 也要过原有上限（判定档 > max_tier → 本机工人）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ws = { workspace: "C:/tmp/router-ws" };
    const t3 = dbTask(t.db, "打开网页 https://example.com 逛一圈", ws, "cheap"); // 判定档 3
    assert.equal(taskTierOf(getTask(t.db, t3) as TaskRow).tier, 3);

    const primary = fakeWorker("zcode");
    const fallback = fakeWorker("local");
    const router = createWorkerRouter({
      db: t.db,
      primary: primary.runtime,
      fallback: fallback.runtime,
      maxTier: 2,
    });
    await router.run(runParams(t3));
    assert.equal(primary.calls.length, 0, "cheap 但档位超上限：原有上限语义不变");
    assert.equal(fallback.calls.length, 1);
  } finally {
    t.cleanup();
  }
});

test("新工人起不来：run 抛错回落旧工人；旧工人抛错照旧抛", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = dbTask(t.db, "在工作区里写一个说明文件", { workspace: "C:/tmp/router-ws" }, "cheap");
    const broken = fakeWorker("zcode", undefined, { throwOnRun: true });
    const fallback = fakeWorker("local");
    const router = createWorkerRouter({
      db: t.db,
      primary: broken.runtime,
      fallback: fallback.runtime,
      maxTier: 2,
    });
    const started = await router.run(runParams(taskId));
    assert.match(started.runId, /^local_/, "回落后的 runId 来自旧工人");
    assert.equal(fallback.calls.length, 1);
    // waitForRun 也落在旧工人上
    await router.waitForRun({ runId: started.runId });
    assert.deepEqual(fallback.waits, [started.runId]);

    const deadFallback = fakeWorker("local", undefined, { throwOnRun: true });
    const router2 = createWorkerRouter({
      db: t.db,
      primary: broken.runtime,
      fallback: deadFallback.runtime,
      maxTier: 2,
    });
    await assert.rejects(() => router2.run(runParams(taskId)), /起不来/);
  } finally {
    t.cleanup();
  }
});

// ── 3. 端到端一条：进消息→建任务→审批→推送留痕，核 steps/events ────────────

test("e2e：进消息→建任务→审批→推送留痕，核 steps/events 完整性（测试账本，不真发飞书）", async () => {
  const t = makeTempDb();
  const dir = mkdtempSync(join(tmpdir(), "dot-router-e2e-"));
  let server: Server | undefined;
  const sent: string[] = [];
  let stopPush: (() => void) | undefined;
  try {
    migrate(t.db);
    const config: DotCoreConfig = defaultConfig();
    const wsDir = join(dir, "ws");
    writeFileSync(join(dir, "keep.json"), JSON.stringify({ disk: { free_mb: 99999, state: "green" } }), "utf8");

    // 推送循环先起（启动那拍只登记不发）：之后出现的审批/结果事件由它带假 sender 发出，
    // 不碰真飞书——红线 1。
    stopPush = startPushLoop({
      ledgerPath: t.path,
      sender: async (text: string) => {
        sent.push(text);
        return { ok: true, detail: "测试 sender" };
      },
      // progress/result 只进出口；用注入口接住结果事件，审批仍走假 sender。
      submitEvent: (e) => { sent.push(e.text); },
      seenPath: join(dir, "push-seen.jsonl"),
      deadLetterPath: join(dir, "push-dead-letter.jsonl"),
      pollSec: 1,
      tickMs: 25,
      maxAttempts: 2,
      // 真机有 90 秒「稳住再推」防误报；这里给 settleGraceMs=0，否则刚 done 的结果
      // 在测试窗口里永远不推。其余挑选逻辑全是生产代码。
      pickEvents: (ledgerPath: string, now: Date): PushEvent[] => pickPushEvents(ledgerPath, now, 15 * 60_000, 0),
    });

    // 进消息→建任务：走真桥路由（POST /tasks，18789 接收侧同一条入口）
    const handler = createBridgeRouteHandler({
      db: t.db,
      token: TOKEN,
      keepPath: join(dir, "keep.json"),
      minFreeMb: 800,
    });
    const srv = createServer((req, res) => {
      void handler(req, res).then((handled) => {
        if (!handled && !res.headersSent) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: "not_mine" }));
        }
      });
    });
    server = srv;
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
    const addr = srv.address();
    assert.ok(addr !== null && typeof addr === "object");
    const post = async (path: string, body: unknown): Promise<{ status: number; json: Record<string, any> }> => {
      const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, json: text === "" ? {} : (JSON.parse(text) as Record<string, any>) };
    };

    const created = await post(`${BRIDGE_ROUTE_BASE}/tasks`, {
      intent: "write a summary file in the workspace",
      declared: { workspace: wsDir },
      // 认真度闸后只有显式 cheap 进无头工人；这条 e2e 要测的正是无头工人路径。
      profile: "cheap",
      source: "dsbot",
    });
    assert.equal(created.status, 201, `建任务要 201：${JSON.stringify(created.json)}`);
    const taskId = created.json.task_id as string;
    assert.ok(taskId.startsWith("task_"));
    assert.equal(getTask(t.db, taskId)?.state, "queued");

    // 派发链：路由器（灰度开）→ 无头工人替身；旧工人替身全程不该接到活
    const governor = createBuiltinGovernor({ db: t.db, config });
    const primary = fakeWorker("zcode", async (params, nth) => {
      if (nth === 1) {
        // 第一轮：名单外工具过闸门 → 4 档出审批单，任务转 awaiting_approval
        const blocked = await governor.beforeToolCall(
          { toolName: "custom_tool", params: { command: "git push origin main" }, toolCallId: "call-e2e-1" },
          { toolName: "custom_tool", sessionKey: params.sessionKey ?? "" },
        );
        assert.equal(blocked?.block, true, "闸门必须拦下出单");
        return;
      }
      // 第二轮（批过之后）：落一条成功步（动手留痕），本轮收工
      const epoch = getTask(t.db, taskId)?.run_epoch ?? 0;
      const step = beginStep(t.db, {
        task_id: taskId,
        run_epoch: epoch,
        kind: "tool",
        tool: "practice",
        subject_key: `e2e_${taskId}_write`,
        side_effect: "replayable",
        tier: 2,
        session_key: `task:${taskId}`,
      });
      endStep(t.db, step.id, { status: "succeeded" });
    });
    const fallback = fakeWorker("local");
    const router = createWorkerRouter({
      db: t.db,
      primary: primary.runtime,
      fallback: fallback.runtime,
      maxTier: 2,
    });
    const dispatch = new Dispatcher({
      db: t.db,
      config,
      runtime: { subagent: router },
      sleep: async () => {},
      waitSliceMs: 10,
      verify: () => ({ ok: true, detail: "测试里跳过完整性校验" }),
    });

    // 第一轮派发：出审批单，任务挂起等人
    await dispatch.tickOnce();
    const task1 = getTask(t.db, taskId);
    assert.equal(task1?.state, "awaiting_approval", "出单后任务要挂起等人批");
    assert.equal(primary.calls.length, 1, "tier≤2 任务要派到无头工人（替身）");
    assert.equal(fallback.calls.length, 0, "灰度开时 tier≤2 任务不许落旧工人");

    // 推送留痕 ①：审批事件推到假 sender（真飞书不发）
    const waitFor = async (cond: () => boolean, what: string): Promise<void> => {
      const t0 = Date.now();
      while (!cond()) {
        if (Date.now() - t0 > 5000) throw new Error(`等${what}超时`);
        await new Promise((r) => setTimeout(r, 20));
      }
    };
    await waitFor(() => sent.some((text) => text.includes("想请你点头")), "审批推送");

    // 审批：走真桥路由（手机/桥上点同意的同一条入口），只写测试账本
    const approvalRows = (await post(`${BRIDGE_ROUTE_BASE}/status`, {})).json.approvals as Array<{ id: string }>;
    assert.ok(Array.isArray(approvalRows) && approvalRows.length >= 1, "状态里要看得见待批单");
    const approvalId = approvalRows[0]!.id;
    const decided = await post(`${BRIDGE_ROUTE_BASE}/approvals/${approvalId}/decide`, { answer: "同意" });
    assert.equal(decided.status, 200, `审批要 200：${JSON.stringify(decided.json)}`);
    assert.equal(decided.json.changed, true);

    // 第二轮派发：派发器把「桥上批完」的补回队列并领走 → 落成功步 → 结算 done
    await dispatch.tickOnce();
    const task2 = getTask(t.db, taskId);
    assert.equal(task2?.state, "done", `批完做完要 done：${task2?.state_reason ?? ""}`);

    // steps/events 完整性：步骤账 + 哈希链
    const steps = listSteps(t.db, taskId);
    assert.ok(steps.some((s) => s.status === "succeeded"), "要有一条成功的动手步骤");
    const chain = verifyChain(t.db);
    assert.equal(chain.ok, true, `事件哈希链要完好：${JSON.stringify(chain)}`);
    const whole = verifyLedger(t.db);
    assert.equal(whole.ok, true, `账本完整性（含步骤账）要过：${JSON.stringify(whole)}`);

    // 推送留痕 ②：任务结果（带结论口径）推到假 sender；seen 行是留痕
    await waitFor(() => sent.some((text) => text.includes("做完了")), "结果推送");
    const resultText = sent.find((text) => text.includes("做完了")) ?? "";
    assert.ok(resultText.includes("write a summary file in the workspace"), "结果推送要带任务意图");
    const seen = readFileSync(join(dir, "push-seen.jsonl"), "utf8");
    assert.ok(seen.includes(`approval:${approvalId}`), "审批推送要有留痕");
    assert.ok(seen.includes(`result:${taskId}`), "结果推送要有留痕");
    assert.equal(existsSync(join(dir, "push-dead-letter.jsonl")), false, "假 sender 全成，不该有死信");
  } finally {
    stopPush?.();
    if (server !== undefined) {
      await new Promise<void>((resolve) => {
        server!.closeAllConnections();
        server!.close(() => resolve());
      });
    }
    try {
      t.db.close();
    } catch {
      // 已关就算了
    }
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
