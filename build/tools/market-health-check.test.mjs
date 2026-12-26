// market-health-check.test.mjs —— 独立健康检查的验收。
// 覆盖：缺片、skip 不算缺片、started 超时、进行中不算缺片、日历缺失单独告警、周末不查、节假日静默、
// 重复告警 dedup、boot 多日汇总/未到点排除/无交易日不告警仍更新时间/首次无基准。

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runHealthCheck, sliceStatus } from "./market-health-check.mjs";

const DAY = "2026-12-23";
const DAY2 = "2026-12-24";
const DAY3 = "2026-12-25";

function shDate(dateStr, hhmm) {
  return new Date(Date.parse(`${dateStr}T${hhmm}:00+08:00`));
}

function healthRig(t, { calendar } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "market-health-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = shDate(DAY3, "09:50");
  const sent = [];
  let respond = () => ({ outcome: "sent", detail: "HTTP 202" });
  const cal = calendar ?? { year: 2026, holidays: [], tradingDays: [DAY, DAY2, DAY3] };
  const readFile = (path, enc) => {
    const p = String(path).replace(/\\/g, "/");
    if (p.endsWith("/.allbot/dot/config.json")) {
      return JSON.stringify({ notify: { feishu_app_chat_id: "oc_test_chat" } });
    }
    return readFileSync(path, enc);
  };
  return {
    dir,
    sent,
    setClock(hhmm, date = DAY3) {
      now = shDate(date, hhmm);
    },
    respondWith(fn) {
      respond = fn;
    },
    writeRuns(rows) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "runs.jsonl"),
        rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""),
        "utf8",
      );
    },
    writeState(state) {
      writeFileSync(join(dir, "health-state.json"), JSON.stringify(state), "utf8");
    },
    state() {
      return JSON.parse(readFileSync(join(dir, "health-state.json"), "utf8"));
    },
    alerts() {
      try {
        return readFileSync(join(dir, "health-alerts.jsonl"), "utf8")
          .trim()
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    },
    run(opts = {}) {
      return runHealthCheck({
        mode: opts.mode ?? "slice",
        slice: opts.slice ?? "10:30",
        clock: () => now,
        stateDir: dir,
        homeDir: dir,
        readFile,
        env: {},
        calendar: opts.calendar ?? cal,
        sendImpl: async (payload) => {
          sent.push(payload);
          return respond(payload, sent.length);
        },
        push: opts.push ?? true,
        log: () => {},
      });
    },
  };
}

test("sliceStatus：done(skip) 不算缺片；新鲜 started 进行中；超时/失败/无记录算缺片", () => {
  const nowMs = shDate(DAY3, "10:45").getTime();
  const base = { date: DAY3, slice: "10:30" };
  assert.equal(sliceStatus([{ ...base, type: "done", outcome: "skip", reason: "holiday" }], DAY3, "10:30", nowMs).missing, false);
  assert.equal(sliceStatus([{ ...base, type: "done", outcome: "ok", reason: "baseline" }], DAY3, "10:30", nowMs).missing, false);
  const freshStart = sliceStatus(
    [{ ...base, type: "started", at: new Date(nowMs - 2 * 60_000).toISOString() }],
    DAY3,
    "10:30",
    nowMs,
  );
  assert.equal(freshStart.missing, false);
  assert.equal(freshStart.inProgress, true);
  const oldStart = sliceStatus(
    [{ ...base, type: "started", at: new Date(nowMs - 6 * 60_000).toISOString() }],
    DAY3,
    "10:30",
    nowMs,
  );
  assert.equal(oldStart.missing, true);
  assert.match(oldStart.reason, /started 超 5 分钟/);
  const failed = sliceStatus(
    [
      { ...base, type: "started", at: new Date(nowMs - 8 * 60_000).toISOString() },
      { ...base, type: "failed", at: new Date(nowMs - 7 * 60_000).toISOString(), reason: "exception" },
    ],
    DAY3,
    "10:30",
    nowMs,
  );
  assert.equal(failed.missing, true);
  assert.match(failed.reason, /failed 无 done/);
  assert.equal(sliceStatus([], DAY3, "10:30", nowMs).missing, true);
});

