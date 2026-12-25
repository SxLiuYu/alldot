/**
 * src/memory/reply-extract.test.ts —— 直答通道的记忆提炼入口（D9，AC7）。
 *
 * 覆盖：门控不命中不调模型；命中才提炼；冷却生效；非 profile/user 丢弃；
 * kind=profile 的候选能过形态校验；第三人称候选被丢弃且落 profile_candidate_rejected；
 * source 落 `reply:<via>`（不落 task:/llm:task_ 排除规则）；
 * user/profile 候选必须有用户原话 quote（容忍首尾空白与成对引号），缺失或来自回话就丢。
 * 全部用临时账本 + 临时记忆文件，不读真 memory.jsonl、不调真模型。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { appendEvent, migrate, openLedger, queryEvents, type LedgerDb } from "../ledger/index.ts";
import { MemoryStore } from "./index.ts";
import { extractFromReply } from "./reply-extract.ts";

interface Fixture {
  db: LedgerDb;
  store: MemoryStore;
  dir: string;
  cleanup: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "reply-extract-test-"));
  const db = openLedger(":memory:");
  migrate(db);
  const store = new MemoryStore(join(dir, "memory.jsonl"));
  return {
    db,
    store,
    dir,
    cleanup: () => {
      try { db.close(); } catch { /* 已关 */ }
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* 删不掉就算了 */ }
    },
  };
}

function fakeComplete(text: string): { calls: string[]; complete: (prompt: string) => Promise<{ text: string }> } {
  const calls: string[] = [];
  return {
    calls,
    complete: async (prompt: string) => {
      calls.push(prompt);
      return { text };
    },
  };
}

const PROFILE_JSON = '[{"kind":"profile","content":"我叫张三，做开发","quote":"我叫张三，做开发","confidence":0.9}]';

test("门控不命中（不是自我介绍、也没有记住/以后/每次）→ 不调模型", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete(PROFILE_JSON);
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "feishu-ws",
      userText: "今天天气怎么样",
      replyText: "晴。",
      cooldownSec: 600,
    });
    assert.equal(r.skipped, "gate");
    assert.equal(cap.calls.length, 0, "门控不中不许花 token");
    assert.equal(f.store.count(), 0);
  } finally {
    f.cleanup();
  }
});

test("命中自我介绍句式 → 提炼一条 profile，source 是 reply:<via>", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete(PROFILE_JSON);
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "feishu-ws",
      userText: "我叫张三，做开发",
      replyText: "记住了。",
      cooldownSec: 600,
    });
    assert.equal(r.extracted, 1);
    assert.equal(cap.calls.length, 1);
    const entries = f.store.all();
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.kind, "profile");
    assert.equal(entries[0]?.source, "reply:feishu-ws");
    assert.equal(entries[0]?.confidence, 0.7);
    assert.equal(entries[0]?.quote, "我叫张三，做开发");
    const events = queryEvents(f.db, { type: "reply_memory_extracted", limit: 10 });
    assert.equal(events.length, 1, "提炼成功要落 reply_memory_extracted（冷却靠它）");
  } finally {
    f.cleanup();
  }
});

test("冷却生效：最近一条 reply_memory_extracted 在冷却期内 → 跳过且不调模型", async () => {
  const f = fixture();
  try {
    appendEvent(f.db, { type: "reply_memory_extracted", task_id: null, payload: { kind: "profile" } });
    const cap = fakeComplete(PROFILE_JSON);
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "feishu-ws",
      userText: "我叫张三",
      replyText: "记住了。",
      cooldownSec: 600,
    });
    assert.equal(r.skipped, "cooldown");
    assert.equal(cap.calls.length, 0);
    assert.equal(f.store.count(), 0);
  } finally {
    f.cleanup();
  }
});

test("非 profile/user 的候选丢弃，落 profile_candidate_rejected(reason=kind)", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"task","content":"这次用了 exec 手","confidence":0.9}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "记住这次用 exec",
      replyText: "好。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 0);
    assert.equal(r.rejected, 1);
    assert.equal(f.store.count(), 0);
    const events = queryEvents(f.db, { type: "profile_candidate_rejected", limit: 10 });
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0]?.payload_json ?? "{}") as { reason?: string; content_sha256?: string };
    assert.equal(payload.reason, "kind");
    assert.equal(typeof payload.content_sha256, "string");
    assert.ok(!(events[0]?.payload_json ?? "").includes("这次用了 exec 手"), "事件里不许写用户原话");
  } finally {
    f.cleanup();
  }
});

test("kind=profile 的候选能通过形态校验（原来只认 kind=user）", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"profile","content":"我平时用暗色主题","quote":"我平时用暗色主题","confidence":0.9}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "记住我平时用暗色主题",
      replyText: "好。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 1);
    assert.equal(f.store.listByKind("profile").length, 1);
  } finally {
    f.cleanup();
  }
});

