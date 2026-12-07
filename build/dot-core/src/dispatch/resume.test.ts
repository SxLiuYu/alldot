/**
 * src/dispatch/resume.test.ts —— 审批决定之后任务回队列的接线验收。
 *
 * 为什么单独一个文件：`resumeAfterDecision` 的规则在 dispatch.test.ts 里测过，
 * 但真正调用它的是桥的决定路由（src/bridge/routes.ts 的 handleDecide）。
 * 只测函数不测接线，等于没证明「人点了同意，任务真会被重新派发」。
 *
 * 这里起一个真的 http 服务（桥接收侧），走 POST /dot/bridge/v1/approvals/<id>/decide。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findOpenApprovalBySubjectKey, getApproval, getTask, migrate, openLedger, queryEvents, type LedgerDb } from "../ledger/index.ts";
import { createApproval, createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { BRIDGE_ROUTE_BASE, createBridgeRouteHandler } from "../bridge/index.ts";
import { resumeAfterDecision } from "./resume.ts";

interface Harness {
  db: LedgerDb;
  taskId: string;
  approvalId: string;
  baseUrl: string;
  close: () => Promise<void>;
}

async function startHarness(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "dot-dispatch-resume-"));
  const db = openLedger(join(dir, "dot.db"));
  migrate(db);
  const taskId = createTask(db, { intent: "推一下远端", state: "awaiting_approval" });
  const approvalId = createApproval(db, { taskId });

  const handler = createBridgeRouteHandler({
    db,
    requireToken: false,
    admissionCheck: false,
  });
  const server: Server = createServer((req, res) => {
    void handler(req, res).catch((err) => {
      res.statusCode = 500;
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;

  return {
    db,
    taskId,
    approvalId,
    baseUrl: `http://127.0.0.1:${port}${BRIDGE_ROUTE_BASE}`,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      try {
        db.close();
      } catch {
        // 已经关了
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

async function decide(baseUrl: string, approvalId: string, answer: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${baseUrl}/approvals/${approvalId}/decide`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ answer }),
  });
  return (await res.json()) as Record<string, unknown>;
}

test("桥：人点「同意」→ 任务回 queued、epoch+1（下一轮派发会重试）", async () => {
  const h = await startHarness();
  try {
    const body = await decide(h.baseUrl, h.approvalId, "同意");
    assert.equal(body["ok"], true);
    assert.equal(body["changed"], true);
    const resume = body["resume"] as { action?: string; task_id?: string } | undefined;
    assert.equal(resume?.action, "requeued", JSON.stringify(body));

    const task = getTask(h.db, h.taskId);
    assert.equal(task?.state, "queued");
    assert.equal(task?.run_epoch, 1);
  } finally {
    await h.close();
  }
});

test("桥：人点「拒绝」→ 任务终止（不会再来一轮出同一张单）", async () => {
  const h = await startHarness();
  try {
    const body = await decide(h.baseUrl, h.approvalId, "拒绝");
    assert.equal(body["changed"], true);
    const resume = body["resume"] as { action?: string } | undefined;
    assert.equal(resume?.action, "cancelled", JSON.stringify(body));
    assert.equal(getTask(h.db, h.taskId)?.state, "cancelled");
  } finally {
    await h.close();
  }
});

test("桥：批单已经不是待决状态时按幂等处理，不重复重排", async () => {
  const h = await startHarness();
  try {
    await decide(h.baseUrl, h.approvalId, "同意");
    const again = await decide(h.baseUrl, h.approvalId, "同意");
    assert.equal(again["changed"], false);
    assert.equal((again["resume"] as unknown) ?? null, null, "幂等路径不该再带 resume");
    assert.equal(getTask(h.db, h.taskId)?.run_epoch, 1, "只 bump 一次");
  } finally {
    await h.close();
  }
});

test("还有一张已批未用的单：拒绝/过期不连坐取消，任务留在 awaiting_approval（A 仍可执行）", async () => {
  for (const status of ["rejected", "expired"] as const) {
    const h = await startHarness();
    try {
      // 同一任务上再挂一张「已批准」的单（模拟：create 批了还没执行，另一张被拒/过期）
      const approvedId = createApproval(h.db, { taskId: h.taskId, status: "approved", subjectKey: "subj-approved-sibling" });
      // 直接改状态：decideApproval 只收 pending→rejected；expired 也由扫过期单写。
      h.db.prepare("UPDATE approvals SET status = ? WHERE id = ?").run(status, h.approvalId);
      const res = resumeAfterDecision(h.db, h.approvalId);
      assert.equal(res.action, "left", `status=${status}，实际 ${JSON.stringify(res)}`);
      assert.equal(getTask(h.db, h.taskId)?.state, "awaiting_approval", `status=${status} 不能取消任务`);
      assert.equal(getApproval(h.db, approvedId)?.status, "approved", "已批未执行的兄弟单保持可用");
      assert.equal(findOpenApprovalBySubjectKey(h.db, "subj-approved-sibling")?.id, approvedId, "A 仍可被下一轮执行认领");
    } finally {
      await h.close();
    }
  }
});

test("还有一张已批未用的单：agenda 任务被拒也不 dismissAndAdvance，不连坐", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "agenda", state: "awaiting_approval", source: "proactive" });
    t.db.prepare("UPDATE tasks SET declared_json = ? WHERE id = ?").run(
      JSON.stringify({ kind: "agenda", source_event_id: "sev_1", proposal_id: "spp_1" }),
      taskId,
    );
    const rejected = createApproval(t.db, { taskId, subjectKey: "agenda:rejected" });
    const approvedId = createApproval(t.db, { taskId, status: "approved", subjectKey: "agenda:approved" });
    t.db.prepare("UPDATE approvals SET status = 'rejected' WHERE id = ?").run(rejected);

    const res = resumeAfterDecision(t.db, rejected);
    assert.equal(res.action, "left");
    assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");
    assert.equal(queryEvents(t.db, { type: "agenda_dismissed" }).length, 0, "不该把当前提案 dismissed");
    assert.equal(getApproval(t.db, approvedId)?.status, "approved", "已批的兄弟单仍可执行");
    assert.equal(findOpenApprovalBySubjectKey(t.db, "agenda:approved")?.id, approvedId);
  } finally {
    t.cleanup();
  }
});

test("没有别的单时：拒绝仍取消任务（行为不变）", async () => {
  const h = await startHarness();
  try {
    const body = await decide(h.baseUrl, h.approvalId, "拒绝");
    assert.equal(body["changed"], true);
    assert.equal((body["resume"] as { action?: string } | undefined)?.action, "cancelled");
    assert.equal(getTask(h.db, h.taskId)?.state, "cancelled");
  } finally {
    await h.close();
  }
});

test("resume：非 agenda 的 executing / failed 也转 paused + blocked_on human", () => {
  for (const status of ["executing", "failed"] as const) {
    const t = makeTempDb();
    try {
      migrate(t.db);
      const taskId = createTask(t.db, { intent: "普通任务", state: "awaiting_approval" });
      const approvalId = createApproval(t.db, { taskId, status, subjectKey: `s:${status}` });
      const result = resumeAfterDecision(t.db, approvalId);
      assert.equal(result.action, "paused");
      const task = getTask(t.db, taskId);
      assert.equal(task?.state, "paused");
      const blocked = JSON.parse(task?.blocked_on_json ?? "{}") as { type?: string; reason?: string };
      assert.equal(blocked.type, "human");
      assert.match(blocked.reason ?? "", /审批执行状态不确定/);
      // agenda 专属事件不该写到普通任务
      assert.equal(queryEvents(t.db, { type: "agenda_needs_review" }).length, 0);
    } finally {
      t.cleanup();
    }
  }
});

test("resume：还有 pending 单时 executing / failed 先不动", () => {
  for (const status of ["executing", "failed"] as const) {
    const t = makeTempDb();
    try {
      migrate(t.db);
      const taskId = createTask(t.db, { intent: "等齐再动", state: "awaiting_approval" });
      const approvalId = createApproval(t.db, { taskId, status, subjectKey: `s2:${status}` });
      createApproval(t.db, { taskId, status: "pending", subjectKey: `s2:pending:${status}` });
      const result = resumeAfterDecision(t.db, approvalId);
      assert.equal(result.action, "left");
      assert.equal(getTask(t.db, taskId)?.state, "awaiting_approval");
    } finally {
      t.cleanup();
    }
  }
});