test("slice-check：无记录/超时缺片告警；done(skip) 与进行中不算缺片；更新 last-health-confirmed-at", async (t) => {
  const rig = healthRig(t);
  rig.setClock("10:45");
  const r1 = await rig.run({ slice: "10:30" });
  assert.equal(r1.alert, true);
  assert.equal(r1.reason, "missing_slice");
  assert.equal(rig.alerts().length, 1);
  assert.equal(rig.alerts()[0].category, "missing_slice");
  assert.equal(rig.alerts()[0].key, `health:${DAY3}:10:30:missing`);
  assert.equal(rig.alerts()[0].delivery, "sent");
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].kind, "notice");
  assert.equal(rig.sent[0].key, `health:${DAY3}:10:30:missing`);
  assert.equal(rig.state()["last-health-confirmed-at"], shDate(DAY3, "10:45").toISOString());

  // done(skip) 不算缺片
  const rigSkip = healthRig(t);
  rigSkip.setClock("10:45");
  rigSkip.writeRuns([{ type: "done", date: DAY3, slice: "10:30", at: shDate(DAY3, "10:31").toISOString(), outcome: "skip", reason: "stale" }]);
  const r2 = await rigSkip.run({ slice: "10:30" });
  assert.equal(r2.alert, false);
  assert.equal(r2.done, true);
  assert.equal(rigSkip.sent.length, 0);
  assert.equal(rigSkip.alerts().length, 0);

  // 新鲜 started（2 分钟前）视为进行中，不告警
  const rigRun = healthRig(t);
  rigRun.setClock("10:45");
  rigRun.writeRuns([{ type: "started", date: DAY3, slice: "10:30", at: shDate(DAY3, "10:43").toISOString() }]);
  const r3 = await rigRun.run({ slice: "10:30" });
  assert.equal(r3.alert, false);
  assert.equal(r3.inProgress, true);
  assert.equal(rigRun.sent.length, 0);

  // started 超 5 分钟无 done → 缺片
  const rigStale = healthRig(t);
  rigStale.setClock("10:45");
  rigStale.writeRuns([{ type: "started", date: DAY3, slice: "10:30", at: shDate(DAY3, "10:38").toISOString() }]);
  const r4 = await rigStale.run({ slice: "10:30" });
  assert.equal(r4.alert, true);
  assert.match(r4.missing, /started 超 5 分钟/);
  assert.equal(rigStale.sent.length, 1);
});

test("重复告警 dedup：第二次只记 dedup_hit 不再调桥；送达失败写 failed", async (t) => {
  const rig = healthRig(t);
  rig.setClock("10:45");
  await rig.run({ slice: "10:30" });
  const r2 = await rig.run({ slice: "10:30" });
  assert.equal(r2.alertResult.dedup, true);
  assert.equal(r2.alertResult.delivery, "dedup_hit");
  assert.equal(rig.sent.length, 1);
  const rows = rig.alerts();
  assert.equal(rows.length, 2);
  assert.equal(rows[1].delivery, "dedup_hit");

  const rigFail = healthRig(t);
  rigFail.setClock("10:45");
  rigFail.respondWith(() => ({ outcome: "permanent", detail: "HTTP 400" }));
  await rigFail.run({ slice: "10:30" });
  assert.equal(rigFail.alerts()[0].delivery, "failed");
});

test("周末不查且不改时间；节假日静默通过并更新时间；日历缺失单独发一条且不混缺片", async (t) => {
  const rig = healthRig(t);
  rig.setClock("10:45", "2026-12-26"); // Saturday
  const weekend = await rig.run({ slice: "10:30" });
  assert.equal(weekend.checked, false);
  assert.equal(weekend.reason, "weekend");
  assert.equal(existsSync(join(rig.dir, "health-state.json")), false);
  assert.equal(rig.sent.length, 0);
  assert.equal(rig.alerts().length, 0);

  const hol = healthRig(t, { calendar: { year: 2026, holidays: [DAY3], tradingDays: [] } });
  hol.setClock("10:45");
  const holRes = await hol.run({ slice: "10:30" });
  assert.equal(holRes.checked, true);
  assert.equal(holRes.alert, false);
  assert.equal(holRes.reason, "holiday");
  assert.equal(hol.sent.length, 0);
  assert.equal(hol.state()["last-health-confirmed-at"], shDate(DAY3, "10:45").toISOString());

  const miss = healthRig(t, { calendar: { year: 2026, holidays: [], tradingDays: [DAY, DAY2] } });
  miss.setClock("10:45");
  const missRes = await miss.run({ slice: "10:30" });
  assert.equal(missRes.alert, true);
  assert.equal(missRes.reason, "calendar_missing");
  assert.equal(miss.alerts().length, 1);
  assert.equal(miss.alerts()[0].category, "calendar_missing");
  assert.equal(miss.alerts()[0].key, `health:${DAY3}:calendar:missing`);
  assert.equal(miss.sent.length, 1);
  assert.equal(miss.sent[0].key, `health:${DAY3}:calendar:missing`);
  const miss2 = await miss.run({ slice: "14:30" });
  assert.equal(miss2.alertResult.dedup, true);
  assert.equal(miss.sent.length, 1, "同日日历缺失只发一条");
});

