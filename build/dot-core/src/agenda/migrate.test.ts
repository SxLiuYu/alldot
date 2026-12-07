import test from "node:test";
import assert from "node:assert/strict";

import { migrate, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { AgendaStore } from "./store.ts";

test("migrate：旧库三列 proposal 唯一键先合并重复行，再重建两列唯一键（合并规则：version → updated_at → terminal 平局）", () => {
  const t = makeTempDb();
  try {
    // 迁移合并规则：同 source_id+matter_key 重复行，先比 version（旧库无该列一律视为 1），
    // 再比 updated_at，最后才用 scheduled/dismissed 的 terminal 状态打破平局。
    // 模拟阶段 A 旧库：没有新列，且提案表仍带三列 UNIQUE。
    t.db.exec(`
      CREATE TABLE agenda_sources (
        id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, source_key TEXT NOT NULL,
        content_hash TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL,
        task_id TEXT, body_hash TEXT NOT NULL, full_body_hash TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(trigger_id, source_key, content_hash));
      CREATE TABLE agenda_proposals (
        id TEXT PRIMARY KEY, source_id TEXT NOT NULL, task_id TEXT,
        matter_key TEXT NOT NULL, status TEXT NOT NULL, artifact_hash TEXT NOT NULL,
        calendar_id TEXT, event_id TEXT, start_minute TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(source_id, matter_key, start_minute));
    `);
    const now = "2026-12-01T00:00:00.000Z";
    t.db.prepare(`INSERT INTO agenda_proposals
      (id, source_id, task_id, matter_key, status, artifact_hash, start_minute, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "spp_old", "sev_1", "task_1", "mk1", "scheduled", "a1", "2026-12-03T06:00", now, now,
    );
    t.db.prepare(`INSERT INTO agenda_proposals
      (id, source_id, task_id, matter_key, status, artifact_hash, start_minute, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "spp_new", "sev_1", "task_1", "mk1", "draft", "a2", "2026-12-03T07:00", now, "2026-12-01T01:00:00.000Z",
    );

    migrate(t.db);

    const ddl = (t.db.prepare("SELECT sql FROM sqlite_master WHERE name = 'agenda_proposals'").get() as { sql: string }).sql;
    assert.match(ddl, /UNIQUE\s*\(\s*source_id\s*,\s*matter_key\s*\)/);
    assert.doesNotMatch(ddl, /UNIQUE\s*\([^)]*start_minute/);
    const sourceColumns = t.db.prepare("PRAGMA table_info(agenda_sources)").all() as Array<{ name: string }>;
    const proposalColumns = t.db.prepare("PRAGMA table_info(agenda_proposals)").all() as Array<{ name: string }>;
    for (const c of ["extraction_status", "extraction_hash", "last_error", "dispatched_at"]) {
      assert.ok(sourceColumns.some((x) => x.name === c), `来源缺列 ${c}`);
    }
    for (const c of ["approval_id", "execution_state", "last_error", "version"]) {
      assert.ok(proposalColumns.some((x) => x.name === c), `提案缺列 ${c}`);
    }
    const rows = t.db.prepare("SELECT id, status, version FROM agenda_proposals").all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 1, "重复 matter_key 合并成一行");
    assert.equal(rows[0]?.id, "spp_new", "旧库无 version 列：两份均视为 1，保留 updated_at 更晚的行");
    assert.equal(rows[0]?.status, "draft", "scheduled 的 terminal 状态只在 version/updated_at 平局时生效");
    const audit = queryEvents(t.db, { type: "agenda_proposal_migrated" });
    assert.equal(audit.length, 1, "被合并的旧行必须留审计事件");
    assert.match(audit[0]!.payload_json, /spp_old/);

    // 第二次迁移不报错、不重复列、不重复审计。
    migrate(t.db);
    assert.equal(
      (t.db.prepare("PRAGMA table_info(agenda_proposals)").all() as Array<{ name: string }>)
        .filter((x) => x.name === "version").length,
      1,
    );
    assert.equal(queryEvents(t.db, { type: "agenda_proposal_migrated" }).length, 1);

    const store = new AgendaStore(t.db);
    const changed = store.putProposal({
      id: "spp_another", sourceId: "sev_1", matterKey: "mk1", status: "draft",
      artifactHash: "a3", startMinute: "2026-12-03T08:00",
    });
    assert.equal(changed.id, "spp_new", "时间变化仍复用同一条提案");
    assert.equal(changed.version, 2);
  } finally {
    t.cleanup();
  }
});
