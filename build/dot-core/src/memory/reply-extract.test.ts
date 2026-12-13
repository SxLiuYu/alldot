/**
 * src/memory/reply-extract.test.ts —— 直答通道的记忆提炼入口（D9，AC7）。
 *
 * 覆盖：门控不命中不调模型；命中才提炼；冷却生效；非 profile/user 丢弃；
 * kind=profile 的候选能过形态校验；第三人称候选被丢弃且落 profile_candidate_rejected；
 * source 落 `reply:<via>`（不落 task:/llm:task_ 排除规则）。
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

const PROFILE_JSON = '[{"kind":"profile","content":"我叫张三，做开发","confidence":0.9}]';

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
    const cap = fakeComplete('[{"kind":"profile","content":"我平时用暗色主题","confidence":0.9}]');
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
    const cap = fakeComplete('[{"kind":"profile","content":"用户是程序员","confidence":0.9}]');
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
    const cap = fakeComplete('[{"kind":"user","content":"我以后都用中文回复","confidence":0.8}]');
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
    assert.ok(!/^task:/.test(entry.source));
    assert.ok(!/^llm:task_/.test(entry.source));
  } finally {
    f.cleanup();
  }
});
