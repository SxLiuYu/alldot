/**
 * src/gate/decide.test.ts —— 审批深模块 seam 的验收（新人接手认知成本 第 4 步 4a）。
 *
 * 钉住 seam 的六类结论与四张安全表的内部组织：
 *   - 同意（按档位自动同意 / 已批单直接放行）；
 *   - ask_user（新建请示卡 + 默认出卡内容）；
 *   - 免审（非 ask 档位不建单；规则 3 同类已批过免卡）；
 *   - 过期（超 TTL 的 pending 先结 expired，同动作重新出卡）；
 *   - 已决（已批单放行、已拒单重新出卡、decideApproval 条件更新幂等）；
 *   - 重复（同主体键 / 同 ask_once_key 复用同一张单，不产第二条）。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { migrate } from "../ledger/index.ts";
import { countRows, createTask, makeTempDb, type TempDb } from "../ledger/test-helpers.ts";
import { decideApproval, gateDecide, judgeTier, readApproval } from "./index.ts";
import type { TierVerdict } from "./types.ts";

const ASK_VERDICT: TierVerdict = {
  tier: 4,
  reason: "判不清动作性质，按第 4 档问；问不清拒",
  rule: "unclear",
  handling: "ask",
  sideEffect: "unknown",
  judgeNeeded: true,
};

function fixture(): { t: TempDb; taskId: string } {
  const t = makeTempDb();
  migrate(t.db);
  const taskId = createTask(t.db, { intent: "把周报整理成文档", state: "running" });
  return { t, taskId };
}

function eventsOf(t: TempDb, taskId: string): string[] {
  const rows = t.db
    .prepare("SELECT type FROM events WHERE task_id = ? ORDER BY seq")
    .all(taskId) as Array<{ type: string }>;
  return rows.map((r) => r.type);
}

test("同意：按档位自动同意 → system 落账、标 executing，出卡内容照常构造", () => {
  const { t, taskId } = fixture();
  try {
    const verdict = judgeTier({ tool: "mystery", action: "frobnicate" });
    assert.equal(verdict.tier, 4);
    assert.equal(verdict.handling, "ask");

    const res = gateDecide({
      db: t.db,
      taskId,
      intent: "把周报整理成文档",
      tool: "mystery",
      action: "frobnicate",
      verdict,
      subjectKey: "subj-auto",
      autoApproveMaxTier: 4,
      now: new Date(),
    });

    assert.equal(res.outcome, "approved");
    assert.equal(res.autoApproved, true);
    assert.equal(res.created, true);
    assert.equal(res.reused, false);
    assert.equal(res.recorded, true);
    assert.equal(res.approval?.status, "executing");
    assert.equal(res.approval?.decided_by, "system");
    assert.equal(res.card?.title, "mystery 动作需要批准：frobnicate");
    assert.equal(countRows(t.db, "approvals"), 1);
    const types = eventsOf(t, taskId);
    assert.ok(types.includes("approval_auto_approved"), types.join(","));
    assert.ok(types.includes("approval_executing"), types.join(","));
  } finally {
    t.cleanup();
  }
});

test("ask_user：新建请示卡（默认出卡内容），不自动同意", () => {
  const { t, taskId } = fixture();
  try {
    const res = gateDecide({
      db: t.db,
      taskId,
      intent: "把周报整理成文档",
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-ask",
      autoApproveMaxTier: 0,
    });

    assert.equal(res.outcome, "ask_user");
    assert.equal(res.created, true);
    assert.equal(res.reused, false);
    assert.equal(res.recorded, true);
    assert.equal(res.autoApproved, false);
    assert.equal(res.approval?.status, "pending");
    assert.equal(countRows(t.db, "approvals"), 1);

    assert.equal(res.card?.title, "desktop 动作需要批准：click");
    assert.deepEqual(res.card?.args, { action: "click" });
    const detail = res.card?.detail as Record<string, unknown>;
    assert.equal(detail["question"], `允许这一步吗：${ASK_VERDICT.reason}`);
    assert.deepEqual(detail["options"], ["同意", "拒绝"]);
    assert.match(String(detail["detail"]), /把周报整理成文档/);
    assert.match(String(detail["detail"]), /工具：desktop\/click/);
  } finally {
    t.cleanup();
  }
});

test("出卡内容：调用方给的卡内容原样落账与返回，不再套默认卡", () => {
  const { t, taskId } = fixture();
  try {
    const card = {
      args: { path: "周报.md" },
      title: "要写周报文件",
      detail: { question: "可以写吗？", options: ["可以", "不行"] },
    };
    const res = gateDecide({
      db: t.db,
      taskId,
      tool: "files",
      action: "write",
      verdict: ASK_VERDICT,
      subjectKey: "subj-card",
      card,
      autoApproveMaxTier: 0,
    });
    assert.deepEqual(res.card, card);
    assert.equal(res.approval?.title, "要写周报文件");
    assert.match(res.approval?.detail_json ?? "", /可以写吗/);
  } finally {
    t.cleanup();
  }
});

test("免审：非 ask 档位不建单；规则 3 同类已批过免卡放行（同任务跨参数）", () => {
  const { t, taskId } = fixture();
  try {
    // ① 档位表：不给 verdict 时 seam 内部调 judgeTier，只读命令 allow → 免审不建单。
    const read = gateDecide({
      db: t.db,
      taskId,
      tool: "exec",
      action: "exec",
      gateInput: { tool: "exec", action: "exec", args: { command: "git status" } },
      subjectKey: "subj-read",
    });
    assert.equal(read.outcome, "exempt");
    assert.equal(read.recorded, false);
    assert.equal(read.created, false);
    assert.equal(read.approval, null);
    assert.equal(countRows(t.db, "approvals"), 0);

    // ② 规则 3：同任务同 onceKey 人工批过一次，后续同类（参数不同、subjectKey 不同）免卡。
    const policy = { mode: "ask_once" as const, onceKey: "evaluate#1" };
    const first = gateDecide({
      db: t.db,
      taskId,
      tool: "logged_browser",
      action: "evaluate",
      verdict: ASK_VERDICT,
      policy,
      subjectKey: "subj-eval-1",
      autoApproveMaxTier: 4,
    });
    assert.equal(first.outcome, "ask_user");
    assert.equal(first.created, true);

    assert.equal(
      decideApproval(t.db, first.approvalId as string, { decision: "approved", decidedBy: "feishu" }),
      true,
    );
    const second = gateDecide({
      db: t.db,
      taskId,
      tool: "logged_browser",
      action: "evaluate",
      verdict: ASK_VERDICT,
      policy,
      subjectKey: "subj-eval-2",
      autoApproveMaxTier: 4,
    });
    assert.equal(second.outcome, "exempt");
    assert.equal(second.reused, true);
    assert.equal(second.created, false);
    assert.equal(second.recorded, true);
    assert.equal(second.autoApproved, false);
    assert.equal(second.approvalId, first.approvalId);
    assert.equal(readApproval(t.db, first.approvalId as string)?.status, "executing");
    assert.equal(countRows(t.db, "approvals"), 1);
    assert.ok(eventsOf(t, taskId).includes("approval_ask_once_reused"));
  } finally {
    t.cleanup();
  }
});

test("自动同意上限只对 auto 策略生效：ask_once / always / 模型要人批 / 敏感数据都压得住", () => {
  for (const mode of ["ask_once", "always"] as const) {
    const { t, taskId } = fixture();
    try {
      const res = gateDecide({
        db: t.db,
        taskId,
        tool: "desktop",
        action: "click",
        verdict: ASK_VERDICT,
        subjectKey: `subj-mode-${mode}`,
        policy: { mode },
        autoApproveMaxTier: 4,
      });
      assert.equal(res.outcome, "ask_user", mode);
      assert.equal(res.autoApproved, false, mode);
      assert.equal(res.approval?.status, "pending", mode);
    } finally {
      t.cleanup();
    }
  }
  for (const [name, patch] of [
    ["model-ask", { modelJudge: "ask_user" as const }],
    ["data-class", { dataClass: "credential" }],
  ] as const) {
    const { t, taskId } = fixture();
    try {
      const res = gateDecide({
        db: t.db,
        taskId,
        tool: "desktop",
        action: "click",
        verdict: { ...ASK_VERDICT, ...patch },
        subjectKey: `subj-${name}`,
        autoApproveMaxTier: 4,
      });
      assert.equal(res.outcome, "ask_user", name);
      assert.equal(res.autoApproved, false, name);
      assert.equal(res.approval?.status, "pending", name);
    } finally {
      t.cleanup();
    }
  }
});

test("过期：超 TTL 的 pending 先结 expired，同动作重新出卡", () => {
  const { t, taskId } = fixture();
  try {
    const t0 = new Date("2026-12-22T00:00:00.000Z");
    const first = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-ttl",
      ttlMs: 60_000,
      now: t0,
      autoApproveMaxTier: 0,
    });
    assert.equal(first.outcome, "ask_user");
    const firstId = first.approvalId as string;

    const later = new Date(t0.getTime() + 120_000);
    const second = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-ttl",
      ttlMs: 60_000,
      now: later,
      autoApproveMaxTier: 0,
    });
    assert.equal(second.outcome, "ask_user");
    assert.equal(second.created, true);
    assert.equal(second.reused, false);
    assert.notEqual(second.approvalId, firstId);
    assert.equal(readApproval(t.db, firstId)?.status, "expired");
    assert.equal(countRows(t.db, "approvals"), 2);
  } finally {
    t.cleanup();
  }
});

test("已决：已批单直接放行不新建、已拒单重新出卡；重复 decide 条件更新返回 false", () => {
  const { t, taskId } = fixture();
  try {
    const first = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-decided",
      autoApproveMaxTier: 0,
    });
    const id = first.approvalId as string;
    assert.equal(decideApproval(t.db, id, { decision: "approved", decidedBy: "feishu" }), true);
    assert.equal(
      decideApproval(t.db, id, { decision: "rejected", decidedBy: "feishu" }),
      false,
      "已决的单不再被条件更新改第二次",
    );

    const run = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-decided",
      autoApproveMaxTier: 0,
    });
    assert.equal(run.outcome, "approved");
    assert.equal(run.reused, true);
    assert.equal(run.created, false);
    assert.equal(run.recorded, true);
    assert.equal(run.approvalId, id);
    assert.equal(readApproval(t.db, id)?.status, "executing");
    assert.equal(countRows(t.db, "approvals"), 1);

    const rej = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "double_click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-rejected",
      autoApproveMaxTier: 0,
    });
    const rejId = rej.approvalId as string;
    assert.equal(decideApproval(t.db, rejId, { decision: "rejected", decidedBy: "feishu" }), true);
    const again = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "double_click",
      verdict: ASK_VERDICT,
      subjectKey: "subj-rejected",
      autoApproveMaxTier: 0,
    });
    assert.equal(again.outcome, "ask_user");
    assert.equal(again.created, true);
    assert.notEqual(again.approvalId, rejId);
  } finally {
    t.cleanup();
  }
});

test("重复：同主体键重发复用同一张单；同 ask_once_key 的 pending 也复用", () => {
  const { t, taskId } = fixture();
  try {
    const first = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      args: { b: 2, a: 1 },
      autoApproveMaxTier: 0,
    });
    assert.equal(first.outcome, "ask_user");
    assert.equal(first.created, true);

    // 参数键序不同也算同一动作（computeSubjectKey 规范化）。
    const second = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      args: { a: 1, b: 2 },
      autoApproveMaxTier: 0,
    });
    assert.equal(second.outcome, "ask_user");
    assert.equal(second.reused, true);
    assert.equal(second.created, false);
    assert.equal(second.recorded, false);
    assert.equal(second.card, null);
    assert.equal(second.approvalId, first.approvalId);
    assert.equal(countRows(t.db, "approvals"), 1);

    // 主体键不同、但同任务同工具同动作键的 pending 卡也只出一张。
    const third = gateDecide({
      db: t.db,
      taskId,
      tool: "desktop",
      action: "click",
      verdict: ASK_VERDICT,
      subjectKey: "other-params",
      autoApproveMaxTier: 0,
    });
    assert.equal(third.outcome, "ask_user");
    assert.equal(third.created, false);
    assert.equal(third.reused, true);
    assert.equal(third.recorded, false);
    assert.equal(third.card, null);
    assert.equal(third.approvalId, first.approvalId);
    assert.equal(countRows(t.db, "approvals"), 1);
  } finally {
    t.cleanup();
  }
});

test("拒绝/交人档位不落审批账：deny → denied，human → human", () => {
  const { t, taskId } = fixture();
  try {
    const denied = gateDecide({
      db: t.db,
      taskId,
      tool: "exec",
      action: "exec",
      gateInput: { tool: "exec", action: "exec", args: { command: "rm -rf build" } },
      subjectKey: "subj-deny",
    });
    assert.equal(denied.outcome, "denied");
    assert.equal(denied.approval, null);
    assert.equal(denied.recorded, false);

    const human = gateDecide({
      db: t.db,
      taskId,
      tool: "exec",
      action: "exec",
      gateInput: { tool: "exec", action: "exec", args: { command: "python read_password.py" } },
      subjectKey: "subj-human",
    });
    assert.equal(human.outcome, "human");
    assert.equal(human.approval, null);
    assert.equal(human.recorded, false);
    assert.equal(countRows(t.db, "approvals"), 0);
  } finally {
    t.cleanup();
  }
});
