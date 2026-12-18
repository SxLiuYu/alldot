import test from "node:test";
import assert from "node:assert/strict";

import { buildWorkDigest, WORK_DIGEST_MAX_CHARS } from "./collect.ts";

const SINCE = Date.parse("2026-12-16T01:00:00Z");

test("buildWorkDigest：游标后没有新增 → hasNew=false、digest 为空", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    emails: [{ uid: "1", subject: "旧邮件", from: ["a@example.com"], date: "2026-12-15T08:00:00Z" }],
    wecom: [{ messageId: "m1", conversationName: "群", sender: "甲", isSelf: false, sendTime: Math.floor((SINCE - 60_000) / 1000), text: "旧消息" }],
  });
  assert.equal(r.hasNew, false);
  assert.equal(r.digest, "");
  assert.deepEqual(r.counts, { emails: 0, wecom: 0 });
});

test("buildWorkDigest：只收游标后的增量；企微跳过自己发的；快照保留筛出的条目", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    nowMs: SINCE + 3_600_000,
    emails: [
      { uid: "old", subject: "旧", from: ["x@example.com"], date: "2026-12-15T01:00:00Z" },
      { uid: "new", subject: "新需求", from: ["boss@example.com"], date: "2026-12-16T02:00:00Z", accountLabel: "工作" },
    ],
    wecom: [
      { messageId: "m0", conversationName: "项目群", sender: "我", isSelf: true, sendTime: Math.floor((SINCE + 1000) / 1000), text: "我自己发的" },
      { messageId: "m1", conversationName: "项目群", sender: "同事", isSelf: false, sendTime: Math.floor((SINCE + 60_000) / 1000), text: "麻烦今天给一下周报" },
    ],
    notes: ["企业微信快照可能滞后"],
  });
  assert.equal(r.hasNew, true);
  assert.deepEqual(r.counts, { emails: 1, wecom: 1 });
  assert.ok(r.digest.includes("新增 1 封邮件、1 条企业微信消息"));
  assert.ok(r.digest.includes(" boss@example.com") || r.digest.includes("boss@example.com"));
  assert.ok(r.digest.includes("新需求"));
  assert.ok(r.digest.includes("麻烦今天给一下周报"));
  assert.ok(!r.digest.includes("我自己发的"));
  assert.ok(!r.digest.includes("旧邮件"));
  assert.ok(r.digest.includes("企业微信快照可能滞后"));
  const snap = JSON.parse(r.snapshot) as { emails: unknown[]; wecom: unknown[] };
  assert.equal(snap.emails.length, 1);
  assert.equal(snap.wecom.length, 1);
});

test("buildWorkDigest：超字符上限时丢最旧的条目并说明，保留最新", () => {
  const wecom = Array.from({ length: 80 }, (_, i) => ({
    messageId: `m${i}`,
    conversationName: "群",
    sender: `人${i}`,
    isSelf: false,
    sendTime: Math.floor((SINCE + (i + 1) * 60_000) / 1000),
    text: `第 ${i} 条消息 ` + "内容".repeat(80),
  }));
  const r = buildWorkDigest({ sinceMs: SINCE, emails: [], wecom, maxChars: 1200 });
  assert.equal(r.hasNew, true);
  assert.ok(r.digest.length <= 1200, `摘要要在上限内：${r.digest.length}`);
  assert.ok(r.digest.includes("更早的"), "丢掉的条目要说明");
  assert.ok(r.digest.includes("第 79 条消息"), "最新的要保留");
  assert.ok(!r.digest.includes("第 0 条消息"), "最旧的先丢");
  assert.equal((JSON.parse(r.snapshot) as { wecom: unknown[] }).wecom.length, 80, "完整快照不丢");
  assert.ok(WORK_DIGEST_MAX_CHARS >= 6000);
});

test("buildWorkDigest：邮件日期读不出时保留（宁可多给摘要，不因格式漏掉）", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    emails: [{ uid: "u1", subject: "日期格式不明", from: [], date: "not-a-date" }],
    wecom: [],
  });
  assert.equal(r.hasNew, true);
  assert.ok(r.digest.includes("日期格式不明"));
});

// ── 工单 05：todo-rules 三类规则、非工作邮件降噪、来源失败阈值 ──────────────

import {
  buildWorkMonitorIntent,
  SOURCE_FAILURE_REMIND_THRESHOLD,
  updateSourceHealth,
} from "./collect.ts";
import { formatTodoRulesSummary } from "../reply/todo-source.ts";

