/**
 * src/progress/progress.test.ts —— 做事审查（B6）的验收。
 *
 * 五组（施工单验收）：
 * 1. advancing：窗口内出现新产物 → advancing、stall 计数清零；
 * 2. stalled：产物与之前完全一样 → stalled，连续 3 次 → stop，人话原因带次数/步数/工具名；
 * 3. no_data：窗口内无产物不计入 stalled、账本读不到不计入、窗口 <1 步不计入；
 * 4. 连续 3 次 stalled 后借 settleTask 落 paused（不是 done/failed），blocked_on.reason
 *    以 needs_workspace: 开头、state_reason 以「需要你补充信息：」开头；
 * 5. 每次审查落一条 progress_check 事件，payload 字段齐。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  beginStep,
  endStep,
  migrate,
  setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import { createTask, makeTempDb } from "../ledger/test-helpers.ts";
import { settleTask } from "../dispatch/settle.ts";
import {
  PROGRESS_CHECK_INTERVAL,
  PROGRESS_STALL_LIMIT,
  ProgressTracker,
  classifyProgress,
  type ProgressWindowStep,
} from "./index.ts";

/** 落一步：ref 给 null 就是「这一步没产物」。 */
function addStep(db: LedgerDb, taskId: string, seq: number, ref: string | null, tool = "files"): void {
  const step = beginStep(db, {
    task_id: taskId,
    seq,
    run_epoch: 0,
    kind: "tool",
    tool,
    subject_key: `k-${seq}`,
    side_effect: "safe",
  });
  endStep(db, step.id, { status: "succeeded", result_ref: ref });
}

test("做事审查：非审查步直接跳过，审查步间隔是 5", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "审查间隔" });
    const tracker = new ProgressTracker(t.db, taskId);
    assert.equal(PROGRESS_CHECK_INTERVAL, 5);
    assert.equal(PROGRESS_STALL_LIMIT, 3);
    assert.equal(tracker.isCheckStep(4), false);
    assert.equal(tracker.checkAtStep(4), null, "非 5 的倍数不审，返回 null");
    assert.notEqual(tracker.checkAtStep(5), null);
  } finally {
    t.cleanup();
  }
});

test("做事审查：窗口内出现新产物 → advancing，stall 计数清零", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "正常推进" });
    for (let seq = 1; seq <= 5; seq += 1) {
      addStep(t.db, taskId, seq, `ref-${seq}`);
    }
    const tracker = new ProgressTracker(t.db, taskId);
    const first = tracker.checkAtStep(5);
    assert.equal(first?.verdict, "advancing");
    assert.equal(first?.stallCount, 0);
    assert.equal(first?.stop, false);
    // 第二个窗口：又出现此前没有的 ref → 仍 advancing，且 seenRefs 累积（旧 ref 不算新）
    for (let seq = 6; seq <= 10; seq += 1) {
      addStep(t.db, taskId, seq, seq <= 8 ? `ref-${seq}` : "ref-1");
    }
    const second = tracker.checkAtStep(10);
    assert.equal(second?.verdict, "advancing");
    assert.equal(second?.stallCount, 0);
    assert.deepEqual(second?.eventSeq !== null, true);
  } finally {
    t.cleanup();
  }
});

test("做事审查：产物与之前完全一样 → stalled；连续 3 次 → stop，原因说人话", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "原地空转" });
    const tracker = new ProgressTracker(t.db, taskId);
    // 窗口 1（步 1-5）：第一次见到 ref， advancing
    for (let seq = 1; seq <= 5; seq += 1) addStep(t.db, taskId, seq, "same-ref", "feishu");
    assert.equal(tracker.checkAtStep(5)?.verdict, "advancing");
    // 窗口 2、3：ref 与之前完全一样（工具不一样，考工具名进摘要）
    for (let seq = 6; seq <= 10; seq += 1) addStep(t.db, taskId, seq, "same-ref", "files read");
    const s2 = tracker.checkAtStep(10);
    assert.equal(s2?.verdict, "stalled");
    assert.equal(s2?.stallCount, 1);
    assert.equal(s2?.stop, false);
    for (let seq = 11; seq <= 15; seq += 1) addStep(t.db, taskId, seq, "same-ref", "feishu");
    const s3 = tracker.checkAtStep(15);
    assert.equal(s3?.verdict, "stalled");
    assert.equal(s3?.stallCount, 2);
    assert.equal(s3?.stop, false);
    // 窗口 4：第 3 次 stalled → stop，人话原因
    for (let seq = 16; seq <= 20; seq += 1) addStep(t.db, taskId, seq, "same-ref", "files read");
    const s4 = tracker.checkAtStep(20);
    assert.equal(s4?.verdict, "stalled");
    assert.equal(s4?.stallCount, 3);
    assert.equal(s4?.stop, true);
    assert.match(s4?.reason ?? "", /^连续 3 次审查（共 \d+ 步）没有新产物：/);
    assert.match(s4?.reason ?? "", /最后 5 步的产物内容与之前完全一样/);
    assert.match(s4?.reason ?? "", /files read/);
    assert.match(s4?.reason ?? "", /same-ref/);
  } finally {
    t.cleanup();
  }
});

