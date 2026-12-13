/**
 * src/dispatch/scheduler-intent.test.ts —— D10：intent 单批准后建任务（sweepApprovedIntents）。
 *
 * 覆盖（设计 §4 D10 测试清单 6 + r5-3 加的 2 条）：
 * - 批准 → tickOnce → 任务被建（按桥入口同款 answerApproval 落 approved，不起桥 HTTP 服务）；
 * - 重复 tick 不重复建；
 * - detail 缺 intent → 卡落 failed、有 approval_executed 事件、不建任务；
 * - 「markApprovalExecuting 之后不继续」的中间态 → 下一轮能建出任务且只有一条；
 * - 「createTask 之后、markApprovalExecuted 之前」→ 下一轮不重复建、审批落 executed；
 * - approved + 确定性任务已存在 → 先 executing 再 executed、不重复建；
 * - 带工作区时建出的任务 declared.workspace 等于它；
 * - 两者都没有 / 工作区不在白名单 → 卡落 failed、不建任务、有 intent_task_rejected。
 *
 * 全部用临时账本；不读真账本、不发推送、不点真审批卡。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { defaultConfig } from "../config.ts";
import { Dispatcher } from "./scheduler.ts";
import {
  createApproval,
  createTask,
  getApproval,
  getTask,
  markApprovalExecuting,
  migrate,
  queryEvents,
  type LedgerDb,
} from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { answerApproval } from "../bridge/approvals.ts";
import type { PluginRuntimeLike } from "../plugin-api.ts";

function dispatcher(db: LedgerDb, defaultWorkspace: string | null): Dispatcher {
  const config = defaultConfig();
  config.dispatch.default_workspace = defaultWorkspace;
  // 通用工人不该被本测试真正拉起：给一个空壳只为通过 tickOnce 的运行时门。
  const runtime = {
    subagent: {
      async run() {
        throw new Error("本测试不跑通用工人");
      },
    },
  } as unknown as PluginRuntimeLike;
  return new Dispatcher({
    db,
    config,
    runtime,
    sleep: async () => {},
    waitSliceMs: 10,
    verify: () => ({ ok: true, detail: "测试跳过完整性校验" }),
  });
}

interface CardInput {
  intent?: string;
  workspace?: string;
  title?: string;
}

/** 建一张 pending 的 intent 单，再按桥入口同款 answerApproval 落 approved。 */
function approvedIntent(db: LedgerDb, ledgerPath: string, input: CardInput = {}): string {
  const detail: Record<string, unknown> = {};
  if (input.intent !== undefined) detail["intent"] = input.intent;
  if (input.workspace !== undefined) detail["workspace"] = input.workspace;
  const { approval } = createApproval(db, {
    kind: "intent",
    tier: 1,
    title: input.title ?? "再跟进一下上周的会议纪要",
    subject_key: `suggest:${Math.random().toString(36).slice(2, 8)}`,
    detail,
  });
  const answered = answerApproval(ledgerPath, approval.id, "agree", new Date());
  assert.equal(answered.ok, true, `审批应当落 approved：${JSON.stringify(answered)}`);
  assert.equal(getApproval(db, approval.id)?.status, "approved");
  return approval.id;
}

function eventsOf(db: LedgerDb, type: string): Array<{ task_id: string | null; payload_json: string }> {
  return queryEvents(db, { type, limit: 200 }) as Array<{ task_id: string | null; payload_json: string }>;
}

test("intent 单批准后 tickOnce 建出任务（声明工作区来自默认工作区）", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, { intent: "接着上次的会议纪要再跟进一次" });
    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    d.stop();

    const taskId = `task_intent_${id}`;
    const task = getTask(t.db, taskId);
    assert.ok(task !== null, "批准后应当建出确定性 id 的任务");
    const declared = JSON.parse(task?.declared_json ?? "{}") as { kind?: string; workspace?: string };
    assert.equal(declared.kind, "suggest");
    assert.equal(declared.workspace, "D:\\work");
    assert.equal(getApproval(t.db, id)?.status, "executed");
    assert.equal(eventsOf(t.db, "intent_task_created").length, 1);
  } finally {
    t.cleanup();
  }
});

test("重复 tick 不重复建：任务只有一条、审批 executed", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, { intent: "再跟进一次" });
    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    await d.tickOnce();
    d.stop();
    const rows = t.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").get(`task_intent_${id}`) as { n?: number };
    assert.equal(Number(rows.n ?? 0), 1);
    assert.equal(getApproval(t.db, id)?.status, "executed");
    assert.equal(eventsOf(t.db, "intent_task_created").length, 1);
  } finally {
    t.cleanup();
  }
});