test("--boot 3 天汇总：只统计已到点切片，缺失汇总一条（总数+前 10 条），更新确认时间", async (t) => {
  const rig = healthRig(t);
  rig.setClock("15:20");
  rig.writeState({ "last-health-confirmed-at": shDate(DAY, "00:00").toISOString(), alertKeys: {} });
  rig.writeRuns([
    { type: "done", date: DAY, slice: "09:35", at: shDate(DAY, "09:36").toISOString(), outcome: "ok", reason: "baseline" },
    { type: "done", date: DAY, slice: "10:30", at: shDate(DAY, "10:31").toISOString(), outcome: "ok", reason: "below_threshold" },
    { type: "done", date: DAY, slice: "14:30", at: shDate(DAY, "14:31").toISOString(), outcome: "skip", reason: "dry_run" },
    { type: "done", date: DAY, slice: "15:05", at: shDate(DAY, "15:06").toISOString(), outcome: "push", reason: "sent" },
    { type: "done", date: DAY2, slice: "10:30", at: shDate(DAY2, "10:31").toISOString(), outcome: "skip", reason: "stale" },
    { type: "done", date: DAY3, slice: "09:35", at: shDate(DAY3, "09:36").toISOString(), outcome: "ok", reason: "baseline" },
  ]);
  const res = await rig.run({ mode: "boot" });
  assert.equal(res.missingCount, 6);
  assert.equal(res.alert, true);
  assert.equal(rig.alerts().length, 1);
  const alert = rig.alerts()[0];
  assert.equal(alert.category, "catchup_missing");
  assert.equal(alert.key, `health:${DAY3}:catchup:missing`);
  assert.match(alert.detail, /总数 6/);
  assert.equal(rig.sent.length, 1);
  assert.equal(rig.sent[0].key, `health:${DAY3}:catchup:missing`);
  assert.match(rig.sent[0].text, /缺失 6 个切片/);
  assert.equal(rig.state()["last-health-confirmed-at"], shDate(DAY3, "15:20").toISOString());
});

test("--boot 排除未到点切片；区间内无交易日不告警仍更新时间；首次无基准不补查", async (t) => {
  const rig = healthRig(t);
  rig.setClock("10:32");
  rig.writeState({ "last-health-confirmed-at": shDate(DAY2, "16:00").toISOString(), alertKeys: {} });
  rig.writeRuns([]);
  const res = await rig.run({ mode: "boot" });
  // 12-25 09:35（09:40 到点）已过 → 缺 1；10:30 的 +5 分钟是 10:35 未到 → 不计
  assert.equal(res.missingCount, 1);
  assert.equal(rig.alerts().length, 1);

  const weekendRig = healthRig(t);
  weekendRig.setClock("12:00", "2026-12-27"); // Sunday
  weekendRig.writeState({ "last-health-confirmed-at": shDate(DAY3, "16:00").toISOString(), alertKeys: {} });
  weekendRig.writeRuns([]);
  const weekendRes = await weekendRig.run({ mode: "boot" });
  assert.equal(weekendRes.missingCount, 0);
  assert.equal(weekendRes.alert, false);
  assert.equal(weekendRig.sent.length, 0);
  assert.equal(weekendRig.alerts().length, 0);
  assert.equal(weekendRig.state()["last-health-confirmed-at"], shDate("2026-12-27", "12:00").toISOString());

  const firstRig = healthRig(t);
  firstRig.setClock("10:45");
  firstRig.writeRuns([]);
  const firstRes = await firstRig.run({ mode: "boot" });
  assert.equal(firstRes.missingCount, 0);
  assert.equal(firstRes.alert, false);
  assert.equal(firstRig.sent.length, 0);
  assert.equal(firstRig.state()["last-health-confirmed-at"], shDate(DAY3, "10:45").toISOString());
});

test("--boot 日历缺失日单独一条告警，不与缺片告警混", async (t) => {
  const rig = healthRig(t, { calendar: { year: 2026, holidays: [], tradingDays: [DAY, DAY2] } });
  rig.setClock("16:00");
  rig.writeState({ "last-health-confirmed-at": shDate(DAY2, "16:00").toISOString(), alertKeys: {} });
  rig.writeRuns([]);
  const res = await rig.run({ mode: "boot" });
  assert.equal(res.missingCount, 0);
  assert.equal(res.calendarMissingCount, 1);
  assert.equal(rig.alerts().length, 1);
  assert.equal(rig.alerts()[0].category, "calendar_missing");
  assert.equal(rig.alerts()[0].key, `health:${DAY3}:calendar:missing`);
  assert.equal(rig.sent.length, 1);
});
