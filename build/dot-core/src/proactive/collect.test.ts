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
