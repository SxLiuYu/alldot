// approval-watch.mjs 的验收：纯函数 + 临时账本，不碰真实账本。
import test from "node:test";
import assert from "node:assert/strict";

import { migrate, openLedger, getTask } from "../dot-core/src/ledger/index.ts";
import { makeTempDb, createTask, createApproval } from "../dot-core/src/ledger/test-helpers.ts";
import { collectPending, humanAge } from "./approval-watch.mjs";

function dbWithApprovals() {
  const t = makeTempDb();
  migrate(t.db);
  const taskId = createTask(t.db, { intent: "测试审批巡检" });
  return { t, taskId, L: {
    listApprovals: (db, filter) => db.prepare(
      `SELECT * FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT ?`,
    ).all(filter.status, filter.limit),
    getTask: (db, id) => getTask(db, id),
  } };
}

test("humanAge：分钟/小时/天三档人话", () => {
  assert.equal(humanAge(NaN), "未知");
  assert.equal(humanAge(-1), "未知");
  assert.equal(humanAge(30_000), "不到 1 分钟");
  assert.equal(humanAge(5 * 60_000), "5 分钟");
  assert.equal(humanAge(90 * 60_000), "1 小时 30 分");
  assert.equal(humanAge(50 * 3_600_000), "2 天 2 小时");
});

test("collectPending：按等待时长倒序，overdue 按 pending_until 判定", async () => {
  const { t, taskId, L } = dbWithApprovals();
  try {
    const now = Date.parse("2026-12-01T04:00:00Z");
    const past = new Date(now - 3 * 3_600_000).toISOString();
    const soon = new Date(now + 3_600_000).toISOString();
    const olderCreated = new Date(now - 4 * 3_600_000).toISOString();
    const newerCreated = new Date(now - 30 * 60_000).toISOString();

    // 久的那个已过期：pending_until 在过去
    createApproval(t.db, { taskId, title: "旧的过期审批", pendingUntil: past, createdAt: olderCreated });
    // 新的没过期
    createApproval(t.db, { taskId, title: "新审批", pendingUntil: soon, createdAt: newerCreated });

    const rows = await collectPending(L, t.db, now);
    assert.equal(rows.length, 2);
    assert.match(rows[0].title, /旧的过期审批/, "等得久的排前面");
    assert.equal(rows[0].overdue, true, "pending_until 过了要标过期");
    assert.match(rows[0].age, /小时|分钟|天/, "age 是人话时长");
    assert.equal(rows[0].taskState, "queued");
    assert.equal(rows[1].overdue, false);
  } finally {
    t.cleanup();
  }
});

test("collectPending：没有待处理审批时返回空数组", async () => {
  const { t, L } = dbWithApprovals();
  try {
    const rows = await collectPending(L, t.db, Date.now());
    assert.equal(rows.length, 0);
  } finally {
    t.cleanup();
  }
});
