import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { migrate } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { ingestAgendaSource } from "../agenda/ingest.ts";
import { ProactiveMonitor, type SourceEventInput } from "./index.ts";

function triggerFile(dir: string): string {
  const path = join(dir, "triggers.json");
  writeFileSync(path, JSON.stringify([{
    id: "trg_mail", name: "mail", type: "email", enabled: true,
    condition: { folder: "INBOX" }, taskTemplate: "新邮件 {{uid}}", cooldownSec: 0,
    agenda: { enabled: true }, created_at: new Date().toISOString(),
  }]));
  return path;
}

test("onSourceEvent/onTrigger 失败不推进 UID：ingest 抛错时下轮重试", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-ingest-fail-"));
  const path = triggerFile(dir);
  const t = makeTempDb();
  try {
    migrate(t.db);
    let current = [{ uid: "1", subject: "会议", from: "a@b.com", date: "Mon" }];
    let fail = true;
    let ingested = 0;
    let templateCalls = 0;
    const monitor = new ProactiveMonitor(
      async () => { templateCalls += 1; },
      path,
      {
        listUnreadEmails: async () => current,
        fetchEmailBody: async (uid) => `来源事件正文 ${uid}`,
        onSourceEvent: async (event: SourceEventInput) => {
          if (fail) throw new Error("ingest 失败");
          ingestAgendaSource(t.db, event);
          ingested += 1;
        },
      },
    );
    await monitor.tick(); // 基线
    current = [{ uid: "2", subject: "新会议", from: "b@c.com", date: "Tue" }];
    await monitor.tick(); // ingest 失败，UID 2 不推进
    assert.equal(monitor.list()[0]?.condition.seenUids?.includes("2"), false);
    assert.equal(ingested, 0);
    assert.equal(templateCalls, 0, "来源事件失败时不能走 onTrigger 模板任务");

    fail = false;
    await monitor.tick(); // 下轮重试成功
    assert.equal(ingested, 1);
    assert.equal(monitor.list()[0]?.condition.seenUids?.includes("2"), true);
    monitor.stop();
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agenda 事件 ingest 成功后 onTrigger 失败仍提交 UID，重复 ingest 返回成功", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-ingest-cursor-"));
  const path = triggerFile(dir);
  const t = makeTempDb();
  try {
    migrate(t.db);
    let current = [{ uid: "1", subject: "基线", from: "a@b.com", date: "Mon" }];
    const monitor = new ProactiveMonitor(
      async () => { throw new Error("模板路径不该参与 agenda 成功判定"); },
      path,
      {
        listUnreadEmails: async () => current,
        fetchEmailBody: async (uid) => `来源事件正文 ${uid}`,
        onSourceEvent: async (event: SourceEventInput) => {
          ingestAgendaSource(t.db, event);
        },
      },
    );
    await monitor.tick(); // 基线
    current = [{ uid: "2", subject: "新会议", from: "b@c.com", date: "Tue" }];
    await monitor.tick();
    assert.equal(monitor.list()[0]?.condition.seenUids?.includes("2"), true, "ingest 成功即提交游标");
    assert.equal(
      (t.db.prepare("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n,
      1,
      "agenda 来源任务已由 ingest 建好",
    );
    const replay = ingestAgendaSource(t.db, {
      kind: "email", triggerId: "trg_mail", sourceKey: "email:INBOX:2",
      occurredAt: new Date().toISOString(), body: "来源事件正文 2", subject: "新会议",
    });
    assert.equal(replay.sourceId !== "", true);
    assert.equal(replay.taskId !== "", true);
    monitor.stop();
  } finally {
    t.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
