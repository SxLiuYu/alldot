/**
 * build/tools/daily-report.test.mjs —— 账本日报工具的验收。
 *
 * 钉住：临时账本上汇总出「按日任务/花费/新能力事件计数 + 成功率 + 失败原因 Top」；
 * 账本不存在时友好降级；--json 与 markdown 两种输出等价。
 * 另覆盖：完整天窗口、跨天完成按 updated_at 归属、running/queued、
 * 未知事件进 other_events，以及 CLI 失败时的非零退出码。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openLedger } from "../dot-core/src/ledger/db.ts";
import { migrate } from "../dot-core/src/ledger/schema.ts";
import { buildDailyReport, main } from "./daily-report.mjs";

function makeLedger() {
  const dir = mkdtempSync(join(tmpdir(), "dot-daily-report-"));
  const dbPath = join(dir, "dot.db");
  const db = openLedger(dbPath);
  migrate(db);
  return { db, dbPath, cleanup: () => { try { db.close(); } catch { /* 已关 */ } rmSync(dir, { recursive: true, force: true }); } };
}

function insertTask(db, { id, state, reason, createdAt, updatedAt = createdAt }) {
  db.prepare(
    "INSERT INTO tasks (id, parent_id, intent, restated, declared_json, state, state_reason, blocked_on_json, milestone_id, plan_version, profile, budget_tokens, spent_tokens, source, source_ref, run_epoch, created_at, updated_at) VALUES (?, NULL, ?, NULL, '{}', ?, ?, NULL, NULL, 1, 'balanced', 0, 0, 'test', NULL, 0, ?, ?)",
  ).run(id, `任务 ${id}`, state, reason ?? null, createdAt, updatedAt);
}

function insertEvent(db, seq, ts, type) {
  db.prepare(
    "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, 't1', ?, '{}', '0', ?)",
  ).run(seq, ts, type, `h${seq}`);
}

function captureConsole() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    consoleObj: { log: (...args) => logs.push(args.join(" ")), error: (...args) => errors.push(args.join(" ")) },
  };
}