function wecomAt(id: string, conversationName: string, text: string, offsetSec: number) {
  return {
    messageId: id,
    conversationName,
    sender: "同事",
    isSelf: false,
    sendTime: Math.floor((SINCE + offsetSec * 1000) / 1000),
    text,
  };
}

test("buildWorkDigest：ignoreConversations 在采集阶段按来源+名称忽略会话（摘要与快照都不含）", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    emails: [],
    wecom: [
      wecomAt("m1", "5.245 推送群", "麻烦你明天把材料发我", 60),
      wecomAt("m2", "项目群", "麻烦你今天把周报发我", 120),
    ],
    rules: { ignoreConversations: [{ source: "wecom", nameContains: "5.245" }] },
  });
  assert.equal(r.hasNew, true);
  assert.equal(r.counts.wecom, 1);
  assert.equal(r.filtered.wecom, 1);
  assert.ok(r.digest.includes("项目群"));
  assert.ok(!r.digest.includes("5.245"));
  const snap = JSON.parse(r.snapshot) as { wecom: Array<{ messageId: string }> };
  assert.deepEqual(snap.wecom.map((x) => x.messageId), ["m2"]);
});

test("buildWorkDigest：只有被忽略会话的新增 → 视为无新增（不建任务）", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    emails: [],
    wecom: [wecomAt("m1", "5.245 推送群", "党支部通知", 60)],
    rules: {
      ignoreConversations: [{ source: "wecom", nameContains: "5.245" }],
      alwaysRemindTopics: [{ keywords: ["党支部"] }],
    },
  });
  assert.equal(r.hasNew, false);
  assert.equal(r.digest, "");
  assert.deepEqual(r.counts, { emails: 0, wecom: 0 });
});

test("buildWorkDigest：explicitOnlyTopics 没明确要求不提醒，明确派活才保留；alwaysRemindTopics 优先并标注", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    emails: [],
    wecom: [
      wecomAt("m1", "项目群", "舆情监测周报", 60),
      wecomAt("m2", "项目群", "麻烦你明天把舆情监测周报发我", 120),
      wecomAt("m3", "党支部群", "党支部舆情监测工作通知", 180),
    ],
    rules: {
      explicitOnlyTopics: [{ keywords: ["舆情监测"] }],
      alwaysRemindTopics: [{ keywords: ["党支部"] }],
    },
  });
  assert.equal(r.hasNew, true);
  assert.equal(r.counts.wecom, 2);
  assert.equal(r.filtered.wecom, 1);
  assert.ok(!r.digest.includes("舆情监测周报\n"), "没明确派活的那条不进摘要");
  assert.equal(r.digest.split("舆情监测周报").length - 1, 1, "只剩明确派活那条");
  assert.ok(r.digest.includes("麻烦你明天"));
  assert.ok(r.digest.includes("党支部舆情监测工作通知"));
  assert.ok(r.digest.includes("【总是提醒】"));
});

test("buildWorkDigest：过滤 GitHub CI 通知与营销订阅邮件，普通工作邮件和普通 GitHub 通知保留", () => {
  const emails = [
    { uid: "ci1", subject: "[me/repo] Run failed: CI - main (abc123)", from: ["GitHub <notifications@github.com>"], date: "2026-12-16T02:00:00Z" },
    { uid: "ci2", subject: "workflow run failed", from: ["actions@github.com"], date: "2026-12-16T02:01:00Z" },
    { uid: "ad1", subject: "限时优惠：新品折扣券已到账", from: ["优品商城 <promo@shop.example>"], date: "2026-12-16T02:02:00Z" },
    { uid: "ad2", subject: "Weekly newsletter", from: ["营销中心 <newsletter@vendor.example>"], date: "2026-12-16T02:03:00Z" },
    { uid: "gh1", subject: "[me/repo] Issue #12: 登录报错", from: ["GitHub <notifications@github.com>"], date: "2026-12-16T02:04:00Z" },
    { uid: "work1", subject: "请确认下周计划", from: ["boss@company.com"], date: "2026-12-16T02:05:00Z" },
  ];
  const r = buildWorkDigest({ sinceMs: SINCE, emails, wecom: [] });
  assert.equal(r.hasNew, true);
  assert.equal(r.counts.emails, 2);
  assert.equal(r.filtered.emails, 4);
  assert.ok(r.digest.includes("请确认下周计划"));
  assert.ok(r.digest.includes("Issue #12"));
  assert.ok(!r.digest.includes("Run failed"));
  assert.ok(!r.digest.includes("workflow run failed"));
  assert.ok(!r.digest.includes("限时优惠"));
  assert.ok(!r.digest.includes("Weekly newsletter"));
  const snap = JSON.parse(r.snapshot) as { emails: Array<{ uid: string }> };
  assert.deepEqual(snap.emails.map((x) => x.uid).sort(), ["gh1", "work1"]);
});

