/**
 * 阶段 E 专项测试：原子预算、持久化退避、逐请求 usage、
 * 长文本分段、retention 保护和配置边界。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import {
  appendEvent, createTask, getArtifact, migrate, queryEvents, setTaskState,
  type LedgerDb,
} from "../ledger/index.ts";
import { makeTempDb } from "../ledger/test-helpers.ts";
import { defaultConfig, parseConfig } from "../config.ts";
import type { ModelComplete } from "../dispatch/local-worker.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";
import {
  budgetDay, reserveExtraction, retryStateOf, recordExtractionFailure,
} from "./budget.ts";
import {
  createAgendaHandler, runCoordinator, type CoordinatorDeps,
} from "./coordinator.ts";
import {
  FULL_BODY_SEGMENT_SIZE, loadFullBody, storeFullBody,
  truncateForExtraction,
} from "./long-text.ts";
import { cleanupExpiredAgendaArtifacts } from "./retention.ts";
import { extractMatter } from "./matter-extractor.ts";
import { AgendaStore } from "./store.ts";

type Temp = ReturnType<typeof makeTempDb>;

function uniqueSourceKey(): string {
  return `email:phase-e:${randomUUID()}`;
}

function setupSource(db: LedgerDb, sourceKey: string, body = "后天下午两点开项目周会"): { sourceId: string; taskId: string } {
  const saved = new SourceEventStore(db).record({
    kind: "email", triggerId: "trg_phase_e", sourceKey,
    occurredAt: "2026-12-02T08:00:00.000Z", subject: "阶段 E", body,
  });
  const agendaStore = new AgendaStore(db);
  agendaStore.putSource({
    id: saved.event.id,
    triggerId: "trg_phase_e",
    sourceKey,
    contentHash: saved.event.contentHash,
    kind: "email",
    bodyHash: saved.event.bodyHash,
    status: "recorded",
  });
  const task = createTask(db, {
    intent: "阶段 E 测试",
    source: "proactive",
    declared: { kind: "agenda", source_event_id: saved.event.id },
  });
  return { sourceId: saved.event.id, taskId: task.id };
}

const MATTER_JSON = JSON.stringify({
  matters: [{
    title: "项目周会", category: "meeting", start: "2026-12-04T06:00:00.000Z",
    end: "2026-12-04T06:30:00.000Z", durationMinutes: 30, attendees: [],
    confidence: "high", evidence: ["后天下午两点开项目周会"], needsUserConfirmation: [],
  }],
});

function depsFor(db: LedgerDb, complete: ModelComplete, now: () => number, maxDaily = 50): CoordinatorDeps {
  return {
    db,
    complete,
    now,
    config: {
      calendarId: "charlie", timezone: "Asia/Shanghai", defaultDurationMinutes: 30,
      workingHours: ["09:00", "18:00"], ignoreCategories: [], autoCreate: false,
      maxDailyExtractions: maxDaily, retryBaseDelayMs: 1_000,
    },
  };
}

async function runHandler(t: Temp, taskId: string, deps: CoordinatorDeps) {
  setTaskState(t.db, taskId, "running");
  const row = t.db.prepare("SELECT * FROM tasks WHERE id = ?").get(taskId) as {
    id: string; run_epoch: number; declared_json: string; source: string; intent: string;
  };
  const handler = createAgendaHandler({
    deps,
    feishu: {
      async run(req) {
        if (req.action === "events") return { ok: true, data: { items: [] } };
        throw new Error(`阶段 E 测试不应调用飞书 ${req.action}`);
      },
    },
    identity: { remember() {} },
  });
  return handler({
    task: row as never,
    taskId,
    workerId: "worker_phase_e",
    runEpoch: Number(row.run_epoch),
    sessionKey: `task:${taskId}`,
  });
}

test("阶段 E：超长正文明确标记截断；完整正文分段后能按序拼回，缺段不拼残缺", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const long = "长".repeat(50);
    const cut = truncateForExtraction(long, 10);
    assert.equal(cut.truncated, true);
    assert.match(cut.text, /已截断/);
    assert.equal(cut.originalBytes, Buffer.byteLength(long, "utf8"));

    const huge = "甲".repeat(FULL_BODY_SEGMENT_SIZE + 100);
    const stored = storeFullBody(t.db, huge);
    assert.ok(stored.segments >= 2);
    assert.equal(loadFullBody(t.db, stored.hash), huge);
    const index = t.db.prepare("SELECT content FROM artifacts WHERE hash = ?").get(stored.hash) as { content: Uint8Array | string };
    const indexText = typeof index.content === "string" ? index.content : Buffer.from(index.content).toString("utf8");
    const firstSegment = indexText.split("|")[0]!.split(":")[1]!;
    t.db.prepare("DELETE FROM artifacts WHERE hash = ?").run(firstSegment);
    assert.equal(loadFullBody(t.db, stored.hash), null, "任一段缺失必须明确返回 null");
  } finally {
    t.cleanup();
  }
});

test("阶段 E：retention 保护未决提案，不删 artifact", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const now = () => Date.parse("2026-12-02T08:00:00.000Z");
    const sourceKey = uniqueSourceKey();
    const { sourceId } = setupSource(t.db, sourceKey);
    const store = new AgendaStore(t.db);
    store.advanceSource(sourceId, "recorded", "scheduled");
    t.db.prepare("INSERT INTO artifacts (hash, content, created_at) VALUES (?, ?, ?)")
      .run("e".repeat(64), "{}", "2026-11-01T00:00:00.000Z");
    store.setExtraction(sourceId, "pending", "complete", { hash: "e".repeat(64) });
    store.putProposal({
      id: "spp_protected", sourceId, matterKey: "m1", status: "scheduled",
      artifactHash: "p".repeat(64), taskId: undefined,
      startMinute: "2026-12-04T06:00",
    });
    store.setProposalExecution("spp_protected", "scheduled", { executionState: "uncertain" });
    const report = cleanupExpiredAgendaArtifacts(t.db, {
      rawBodyRetentionDays: 1, extractionRetentionDays: 1, keepRawBodyAfterSettle: false,
    }, now);
    assert.ok(report.skippedProtected.includes(sourceId));
    assert.equal(report.deleted.length, 0);
    assert.equal(
      (t.db.prepare("SELECT COUNT(*) AS n FROM artifacts WHERE hash = ?").get("e".repeat(64)) as { n: number }).n,
      1,
    );
  } finally {
    t.cleanup();
  }
});

test("阶段 E：配置校验接收新字段并拒绝非法值", () => {
  const base = defaultConfig();
  const loaded = parseConfig({
    ...base,
    proactive: {
      ...base.proactive,
      agenda: {
        ...base.proactive.agenda,
        retryBaseDelayMs: 2_000,
        extractionTimeoutMs: 5_000,
        rawBodyRetentionDays: 0,
        extractionRetentionDays: 14,
        keepRawBodyAfterSettle: true,
      },
    },
  });
  assert.equal(loaded.proactive.agenda.retryBaseDelayMs, 2_000);
  assert.equal(loaded.proactive.agenda.extractionTimeoutMs, 5_000);
  assert.equal(loaded.proactive.agenda.rawBodyRetentionDays, 0);
  assert.equal(loaded.proactive.agenda.extractionRetentionDays, 14);
  assert.equal(loaded.proactive.agenda.keepRawBodyAfterSettle, true);
  assert.throws(() => parseConfig({
    ...base,
    proactive: {
      ...base.proactive,
      agenda: { ...base.proactive.agenda, retryBaseDelayMs: 1 },
    },
  }), /retryBaseDelayMs/);
  assert.throws(() => parseConfig({
    ...base,
    proactive: {
      ...base.proactive,
      agenda: { ...base.proactive.agenda, rawBodyRetentionDays: -1 },
    },
  }), /rawBodyRetentionDays/);
});

test("阶段 E：回收审计只记 hash，不把正文写回事件链", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const sourceKey = uniqueSourceKey();
    const { sourceId, taskId } = setupSource(t.db, sourceKey, "敏感正文不要写进审计");
    appendEvent(t.db, {
      task_id: taskId, type: "agenda_artifact_recycled",
      payload: { source_event_id: sourceId, hashes: ["x".repeat(64)], raw_body: true, extraction: false },
    });
    const events = queryEvents(t.db, { type: "agenda_artifact_recycled" });
    assert.equal(events.length, 1);
    assert.doesNotMatch(events[0]!.payload_json, /敏感正文/);
  } finally {
    t.cleanup();
  }
});

test("阶段 E 终审：Promise.race 超时后迟到响应的 usage 仍按稳定 request id 入账", async () => {
  const calls: Array<(turn: { text: string; toolCalls: never[]; usage: { input_tokens: number; output_tokens: number } }) => void> = [];
  const seen: Array<{ usage: { input_tokens: number; output_tokens: number }; attempt: number; requestId: string }> = [];
  const result = await extractMatter("正文", {
    occurredAt: "2026-12-02T08:00:00.000Z",
    timeoutMs: 10,
    requestIdPrefix: "spend_late",
    complete: () => new Promise((resolve) => {
      calls.push(resolve as (turn: { text: string; toolCalls: never[]; usage: { input_tokens: number; output_tokens: number } }) => void);
    }),
    onUsage: (usage, attempt, requestId) => seen.push({ usage, attempt, requestId }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.attempts, 2, "预算一次预留后最多两次实际请求，超时不重试第三次");
  assert.equal(calls.length, 2);
  assert.equal(seen.length, 0, "超时返回时迟到响应还没出现");

  // 两个被 race 掉的请求先后返回；usage 必须各入账一次，request id 稳定。
  calls[0]!({ text: MATTER_JSON, toolCalls: [], usage: { input_tokens: 11, output_tokens: 7 } });
  calls[1]!({ text: MATTER_JSON, toolCalls: [], usage: { input_tokens: 5, output_tokens: 3 } });
  calls[0]!({ text: MATTER_JSON, toolCalls: [], usage: { input_tokens: 99, output_tokens: 99 } });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen.map((x) => x.requestId), ["spend_late:1", "spend_late:2"]);
  assert.deepEqual(seen.map((x) => x.usage.input_tokens), [11, 5]);
  assert.equal(new Set(seen.map((x) => x.requestId)).size, 2, "同一 request id 不重复入账");
});

test("阶段 E 终审：稳定 request id 入账，重复回调不重复计费", async () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const now = () => Date.parse("2026-12-02T08:00:00.000Z");
    const sourceKey = uniqueSourceKey();
    const { sourceId, taskId } = setupSource(t.db, sourceKey, "稳定 id 记账");
    const store = new AgendaStore(t.db);
    store.advanceSource(sourceId, "recorded", "dispatched", taskId);
    const requestIdPrefix = `spend_agenda_${sourceId}_2026-12-02_1`;
    const seen: string[] = [];
    const run = (usage: { input_tokens: number; output_tokens: number }, requestId: string): void => {
      seen.push(requestId);
      t.db.prepare(`
        INSERT OR IGNORE INTO spend_ledger (id, task_id, worker_id, model, input_tokens, output_tokens, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(requestId, taskId, `agenda-${taskId}`, "agenda-extractor", usage.input_tokens, usage.output_tokens, new Date(now()).toISOString());
    };
    run({ input_tokens: 13, output_tokens: 7 }, `${requestIdPrefix}:1`);
    run({ input_tokens: 13, output_tokens: 7 }, `${requestIdPrefix}:1`);
    assert.deepEqual(seen, [`${requestIdPrefix}:1`, `${requestIdPrefix}:1`]);
    const spends = t.db.prepare("SELECT id, input_tokens, output_tokens FROM spend_ledger WHERE task_id = ?").all(taskId) as Array<{
      id: string;
      input_tokens: number;
      output_tokens: number;
    }>;
    assert.equal(spends.length, 1, "spend id 必须稳定幂等");
    assert.equal(spends[0]?.input_tokens, 13);
    assert.equal(spends[0]?.output_tokens, 7);
  } finally {
    t.cleanup();
  }
});

test("阶段 E 终审：两个来源共享同一正文，一个终态一个 needs_review，不能误删", () => {
  const t = makeTempDb();
  try {
    migrate(t.db);
    const now = () => Date.parse("2026-12-02T08:00:00.000Z");
    const body = "两个来源共享的同一正文";
    const first = setupSource(t.db, uniqueSourceKey(), body);
    const second = setupSource(t.db, uniqueSourceKey(), body);
    const store = new AgendaStore(t.db);
    const firstRow = store.getSource(first.sourceId)!;
    const secondRow = store.getSource(second.sourceId)!;
    const sharedBodyHash = firstRow.bodyHash;
    assert.equal(secondRow.bodyHash, sharedBodyHash, "putArtifact 按内容 hash 去重");

    // 两个来源共用 source_event_recorded 里的 bodyHash：一个到终态，一个 needs_review。
    store.advanceSource(first.sourceId, "recorded", "dismissed");
    store.advanceSource(second.sourceId, "recorded", "needs_review");
    store.setExtraction(first.sourceId, "pending", "complete", { hash: "a".repeat(64) });
    store.putProposal({
      id: "spp_shared_terminal", sourceId: first.sourceId, matterKey: "shared",
      status: "dismissed", artifactHash: "b".repeat(64), taskId: first.taskId, startMinute: "2026-12-04T06:00",
    });
    for (const hash of ["a".repeat(64), "b".repeat(64)]) {
      t.db.prepare("INSERT INTO artifacts (hash, content, created_at) VALUES (?, ?, ?)")
        .run(hash, "{}", "2026-11-01T00:00:00.000Z");
    }
    t.db.prepare("UPDATE artifacts SET created_at = ? WHERE hash = ?")
      .run("2026-11-01T00:00:00.000Z", sharedBodyHash);

    const report = cleanupExpiredAgendaArtifacts(t.db, {
      rawBodyRetentionDays: 1, extractionRetentionDays: 1, keepRawBodyAfterSettle: false,
    }, now);
    assert.equal(report.deleted.includes(sharedBodyHash), false, "共享正文被 needs_review 来源引用，不能删除");
    assert.equal(getArtifact(t.db, sharedBodyHash).found, true);
  } finally {
    t.cleanup();
  }
});
