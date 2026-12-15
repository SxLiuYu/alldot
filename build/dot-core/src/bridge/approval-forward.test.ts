/**
 * src/bridge/approval-forward.test.ts —— 第一批审批闭环的增量验收。
 *
 * 全部用临时账本 + 注入的 decideForward / 卡片发送器；不连真实网关、飞书，
 * 也不读真实账本或凭据。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  appendEvent,
  createApproval,
  createTask,
  getApproval,
  openLedger,
  revokeApproval,
  type ApprovalRow,
} from "../ledger/index.ts";
import {
  createBridgeService,
  mapForwardResponse,
  type BridgeServiceOptions,
  type DecideForward,
} from "./index.ts";
import { approvalLinkQuery } from "./approval-link.ts";
import { makeFixture, type Fixture } from "./test-fixtures.ts";

const GATEWAY_TOKEN = "test-gateway-token";

function writeConfig(fx: Fixture, config: Record<string, unknown>): void {
  mkdirSync(fx.dotDir, { recursive: true });
  writeFileSync(join(fx.dotDir, "config.json"), JSON.stringify(config), "utf8");
}

function start(fx: Fixture, extra: Partial<BridgeServiceOptions> = {}) {
  return createBridgeService({
    port: 0,
    pathOptions: { dotDir: fx.dotDir },
    gatewayToken: GATEWAY_TOKEN,
    upstreamBaseUrl: "http://127.0.0.1:9",
    probeTimeoutMs: 300,
    ...extra,
  });
}

function auth(fx: Fixture): Record<string, string> {
  return { Authorization: `Bearer ${fx.token as string}` };
}

async function answer(
  url: string,
  fx: Fixture,
  id: string,
  decision: "agree" | "reject" = "agree",
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${url}/api/approvals/answer`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...auth(fx) },
    body: JSON.stringify({ id, answer: decision, by: "feishu" }),
  });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

function addApproval(
  fx: Fixture,
  opts: {
    subjectKey: string;
    title: string;
    detail: Record<string, unknown>;
    taskId?: string;
    taskState?: "awaiting_approval" | "done";
    taskDeclared?: unknown;
    now?: Date;
    ttlMs?: number;
  },
): string {
  const db = openLedger(fx.seeded.ledgerPath);
  try {
    let taskId = opts.taskId ?? fx.seeded.taskId;
    if (opts.taskState === "done" || opts.taskDeclared !== undefined) {
      taskId = createTask(db, {
        intent: "专门给测试建的任务",
        state: opts.taskState === "done" ? "done" : "awaiting_approval",
        declared: opts.taskDeclared ?? {},
        source: "test",
      }).id;
    }
    const { approval } = createApproval(db, {
      task_id: taskId,
      tier: 5,
      title: opts.title,
      detail: opts.detail,
      subject_key: opts.subjectKey,
      ...(opts.now === undefined ? {} : { now: opts.now }),
      ...(opts.ttlMs === undefined ? {} : { ttlMs: opts.ttlMs }),
    });
    return approval.id;
  } finally {
    db.close();
  }
}

function readRow(fx: Fixture, id: string): ApprovalRow | null {
  const db = openLedger(fx.seeded.ledgerPath);
  try {
    return getApproval(db, id);
  } finally {
    db.close();
  }
}

function decisionRows(fx: Fixture, id: string): unknown[] {
  const db = openLedger(fx.seeded.ledgerPath);
  try {
    return db.prepare("SELECT * FROM decisions WHERE id = ?").all(`dec_${id}`) as unknown[];
  } finally {
    db.close();
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail("等待推送超时");
}

test("旧行 pending_until 为空：桥按 approvals.ttl_hours 判有效期，31 分钟仍能批", async () => {
  const fx = makeFixture();
  writeConfig(fx, { approvals: { ttl_hours: 2 } });
  const id = addApproval(fx, {
    subjectKey: "old-row-no-pending-until",
    title: "老卡还没过期",
    detail: { question: "还批得了吗" },
    now: new Date(Date.now() - 31 * 60_000),
    ttlMs: 30 * 60_000,
  });
  const db = openLedger(fx.seeded.ledgerPath);
  try {
    db.prepare("UPDATE approvals SET pending_until = '' WHERE id = ?").run(id);
  } finally {
    db.close();
  }
  const service = start(fx);
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, id);
    assert.equal(r.status, 200, `31 分钟的老卡应该还能批：${JSON.stringify(r.body)}`);
    assert.equal(r.body.decision, "agree");
    assert.equal(readRow(fx, id)?.status, "approved");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("转发注入：自我优化卡走网关并写一条 decisions，普通卡仍本地、不调 fake", async () => {
  const fx = makeFixture();
  const calls: Array<Record<string, unknown>> = [];
  const decideForward: DecideForward = async (input) => {
    calls.push(input as unknown as Record<string, unknown>);
    return {
      status: 200,
      body: { ok: true, changed: true, decided: { ok: true }, approval: { status: "approved" } },
    };
  };
  const selfId = addApproval(fx, {
    subjectKey: "self_patch:unit",
    title: "补丁要上机",
    detail: { question: "同意上机吗", proposal_id: "proposal_1", patch_id: "patch_1" },
  });
  const service = start(fx, { decideForward });
  try {
    const { url } = await service.start();
    const self = await answer(url, fx, selfId);
    assert.equal(self.status, 200);
    assert.deepEqual(self.body, { ok: true, decision: "agree", title: "补丁要上机", deployed: true });
    assert.equal(calls.length, 1, "第一次只问一次网关");
    assert.deepEqual(calls[0], { id: selfId, decision: "approved", decidedBy: "feishu" });

    const rows = decisionRows(fx, selfId);
    assert.equal(rows.length, 1, "转发成功只写一条追溯行");
    assert.equal((rows[0] as { decided_by?: string }).decided_by, "feishu");
    assert.equal((rows[0] as { answer?: string }).answer, "agree");

    const again = await answer(url, fx, selfId);
    assert.equal(again.body.ok, true, "转发重复点仍照网关口径回，不重复插追溯行");
    assert.equal(decisionRows(fx, selfId).length, 1, "重复点不重复插");

    const normal = await answer(url, fx, fx.seeded.approvalId);
    assert.deepEqual(normal.body, { ok: true, decision: "agree", title: "要动桌面上的文件" });
    assert.equal(calls.length, 2, "普通卡绝不走转发");
    assert.equal(readRow(fx, fx.seeded.approvalId)?.decided_by, "feishu");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("mapForwardResponse：decided、changed、4xx、5xx 的映射都不透传原文", () => {
  const fx = makeFixture();
  const row = readRow(fx, fx.seeded.approvalId) as ApprovalRow;
  const base = { approval: row, decision: "approved" as const, decidedBy: "feishu" as const };
  try {
    const failed = mapForwardResponse({
      ...base,
      response: { status: 200, body: { decided: { ok: false, reason: "全量测试没过" } } },
    });
    assert.deepEqual(failed.body, {
      ok: false,
      error: "deploy_failed",
      message: "全量测试没过",
      title: "要动桌面上的文件",
    });
    assert.ok(failed.record);

    const deployed = mapForwardResponse({
      ...base,
      response: { status: 200, body: { decided: { ok: true }, changed: true } },
    });
    assert.deepEqual(deployed.body, { ok: true, decision: "agree", title: "要动桌面上的文件", deployed: true });

    const already = mapForwardResponse({
      ...base,
      response: { status: 200, body: { ok: true, changed: false } },
    });
    assert.deepEqual(already.body, {
      ok: false,
      error: "already_decided",
      message: "已经处理过了",
      title: "要动桌面上的文件",
    });
    assert.equal(already.record, undefined);

    const clientError = mapForwardResponse({
      ...base,
      response: { status: 409, body: { error: "calendar_unspecified", message: "没写日历" } },
    });
    assert.equal(clientError.body.error, "calendar_unspecified");
    assert.equal(clientError.record, undefined);

    const serverError = mapForwardResponse({
      ...base,
      response: { status: 503, body: { message: "上游炸了" } },
    });
    assert.deepEqual(serverError.body, {
      ok: false,
      error: "gateway_error",
      message: "上游炸了",
      title: "要动桌面上的文件",
    });
  } finally {
    fx.cleanup();
  }
});

test("传输异常：网关已落账时按账本回，不回「没生效」", async () => {
  const fx = makeFixture();
  const selfId = addApproval(fx, {
    subjectKey: "self_patch:transport",
    title: "网关落账了但回包丢了",
    detail: { question: "同意", proposal_id: "proposal_2", patch_id: "patch_2" },
  });
  const decideForward: DecideForward = async () => {
    const db = openLedger(fx.seeded.ledgerPath);
    try {
      // 模拟网关已经把审批写进同一份账本，随后连接断开。
      db.prepare("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?")
        .run(new Date().toISOString(), selfId);
    } finally {
      db.close();
    }
    throw new Error("ECONNRESET");
  };
  const service = start(fx, { decideForward });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, selfId);
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.decision, "agree");
    assert.equal(String(r.body.message ?? "").includes("没生效"), false);
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("传输异常且仍是 pending：自我优化卡回 503，不落账", async () => {
  const fx = makeFixture();
  const selfId = addApproval(fx, {
    subjectKey: "self_patch:down",
    title: "网关没起来",
    detail: { question: "同意", proposal_id: "proposal_3", patch_id: "patch_3" },
  });
  const service = start(fx, { decideForward: async () => { throw new Error("ECONNREFUSED"); } });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, selfId);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "gateway_unreachable");
    assert.match(r.body.message, /没有生效/);
    assert.equal(readRow(fx, selfId)?.status, "pending");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("慢路径：补丁卡先回 pending，后台结束后推上机成功/失败", async () => {
  for (const ok of [true, false]) {
    const fx = makeFixture();
    writeConfig(fx, { notify: { enabled: true, poll_sec: 10 } });
    const sent: string[] = [];
    const id = addApproval(fx, {
      subjectKey: `self_patch:slow:${ok}`,
      title: "慢路径补丁卡",
      detail: { question: "同意", proposal_id: `proposal_${ok}`, patch_id: `patch_${ok}` },
    });
    const service = start(fx, {
      approvalCardSender: async (text) => {
        sent.push(text);
        return { ok: true, detail: "已发" };
      },
      decideForward: async () => ({
        status: 200,
        body: ok
          ? { ok: true, changed: true, decided: { ok: true } }
          : { ok: true, changed: true, decided: { ok: false, reason: "全量测试没过" } },
      }),
    });
    try {
      const { url } = await service.start();
      const r = await answer(url, fx, id);
      assert.equal(r.status, 200);
      assert.equal(r.body.pending, true, "有推送时先回 pending，不回已同意");
      assert.equal(r.body.deployed, undefined);
      const expected = ok ? "已批准，没拿到上机结果" : "补丁上机失败：全量测试没过";
      await waitFor(() => sent.some((t) => t.includes(expected)));
      assert.equal(decisionRows(fx, id).length, 1);
    } finally {
      await service.stop();
      fx.cleanup();
    }
  }
});

test("没有推送时继续等网关，慢路径不回 pending", async () => {
  const fx = makeFixture();
  const id = addApproval(fx, {
    subjectKey: "self_patch:no-notify",
    title: "没有 notify",
    detail: { question: "同意", proposal_id: "proposal_4", patch_id: "patch_4" },
  });
  const service = start(fx, {
    decideForward: async () => ({
      status: 200,
      body: { ok: true, changed: true, decided: { ok: true } },
    }),
  });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, id);
    assert.equal(r.body.pending, undefined);
    assert.equal(r.body.deployed, true);
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("提案卡（第一张）也走慢路径：先回 pending，后台推「补丁已生成」或「没能变成补丁」（2026-12-15 真机）", async () => {
  for (const ok of [true, false]) {
    const fx = makeFixture();
    writeConfig(fx, { notify: { enabled: true, poll_sec: 10 } });
    const sent: string[] = [];
    const id = addApproval(fx, {
      subjectKey: "self_proposal:slow-first",
      title: "自我优化提案：email.imap.timeout_seconds",
      detail: { proposal_id: "prop_slow_first", kind: "config", target: "email.imap.timeout_seconds" },
    });
    const service = start(fx, {
      approvalCardSender: async (text) => {
        sent.push(text);
        return { ok: true, detail: "已发" };
      },
      decideForward: async () => ({
        status: 200,
        body: ok
          ? { ok: true, changed: true, decided: { ok: true, reason: "补丁已生成" } }
          : { ok: true, changed: true, decided: { ok: false, reason: "目标改不了：只允许改代码文件" } },
      }),
    });
    try {
      const { url } = await service.start();
      const r = await answer(url, fx, id);
      assert.equal(r.status, 200);
      assert.equal(r.body.pending, true, "提案卡也先回 pending");
      assert.equal(r.body.deployed, undefined, "第一张卡还没到上机，不许报 deployed");
      const expected = ok ? "已经写成补丁并通过测试" : "这条建议没能变成补丁：目标改不了";
      await waitFor(() => sent.some((t) => t.includes(expected)));
      // 失败时绝不能把它说成「上机失败」或「已上机」。
      assert.equal(sent.some((t) => t.includes("上机失败")), false);
      assert.equal(sent.some((t) => t.includes("上机成功")), false);
      assert.equal(decisionRows(fx, id).length, 1);
    } finally {
      await service.stop();
      fx.cleanup();
    }
  }
});

test("mapForwardResponse：提案卡与上机卡用不同的结果字段，不混用 deploy_*", () => {
  const fx = makeFixture();
  const patchRow = readRow(fx, fx.seeded.approvalId) as ApprovalRow;
  const proposalId = addApproval(fx, {
    subjectKey: "self_proposal:map-distinct",
    title: "自我优化提案：x",
    detail: { proposal_id: "prop_map", kind: "code", target: "build/dot-core/src/x.ts" },
  });
  const proposalRow = readRow(fx, proposalId) as ApprovalRow;
  try {
    const base = { decision: "approved" as const, decidedBy: "feishu" as const };
    const patchOk = mapForwardResponse({
      ...base,
      approval: proposalRow,
      response: { status: 200, body: { decided: { ok: true } } },
    });
    assert.deepEqual(patchOk.body, { ok: true, decision: "agree", title: "自我优化提案：x", patch_ready: true });

    const patchFail = mapForwardResponse({
      ...base,
      approval: proposalRow,
      response: { status: 200, body: { decided: { ok: false, reason: "模型没给出可用的 diff" } } },
    });
    assert.equal(patchFail.body.error, "patch_failed", "提案卡失败不是 deploy_failed");
    assert.equal(patchFail.body.message, "模型没给出可用的 diff");

    // 上机卡（第二张）的映射逐字不变。
    const deployOk = mapForwardResponse({
      ...base,
      approval: { ...patchRow, subject_key: "self_patch:p1", detail_json: JSON.stringify({ patch_id: "p1" }) },
      response: { status: 200, body: { decided: { ok: true } } },
    });
    assert.deepEqual(deployOk.body, { ok: true, decision: "agree", title: patchRow.title, deployed: true });
    const deployFail = mapForwardResponse({
      ...base,
      approval: { ...patchRow, subject_key: "self_patch:p1", detail_json: JSON.stringify({ patch_id: "p1" }) },
      response: { status: 200, body: { decided: { ok: false, reason: "全量测试没过" } } },
    });
    assert.equal(deployFail.body.error, "deploy_failed");
  } finally {
    fx.cleanup();
  }
});

test("POST /api/approvals/resend：过滤过期与终态，没卡片发送器回 503", async () => {
  const fx = makeFixture();
  writeConfig(fx, { notify: { enabled: true, poll_sec: 10 } });
  const validId = addApproval(fx, {
    subjectKey: "resend-valid",
    title: "还能批",
    detail: { question: "同意吗" },
  });
  const expiredId = addApproval(fx, {
    subjectKey: "resend-expired",
    title: "过期了",
    detail: { question: "早过期" },
    now: new Date(Date.now() - 3 * 3600_000),
    ttlMs: 30 * 60_000,
  });
  const terminalId = addApproval(fx, {
    subjectKey: "resend-terminal",
    title: "任务已经做完",
    detail: { question: "不用批了" },
    taskState: "done",
  });
  const cards: string[] = [];
  const service = start(fx, {
    approvalCardSender: async (_text, card) => {
      cards.push(JSON.stringify(card ?? {}));
      return { ok: true, detail: "已发" };
    },
  });
  try {
    const { url } = await service.start();
    cards.length = 0;
    const res = await fetch(`${url}/api/approvals/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth(fx) },
      body: "{}",
    });
    const resBody = (await res.json()) as Record<string, unknown>;
    assert.equal(res.status, 200, `resend 失败：${JSON.stringify(resBody)}`);
    assert.deepEqual(resBody, { ok: true, sent: 2 }, "夹具里那张待批卡也要重发");
    assert.equal(cards.length, 2);
    const allCards = cards.join("\n");
    assert.match(allCards, new RegExp(validId));
    assert.equal(allCards.includes(expiredId), false, "过期卡不重发");
    assert.equal(allCards.includes(terminalId), false, "任务终态的卡不重发");

    await answer(url, fx, validId);
    await answer(url, fx, fx.seeded.approvalId);
    cards.length = 0;
    const empty = await fetch(`${url}/api/approvals/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth(fx) },
      body: "{}",
    });
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { ok: true, sent: 0 });
    assert.equal(cards.length, 0);
  } finally {
    await service.stop();
    fx.cleanup();
  }

  const webhookOnly = makeFixture();
  writeConfig(webhookOnly, {
    notify: {
      enabled: true,
      feishu_webhook: "http://127.0.0.1:9/hook",
      poll_sec: 10,
    },
  });
  const webhookService = start(webhookOnly);
  try {
    const { url } = await webhookService.start();
    const res = await fetch(`${url}/api/approvals/resend`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...auth(webhookOnly) },
      body: "{}",
    });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), {
      ok: false,
      error: "push_not_ready",
      message: "推送没开，发不出来",
    });
  } finally {
    await webhookService.stop();
    webhookOnly.cleanup();
  }
});

test("慢路径：网关回包丢了但账本已落账，最近是 self_deploy_failed → 推失败文案", async () => {
  const fx = makeFixture();
  writeConfig(fx, { notify: { enabled: true, poll_sec: 10 } });
  const sent: string[] = [];
  const id = addApproval(fx, {
    subjectKey: "self_patch:deploy_failed",
    title: "补丁上机",
    detail: { question: "同意", proposal_id: "proposal_fail", patch_id: "patch_fail" },
  });
  const service = start(fx, {
    approvalCardSender: async (text) => {
      sent.push(text);
      return { ok: true, detail: "已发" };
    },
    decideForward: async () => {
      const db = openLedger(fx.seeded.ledgerPath);
      try {
        db.prepare("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?")
          .run(new Date().toISOString(), id);
        appendEvent(db, {
          task_id: fx.seeded.taskId,
          type: "self_deploy_failed",
          payload: { patch_id: "patch_fail", reason: "备份失败" },
        });
      } finally {
        db.close();
      }
      throw new Error("ECONNRESET");
    },
  });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, id);
    assert.equal(r.body.pending, true);
    await waitFor(() => sent.some((t) => t.includes("补丁上机失败：备份失败")));
    assert.equal(decisionRows(fx, id).length, 1, "已落账也要补追溯行");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("agenda 建日程审批会转网关，并把网关结论带回桥响应", async () => {
  const fx = makeFixture();
  let calls = 0;
  const id = addApproval(fx, {
    subjectKey: "agenda:create",
    title: "建日程需要批准",
    detail: { question: "同意吗", action: "feishu.create" },
    taskDeclared: { kind: "agenda" },
  });
  const service = start(fx, {
    decideForward: async (input) => {
      calls += 1;
      assert.equal(input.id, id);
      return { status: 200, body: { ok: true, changed: true, decided: { ok: true } } };
    },
  });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, id);
    assert.equal(calls, 1, "建日程审批要转网关");
    assert.equal(r.status, 200);
    assert.equal(r.body.deployed, true);
    assert.equal(r.body.pending, undefined);
    assert.equal(readRow(fx, id)?.status, "pending", "网关落账不改本地审批行");
    assert.equal(decisionRows(fx, id).length, 1, "网关已落账要有追溯");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("agenda 转发只认建日程：发消息类审批不转网关", async () => {
  const fx = makeFixture();
  let calls = 0;
  const id = addApproval(fx, {
    subjectKey: "agenda:send_message",
    title: "日程里发消息",
    detail: { question: "同意吗", action: "send_message", tool: "feishu" },
    taskDeclared: { kind: "agenda" },
  });
  const service = start(fx, { decideForward: async () => { calls += 1; return { status: 200, body: { ok: true, changed: true } }; } });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, id);
    assert.equal(calls, 0, "发消息类审批不能转网关");
    assert.equal(r.body.decision, "agree");
    assert.equal(readRow(fx, id)?.status, "approved");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});

test("/a/ 链接页：补丁卡 pending 页 + agenda 5xx 回落本地", async () => {
  const fx = makeFixture();
  writeConfig(fx, { notify: { enabled: true, poll_sec: 10 } });
  const patchId = addApproval(fx, {
    subjectKey: "link:self_patch",
    title: "链接页补丁卡",
    detail: { question: "同意", proposal_id: "proposal_link", patch_id: "patch_link" },
  });
  const service = start(fx, {
    approvalCardSender: async () => ({ ok: true, detail: "已发" }),
    decideForward: async () => ({ status: 200, body: { ok: true, changed: true, decided: { ok: true } } }),
  });
  try {
    const { url } = await service.start();
    const q = approvalLinkQuery({ approvalId: patchId, decision: "agree", secret: fx.token as string, now: new Date() });
    assert.ok(q);
    const res = await fetch(`${url}/a/${patchId}${q}`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /已提交，网关正在处理/);
  } finally {
    await service.stop();
    fx.cleanup();
  }

  const agendaFx = makeFixture();
  const agendaId = addApproval(agendaFx, {
    subjectKey: "link:agenda_create",
    title: "链接页日程卡",
    detail: { question: "同意", action: "feishu.create" },
    taskDeclared: { kind: "agenda" },
  });
  const agendaService = start(agendaFx, {
    decideForward: async () => ({ status: 503, body: { message: "网关炸了" } }),
  });
  try {
    const { url } = await agendaService.start();
    const q = approvalLinkQuery({ approvalId: agendaId, decision: "agree", secret: agendaFx.token as string, now: new Date() });
    const res = await fetch(`${url}/a/${agendaId}${q}`);
    assert.equal(res.status, 200);
    assert.match(await res.text(), /已同意/);
    assert.equal(readRow(agendaFx, agendaId)?.status, "approved");
  } finally {
    await agendaService.stop();
    agendaFx.cleanup();
  }
});

test("DOT_CORE_LEDGER 与桥账本不一致：/api 和 /a/ 都回 503 且不落本地账", async () => {
  const fx = makeFixture();
  const id = addApproval(fx, {
    subjectKey: "mismatch:self_patch",
    title: "账本分叉的补丁卡",
    detail: { question: "同意", proposal_id: "proposal_mismatch", patch_id: "patch_mismatch" },
  });
  const previous = process.env.DOT_CORE_LEDGER;
  process.env.DOT_CORE_LEDGER = join(fx.dir, "other-ledger.db");
  const service = start(fx, {
    decideForward: async () => ({ status: 200, body: { ok: true, changed: true } }),
  });
  try {
    const { url } = await service.start();
    const r = await answer(url, fx, id);
    assert.equal(r.status, 503);
    assert.equal(r.body.error, "approval_forward_disabled");
    assert.match(r.body.message, /审批转发已禁用（账本不一致）/);

    const q = approvalLinkQuery({ approvalId: id, decision: "agree", secret: fx.token as string, now: new Date() });
    const page = await fetch(`${url}/a/${id}${q}`);
    assert.equal(page.status, 503);
    assert.match(await page.text(), /审批转发已禁用（账本不一致）/);
    assert.equal(readRow(fx, id)?.status, "pending");
  } finally {
    await service.stop();
    if (previous === undefined) delete process.env.DOT_CORE_LEDGER;
    else process.env.DOT_CORE_LEDGER = previous;
    fx.cleanup();
  }
});

test("/a/ 链接页：已撤销的卡显示「已经处理过了」，不许显示成已同意", async () => {
  const fx = makeFixture();
  const id = addApproval(fx, {
    subjectKey: "link:revoked_patch",
    title: "被撤销的补丁卡",
    detail: { question: "同意", proposal_id: "proposal_revoked", patch_id: "patch_revoked" },
  });
  const db = openLedger(fx.seeded.ledgerPath);
  try {
    revokeApproval(db, id, "任务已取消");
  } finally {
    db.close();
  }
  const service = start(fx, { decideForward: async () => ({ status: 200, body: { ok: true, changed: true } }) });
  try {
    const { url } = await service.start();
    const q = approvalLinkQuery({ approvalId: id, decision: "agree", secret: fx.token as string, now: new Date() });
    assert.ok(q);
    const res = await fetch(`${url}/a/${id}${q}`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /已经处理过了/);
    assert.match(html, /已撤销/);
    assert.doesNotMatch(html, /已同意/);
    assert.equal(readRow(fx, id)?.status, "revoked", "撤销状态不能被改回去");
  } finally {
    await service.stop();
    fx.cleanup();
  }
});
