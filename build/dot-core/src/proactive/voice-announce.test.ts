/**
 * src/proactive/voice-announce.test.ts —— 定时语音播报 / 主动结果播报（ZHU-6）验收。
 * 全部注入假 speak / 假 summaryProvider；测试绝不真出声。
 */

import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createVoiceAnnouncer,
  isInQuietHours,
  normalizeVoiceAnnounceConfig,
} from "./voice-announce.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function at(y: number, mo: number, d: number, h: number, mi: number): number {
  return new Date(y, mo - 1, d, h, mi, 0, 0).getTime();
}

function tmpDotDir(): string {
  return mkdtempSync(join(tmpdir(), "dot-voice-announce-"));
}

test("normalizeVoiceAnnounceConfig：默认值、过滤非法 HH:mm、去重排序", () => {
  const def = normalizeVoiceAnnounceConfig();
  assert.deepEqual(def, {
    enabled: true,
    schedule_times: ["09:00", "21:00"],
    quiet_start: "22:00",
    quiet_end: "08:00",
    speak_proactive: true,
  });
  assert.deepEqual(normalizeVoiceAnnounceConfig(null), def);
  const n = normalizeVoiceAnnounceConfig({
    schedule_times: ["21:00", "9:00", "25:00", "09:00", "09:00", "7:5", "ab:cd", "00:00"],
    quiet_start: "bad",
    quiet_end: "23:59",
    enabled: false,
    speak_proactive: false,
  });
  assert.deepEqual(n.schedule_times, ["00:00", "09:00", "21:00"]);
  assert.equal(n.quiet_start, "22:00", "非法 quiet_start 回落默认");
  assert.equal(n.quiet_end, "23:59");
  assert.equal(n.enabled, false);
  assert.equal(n.speak_proactive, false);
});

test("isInQuietHours：跨午夜边界 22:00–08:00", () => {
  assert.equal(isInQuietHours("22:00", "22:00", "08:00"), true);
  assert.equal(isInQuietHours("07:59", "22:00", "08:00"), true);
  assert.equal(isInQuietHours("08:00", "22:00", "08:00"), false);
  assert.equal(isInQuietHours("21:59", "22:00", "08:00"), false);
  assert.equal(isInQuietHours("23:30", "22:00", "08:00"), true);
  assert.equal(isInQuietHours("00:00", "22:00", "08:00"), true);
  // 分钟数入参
  assert.equal(isInQuietHours(22 * 60, "22:00", "08:00"), true);
  assert.equal(isInQuietHours(8 * 60, "22:00", "08:00"), false);
  // 非跨午夜
  assert.equal(isInQuietHours("13:30", "13:00", "14:00"), true);
  assert.equal(isInQuietHours("14:00", "13:00", "14:00"), false);
  assert.equal(isInQuietHours("12:59", "13:00", "14:00"), false);
  // start === end 视为不开启勿扰
  assert.equal(isInQuietHours("12:00", "12:00", "12:00"), false);
  assert.equal(isInQuietHours("00:00", "00:00", "00:00"), false);
  // 非法输入不误伤
  assert.equal(isInQuietHours("bad", "22:00", "08:00"), false);
  assert.equal(isInQuietHours("23:00", "bad", "08:00"), false);
});

test("tick：禁用 → disabled；非到点 → not_due", async () => {
  const dir = tmpDotDir();
  const spoken: string[] = [];
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async (t) => { spoken.push(t); },
    summaryProvider: () => "摘要",
    config: { enabled: false },
  });
  const r1 = await c.tick(at(2026, 1, 5, 9, 0));
  assert.deepEqual(r1, { spoke: false, reason: "disabled" });
  c.updateConfig({ enabled: true });
  const r2 = await c.tick(at(2026, 1, 5, 10, 0));
  assert.deepEqual(r2, { spoke: false, reason: "not_due" });
  assert.equal(spoken.length, 0);
  rmSync(dir, { recursive: true, force: true });
});

test("tick：到点播摘要一次；同一天同槽再跑不重播；跨天再播；重开实例不重复", async () => {
  const dir = tmpDotDir();
  const spoken: string[] = [];
  const make = () =>
    createVoiceAnnouncer({
      dotDir: dir,
      speak: async (t) => { spoken.push(t); },
      summaryProvider: () => "今天有三件事要批",
    });
  const c = make();
  const r1 = await c.tick(at(2026, 1, 5, 9, 0));
  assert.deepEqual(r1, { spoke: true, reason: "scheduled", text: "今天有三件事要批" });
  assert.deepEqual(spoken, ["今天有三件事要批"]);

  const r2 = await c.tick(at(2026, 1, 5, 9, 0));
  assert.equal(r2.spoke, false);
  assert.equal(r2.reason, "already_spoken");
  assert.equal(spoken.length, 1);

  // 同一天另一个slot 21:00 照播
  const r3 = await c.tick(at(2026, 1, 5, 21, 0));
  assert.equal(r3.spoke, true);
  assert.equal(spoken.length, 2);

  // 持久化重开：同一天同槽不再播
  const c2 = make();
  const r4 = await c2.tick(at(2026, 1, 5, 9, 0));
  assert.equal(r4.spoke, false);
  assert.equal(r4.reason, "already_spoken");
  assert.equal(spoken.length, 2);

  // 跨天再播
  const r5 = await c.tick(at(2026, 1, 6, 9, 0));
  assert.equal(r5.spoke, true);
  assert.equal(spoken.length, 3);
  rmSync(dir, { recursive: true, force: true });
});