test("detail 缺 intent：卡落 failed、有 approval_executed 事件、不建任务", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, {});
    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    d.stop();

    assert.equal(getApproval(t.db, id)?.status, "failed");
    assert.equal(getTask(t.db, `task_intent_${id}`), null, "缺 intent 不许建任务");
    const executed = eventsOf(t.db, "approval_executed");
    assert.equal(executed.length, 1, "收口必须落 approval_executed 事件");
    const rejected = eventsOf(t.db, "intent_task_rejected");
    assert.equal(rejected.length, 1);
    const payload = JSON.parse(rejected[0]?.payload_json ?? "{}") as { reason?: string };
    assert.equal(payload.reason, "no_intent");
  } finally {
    t.cleanup();
  }
});

test("中间态：markApprovalExecuting 之后不继续 → 下一轮能建出任务且只有一条", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, { intent: "再跟进一次" });
    // 模拟崩溃在推进到 executing 之后：只推进，不收口。
    assert.equal(markApprovalExecuting(t.db, id), true);
    assert.equal(getApproval(t.db, id)?.status, "executing");
    assert.equal(getTask(t.db, `task_intent_${id}`), null);

    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    d.stop();
    assert.ok(getTask(t.db, `task_intent_${id}`) !== null);
    assert.equal(getApproval(t.db, id)?.status, "executed");
    const rows = t.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").get(`task_intent_${id}`) as { n?: number };
    assert.equal(Number(rows.n ?? 0), 1);
  } finally {
    t.cleanup();
  }
});

test("中间态：createTask 之后、markApprovalExecuted 之前 → 下一轮不重复建、审批落 executed", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, { intent: "再跟进一次" });
    assert.equal(markApprovalExecuting(t.db, id), true);
    createTask(t.db, {
      id: `task_intent_${id}`,
      intent: "再跟进一次",
      declared: { kind: "suggest", workspace: "D:\\work" },
      source: "suggest",
    });

    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    d.stop();
    assert.equal(getApproval(t.db, id)?.status, "executed");
    const rows = t.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").get(`task_intent_${id}`) as { n?: number };
    assert.equal(Number(rows.n ?? 0), 1, "不重复建");
    assert.equal(eventsOf(t.db, "intent_task_already_exists").length, 1);
  } finally {
    t.cleanup();
  }
});

test("approved + 确定性任务已存在：先 executing 再 executed、不重复建", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, { intent: "再跟进一次" });
    createTask(t.db, {
      id: `task_intent_${id}`,
      intent: "再跟进一次",
      declared: { kind: "suggest", workspace: "D:\\work" },
      source: "suggest",
    });

    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    d.stop();
    assert.equal(getApproval(t.db, id)?.status, "executed");
    // 卡从 approved 推进到 executing，再收口成 executed：两个事件都要有。
    assert.equal(eventsOf(t.db, "approval_executing").length, 1);
    assert.equal(eventsOf(t.db, "approval_executed").length, 1);
    const rows = t.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE id = ?").get(`task_intent_${id}`) as { n?: number };
    assert.equal(Number(rows.n ?? 0), 1);
  } finally {
    t.cleanup();
  }
});

test("工作区：卡上 detail.workspace 优先于默认工作区", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const id = approvedIntent(t.db, t.path, { intent: "再跟进一次", workspace: "E:\\data" });
    const d = dispatcher(t.db, "D:\\work");
    await d.tickOnce();
    d.stop();
    const task = getTask(t.db, `task_intent_${id}`);
    assert.ok(task !== null);
    const declared = JSON.parse(task?.declared_json ?? "{}") as { workspace?: string };
    assert.equal(declared.workspace, "E:\\data");
  } finally {
    t.cleanup();
  }
});

test("没有可用工作区：卡落 failed、不建任务、有 intent_task_rejected", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const noWs = approvedIntent(t.db, t.path, { intent: "再跟进一次" });
    const denied = approvedIntent(t.db, t.path, { intent: "再跟进一次", workspace: "C:\\Windows\\System32" });
    const d = dispatcher(t.db, null);
    await d.tickOnce();
    d.stop();

    for (const id of [noWs, denied]) {
      assert.equal(getApproval(t.db, id)?.status, "failed");
      assert.equal(getTask(t.db, `task_intent_${id}`), null, "没有可用工作区不许建任务");
    }
    const rejected = eventsOf(t.db, "intent_task_rejected");
    assert.equal(rejected.length, 2);
    for (const event of rejected) {
      const payload = JSON.parse(event.payload_json) as { reason?: string };
      assert.equal(payload.reason, "no_workspace");
    }
    assert.equal(eventsOf(t.db, "intent_task_created").length, 0);
  } finally {
    t.cleanup();
  }
});
