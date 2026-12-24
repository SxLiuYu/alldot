/**
 * build/tools/jarvis-pending.test.mjs —— 「需要你」清单只读工具验收。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openLedger } from "../dot-core/src/ledger/db.ts";
import { migrate } from "../dot-core/src/ledger/schema.ts";
import { buildPending, formatPendingMarkdown } from "./jarvis-pending.mjs";

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "dot-jarvis-pending-"));
  const dbPath = join(dir, "dot.db");
  const db = openLedger(dbPath);
  migrate(db);
  return { db, cleanup: () => { try { db.close(); } catch { /* 已关 */ } rmSync(dir, { recursive: true, force: true }); } };
}

function insertTask(db, { id, parentId = null, state, intent = `任务 ${id}`, reason = null, updatedAt }) {
  db.prepare(
    "INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason, blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens, source, source_ref, run_epoch, created_at, updated_at) VALUES (?, ?, ?, NULL, '{}', ?, ?, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)",
  ).run(id, parentId, intent, state, reason, updatedAt, updatedAt);
}

function insertApproval(db, { id, taskId = null, tier = 4, title, status = "pending", createdAt, pendingUntil }) {
  db.prepare(
    "INSERT INTO approvals (id, task_id, step_id, kind, tier, title, detail_json, subject_key, status, pending_until, created_at) VALUES (?, ?, NULL, 'tool_call', ?, ?, '{}', ?, ?, ?, ?)",
  ).run(id, taskId, tier, title, `subj_${id}`, status, pendingUntil, createdAt);
}

test("需要你清单：审批、等人任务、正在办分开列出并带等待时长", () => {
  const ledger = makeLedger();
  try {
    const now = new Date("2026-12-25T00:00:00.000Z");
    insertTask(ledger.db, { id: "task_aaaaaaaa1111", state: "paused", reason: "等你补文件", updatedAt: "2026-12-24T20:00:00.000Z" });
    insertTask(ledger.db, { id: "task_bbbbbbbb2222", state: "running", intent: "整理桌面", updatedAt: "2026-12-24T23:00:00.000Z" });
    insertTask(ledger.db, { id: "task_cccccccc3333", state: "queued", intent: "排队任务", updatedAt: "2026-12-24T23:10:00.000Z" });
    insertTask(ledger.db, { id: "task_dddddddd4444", state: "done", intent: "已完成", updatedAt: "2026-12-24T10:00:00.000Z" });
    insertApproval(ledger.db, {
      id: "apv_555566667777", taskId: "task_aaaaaaaa1111", title: "建日程要动：周会",
      createdAt: "2026-12-24T10:00:00.000Z", pendingUntil: "2026-12-25T10:00:00.000Z",
    });
    insertApproval(ledger.db, {
      id: "apv_999900001111", title: "已批的不列", status: "approved",
      createdAt: "2026-12-24T10:00:00.000Z", pendingUntil: "2026-12-25T10:00:00.000Z",
    });

    const r = buildPending(ledger.db, { now });
    assert.equal(r.counts.approvals, 1);
    assert.equal(r.counts.waiting_tasks, 1);
    assert.equal(r.counts.active_tasks, 2);
    assert.equal(r.approvals[0].short_id, "55556666");
    assert.equal(r.approvals[0].waiting_hours, 14);
    assert.equal(r.waiting_tasks[0].short_id, "aaaaaaaa");
    assert.equal(r.active_tasks[0].state, "running", "running 排在 queued 前面");
    assert.equal(r.active_tasks[1].state, "queued");

    const md = formatPendingMarkdown(r);
    assert.match(md, /等你点头（1）/);
    assert.match(md, /建日程要动：周会/);
    assert.match(md, /卡住等人（1）/);
    assert.match(md, /正在办（2）/);
  } finally {
    ledger.cleanup();
  }
});

test("需要你清单：空账本给出明确空态", () => {
  const ledger = makeLedger();
  try {
    const r = buildPending(ledger.db, { now: new Date("2026-12-25T00:00:00.000Z") });
    assert.deepEqual(r.counts, { approvals: 0, waiting_tasks: 0, active_tasks: 0 });
    assert.match(formatPendingMarkdown(r), /没有要你点头的事/);
  } finally {
    ledger.cleanup();
  }
});