test("tick：勿扰时段到点跳过并标记 slot（不积压到早上补播）；早 8 点正常播", async () => {
  const dir = tmpDotDir();
  const spoken: string[] = [];
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async (t) => { spoken.push(t); },
    summaryProvider: () => "摘要",
    config: { schedule_times: ["08:00", "22:30"] },
  });
  const quiet = await c.tick(at(2026, 1, 5, 22, 30));
  assert.equal(quiet.spoke, false);
  assert.equal(quiet.reason, "quiet_hours");
  assert.equal(spoken.length, 0);
  const saved = JSON.parse(readFileSync(join(dir, "state", "voice-announce.json"), "utf8")) as {
    slots: Record<string, string>;
  };
  assert.ok("2026-01-05 22:30" in saved.slots, "勿扰到点也要标记 slot 已处理");

  const morning = await c.tick(at(2026, 1, 6, 8, 0));
  assert.equal(morning.spoke, true);
  assert.equal(spoken.length, 1, "只播 08:00 这一条，不补播凌晨");
  rmSync(dir, { recursive: true, force: true });
});

test("tick：摘要缺失/空/【不推送】/【无新增】/异常 都不播", async () => {
  const dir = tmpDotDir();
  const spoken: string[] = [];
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async (t) => { spoken.push(t); },
    config: { schedule_times: ["09:00"] },
  });
  const noProv = await c.tick(at(2026, 1, 5, 9, 0));
  assert.deepEqual(noProv, { spoke: false, reason: "no_summary" });
  assert.equal(spoken.length, 0);

  const dirB = tmpDotDir();
  const mk = (provider: (() => string | Promise<string>) | undefined) =>
    createVoiceAnnouncer({
      dotDir: dirB,
      speak: async (t) => { spoken.push(t); },
      ...(provider === undefined ? {} : { summaryProvider: provider }),
      config: { schedule_times: ["09:00", "10:00", "11:00", "12:00", "13:00"] },
    });
  const cB = mk(() => "   ");
  assert.equal((await cB.tick(at(2026, 1, 5, 9, 0))).reason, "no_summary");
  cB.updateConfig({ schedule_times: ["10:00"] });
  assert.equal((await cB.tick(at(2026, 1, 5, 10, 0))).reason, "no_summary");
  const cC = mk(() => "【不推送】今日休市");
  assert.equal((await cC.tick(at(2026, 1, 5, 11, 0))).reason, "quiet_text");
  const cD = mk(() => "【无新增】没有新东西");
  assert.equal((await cD.tick(at(2026, 1, 5, 12, 0))).reason, "quiet_text");
  const cE = mk(() => { throw new Error("db 挂了"); });
  const re = await cE.tick(at(2026, 1, 5, 13, 0));
  assert.equal(re.spoke, false);
  assert.equal(re.reason, "summary_error");
  assert.equal(spoken.length, 0);
  rmSync(dir, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
});

test("tick：摘要截断到 200 字；speak reject 记 speak_error 不外抛", async () => {
  const dir = tmpDotDir();
  const got: string[] = [];
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async (t) => {
      got.push(t);
      throw new Error("没声卡");
    },
    summaryProvider: () => "长".repeat(400),
    config: { schedule_times: ["09:00"] },
  });
  const r = await c.tick(at(2026, 1, 5, 9, 0));
  assert.deepEqual(r, { spoke: false, reason: "speak_error" });
  assert.equal(got[0]?.length, 200);
  rmSync(dir, { recursive: true, force: true });
});

