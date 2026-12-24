/**
 * build/tools/jarvis-weekly.test.mjs —— 贾维斯周报只读指标验收。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openLedger } from "../dot-core/src/ledger/db.ts";
import { migrate } from "../dot-core/src/ledger/schema.ts";
import { buildWeeklyReport, formatWeeklyMarkdown } from "./jarvis-weekly.mjs";

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "dot-jarvis-weekly-"));
  const dbPath = join(dir, "dot.db");
  const db = openLedger(dbPath);
  migrate(db);
  return { db, dbPath, cleanup: () => { try { db.close(); } catch { /* 已关 */ } rmSync(dir, { recursive: true, force: true }); } };
}

function insertTask(db, { id, parentId = null, state, reason = null, declared = "{}", createdAt }) {
  db.prepare(
    "INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason, blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens, source, source_ref, run_epoch, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)",
  ).run(id, parentId, `任务 ${id}`, declared, state, reason, createdAt, createdAt);
}

function insertApproval(db, { id, status, createdAt, decidedAt = null }) {
  db.prepare(
    "INSERT INTO approvals (id, task_id, step_id, kind, tier, title, detail_json, subject_key, status, pending_until, created_at, decided_at) VALUES (?, NULL, NULL, 'tool_call', 2, ?, '{}', ?, ?, ?, ?, ?)",
  ).run(id, `审批 ${id}`, `subj_${id}`, status, createdAt, createdAt, decidedAt);
}

function insertEvent(db, seq, ts, taskId, type, payload = {}) {
  db.prepare(
    "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, ?, ?, ?, '0', ?)",
  ).run(seq, ts, taskId, type, JSON.stringify(payload), `h${seq}`);
}

test("周报：主/子失败分类、步数耗尽、审批耗时、延展事件与同工作区重叠", () => {
  const ledger = makeLedger();
  try {
    const now = new Date("2026-12-25T00:00:00.000Z");
    const ts = "2026-12-24T10:00:00.000Z";
    insertTask(ledger.db, { id: "root_done", state: "done", createdAt: ts });
    insertTask(ledger.db, { id: "root_step", state: "failed", reason: "到 40 步还没收工", createdAt: ts });
    insertTask(ledger.db, { id: "sub_step", parentId: "root_done", state: "failed", reason: "子任务失败：到 5 步还没收工；收口摘要：已完成一半", createdAt: ts });
    insertTask(ledger.db, { id: "sub_done", parentId: "root_done", state: "done", createdAt: ts });
    insertTask(ledger.db, { id: "sub_ws", parentId: "root_done", state: "failed", reason: "[needs-input] 缺工作区（workspace_missing）", createdAt: ts });

    insertApproval(ledger.db, { id: "apv_1", status: "executed", createdAt: "2026-12-24T10:00:00.000Z", decidedAt: "2026-12-24T10:30:00.000Z" });
    insertApproval(ledger.db, { id: "apv_2", status: "pending", createdAt: "2026-12-24T20:00:00.000Z" });

    insertEvent(ledger.db, 1, "2026-12-24T11:00:00.000Z", "root_done", "worker_budget_extended", { from: 15, to: 25 });
    // 两个有工作区的任务运行区间重叠
    const ws = JSON.stringify({ workspace: "C:/Users/test/ws" });
    insertTask(ledger.db, { id: "ws_a", state: "done", declared: ws, createdAt: ts });
    insertTask(ledger.db, { id: "ws_b", state: "done", declared: ws, createdAt: ts });
    insertEvent(ledger.db, 2, "2026-12-24T12:00:00.000Z", "ws_a", "task_state_changed", { to: "running" });
    insertEvent(ledger.db, 3, "2026-12-24T12:01:00.000Z", "ws_b", "task_state_changed", { to: "running" });
    insertEvent(ledger.db, 4, "2026-12-24T12:02:00.000Z", "ws_a", "task_state_changed", { to: "done" });
    insertEvent(ledger.db, 5, "2026-12-24T12:03:00.000Z", "ws_b", "task_state_changed", { to: "done" });

    const r = buildWeeklyReport(ledger.db, { now, days: 7 });
    assert.equal(r.tasks.total, 7);
    assert.equal(r.subtasks.done, 1);
    assert.equal(r.subtasks.failed, 2);
    assert.equal(r.subtasks.success_rate_pct, 33.3);
    assert.equal(r.step_limit.root, 1);
    assert.equal(r.step_limit.sub, 1);
    assert.equal(r.step_limit.withWrapup, 1);
    assert.equal(r.failures.root.step_limit, 1);
    assert.equal(r.failures.sub.step_limit, 1);
    assert.equal(r.failures.sub.workspace_missing, 1);
    assert.equal(r.approvals.created, 2);
    assert.equal(r.approvals.pending_now, 1);
    assert.equal(r.approvals.median_decision_minutes, 30);
    assert.equal(r.budget_extended, 1);
    assert.equal(r.workspace_overlap_pairs, 1);

    const md = formatWeeklyMarkdown(r);
    assert.match(md, /Charlie 周报/);
    assert.match(md, /子任务：done 1｜failed 2｜成功率 33\.3%/);
    assert.match(md, /同工作区运行重叠对：1/);
  } finally {
    ledger.cleanup();
  }
});
