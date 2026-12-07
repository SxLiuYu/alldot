import test from "node:test";
import assert from "node:assert/strict";

import { migrate, queryEvents, type LedgerDb } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { ingestAgendaSource } from "./ingest.ts";
import { AgendaStore } from "./store.ts";
import { recoverAgenda } from "./recovery.ts";
import type { SourceEventInput } from "../proactive/index.ts";

const INPUT: SourceEventInput = {
  kind: "email",
  triggerId: "trg_mail",
  sourceKey: "email:INBOX:1",
  occurredAt: "2026-12-02T10:00:00.000Z",
  subject: "周会",
  from: "boss@example.com",
  body: "后天下午两点开项目周会",
};

function rowCount(db: LedgerDb, table: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

/** 包 prepare，让下一次匹配 SQL 的 run 抛错，模拟“保存来源后建任务失败”。 */
function failOnce(db: LedgerDb, pattern: RegExp): { db: LedgerDb; fired: () => boolean } {
  let fired = false;
  const realPrepare = db.prepare.bind(db);
  const proxy = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") {
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      return (sql: string) => {
        const statement = realPrepare(sql);
        if (!fired && pattern.test(sql)) {
          return {
            run: () => {
              fired = true;
              throw new Error("注入：建任务失败");
            },
          } as unknown as ReturnType<typeof realPrepare>;
        }
        return statement;
      };
    },
  }) as LedgerDb;
  return { db: proxy, fired: () => fired };
}

test("ingestAgendaSource：来源保存 + 建任务中间失败，全部回滚", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const injected = failOnce(t.db, /INSERT INTO tasks/);
    assert.throws(() => ingestAgendaSource(injected.db, INPUT), /注入：建任务失败/);
    assert.equal(injected.fired(), true);
    assert.equal(rowCount(t.db, "agenda_sources"), 0, "来源行必须回滚");
    assert.equal(rowCount(t.db, "tasks"), 0, "任务不能留下");
    assert.equal(queryEvents(t.db).length, 0, "artifact/事件链也不能留下半条来源");
    assert.equal(rowCount(t.db, "artifacts"), 0);
  } finally {
    t.cleanup();
  }
});

test("ingestAgendaSource：正常路径同事务落来源、任务、事件并推进 dispatched", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const result = ingestAgendaSource(t.db, INPUT);
    assert.equal(result.isNew, true);
    const store = new AgendaStore(t.db);
    const source = store.getSource(result.sourceId);
    assert.equal(source?.status, "dispatched");
    assert.equal(source?.taskId, result.taskId);
    assert.ok(source?.dispatchedAt);
    assert.equal(rowCount(t.db, "tasks"), 1);
    assert.equal(queryEvents(t.db, { type: "source_event_recorded" }).length, 1);

    const again = ingestAgendaSource(t.db, INPUT);
    assert.equal(again.isNew, false);
    assert.equal(again.sourceId, result.sourceId);
    assert.equal(again.taskId, result.taskId);
    assert.equal(rowCount(t.db, "tasks"), 1, "重复 ingest 不建第二个任务");
  } finally {
    t.cleanup();
  }
});

test("ingestAgendaSource：旧 recorded 事件存在但来源行缺失时补行补任务，重放成功", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    // 先造一条与 ingest 同口径的 source_event_recorded 事件，再删掉业务行/任务。
    const seeded = ingestAgendaSource(t.db, INPUT);
    const store = new AgendaStore(t.db);
    store.putSource({
      id: "sev_other", triggerId: INPUT.triggerId, sourceKey: "email:INBOX:99",
      contentHash: "h2", kind: "email", bodyHash: "b2",
    });
    // 用 trigger/sourceKey/contentHash 命中 duplicate，但 task_id=NULL。
    t.db.prepare("DELETE FROM tasks WHERE id = ?").run(seeded.taskId);
    t.db.prepare("UPDATE agenda_sources SET task_id = NULL WHERE id = ?").run(seeded.sourceId);
    const replay = ingestAgendaSource(t.db, INPUT);
    assert.equal(replay.sourceId, seeded.sourceId);
    assert.ok(replay.taskId !== "");
    assert.equal(store.getSource(replay.sourceId)?.status, "dispatched");
    assert.equal(store.getSource(replay.sourceId)?.taskId, replay.taskId);
    assert.equal(rowCount(t.db, "tasks"), 1);
    assert.equal(queryEvents(t.db, { type: "source_event_recorded" }).length, 1);

    // 行完全缺失时也补建，不能永久抛错。
    t.db.prepare("DELETE FROM agenda_sources WHERE id = ?").run(seeded.sourceId);
    t.db.prepare("DELETE FROM tasks WHERE id = ?").run(replay.taskId);
    const again = ingestAgendaSource(t.db, INPUT);
    assert.equal(again.sourceId, seeded.sourceId);
    assert.equal(again.taskId !== "", true);
    assert.equal(store.getSource(again.sourceId)?.status, "dispatched");
    assert.equal(rowCount(t.db, "tasks"), 1);
  } finally {
    t.cleanup();
  }
});

