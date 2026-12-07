/**
 * src/selfimprove/health.test.ts —— 部署后健康回看的验收。
 *
 * 要钉住的事：
 * 1. 阈值边界：doneRate 正好 -0.10、avgSteps 正好 +20% 都算退步；差一点不算；
 * 2. 未到期不返回；已 resolved 不再返回；坏 JSON 跳过；同一 patch 只认一条 pending；
 * 3. 回退时出一张 question 审批卡，regressed + resolved 两条事件都在；
 * 4. 没退步时记 ok + resolved，不建审批卡。
 * 全部用临时账本，不碰真实 ~/.allbot。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { appendEvent, migrate } from "../ledger/index.ts";
import { countRows, makeTempDb } from "../ledger/test-helpers.ts";
import {
  findDueHealthCheck,
  HEALTH_DONE_RATE_DROP,
  HEALTH_EVENT_OK,
  HEALTH_EVENT_PENDING,
  HEALTH_EVENT_REGRESSED,
  HEALTH_EVENT_RESOLVED,
  HEALTH_MIN_AGE_MS,
  judgeHealth,
  recordDeployHealth,
  runHealthCheck,
  type HealthBaseline,
} from "./health.ts";

const NOW = new Date("2026-12-02T12:00:00.000Z");
const OLD = new Date(NOW.getTime() - 2 * HEALTH_MIN_AGE_MS);

function baseline(patchId: string, doneRate: number, avgSteps: number, at: Date = OLD): HealthBaseline {
  return { patchId, at: at.toISOString(), doneRate, avgSteps };
}

function recordOn(
  db: Parameters<typeof recordDeployHealth>[0],
  patchId: string,
  doneRate: number,
  avgSteps: number,
  at: Date = OLD,
): void {
  recordDeployHealth(db, { patchId, at, doneRate, avgSteps });
}

test("阈值边界：doneRate 正好 -0.10 算退步，差一点不算", () => {
  const b = baseline("p1", 0.80, 5);
  const hit = judgeHealth(b, { doneRate: 0.80 - HEALTH_DONE_RATE_DROP, avgSteps: 5 });
  assert.equal(hit.regressed, true);
  assert.equal(hit.reasons.length, 1);
  assert.match(hit.reasons[0] ?? "", /doneRate.*0\.10|0\.1000/);

  const miss = judgeHealth(b, { doneRate: 0.80 - 0.0999, avgSteps: 5 });
  assert.equal(miss.regressed, false);
  assert.deepEqual(miss.reasons, []);
});

test("阈值边界：avgSteps 正好 +20% 算退步（当前至少 1 步），差一点不算", () => {
  const b = baseline("p2", 0.90, 5);
  const hit = judgeHealth(b, { doneRate: 0.90, avgSteps: 6 });
  assert.equal(hit.regressed, true);
  assert.equal(hit.reasons.length, 1);
  assert.match(hit.reasons[0] ?? "", /avgSteps.*20%/);

  const miss = judgeHealth(b, { doneRate: 0.90, avgSteps: 5.99 });
  assert.equal(miss.regressed, false);

  // 当前不足 1 步时即使比例很大也不算（避免 0 基线附近的噪音）。
  const tiny = judgeHealth(baseline("p3", 0.9, 0.1), { doneRate: 0.9, avgSteps: 0.99 });
  assert.equal(tiny.regressed, false);
});

test("两条都满足：regressed 只算一次，但 reasons 逐条写清", () => {
  const b = baseline("p4", 0.80, 5);
  const hit = judgeHealth(b, { doneRate: 0.65, avgSteps: 7 });
  assert.equal(hit.regressed, true);
  assert.equal(hit.reasons.length, 2);
  assert.match(hit.reasons[0] ?? "", /doneRate/);
  assert.match(hit.reasons[1] ?? "", /avgSteps/);
});

test("pending 事件形状：patch_id / at / done_rate / avg_steps", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    recordOn(t.db, "p5", 0.75, 4.25, OLD);
    const row = t.db
      .prepare(`SELECT type, payload_json FROM events WHERE type = '${HEALTH_EVENT_PENDING}'`)
      .get() as { type: string; payload_json: string };
    assert.equal(row.type, HEALTH_EVENT_PENDING);
    assert.deepEqual(JSON.parse(row.payload_json), {
      patch_id: "p5",
      at: OLD.toISOString(),
      done_rate: 0.75,
      avg_steps: 4.25,
    });
  } finally {
    t.cleanup();
  }
});

test("未到期不返回", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    recordOn(t.db, "fresh", 0.8, 3, new Date(NOW.getTime() - 3_600_000));
    assert.equal(findDueHealthCheck(t.db, { now: NOW }), null);
    const out = runHealthCheck(t.db, { now: NOW });
    assert.deepEqual(out, { due: false, regressed: false, patchId: null, detail: "没有到期的健康回看" });
    assert.equal(countRows(t.db, "approvals"), 0);
  } finally {
    t.cleanup();
  }
});

test("已 resolved 的 patch 不再返回；同一 patch 只认最早一条 pending", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const older = new Date(NOW.getTime() - 3 * HEALTH_MIN_AGE_MS);
    recordOn(t.db, "done-patch", 0.5, 2, older);
    appendEvent(t.db, { type: HEALTH_EVENT_RESOLVED, ts: NOW.toISOString(), payload: { patch_id: "done-patch" } });
    assert.equal(findDueHealthCheck(t.db, { now: NOW }), null);

    // 同一 patch 两条 pending：取最早一条（基线 0.9/5），不是后写的那条。
    recordOn(t.db, "dup", 0.9, 5, older);
    recordOn(t.db, "dup", 0.1, 99, new Date(older.getTime() + 1000));
    const found = findDueHealthCheck(t.db, { now: NOW });
    assert.equal(found?.patchId, "dup");
    assert.equal(found?.doneRate, 0.9);
    assert.equal(found?.avgSteps, 5);
  } finally {
    t.cleanup();
  }
});

test("坏 JSON 的 pending 跳过", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    appendEvent(t.db, {
      type: HEALTH_EVENT_PENDING,
      ts: OLD.toISOString(),
      payload_json: "{这不是 JSON",
    });
    assert.equal(findDueHealthCheck(t.db, { now: NOW }), null);
    // 坏的那条被跳过，好的那条仍能找到。
    recordOn(t.db, "good", 0.8, 3, OLD);
    assert.equal(findDueHealthCheck(t.db, { now: NOW })?.patchId, "good");
  } finally {
    t.cleanup();
  }
});

test("回退：建 question 审批卡，regressed + resolved 两条事件都在，不自动回滚", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    recordOn(t.db, "bad-patch", 0.90, 5, OLD); // 基线
    // 当前指标：两个任务一个 done 一个 failed，doneRate=0.5（-0.40）；5 步，avgSteps 不变。
    for (const state of ["done", "failed"]) {
      t.db.prepare(
        `INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason,
          blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens,
          source, source_ref, run_epoch, created_at, updated_at)
         VALUES (?, NULL, ?, NULL, '{}', ?, NULL, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)`,
      ).run(`task-${state}`, `任务 ${state}`, state, NOW.toISOString(), NOW.toISOString());
    }
    const out = runHealthCheck(t.db, { now: NOW });
    assert.equal(out.due, true);
    assert.equal(out.regressed, true);
    assert.equal(out.patchId, "bad-patch");
    assert.match(out.detail, /回滚/);

    const apv = t.db
      .prepare("SELECT kind, tier, subject_key, title, detail_json FROM approvals")
      .get() as { kind: string; tier: number; subject_key: string; title: string; detail_json: string };
    assert.equal(apv.kind, "question");
    assert.equal(apv.tier, 3);
    assert.equal(apv.subject_key, "self_health:bad-patch");
    assert.equal(apv.title, "自我优化健康回看：补丁 bad-patch 指标回退");
    const detail = JSON.parse(apv.detail_json) as { suggestion: string; reasons: string[] };
    assert.equal(detail.suggestion, "考虑回滚这次补丁");
    assert.ok(detail.reasons.length > 0);

    for (const type of [HEALTH_EVENT_REGRESSED, HEALTH_EVENT_RESOLVED]) {
      const row = t.db.prepare("SELECT payload_json FROM events WHERE type = ?").get(type) as { payload_json: string };
      assert.equal(JSON.parse(row.payload_json).patch_id, "bad-patch");
    }
    // 回看后再查：已 resolved，不会再到期。
    assert.equal(findDueHealthCheck(t.db, { now: new Date(NOW.getTime() + 3 * HEALTH_MIN_AGE_MS) }), null);
  } finally {
    t.cleanup();
  }
});

test("没退步：记 ok + resolved 两条事件，不建审批", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    recordOn(t.db, "good-patch", 0.90, 5, OLD); // 基线：当前空账本 doneRate=0 会退步，得造一样的数据
    // 造两个 done 任务、5 步，让当前 doneRate=1、avgSteps=2.5 —— 比基线更好。
    for (let i = 0; i < 2; i += 1) {
      const id = `ok-${i}`;
      t.db.prepare(
        `INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason,
          blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens,
          source, source_ref, run_epoch, created_at, updated_at)
         VALUES (?, NULL, ?, NULL, '{}', 'done', NULL, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)`,
      ).run(id, `任务 ${i}`, NOW.toISOString(), NOW.toISOString());
      for (let s = 0; s < 5; s += 1) {
        t.db.prepare(
          `INSERT INTO steps (id, task_id, seq, plan_version, run_epoch, kind, subject_key, side_effect, status)
           VALUES (?, ?, ?, 1, 0, 'tool', ?, 'safe', 'succeeded')`,
        ).run(`step-${i}-${s}`, id, s, `sk-${i}-${s}`);
      }
    }
    const out = runHealthCheck(t.db, { now: NOW });
    assert.equal(out.due, true);
    assert.equal(out.regressed, false);
    assert.equal(out.patchId, "good-patch");
    assert.equal(countRows(t.db, "approvals"), 0);
    for (const type of [HEALTH_EVENT_OK, HEALTH_EVENT_RESOLVED]) {
      const row = t.db.prepare("SELECT payload_json FROM events WHERE type = ?").get(type) as { payload_json: string };
      assert.equal(JSON.parse(row.payload_json).patch_id, "good-patch");
    }
  } finally {
    t.cleanup();
  }
});