test("第三人称候选被丢弃，落 profile_candidate_rejected(reason=shape)", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"profile","content":"用户是程序员","quote":"我是程序员","confidence":0.9}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "记住我是程序员",
      replyText: "好。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 0);
    assert.equal(r.rejected, 1);
    assert.equal(f.store.count(), 0);
    const events = queryEvents(f.db, { type: "profile_candidate_rejected", limit: 10 });
    assert.equal(events.length, 1);
    const payload = JSON.parse(events[0]?.payload_json ?? "{}") as { reason?: string };
    assert.equal(payload.reason, "shape");
  } finally {
    f.cleanup();
  }
});

test("提炼出的条目 source 不落 task:/llm:task_ 排除规则", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"user","content":"我以后都用中文回复","quote":"以后都用中文回复","confidence":0.8}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "以后都用中文回复我",
      replyText: "好。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 1);
    const entry = f.store.all()[0];
    assert.ok(entry !== undefined);
    assert.equal(entry.source, "reply:api");
    assert.equal(entry.quote, "以后都用中文回复");
    assert.ok(!/^task:/.test(entry.source));
    assert.ok(!/^llm:task_/.test(entry.source));
  } finally {
    f.cleanup();
  }
});

test("user 候选 quote 是用户原话子串 → 保留，记忆带 quote 出处", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"user","content":"以后都用中文回复","quote":"以后都用中文回复","confidence":0.8}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "记住我以后都用中文回复",
      replyText: "好的，我记住了。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 1);
    assert.equal(r.rejected, 0);
    const entry = f.store.all()[0];
    assert.equal(entry?.kind, "user");
    assert.equal(entry?.quote, "以后都用中文回复");
    const reread = new MemoryStore(join(f.dir, "memory.jsonl"));
    assert.equal(reread.all()[0]?.quote, "以后都用中文回复", "quote 要落进 JSONL，不只是内存");
    assert.match(cap.calls[0] ?? "", /quote/, "提示词要向模型要 quote");
  } finally {
    f.cleanup();
  }
});

test("带 messageId 时记忆条目与事件都记下来源消息编号（2026-12-16 评估）", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"user","content":"以后都用中文回复","quote":"以后都用中文回复","confidence":0.8}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "feishu-ws",
      messageId: "om_abc123",
      userText: "记住我以后都用中文回复",
      replyText: "好的。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 1);
    const entry = f.store.all()[0];
    assert.equal(entry?.quote, "以后都用中文回复");
    assert.equal(entry?.message_id, "om_abc123");
    const reread = new MemoryStore(join(f.dir, "memory.jsonl"));
    assert.equal(reread.all()[0]?.message_id, "om_abc123", "message_id 要落进 JSONL");
    const events = queryEvents(f.db, { type: "reply_memory_extracted", limit: 10 });
    const payload = JSON.parse(events.at(-1)?.payload_json ?? "{}") as { message_id?: string };
    assert.equal(payload.message_id, "om_abc123");
  } finally {
    f.cleanup();
  }
});

test("user 候选缺 quote → 丢弃，落 profile_candidate_rejected(reason=quote)", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"user","content":"以后都用中文回复","confidence":0.8}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "记住我以后都用中文回复",
      replyText: "好的。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 0);
    assert.equal(r.rejected, 1);
    assert.equal(f.store.count(), 0);
    const events = queryEvents(f.db, { type: "profile_candidate_rejected", limit: 10 });
    assert.equal(JSON.parse(events[0]?.payload_json ?? "{}").reason, "quote");
  } finally {
    f.cleanup();
  }
});

test("user 候选的 quote 来自 charlie 回话 → 丢弃", async () => {
  const f = fixture();
  try {
    const cap = fakeComplete('[{"kind":"user","content":"我平时用浅色主题","quote":"我平时用浅色主题","confidence":0.8}]');
    const r = await extractFromReply({
      store: f.store,
      db: f.db,
      complete: cap.complete,
      via: "api",
      userText: "记住我平时用暗色主题",
      replyText: "我平时用浅色主题。",
      cooldownSec: 0,
    });
    assert.equal(r.extracted, 0);
    assert.equal(r.rejected, 1);
    assert.equal(f.store.count(), 0);
    const events = queryEvents(f.db, { type: "profile_candidate_rejected", limit: 10 });
    assert.equal(JSON.parse(events[0]?.payload_json ?? "{}").reason, "quote");
    assert.ok(!(events[0]?.payload_json ?? "").includes("我平时用浅色主题"), "拒绝事件不写原话");
  } finally {
    f.cleanup();
  }
});

test("quote 容忍首尾空白与全角/半角引号包裹，仍必须是连续原文", async () => {
  for (const wrapped of ['  「以后都用中文回复」  ', '  "以后都用中文回复"  ']) {
    const f = fixture();
    try {
      const cap = fakeComplete(JSON.stringify([{
        kind: "user", content: "以后都用中文回复", quote: wrapped, confidence: 0.8,
      }]));
      const r = await extractFromReply({
        store: f.store,
        db: f.db,
        complete: cap.complete,
        via: "api",
        userText: "记住我以后都用中文回复",
        replyText: "好的。",
        cooldownSec: 0,
      });
      assert.equal(r.extracted, 1);
      assert.equal(f.store.all()[0]?.quote, "以后都用中文回复");
    } finally {
      f.cleanup();
    }
  }
});