test("ingestAgendaSource：来源已终态时不补建任务，转 needs_review", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const seeded = ingestAgendaSource(t.db, INPUT);
    const store = new AgendaStore(t.db);
    t.db.prepare("DELETE FROM tasks WHERE id = ?").run(seeded.taskId);
    t.db.prepare("UPDATE agenda_sources SET status = 'scheduled', task_id = NULL WHERE id = ?").run(seeded.sourceId);

    try {
      ingestAgendaSource(t.db, INPUT);
      assert.fail("终态来源必须抛错，不能静默成功");
    } catch (error) {
      assert.match(String(error), /需人工复核，不自动补建任务/);
    }
    assert.equal(rowCount(t.db, "tasks"), 0, "终态来源不能补建任务");
    assert.equal(store.getSource(seeded.sourceId)?.status, "scheduled", "抛错需同事务回滚，不留下半成品");
  } finally {
    t.cleanup();
  }
});

test("ingestAgendaSource：关联任务已终态时转 needs_review，不静默建第二个任务", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const seeded = ingestAgendaSource(t.db, INPUT);
    const store = new AgendaStore(t.db);
    t.db.prepare("UPDATE tasks SET state = 'done' WHERE id = ?").run(seeded.taskId);

    const result = ingestAgendaSource(t.db, INPUT);
    assert.equal(result.taskId, seeded.taskId, "复用原终态任务");
    assert.equal(store.getSource(seeded.sourceId)?.status, "needs_review");
    assert.equal(store.getSource(seeded.sourceId)?.taskId, seeded.taskId);
    assert.equal(rowCount(t.db, "tasks"), 1, "不建第二个任务");
  } finally {
    t.cleanup();
  }
});

test("recoverAgenda：recorded 无任务时同事务补建，重启只建一个任务", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new AgendaStore(t.db);
    store.putSource({
      id: "sev_recover", triggerId: "trg", sourceKey: "email:INBOX:9",
      contentHash: "h", kind: "email", bodyHash: "b",
    });
    const first = recoverAgenda(t.db);
    assert.equal(first.createdTasks.length, 1);
    assert.equal(store.getSource("sev_recover")?.status, "dispatched");
    assert.equal(rowCount(t.db, "tasks"), 1);
    assert.equal(queryEvents(t.db, { type: "agenda_recovered" }).length, 1);
    const second = recoverAgenda(t.db);
    assert.equal(second.createdTasks.length, 0);
    assert.equal(rowCount(t.db, "tasks"), 1, "第二次扫描不重复补建");
  } finally {
    t.cleanup();
  }
});

test("recoverAgenda：终态任务只关联来源并转 needs_review，不补建第二个任务", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new AgendaStore(t.db);
    store.putSource({
      id: "sev_terminal", triggerId: "trg", sourceKey: "email:INBOX:11",
      contentHash: "h", kind: "email", bodyHash: "b", status: "dispatched",
    });
    const now = new Date().toISOString();
    t.db.prepare(`INSERT INTO tasks (id, intent, declared_json, state, source, created_at, updated_at)
      VALUES ('task_done', '已完成任务', ?, 'done', 'proactive', ?, ?)`)
      .run(JSON.stringify({ kind: "agenda", source_event_id: "sev_terminal" }), now, now);
    const result = recoverAgenda(t.db);
    assert.equal(result.createdTasks.length, 0, "终端任务存在时禁止补建");
    assert.equal(store.getSource("sev_terminal")?.status, "needs_review");
    assert.equal(store.getSource("sev_terminal")?.taskId, "task_done");
    assert.equal(rowCount(t.db, "tasks"), 1);
  } finally {
    t.cleanup();
  }
});

test("recoverAgenda：已有同 source_event_id 任务时只关联，不重复建任务", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new AgendaStore(t.db);
    store.putSource({
      id: "sev_existing", triggerId: "trg", sourceKey: "email:INBOX:10",
      contentHash: "h", kind: "email", bodyHash: "b",
    });
    const now = new Date().toISOString();
    t.db.prepare(`INSERT INTO tasks (id, intent, declared_json, state, source, created_at, updated_at)
      VALUES ('task_existing', '旧任务', ?, 'queued', 'proactive', ?, ?)`)
      .run(JSON.stringify({ kind: "agenda", source_event_id: "sev_existing" }), now, now);
    const result = recoverAgenda(t.db);
    assert.equal(result.createdTasks.length, 0);
    assert.equal(store.getSource("sev_existing")?.taskId, "task_existing");
    assert.equal(rowCount(t.db, "tasks"), 1, "重入扫描不能新建第二个任务");
  } finally {
    t.cleanup();
  }
});