test("buildWorkDigest：只有营销/CI 邮件新增 → 视为无新增", () => {
  const r = buildWorkDigest({
    sinceMs: SINCE,
    emails: [
      { uid: "ci1", subject: "[me/repo] Run failed: CI", from: ["notifications@github.com"], date: "2026-12-16T02:00:00Z" },
      { uid: "ad1", subject: "双十二促销", from: ["promo@shop.example"], date: "2026-12-16T02:01:00Z" },
    ],
    wecom: [],
  });
  assert.equal(r.hasNew, false);
  assert.equal(r.filtered.emails, 2);
});

test("updateSourceHealth：失败未达阈值不提醒，连续达到阈值只提醒一次，成功归零", () => {
  assert.equal(SOURCE_FAILURE_REMIND_THRESHOLD, 3);
  let s = updateSourceHealth(undefined, { email: false });
  assert.deepEqual(s.reminders, []);
  assert.equal(s.health.failures.email, 1);
  s = updateSourceHealth(s.health, { email: false });
  assert.deepEqual(s.reminders, []);
  assert.equal(s.health.failures.email, 2);
  s = updateSourceHealth(s.health, { email: false });
  assert.deepEqual(s.reminders, ["email"]);
  assert.equal(s.health.failures.email, 3);
  assert.equal(s.health.reminded.email, true);
  s = updateSourceHealth(s.health, { email: false });
  assert.deepEqual(s.reminders, [], "同一次连续失败不再重复提醒");
  s = updateSourceHealth(s.health, { email: true });
  assert.deepEqual(s.reminders, []);
  assert.equal(s.health.failures.email, 0);
  assert.equal(s.health.reminded.email, false);
  s = updateSourceHealth(s.health, { wecom: false });
  s = updateSourceHealth(s.health, { wecom: false });
  s = updateSourceHealth(s.health, { wecom: false });
  assert.deepEqual(s.reminders, ["wecom"]);
});

test("updateSourceHealth：本轮没查的来源保持原状态", () => {
  const prev = { failures: { wecom: 2 }, reminded: { wecom: true } };
  const r = updateSourceHealth(prev, { email: false });
  assert.equal(r.health.failures.wecom, 2);
  assert.equal(r.health.reminded.wecom, true);
  assert.equal(r.health.failures.email, 1);
  assert.deepEqual(r.reminders, []);
});

test("formatTodoRulesSummary：三类规则都写进摘要，空规则返回空串", () => {
  const summary = formatTodoRulesSummary({
    ignoreConversations: [{ source: "wecom", nameContains: "5.245" }],
    explicitOnlyTopics: [{ keywords: ["舆情监测"] }],
    alwaysRemindTopics: [{ keywords: ["党支部"] }],
  });
  assert.ok(summary.includes("5.245"));
  assert.ok(summary.includes("企业微信"));
  assert.ok(summary.includes("舆情监测"));
  assert.ok(summary.includes("党支部"));
  assert.ok(summary.includes("忽略"));
  assert.equal(formatTodoRulesSummary({}), "");
  assert.equal(formatTodoRulesSummary(undefined), "");
});

test("buildWorkMonitorIntent：工作巡检 intent 带规则摘要、采集摘要与来源失败提醒", () => {
  const rulesSummary = formatTodoRulesSummary({
    ignoreConversations: [{ source: "wecom", nameContains: "5.245" }],
    alwaysRemindTopics: [{ keywords: ["党支部"] }],
  });
  const intent = buildWorkMonitorIntent({
    taskTemplate: "企微+邮箱工作巡检",
    rulesSummary,
    digest: "[企业微信 12-16 02:00] 项目群／乙：麻烦你明天把周报发我",
    snapshotPath: "C:/tmp/snap.json",
  });
  assert.ok(intent.startsWith("企微+邮箱工作巡检"));
  assert.ok(intent.includes("5.245"));
  assert.ok(intent.includes("党支部"));
  assert.ok(intent.includes("本次预采集摘要"));
  assert.ok(intent.includes("麻烦你明天把周报发我"));
  assert.ok(intent.includes("C:/tmp/snap.json"));

  const remind = buildWorkMonitorIntent({
    taskTemplate: "企微+邮箱工作巡检",
    rulesSummary: "",
    failureNotices: ["企业微信连续 3 次读取失败"],
  });
  assert.ok(remind.includes("来源失败提醒"));
  assert.ok(remind.includes("企业微信连续 3 次读取失败"));
  assert.ok(!remind.includes("本次预采集摘要"));
});
