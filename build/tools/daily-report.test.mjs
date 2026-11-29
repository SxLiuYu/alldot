/**
 * build/tools/daily-report.test.mjs —— 账本日报工具的验收。
 *
 * 钉住：临时账本上汇总出「按日任务/花费/新能力事件计数 + 成功率 + 失败原因 Top」；
 * 账本不存在时友好降级（不算失败）；--json 与 markdown 两种输出等价。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openLedger } from "../dot-core/src/ledger/db.ts";
import { migrate } from "../dot-core/src/ledger/schema.ts";
import { buildDailyReport } from "./daily-report.mjs";

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "dot-daily-report-"));
  const dbPath = join(dir, "dot.db");
  const db = openLedger(dbPath);
  migrate(db);
  return { db, dbPath, cleanup: () => { try { db.close(); } catch { /* 已关 */ } rmSync(dir, { recursive: true, force: true }); } };
}

function insertTask(db, { id, state, reason, createdAt }) {
  db.prepare(
    "INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason, blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens, source, source_ref, run_epoch, created_at, updated_at) VALUES (?, NULL, ?, NULL, '{}', ?, ?, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)",
  ).run(id, `任务 ${id}`, state, reason ?? null, createdAt, createdAt);
}

test("日报：按日汇总任务/花费/新能力事件，成功率与失败原因都在", () => {
  const ledger = makeLedger();
  try {
    const now = new Date();
    const today = now.toISOString();
    const yesterday = new Date(now.getTime() - 24 * 3600_000).toISOString();
    insertTask(ledger.db, { id: "t1", state: "done", reason: "做完了", createdAt: today });
    insertTask(ledger.db, { id: "t2", state: "failed", reason: "到 8 步还没收工", createdAt: today });
    insertTask(ledger.db, { id: "t3", state: "awaiting_approval", reason: null, createdAt: yesterday });
    ledger.db.prepare("INSERT INTO spend_ledger (id, task_id, worker_id, model, input_tokens, output_tokens, created_at) VALUES ('s1','t1','w','m',1000,200,?)").run(today);
    ledger.db.prepare("INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (1, ?, 't1', 'context_compacted', '{}', '0', 'h1')").run(today);
    ledger.db.prepare("INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (2, ?, 't1', 'injection_suspected', '{}', 'h1', 'h2')").run(today);

    const report = buildDailyReport(ledger.dbPath, { days: 7, now });
    assert.equal(report.ok, true);
    assert.match(report.markdown, /alldot 日报（最近 7 天）/);
    assert.match(report.markdown, /done 1 \/ failed 1/);
    assert.match(report.markdown, /成功率 50%/);
    assert.match(report.markdown, /注入话术命中 1 次/);
    assert.match(report.markdown, /上下文压缩 1 次/);
    assert.match(report.markdown, /到 8 步还没收工/);
    assert.equal(report.data.totals.tokens, 1200);
  } finally {
    ledger.cleanup();
  }
});

test("日报：账本不存在时友好降级；没有已完结任务时成功率不编造", () => {
  const missing = buildDailyReport(join(tmpdir(), "nope", "missing.db"), { days: 3 });
  assert.equal(missing.ok, false);
  assert.match(missing.markdown, /账本不存在/);

  const ledger = makeLedger();
  try {
    insertTask(ledger.db, { id: "t9", state: "running", reason: null, createdAt: new Date().toISOString() });
    const report = buildDailyReport(ledger.dbPath, { days: 7 });
    assert.equal(report.data.totals.successRate, null);
    assert.match(report.markdown, /没有已完结任务/);
  } finally {
    ledger.cleanup();
  }
});