/** --json 的 stdout 必须是单个合法 JSON；JSON 文本含换行，按 log 调用次数判断。 */
function parseSingleJsonOutput(logs) {
  assert.equal(logs.length, 1, `--json stdout 只能有一条输出，实际 ${logs.length} 条`);
  return JSON.parse(logs[0]);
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
    assert.match(report.markdown, /Charlie 日报（最近 7 天）/);
    assert.match(report.markdown, /done 1 \/ failed 1/);
    assert.match(report.markdown, /成功率 50%/);
    assert.match(report.markdown, /注入话术命中 1 次/);
    assert.match(report.markdown, /上下文压缩 1 次/);
    assert.match(report.markdown, /到 8 步还没收工/);
    assert.match(report.markdown, /其他事件 0 次/);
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

test("日报：--complete-days 用昨天 00:00 到今天 00:00 的完整本地自然日窗口", () => {
  const ledger = makeLedger();
  try {
    // 固定本地时间 2026-12-02 15:30，避开跨时区歧义。
    const now = new Date(2026, 11, 2, 15, 30, 0);
    const yesterdayStart = new Date(2026, 11, 1, 0, 0, 0);
    const yesterdayEnd = new Date(2026, 11, 2, 0, 0, 0);
    const today = new Date(2026, 11, 2, 10, 0, 0);
    const beforeYesterday = new Date(2026, 11, 0, 0, 0, 0);

    insertTask(ledger.db, { id: "old", state: "done", createdAt: beforeYesterday.toISOString() });
    insertTask(ledger.db, { id: "y", state: "done", createdAt: yesterdayStart.toISOString() });
    insertTask(ledger.db, { id: "y-end", state: "failed", reason: "昨天结束", createdAt: new Date(yesterdayEnd.getTime() - 1000).toISOString() });
    insertTask(ledger.db, { id: "today", state: "done", createdAt: today.toISOString() });

    const report = buildDailyReport(ledger.dbPath, { days: 1, now, completeDays: true });
    assert.equal(report.ok, true);
    assert.equal(report.data.completeDays, true);
    assert.equal(report.data.perDay.length, 1);
    assert.equal(report.data.perDay[0].day, "12-01");
    assert.equal(report.data.reportDate, "2026-12-01"); // 完整天：昨天
    assert.equal(report.data.totals.done, 1);
    assert.equal(report.data.totals.failed, 1);
    assert.match(report.markdown, /完整自然日/);
    assert.equal(report.data.topFailures[0].reason, "昨天结束");

    // 默认模式仍以 now 为锚点：days=1 覆盖昨天 15:30 到现在及未来。
    const normal = buildDailyReport(ledger.dbPath, { days: 1, now });
    assert.equal(normal.data.completeDays, false);
    assert.equal(normal.data.perDay[0].day, "12-02");
    assert.equal(normal.data.reportDate, "2026-12-02"); // 默认模式：本地今天
    assert.equal(normal.data.totals.done, 1); // 默认模式含今天，不含前天
  } finally {
    ledger.cleanup();
  }
});

test("日报：done/failed 按 updated_at 归属，created 按 created_at 归属", () => {
  const ledger = makeLedger();
  try {
    const now = new Date(2026, 11, 3, 15, 0, 0);
    const twoDaysAgo = new Date(2026, 11, 1, 9, 0, 0); // 完成日窗口内
    const oneDayAgo = new Date(2026, 11, 2, 9, 0, 0); // 昨天创建（完整天窗口昨天）
    const completedToday = new Date(2026, 11, 2, 12, 0, 0);

    // 前天创建、昨天完成：done 应算到昨天，created 算到前天。
    insertTask(ledger.db, { id: "cross", state: "done", createdAt: twoDaysAgo.toISOString(), updatedAt: completedToday.toISOString() });
    // 前天创建、昨天失败：failed 与失败原因都应算到昨天。
    insertTask(ledger.db, { id: "cross-fail", state: "failed", reason: "跨天失败", createdAt: twoDaysAgo.toISOString(), updatedAt: oneDayAgo.toISOString() });

    const report = buildDailyReport(ledger.dbPath, { days: 2, now, completeDays: true });
    assert.equal(report.ok, true);
    const [dayBefore, yesterday] = report.data.perDay;
    assert.equal(dayBefore.day, "12-01");
    assert.equal(dayBefore.created, 2);
    assert.equal(dayBefore.done, 0);
    assert.equal(dayBefore.failed, 0);
    assert.equal(yesterday.day, "12-02");
    assert.equal(yesterday.created, 0);
    assert.equal(yesterday.done, 1);
    assert.equal(yesterday.failed, 1);
    assert.equal(report.data.totals.successRate, 50);
    assert.deepEqual(report.data.topFailures, [{ reason: "跨天失败", count: 1 }]);
  } finally {
    ledger.cleanup();
  }
});

test("日报：running/queued 按 updated_at 计数，Markdown 列出卡住提示", () => {
  const ledger = makeLedger();
  try {
    const now = new Date(2026, 11, 3, 15, 0, 0);
    const today = new Date(2026, 11, 2, 9, 0, 0);
    insertTask(ledger.db, { id: "r1", state: "running", createdAt: today.toISOString() });
    insertTask(ledger.db, { id: "r2", state: "running", createdAt: today.toISOString() });
    insertTask(ledger.db, { id: "q1", state: "queued", createdAt: today.toISOString() });
    insertTask(ledger.db, { id: "d1", state: "done", createdAt: today.toISOString() });

    const report = buildDailyReport(ledger.dbPath, { days: 1, now, completeDays: true });
    assert.equal(report.ok, true);
    assert.equal(report.data.totals.running, 2);
    assert.equal(report.data.totals.queued, 1);
    assert.equal(report.data.perDay[0].running, 2);
    assert.equal(report.data.perDay[0].queued, 1);
    assert.match(report.markdown, /\| 运行中 \| 排队 \|/);
    assert.match(report.markdown, /有 2 个任务卡在运行、1 个任务卡在排队/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：未知事件类型计入 other_events，不静默丢弃", () => {
  const ledger = makeLedger();
  try {
    const now = new Date(2026, 11, 2, 15, 0, 0);
    const yesterday = new Date(2026, 11, 1, 12, 0, 0);
    insertEvent(ledger.db, 1, yesterday.toISOString(), "context_compacted");
    insertEvent(ledger.db, 2, yesterday.toISOString(), "mystery_event");
    insertEvent(ledger.db, 3, yesterday.toISOString(), "mystery_event");
    insertEvent(ledger.db, 4, yesterday.toISOString(), "another_unknown");

    const report = buildDailyReport(ledger.dbPath, { days: 1, now, completeDays: true });
    assert.equal(report.ok, true);
    assert.equal(report.data.eventTotals.context_compacted, 1);
    assert.equal(report.data.eventTotals.injection_suspected, 0);
    assert.equal(report.data.eventTotals.other_events, 3);
    assert.equal(report.data.perDay[0].other_events, 3);
    assert.deepEqual(report.data.otherEventTop, [
      { type: "mystery_event", count: 2 },
      { type: "another_unknown", count: 1 },
    ]);
    assert.match(report.markdown, /上下文压缩 1 次/);
    assert.match(report.markdown, /其他事件 3 次（mystery_event 2、another_unknown 1）/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：otherEventTop 按次数降序取前 5，不含白名单事件", () => {
  const ledger = makeLedger();
  try {
    const now = new Date(2026, 11, 3, 15, 0, 0);
    const yesterday = new Date(2026, 11, 2, 12, 0, 0);
    let seq = 1;
    const add = (type, count) => {
      for (let i = 0; i < count; i += 1) insertEvent(ledger.db, seq++, yesterday.toISOString(), type);
    };
    // 白名单事件不计入 Top
    add("context_compacted", 50);
    add("injection_suspected", 40);
    // 未知事件：错序插入，验证排序；含第 6 名验证只取 5 个
    add("rare", 1);
    add("keeper_report", 670);
    add("step_started", 182);
    add("mid_a", 30);
    add("mid_b", 20);
    add("dropped_sixth", 10);

    const report = buildDailyReport(ledger.dbPath, { days: 1, now, completeDays: true });
    assert.equal(report.ok, true);
    assert.deepEqual(report.data.otherEventTop, [
      { type: "keeper_report", count: 670 },
      { type: "step_started", count: 182 },
      { type: "mid_a", count: 30 },
      { type: "mid_b", count: 20 },
      { type: "dropped_sixth", count: 10 },
    ]);
    assert.equal(report.data.eventTotals.other_events, 913);
    assert.equal(report.data.eventTotals.context_compacted, 50);
    assert.match(report.markdown, /其他事件 913 次（keeper_report 670、step_started 182、mid_a 30、mid_b 20、dropped_sixth 10）/);
    assert.doesNotMatch(report.markdown, /rare/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：没有未知事件时 otherEventTop 为空，Markdown 不长出类型明细", () => {
  const ledger = makeLedger();
  try {
    const now = new Date();
    insertEvent(ledger.db, 1, now.toISOString(), "context_compacted");
    const report = buildDailyReport(ledger.dbPath, { days: 7, now });
    assert.equal(report.ok, true);
    assert.deepEqual(report.data.otherEventTop, []);
    assert.match(report.markdown, /其他事件 0 次。/);
    assert.doesNotMatch(report.markdown, /其他事件 0 次（/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：CLI 账本缺失返回 exitCode 1，但输出可读原因", async () => {
  const ctx = captureConsole();
  const result = await main(["--days", "1", "--db", join(tmpdir(), "dot-daily-missing-xyz", "nope.db"), "--json"], {
    env: {},
    processObj: { exitCode: 0 },
    consoleObj: ctx.consoleObj,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.report, null);
  assert.match(ctx.errors.join("\n"), /账本不存在/);
  const failure = parseSingleJsonOutput(ctx.logs);
  assert.equal(failure.ok, false);
  assert.match(failure.error, /账本不存在/);
});

test("日报：CLI 账本打不开返回 exitCode 1", async () => {
  const ctx = captureConsole();
  const result = await main(["--json", "--db", "/fake/broken.db"], {
    env: {},
    homeDir: "/fake/home",
    processObj: { exitCode: 0 },
    consoleObj: ctx.consoleObj,
    existsSyncImpl: () => true,
    buildReportImpl: () => ({ ok: false, error: "账本打不开：文件损坏", markdown: "账本打不开：文件损坏", data: null }),
  });
  assert.equal(result.exitCode, 1);
  assert.match(ctx.errors.join("\n"), /账本打不开/);
  const failure = parseSingleJsonOutput(ctx.logs);
  assert.equal(failure.ok, false);
});

test("日报：CLI --save 写文件失败返回 exitCode 1", async () => {
  const ledger = makeLedger();
  try {
    const ctx = captureConsole();
    const result = await main(["--db", ledger.dbPath, "--json", "--save"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      existsSyncImpl: () => true,
      mkdirSyncImpl: () => {},
      writeFileSyncImpl: () => { throw new Error("磁盘只读"); },
    });
    assert.equal(result.exitCode, 1);
    assert.match(ctx.errors.join("\n"), /保存日报失败/);
    assert.match(ctx.errors.join("\n"), /磁盘只读/);
    const failure = parseSingleJsonOutput(ctx.logs);
    assert.equal(failure.ok, false);
    assert.match(failure.error, /保存日报失败/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：CLI 请求了推送但推送失败返回 exitCode 1", async () => {
  const ledger = makeLedger();
  try {
    const ctx = captureConsole();
    const fakeFetch = () => ({ ok: false, status: 500, text: async () => '{"code":500}' });
    const result = await main(["--db", ledger.dbPath, "--json", "--webhook", "https://example.invalid/hook"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      fetchImpl: fakeFetch,
    });
    assert.equal(result.exitCode, 1);
    assert.match(ctx.errors.join("\n"), /飞书推送失败/);
    const failure = parseSingleJsonOutput(ctx.logs);
    assert.equal(failure.ok, false);
    assert.match(failure.error, /飞书推送失败/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：未请求推送时不因缺 webhook 失败；成功推送 exitCode 0", async () => {
  const ledger = makeLedger();
  try {
    const ctx = captureConsole();
    const noPush = await main(["--db", ledger.dbPath, "--json"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 99 },
      consoleObj: ctx.consoleObj,
    });
    assert.equal(noPush.exitCode, 0);

    const okFetch = () => ({ ok: true, status: 200, text: async () => '{"code":0}' });
    const ctx2 = captureConsole();
    const withPush = await main(["--db", ledger.dbPath, "--json", "--webhook", "https://example.invalid/hook"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 0 },
      consoleObj: ctx2.consoleObj,
      fetchImpl: okFetch,
    });
    assert.equal(withPush.exitCode, 0);
    const data = parseSingleJsonOutput(ctx2.logs);
    assert.ok(data.perDay);
    assert.match(ctx2.errors.join("\n"), /飞书推送：已发/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：--json --save 成功时 stdout 只有一行 JSON，提示走 stderr", async () => {
  const ledger = makeLedger();
  try {
    const ctx = captureConsole();
    const writes = [];
    const result = await main(["--db", ledger.dbPath, "--json", "--save"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      mkdirSyncImpl: () => {},
      writeFileSyncImpl: (file) => writes.push(file),
    });
    assert.equal(result.exitCode, 0);
    assert.equal(writes.length, 2);
    const data = parseSingleJsonOutput(ctx.logs);
    assert.ok(data.perDay);
    const now = new Date();
    const localToday = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    assert.equal(data.reportDate, localToday);
    assert.equal(writes[0], join("/fake/home", ".allbot", "dot", "reports", `${localToday}.md`));
    assert.equal(writes[1], join("/fake/home", ".allbot", "dot", "reports", "daily-latest.md"));
    assert.match(ctx.errors.join("\n"), /已保存/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：--complete-days --save 用昨天日期命名，stdout 仍是单条 JSON", async () => {
  const ledger = makeLedger();
  try {
    const ctx = captureConsole();
    const writes = [];
    const result = await main(["--db", ledger.dbPath, "--days", "1", "--complete-days", "--json", "--save"], {
      env: {},
      homeDir: join(tmpdir(), "dot-daily-report-fake-home"),
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      buildReportImpl: () => ({
        ok: true,
        markdown: "# 假日报",
        data: { reportDate: "2026-12-01", perDay: [], totals: {}, eventTotals: {} },
      }),
      mkdirSyncImpl: () => {},
      writeFileSyncImpl: (file) => writes.push(file),
    });
    assert.equal(result.exitCode, 0);
    const data = parseSingleJsonOutput(ctx.logs);
    assert.equal(data.reportDate, "2026-12-01");
    assert.ok(writes[0].endsWith(join("2026-12-01.md")), `文件名应为昨天：${writes[0]}`);
    assert.ok(writes[1].endsWith(join("daily-latest.md")));
    assert.match(ctx.errors.join("\n"), /已保存/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：非 --json 模式仍输出 markdown 和人类可读的保存/推送提示", async () => {
  const ledger = makeLedger();
  try {
    const okFetch = () => ({ ok: true, status: 200, text: async () => '{"code":0}' });
    const ctx = captureConsole();
    const result = await main(["--db", ledger.dbPath, "--save", "--webhook", "https://example.invalid/hook"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      mkdirSyncImpl: () => {},
      writeFileSyncImpl: () => {},
      fetchImpl: okFetch,
    });
    assert.equal(result.exitCode, 0);
    assert.match(ctx.logs.join("\n"), /Charlie 日报/);
    assert.match(ctx.logs.join("\n"), /已保存/);
    assert.match(ctx.logs.join("\n"), /飞书推送：已发/);
    assert.equal(ctx.errors.length, 0);
  } finally {
    ledger.cleanup();
  }
});

test("日报：progress_check 事件进 eventTotals.progress_check，不进 other_events", () => {
  const ledger = makeLedger();
  try {
    const now = new Date(2026, 11, 5, 10, 0, 0);
    const day = new Date(2026, 11, 4, 12, 0, 0).toISOString();
    // 造 4 条 progress_check：1 advancing + 3 stalled（其中 1 条 stall_count>=3 达到停机门槛）
    ledger.db.prepare(
      "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, 't1', ?, ?, ?, ?)",
    ).run(1, day, "progress_check", '{"verdict":"advancing","stall_count":0}', "0", "h1");
    ledger.db.prepare(
      "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, 't1', ?, ?, ?, ?)",
    ).run(2, day, "progress_check", '{"verdict":"stalled","stall_count":1}', "h1", "h2");
    ledger.db.prepare(
      "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, 't1', ?, ?, ?, ?)",
    ).run(3, day, "progress_check", '{"verdict":"stalled","stall_count":2}', "h2", "h3");
    // 造 1 条达到停机门槛的 stalled（生产 payload 的 verdict 只有 advancing/stalled/no_data，
    // 停下是 stall_count >= 3 的判定结果，不写进 payload）。
    ledger.db.prepare(
      "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, 't1', ?, ?, ?, ?)",
    ).run(4, day, "progress_check", '{"verdict":"stalled","stall_count":3,"why":"连续 3 次审查没有新产物"}', "h3", "h4");
    // 其他已知 + 未知事件
    insertEvent(ledger.db, 5, day, "context_compacted");
    insertEvent(ledger.db, 6, day, "mystery_event");

    const report = buildDailyReport(ledger.dbPath, { days: 1, now, completeDays: true });
    assert.equal(report.ok, true);
    assert.equal(report.data.eventTotals.progress_check, 4);
    // progress_check 不应落入 other_events
    assert.equal(report.data.eventTotals.other_events, 1);
    assert.equal(report.data.progress.stalled, 3);
    assert.equal(report.data.progress.stopped, 1);
    assert.equal(report.data.progress.checks, 4);
    // otherEventTop 只含 mystery_event
    assert.deepEqual(report.data.otherEventTop, [{ type: "mystery_event", count: 1 }]);
    // markdown 里有推进审查行
    assert.match(report.markdown, /推进审查 4 次（stalled 3 次、停下 1 次）/);
  } finally {
    ledger.cleanup();
  }
});

test("日报：progress_check 事件 verdict 缺省、stall_count 不足门槛时 stalled / stopped 计数为 0", () => {
  const ledger = makeLedger();
  try {
    const now = new Date(2026, 11, 5, 10, 0, 0);
    const day = new Date(2026, 11, 4, 12, 0, 0).toISOString();
    ledger.db.prepare(
      "INSERT INTO events (seq, ts, task_id, type, payload_json, prev_hash, hash) VALUES (?, ?, 't1', ?, ?, ?, ?)",
    ).run(1, day, "progress_check", '{"verdict":"stalled","stall_count":2}', "0", "h1");

    const report = buildDailyReport(ledger.dbPath, { days: 1, now, completeDays: true });
    assert.equal(report.ok, true);
    assert.equal(report.data.eventTotals.progress_check, 1);
    assert.equal(report.data.progress.stalled, 1);
    assert.equal(report.data.progress.stopped, 0, "stall_count<3 不该算停下");
  } finally {
    ledger.cleanup();
  }
});

test("日报：默认调用（不带 --push-feishu）不发任何 HTTP 请求", async () => {
  const ledger = makeLedger();
  try {
    let fetchCalled = false;
    const ctx = captureConsole();
    const result = await main(["--db", ledger.dbPath, "--json"], {
      env: {},
      homeDir: join(tmpdir(), "dot-daily-report-no-push-home"),
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      fetchImpl: () => { fetchCalled = true; return { ok: true, status: 200, text: async () => '{"code":0}' }; },
    });
    assert.equal(result.exitCode, 0);
    assert.equal(fetchCalled, false, "默认调用不应触发 fetch");
  } finally {
    ledger.cleanup();
  }
});

test("日报：--push-feishu 默认提交 notice 事件到 v2 事件端点", async () => {
  const ledger = makeLedger();
  try {
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ accepted: true }), {
        status: 202,
        headers: { "content-type": "application/json" },
      });
    };
    const readFile = (path) => {
      const p = String(path).replace(/\\/g, "/");
      if (p.endsWith("/.allbot/dot/config.json")) return JSON.stringify({ notify: { feishu_app_chat_id: "oc_daily" } });
      if (p.endsWith("/.allbot/allbot.json")) return JSON.stringify({ gateway: { auth: { token: "gw-tok" } } });
      if (p.endsWith("/.allbot/dot/bridge-token")) return "bridge-tok\n";
      throw new Error(`没准备这个文件：${p}`);
    };
    const ctx = captureConsole();
    const result = await main(["--db", ledger.dbPath, "--json", "--push-feishu"], {
      env: {},
      homeDir: "/fake/home",
      processObj: { exitCode: 0 },
      consoleObj: ctx.consoleObj,
      fetchImpl: fakeFetch,
      readFileImpl: readFile,
    });
    assert.equal(result.exitCode, 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:18789/dot/bridge/v2/outbox/events");
    assert.equal(calls[0].init.headers.Authorization, "Bearer gw-tok");
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.kind, "notice");
    assert.equal(body.chatId, "oc_daily");
    assert.match(body.text, /Charlie 日报/);
    assert.match(ctx.errors.join("\n"), /飞书推送：已发/);
  } finally {
    ledger.cleanup();
  }
});