test("做事审查：窗口内无产物 / 账本读不到 / 空窗口 → no_data，不计入 stalled", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "只读任务" });
    const tracker = new ProgressTracker(t.db, taskId);
    // 全是没产物的步（result_ref 全空）：no_data，stall 不涨
    for (let seq = 1; seq <= 5; seq += 1) addStep(t.db, taskId, seq, null, "files read");
    const nd = tracker.checkAtStep(5);
    assert.equal(nd?.verdict, "no_data");
    assert.equal(nd?.stallCount, 0);
    assert.equal(nd?.stop, false);
    // 就算之前已经有 stalled 计数，no_data 也不清零也不加一
    for (let seq = 6; seq <= 10; seq += 1) addStep(t.db, taskId, seq, "r1");
    assert.equal(tracker.checkAtStep(10)?.stallCount, 0, "第一次见到 r1 → advancing 清零");
    for (let seq = 11; seq <= 15; seq += 1) addStep(t.db, taskId, seq, "r1");
    assert.equal(tracker.checkAtStep(15)?.stallCount, 1);
    for (let seq = 16; seq <= 20; seq += 1) addStep(t.db, taskId, seq, null);
    assert.equal(tracker.checkAtStep(20)?.stallCount, 1, "no_data 不加一");
    for (let seq = 21; seq <= 25; seq += 1) addStep(t.db, taskId, seq, "r1");
    const s3 = tracker.checkAtStep(25);
    assert.equal(s3?.stallCount, 2);
    assert.equal(s3?.stop, false);
    // 空窗口（<1 步）：no_data
    assert.equal(classifyProgress([] as ProgressWindowStep[], new Set()).verdict, "no_data");
    // 账本读不到：no_data，不抛
    const broken = new ProgressTracker(
      { prepare: () => { throw new Error("boom"); } } as unknown as LedgerDb,
      taskId,
    );
    const brokenOut = broken.checkAtStep(5);
    assert.equal(brokenOut?.verdict, "no_data");
    assert.equal(brokenOut?.stop, false);
  } finally {
    t.cleanup();
  }
});

test("做事审查：连续 3 次 stalled 停下来 → settleTask 落 paused + blocked_on(needs_workspace:)", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "空转到停" });
    setTaskState(t.db, taskId, "running", { expect: ["queued"] });
    const tracker = new ProgressTracker(t.db, taskId);
    for (let seq = 1; seq <= 5; seq += 1) addStep(t.db, taskId, seq, "same-ref");
    tracker.checkAtStep(5);
    for (let seq = 6; seq <= 10; seq += 1) addStep(t.db, taskId, seq, "same-ref");
    tracker.checkAtStep(10);
    for (let seq = 11; seq <= 15; seq += 1) addStep(t.db, taskId, seq, "same-ref");
    tracker.checkAtStep(15);
    for (let seq = 16; seq <= 20; seq += 1) addStep(t.db, taskId, seq, "same-ref");
    const stop = tracker.checkAtStep(20);
    assert.equal(stop?.stop, true);
    // 工人把 reason 拼上 [needs-input] 借会话 error 通道传上来（local-worker 的接法）
    const error = `[needs-input] ${stop?.reason ?? ""}`;
    const report = settleTask(t.db, taskId, { errorReason: error });
    assert.equal(report.outcome, "paused", "stall 落 paused，不是 done/failed");
    const task = t.db.prepare("SELECT state, state_reason, blocked_on_json FROM tasks WHERE id = ?").get(taskId) as {
      state?: string;
      state_reason?: string;
      blocked_on_json?: string;
    };
    assert.equal(task.state, "paused");
    const blocked = JSON.parse(task.blocked_on_json ?? "null") as { type?: string; reason?: string };
    assert.equal(blocked.type, "human");
    assert.match(blocked.reason ?? "", /^needs_workspace:连续 3 次审查/);
    assert.match(blocked.reason ?? "", /没在推进，停下来问你。$/);
    assert.match(task.state_reason ?? "", /^需要你补充信息：连续 3 次审查/);
    assert.doesNotMatch(task.state_reason ?? "", /需要你补充文件夹/);
  } finally {
    t.cleanup();
  }
});

test("做事审查：每次审查落一条 progress_check 事件，payload 齐", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const taskId = createTask(t.db, { intent: "留痕" });
    for (let seq = 1; seq <= 5; seq += 1) addStep(t.db, taskId, seq, `ref-${seq}`);
    const tracker = new ProgressTracker(t.db, taskId);
    const out = tracker.checkAtStep(5);
    assert.notEqual(out?.eventSeq, null);
    const rows = t.db
      .prepare("SELECT type, payload_json FROM events WHERE task_id = ? AND type = 'progress_check' ORDER BY seq")
      .all(taskId) as Array<{ type: string; payload_json?: string }>;
    assert.equal(rows.length, 1);
    const payload = JSON.parse(rows[0]?.payload_json ?? "{}") as Record<string, unknown>;
    assert.equal(payload["verdict"], "advancing");
    assert.equal(payload["window_from_seq"], 1);
    assert.equal(payload["window_to_seq"], 5);
    assert.ok(Array.isArray(payload["new_refs"]) && (payload["new_refs"] as string[]).length === 5);
    assert.equal(payload["stall_count"], 0);
    assert.notEqual(String(payload["why"] ?? ""), "");
  } finally {
    t.cleanup();
  }
});
