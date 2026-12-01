/**
 * src/proactive/source-event-store.test.ts —— 第 0 期基础设施验收。
 * 只碰临时账本和假事件，不连邮箱、不建任务、不调飞书。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { migrate, verifyChain, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { SourceEventStore, SOURCE_EVENT_TYPE } from "./source-event-store.ts";
import { ProactiveMonitor, type SourceEventInput } from "./index.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const EMAIL: SourceEventInput = {
  kind: "email",
  triggerId: "trg_mail",
  sourceKey: "email:INBOX:42",
  occurredAt: "2026-12-01T10:00:00.000Z",
  subject: "项目周会",
  from: "boss@example.com",
  body: "明天下午两点开项目周会",
};

test("SourceEventStore：同一事件重复 record 只记一次，原文进 artifacts", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new SourceEventStore(t.db);
    const first = store.record(EMAIL);
    const second = store.record(EMAIL);
    assert.equal(first.isNew, true);
    assert.equal(second.isNew, false);
    assert.equal(first.event.id, second.event.id);
    assert.equal(queryEvents(t.db, { type: SOURCE_EVENT_TYPE }).length, 1);

    const got = store.get(first.event.id);
    assert.ok(got);
    assert.equal(got.body, EMAIL.body);
    assert.equal(got.event.subject, "项目周会");
    assert.equal(got.event.from, "boss@example.com");
    assert.equal(got.event.eventSeq > 0, true);
    assert.equal(verifyChain(t.db).ok, true);
  } finally {
    t.cleanup();
  }
});

test("SourceEventStore：同 UID 内容变了算新事件；网页保留 previousBody 与 diff", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new SourceEventStore(t.db);
    const changed = store.record({ ...EMAIL, body: "改到后天" });
    assert.equal(changed.isNew, true);

    const web: SourceEventInput = {
      kind: "web",
      triggerId: "trg_web",
      sourceKey: "web:https://example.com/a",
      occurredAt: "2026-12-01T11:00:00.000Z",
      url: "https://example.com/a",
      body: "v1\n会议：12-03 14:00",
      previousBody: "v0",
      diff: "+ 会议：12-03 14:00",
    };
    const saved = store.record(web);
    assert.equal(saved.isNew, true);
    const got = store.get(saved.event.id);
    assert.ok(got);
    assert.equal(got.body, web.body);
    assert.equal(got.event.previousBodyHash !== undefined, true);
    assert.equal(got.event.diffHash !== undefined, true);
    assert.equal(store.getBody(got.event.previousBodyHash!), "v0");
    assert.equal(store.getBody(got.event.diffHash!), "+ 会议：12-03 14:00");
  } finally {
    t.cleanup();
  }
});

test("SourceEventStore：网页完整正文按 hash 存档，提取用截断正文", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new SourceEventStore(t.db);
    const full = "<html><body>" + "很长的原文".repeat(5000) + "</body></html>";
    const saved = store.record({
      kind: "web", triggerId: "trg", sourceKey: "web:https://x",
      occurredAt: "2026-12-01T11:00:00.000Z",
      body: "提取用的短正文", fullBody: full,
    });
    const got = store.get(saved.event.id);
    assert.ok(got);
    assert.equal(got.body, "提取用的短正文", "提取正文不被完整原文覆盖");
    assert.ok(saved.event.fullBodyHash !== undefined, "完整正文要存 hash");
    assert.equal(store.getFullBody(saved.event.id), full, "完整正文能按 hash 原样取回");
  } finally {
    t.cleanup();
  }
});

test("ProactiveMonitor：onSourceEvent 与 taskTemplate 并存，不配时旧行为不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-source-"));
  const events: SourceEventInput[] = [];
  const fired: string[] = [];
  try {
    const path = join(dir, "triggers.json");
    writeFileSync(path, JSON.stringify([{
      id: "trg_mail", name: "mail", type: "email", enabled: true,
      condition: { folder: "INBOX" }, taskTemplate: "新邮件 {{uid}}", cooldownSec: 0,
      created_at: new Date().toISOString(),
    }]));
    const mails = [
      { uid: "1", subject: "旧", from: "a@b.com", date: "Mon" },
      { uid: "2", subject: "新", from: "b@c.com", date: "Tue" },
    ];
    let current: Array<{ uid: string; subject: string; from: string; date: string }> = [];
    const monitor = new ProactiveMonitor(
      async (trigger) => { fired.push(trigger.taskTemplate); },
      path,
      {
        listUnreadEmails: async () => current.map((m) => ({ ...m })),
        onSourceEvent: async (e) => { events.push(e); },
      },
    );
    await monitor.tick(); // 基线（空邮箱）
    assert.equal(events.length, 0);
    current = mails;
    await monitor.tick(); // 新邮件 1、2
    assert.equal(fired.length, 2, "模板路径照旧派任务");
    assert.equal(events.length, 2, "结构化出口同时产出");
    assert.equal(events[0]?.kind, "email");
    assert.equal(events[0]?.sourceKey, "email:INBOX:1");
    monitor.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ProactiveMonitor：网页变化产出 sourceEvent，首次只记基线", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-web-source-"));
  const events: SourceEventInput[] = [];
  try {
    const path = join(dir, "triggers.json");
    writeFileSync(path, JSON.stringify([{
      id: "trg_web", name: "web", type: "web_change", enabled: true,
      condition: { url: "https://example.com/a" }, taskTemplate: "变了", cooldownSec: 0,
      created_at: new Date().toISOString(),
    }]));
    let body = "v1\n会议：12-03 14:00";
    const fetchImpl = (async () => ({ ok: true, text: async () => body })) as unknown as typeof fetch;
    const monitor = new ProactiveMonitor(async () => {}, path, {
      fetchImpl,
      onSourceEvent: async (e) => { events.push(e); },
    });
    await monitor.tick(); // 基线
    assert.equal(events.length, 0);
    body = "v1\n会议：12-03 14:00\n新增：13:00 同步";
    await monitor.tick();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.kind, "web");
    assert.equal(events[0]?.url, "https://example.com/a");
    assert.match(events[0]?.diff ?? "", /新增/);
    assert.equal(events[0]?.fullBody, body, "完整原文要带出来存档");
    monitor.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
