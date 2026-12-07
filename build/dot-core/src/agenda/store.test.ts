import test from "node:test";
import assert from "node:assert/strict";
import { migrate, queryEvents } from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { AgendaStore } from "./store.ts";
import { recoverAgenda } from "./recovery.ts";

test("AgendaStore：来源唯一键去重，条件推进状态", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new AgendaStore(t.db);
    const input = {
      id: "sev_1", triggerId: "trg1", sourceKey: "email:INBOX:1",
      contentHash: "hash1", kind: "email", bodyHash: "body1",
    };
    const first = store.putSource(input);
    assert.equal(first.status, "recorded");
    const again = store.putSource({ ...input, id: "sev_other", status: "dispatched" });
    assert.equal(again.id, "sev_1", "同唯一键复用原行");
    assert.equal(again.status, "dispatched", "重复写入按新状态覆盖（dismissed 除外）");

    assert.equal(store.advanceSource("sev_1", "recorded", "scheduled"), false, "状态不匹配不推进");
    assert.equal(store.advanceSource("sev_1", "dispatched", "scheduled", "task_1"), true);
    assert.equal(store.getSource("sev_1")?.taskId, "task_1");
    assert.deepEqual(store.listSourcesByStatus("scheduled").map((r) => r.id), ["sev_1"]);
  } finally {
    t.cleanup();
  }
});

test("AgendaStore：提案按 source+matter+start_minute 唯一，状态条件推进", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new AgendaStore(t.db);
    const input = {
      id: "spp_1", sourceId: "sev_1", matterKey: "m1", status: "draft" as const,
      artifactHash: "art1", startMinute: "2026-12-03T06:00",
    };
    store.putProposal(input);
    const again = store.putProposal({ ...input, id: "spp_2", status: "waiting_approval" });
    assert.equal(again.id, "spp_1", "同 matter+时间复用");
    assert.equal(again.status, "waiting_approval");
    assert.equal(store.advanceProposal("spp_1", "draft", "scheduled"), false);
    assert.equal(store.advanceProposal("spp_1", "waiting_approval", "scheduled", "fs_1"), true);
    assert.equal(store.getProposal("spp_1")?.eventId, "fs_1");
    assert.deepEqual(store.listProposalsOfSource("sev_1").map((p) => p.id), ["spp_1"]);
  } finally {
    t.cleanup();
  }
});

test("recoverAgenda：recorded 无任务时补建，写事件并推进 dispatched", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const store = new AgendaStore(t.db);
    store.putSource({
      id: "sev_1", triggerId: "trg1", sourceKey: "email:INBOX:1",
      contentHash: "h1", kind: "email", bodyHash: "b1",
    });
    const result = recoverAgenda(t.db);
    assert.equal(result.createdTasks.length, 1);
    assert.equal(store.getSource("sev_1")?.status, "dispatched");
    assert.ok(store.getSource("sev_1")?.taskId);
    const events = queryEvents(t.db, { type: "agenda_recovered" });
    assert.equal(events.length, 1);
    const second = recoverAgenda(t.db);
    assert.equal(second.createdTasks.length, 0, "重复扫描不重复建任务");
  } finally {
    t.cleanup();
  }
});
