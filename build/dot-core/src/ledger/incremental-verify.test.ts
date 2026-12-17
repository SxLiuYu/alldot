/**
 * src/ledger/incremental-verify.test.ts —— 增量账本校验的边界。
 * 钉住：新增事件不误报、改/删新事件立刻发现、改步骤行立刻发现、
 * 旧事件被改要等下一轮全量重查（安全边界写清楚）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { beginStep, endStep, migrate, appendEvent } from "./index.ts";
import { IncrementalLedgerVerifier } from "./incremental-verify.ts";
import { createTask, makeTempDb } from "./test-helpers.ts";

test("增量校验：新增合法事件仍 ok；改新事件立刻发现", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const v = new IncrementalLedgerVerifier(t.db);
    assert.equal(v.verify().ok, true);

    const ev = appendEvent(t.db, { type: "test_event", payload: { a: 1 } });
    assert.equal(v.verify().ok, true, "新增事件照常通过");

    t.db.prepare("UPDATE events SET payload_json = ? WHERE seq = ?").run('{"a":2}', ev.seq);
    const bad = v.verify();
    assert.equal(bad.ok, false);
    assert.equal(bad.chain.ok, false);
    assert.equal(bad.chain.brokenAt, ev.seq);
  } finally {
    t.cleanup();
  }
});

test("增量校验：旧事件被改要等全量重查周期才抓得住（明确的安全边界）", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    let nowMs = 1_000_000;
    const v = new IncrementalLedgerVerifier(t.db, { now: () => nowMs, fullEveryMs: 1000 });
    const first = appendEvent(t.db, { type: "old_event", payload: { a: 1 } });
    appendEvent(t.db, { type: "old_event", payload: { a: 2 } });
    assert.equal(v.verify().ok, true, "首次全量通过");

    appendEvent(t.db, { type: "new_event", payload: { a: 3 } });
    t.db.prepare("UPDATE events SET payload_json = ? WHERE seq = ?").run('{"a":99}', first.seq);
    assert.equal(v.verify().ok, true, "增量轮不重算旧事件");

    nowMs += 1001;
    assert.equal(v.verify().ok, false, "过了全量周期，旧事件被改必须抓到");
  } finally {
    t.cleanup();
  }
});

test("增量校验：尾部事件被删立刻发现", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const ev = appendEvent(t.db, { type: "only_event", payload: {} });
    const v = new IncrementalLedgerVerifier(t.db);
    assert.equal(v.verify().ok, true);
    t.db.prepare("DELETE FROM events WHERE seq = ?").run(ev.seq);
    const bad = v.verify();
    assert.equal(bad.ok, false);
    assert.equal(bad.chain.ok, false);
  } finally {
    t.cleanup();
  }
});

test("增量校验：步骤行被改不用新事件也能抓到", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "跑一下", state: "running" });
    const step = beginStep(t.db, {
      task_id: taskId,
      run_epoch: 0,
      kind: "tool",
      tool: "practice",
      subject_key: `k_${taskId}`,
      side_effect: "replayable",
      tier: 2,
      session_key: `task:${taskId}`,
    });
    endStep(t.db, step.id, { status: "succeeded" });

    const v = new IncrementalLedgerVerifier(t.db);
    assert.equal(v.verify().ok, true);
    t.db.prepare("UPDATE steps SET status = ? WHERE id = ?").run("failed", step.id);
    const bad = v.verify();
    assert.equal(bad.ok, false);
    assert.equal(bad.steps.ok, false);
    assert.equal(bad.steps.issues.some((i) => i.stepId === step.id && i.field === "status"), true);
  } finally {
    t.cleanup();
  }
});
