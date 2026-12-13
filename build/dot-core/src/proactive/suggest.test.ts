/**
 * src/proactive/suggest.test.ts —— 「猜你想要」（D10，AC8 第三块）。
 *
 * 覆盖：默认关（enabled=false 直接返回，不读账本）；冷却（同一轮之后第二次不再建卡）；
 * 每次最多 1 条；只读本地、不外发请求、不调模型（把全局 fetch 换成会抛的实现也照跑）。
 * 全部用临时账本 + 临时记忆文件，不读真账本/真 memory.jsonl。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate, openLedger, queryEvents, type LedgerDb } from "../ledger/index.ts";
import { createTask } from "../ledger/test-helpers.ts";
import { MemoryStore } from "../memory/index.ts";
import { runSuggestTick } from "./suggest.ts";

interface Fixture {
  db: LedgerDb;
  store: MemoryStore;
  dir: string;
  cleanup: () => void;
}

function fixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "suggest-test-"));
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

function approvals(db: LedgerDb): Array<{ id: string; kind: string; status: string; subject_key: string; detail_json: string }> {
  return db.prepare("SELECT id, kind, status, subject_key, detail_json FROM approvals").all() as Array<{
    id: string;
    kind: string;
    status: string;
    subject_key: string;
    detail_json: string;
  }>;
}

test("默认关：enabled=false 直接返回，不建卡、不落事件", async () => {
  const f = fixture();
  try {
    createTask(f.db, { state: "done", intent: "整理上周的会议纪要" });
    f.store.add("profile", "我是做后端开发的", { confidence: 0.9 });
    const r = await runSuggestTick({ db: f.db, store: f.store, enabled: false, cooldownSec: 21600 });
    assert.equal(r.skipped, "disabled");
    assert.equal(approvals(f.db).length, 0);
    assert.equal(queryEvents(f.db, { type: "suggest_emitted", limit: 5 }).length, 0);
  } finally {
    f.cleanup();
  }
});

test("冷却：第一条建议之后，同一时刻再跑一轮不再建卡", async () => {
  const f = fixture();
  try {
    createTask(f.db, { state: "done", intent: "整理上周的会议纪要" });
    f.store.add("profile", "我是做后端开发的", { confidence: 0.9 });
    const first = await runSuggestTick({ db: f.db, store: f.store, enabled: true, cooldownSec: 21600 });
    assert.equal(first.emitted, true);
    assert.equal(approvals(f.db).length, 1);
    const second = await runSuggestTick({ db: f.db, store: f.store, enabled: true, cooldownSec: 21600 });
    assert.equal(second.skipped, "cooldown");
    assert.equal(approvals(f.db).length, 1);
  } finally {
    f.cleanup();
  }
});

test("每次最多 1 条：多个已完成任务也只建一张建议卡", async () => {
  const f = fixture();
  try {
    createTask(f.db, { state: "done", intent: "整理上周的会议纪要" });
    createTask(f.db, { state: "done", intent: "把发票按月份归档" });
    createTask(f.db, { state: "done", intent: "检查备份盘还剩多少空间" });
    f.store.add("profile", "我是做后端开发的", { confidence: 0.9 });
    const r = await runSuggestTick({ db: f.db, store: f.store, enabled: true, cooldownSec: 21600 });
    assert.equal(r.emitted, true);
    const rows = approvals(f.db);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.kind, "intent");
    assert.ok((rows[0]?.subject_key ?? "").startsWith("suggest:"));
    const detail = JSON.parse(rows[0]?.detail_json ?? "{}") as { intent?: string; why?: string; signals?: { source_task_id?: string } };
    assert.ok((detail.intent ?? "").length > 0);
    assert.ok((detail.why ?? "").length > 0, "每条建议都要带「为什么建议」");
    assert.ok((detail.signals?.source_task_id ?? "").length > 0);
  } finally {
    f.cleanup();
  }
});

test("只读不外发、不调模型：全局 fetch 被换成一调用就抛，照样跑通", async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  globalThis.fetch = (async () => {
    fetchCalls += 1;
    throw new Error("suggest 不该发任何外部请求");
  }) as typeof fetch;
  try {
    createTask(f.db, { state: "done", intent: "整理上周的会议纪要" });
    f.store.add("profile", "我是做后端开发的", { confidence: 0.9 });
    const r = await runSuggestTick({ db: f.db, store: f.store, enabled: true, cooldownSec: 21600 });
    assert.equal(r.emitted, true);
    assert.equal(fetchCalls, 0, "suggest 只读本地，不许发外部请求");
  } finally {
    globalThis.fetch = originalFetch;
    f.cleanup();
  }
});