test("announceTaskResult：禁用 / 开关关 / quiet 文本 / 勿扰 / 成功 / 重放不重播", async () => {
  const dir = tmpDotDir();
  const spoken: string[] = [];
  const results: Array<{ spoke: boolean; reason: string }> = [];
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async (t) => { spoken.push(t); },
    onResult: (r) => { results.push(r); },
  });
  const noon = at(2026, 1, 5, 12, 0);
  const night = at(2026, 1, 5, 23, 0);

  c.updateConfig({ enabled: false });
  assert.equal((await c.announceTaskResult({ taskId: "t0", text: "做完了" }, noon)).reason, "disabled");
  c.updateConfig({ enabled: true, speak_proactive: false });
  assert.equal((await c.announceTaskResult({ taskId: "t0", text: "做完了" }, noon)).reason, "speak_proactive_off");

  c.updateConfig({ speak_proactive: true });
  assert.equal((await c.announceTaskResult({ taskId: "t1", text: "   " }, noon)).reason, "quiet_text");
  assert.equal((await c.announceTaskResult({ taskId: "t2", text: "【不推送】没事" }, noon)).reason, "quiet_text");
  assert.equal((await c.announceTaskResult({ taskId: "t3", text: "【无新增】" }, noon)).reason, "quiet_text");
  assert.equal((await c.announceTaskResult({ taskId: "t4", text: "现在非交易时段，跳过" }, noon)).reason, "quiet_text");
  assert.equal((await c.announceTaskResult({ taskId: "t5", text: "晚上有结果" }, night)).reason, "quiet_hours");
  assert.equal(spoken.length, 0);

  const ok = await c.announceTaskResult({ taskId: "t6", text: "任务完成了" }, noon);
  assert.deepEqual(ok, { spoke: true, reason: "proactive_result", text: "任务完成了" });
  assert.deepEqual(spoken, ["任务完成了"]);

  const again = await c.announceTaskResult({ taskId: "t6", text: "任务完成了" }, noon);
  assert.equal(again.spoke, false);
  assert.equal(again.reason, "already_spoken");
  assert.equal(spoken.length, 1);

  // 记过 spoken 的 quiet / quiet_hours 不再重复处理；重开实例也不重播
  const c2 = createVoiceAnnouncer({
    dotDir: dir,
    speak: async (t) => { spoken.push(t); },
  });
  assert.equal((await c2.announceTaskResult({ taskId: "t5", text: "晚上有结果" }, noon)).reason, "already_spoken");
  assert.equal((await c2.announceTaskResult({ taskId: "t6", text: "任务完成了" }, noon)).reason, "already_spoken");
  assert.equal(spoken.length, 1);
  assert.ok(results.length >= 1);
  rmSync(dir, { recursive: true, force: true });
});

test("announceTaskResult：并发同 taskId 只播一次；speak reject 不外抛", async () => {
  const dir = tmpDotDir();
  let speakCalls = 0;
  let inflight = 0;
  let maxInflight = 0;
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async () => {
      speakCalls += 1;
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await sleep(15);
      inflight -= 1;
    },
  });
  const t = at(2026, 1, 5, 12, 0);
  const [a, b] = await Promise.all([
    c.announceTaskResult({ taskId: "same-1", text: "结果甲" }, t),
    c.announceTaskResult({ taskId: "same-1", text: "结果甲" }, t),
  ]);
  const reasons = [a.reason, b.reason].sort();
  assert.deepEqual(reasons, ["already_spoken", "proactive_result"]);
  assert.equal(speakCalls, 1);
  assert.equal(maxInflight, 1);

  // 不同 task 并发：串行执行不叠加
  const [x, y] = await Promise.all([
    c.announceTaskResult({ taskId: "task-a", text: "甲" }, t),
    c.announceTaskResult({ taskId: "task-b", text: "乙" }, t),
  ]);
  assert.equal(x.spoke, true);
  assert.equal(y.spoke, true);
  assert.equal(maxInflight, 1, "speak 应串行执行");

  const failing = createVoiceAnnouncer({
    dotDir: dir,
    speak: async () => { throw new Error("播放失败"); },
  });
  const rf = await failing.announceTaskResult({ taskId: "fail-1", text: "会失败" }, t);
  assert.deepEqual(rf, { spoke: false, reason: "speak_error" });
  rmSync(dir, { recursive: true, force: true });
});

test("getStatus：enabled/running/lastReason/lastText/lastSpeakAt 跟踪最新播报", async () => {
  const dir = tmpDotDir();
  const c = createVoiceAnnouncer({
    dotDir: dir,
    speak: async () => undefined,
    summaryProvider: () => "状态检查用的摘要",
    config: { schedule_times: ["09:00"] },
  });
  assert.equal(c.getStatus().enabled, true);
  assert.equal(c.getStatus().running, true);
  assert.equal(c.getStatus().lastSpeakAt, null);
  await c.tick(at(2026, 1, 5, 9, 0));
  const st = c.getStatus();
  assert.equal(st.lastReason, "scheduled");
  assert.equal(st.lastText, "状态检查用的摘要");
  assert.ok(st.lastSpeakAt !== null && !Number.isNaN(Date.parse(st.lastSpeakAt)));
  const saved = JSON.parse(readFileSync(join(dir, "state", "voice-announce.json"), "utf8")) as Record<string, unknown>;
  assert.equal(saved.lastText, "状态检查用的摘要");
  assert.ok(saved.spoken !== null && typeof saved.spoken === "object");
  rmSync(dir, { recursive: true, force: true });
});

test("voice-announce.ts 不 import bridge（RULE-4）", () => {
  const src = readFileSync(new URL("./voice-announce.ts", import.meta.url), "utf8");
  assert.ok(!/from\s+["'][^"']*bridge/.test(src), "proactive 不得 import bridge");
});
