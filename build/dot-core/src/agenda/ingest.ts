/**
 * src/agenda/ingest.ts —— 阶段 B 的来源原子入口。
 *
 * 一次调用内完成：保存正文 artifact、写 agenda_sources 行、追加
 * source_event_recorded 审计事件、创建 agenda 任务、推进来源为 dispatched。
 * 任何一步抛错都由 inTransaction 回滚；ProactiveMonitor 只在成功返回后提交
 * UID / 网页游标，所以失败下轮会重试，不会丢事项。
 *
 * 同一 trigger+sourceKey+contentHash 重复 ingest 时复用已有来源和任务，
 * 保证恢复/并发重放不会建出第二个任务。
 */

import { createHash } from "node:crypto";
import {
  appendEvent,
  createTask,
  inTransaction,
  putArtifact,
  scanEventsDesc,
  type LedgerDb,
} from "../ledger/index.ts";
import type { SourceEventInput } from "../proactive/index.ts";
import { SOURCE_EVENT_TYPE, type SourceEventRow } from "../proactive/source-event-store.ts";
import { AgendaStore } from "./store.ts";
import { storeFullBody, truncateForExtraction, loadFullBody } from "./long-text.ts";

/**
 * 与 SourceEventStore.sourceEventHash 同一口径（kind/sourceKey/body/diff 四元组），
 * 不导出到别处用，避免两处漂移时悄悄产生两个来源 ID。
 */
function sourceEventHashOf(input: SourceEventInput): string {
  const sourceKey = (input.sourceKey ?? "").slice(0, 1000);
  const body = (input.body ?? "").slice(0, 200_000);
  return createHash("sha256").update(JSON.stringify([input.kind, sourceKey, body, input.diff ?? ""]), "utf8").digest("hex");
}

function compact(value: string | undefined, max: number): string {
  return (value ?? "").slice(0, max);
}

function existingEvent(
  db: LedgerDb,
  triggerId: string,
  sourceKey: string,
  contentHash: string,
): { sourceId: string; eventSeq: number } | null {
  return scanEventsDesc(db, {
    type: SOURCE_EVENT_TYPE,
    pageSize: 500,
    maxEvents: 100_000,
    match: (event) => {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(event.payload_json) as Record<string, unknown>;
      } catch {
        return null;
      }
      return payload["triggerId"] === triggerId
        && payload["sourceKey"] === sourceKey
        && payload["contentHash"] === contentHash
        ? { sourceId: String(payload["id"] ?? ""), eventSeq: event.seq }
        : null;
    },
  });
}

function sourceHasAnyRow(db: LedgerDb): boolean {
  return db.prepare("SELECT 1 FROM agenda_sources LIMIT 1").get() !== undefined;
}

/**
 * 判断关联任务是否已终结：终态任务不能被 ingest 悄悄复用成“正在派发”。
 * 此时来源按阶段 B 规则转 needs_review，交给人工决定是否重开。
 */
function taskIsTerminal(db: LedgerDb, taskId: string): boolean {
  const row = db.prepare("SELECT state FROM tasks WHERE id = ?").get(taskId) as { state?: string } | undefined;
  return row === undefined || row.state === "done" || row.state === "failed" || row.state === "cancelled";
}

/**
 * 旧事件在、但 agenda_sources 行缺失时，复用 coordinator 的补行口径：
 * 同一事务补来源行和任务，再推进 dispatched。只有 createTask/DB 真失败才抛。
 */
function repairSourceRow(db: LedgerDb, store: AgendaStore, duplicate: { sourceId: string; eventSeq: number }, input: SourceEventInput): { sourceId: string; taskId: string } {
  return inTransaction(db, () => {
    const existing = store.findByKey(duplicateSourceTrigger(input), duplicateSourceKey(input), sourceEventHashOf(input));
    if (existing !== null) {
      // 有同来源任务时先看它是否已终结；终态任务不能静默再造一个，转人工处理。
      if (existing.taskId !== null) {
        if (taskIsTerminal(db, existing.taskId)) {
          if (!store.advanceSource(existing.id, existing.status, "needs_review", existing.taskId)) {
            // 状态已被并发路径改过，重读后再按当前状态决定。
            if (store.getSource(existing.id)?.status !== "needs_review") {
              throw new Error(`来源 ${existing.id} 状态已变，不能转人工复核`);
            }
          }
        }
        return { sourceId: existing.id, taskId: existing.taskId };
      }
      // recorded/dispatched 来源无任务：补建后保持原状态（recorded 推进到 dispatched）。
      // 已是 needs_review/scheduled/dismissed 等终态：先转回人工，绝不自动补建任务。
      if (existing.status !== "recorded" && existing.status !== "dispatched") {
        if (!store.advanceSource(existing.id, existing.status, "needs_review")) {
          throw new Error(`来源 ${existing.id} 状态已变，不能转人工复核`);
        }
        throw new Error(`来源 ${existing.id} 已处于 ${existing.status}，需人工复核，不自动补建任务`);
      }
      const task = createTask(db, {
        intent: `主动值班：${duplicateSourceTrigger(input)}`,
        source: "proactive",
        declared: { kind: "agenda", source_event_id: existing.id, proposal_id: "" },
      });
      // recorded → dispatched；dispatched 保持 dispatched 并只回填 task_id。
      if (!store.advanceSource(existing.id, existing.status, "dispatched", task.id)) {
        throw new Error(`来源 ${existing.id} 状态已变，不能补建任务`);
      }
      return { sourceId: existing.id, taskId: task.id };
    }

    const source = store.putSource({
      id: duplicate.sourceId,
      triggerId: duplicateSourceTrigger(input),
      sourceKey: duplicateSourceKey(input),
      contentHash: sourceEventHashOf(input),
      kind: input.kind,
      bodyHash: putArtifact(db, truncateForExtraction(input.body ?? "").text).hash,
      fullBodyHash: input.fullBody === undefined ? undefined : storeFullBody(db, input.fullBody).hash,
      status: "recorded",
    });
    const task = createTask(db, {
      intent: `主动值班：${duplicateSourceTrigger(input)}`,
      source: "proactive",
      declared: { kind: "agenda", source_event_id: source.id, proposal_id: "" },
    });
    if (!store.advanceSource(source.id, "recorded", "dispatched", task.id)) {
      throw new Error(`来源 ${source.id} 状态已变，不能补建任务`);
    }
    return { sourceId: source.id, taskId: task.id };
  });
}

function duplicateSourceTrigger(input: SourceEventInput): string {
  return compact(input.triggerId, 200);
}

function duplicateSourceKey(input: SourceEventInput): string {
  return compact(input.sourceKey, 1000);
}

export interface IngestResult {
  isNew: boolean;
  sourceId: string;
  taskId: string;
  event: SourceEventRow;
}

function decodeEvent(seq: number, payload: Record<string, unknown>): SourceEventRow {
  return {
    id: String(payload["id"] ?? ""),
    triggerId: String(payload["triggerId"] ?? ""),
    kind: payload["kind"] === "web" ? "web" : "email",
    sourceKey: String(payload["sourceKey"] ?? ""),
    contentHash: String(payload["contentHash"] ?? ""),
    occurredAt: String(payload["occurredAt"] ?? ""),
    subject: typeof payload["subject"] === "string" ? payload["subject"] : undefined,
    from: typeof payload["from"] === "string" ? payload["from"] : undefined,
    url: typeof payload["url"] === "string" ? payload["url"] : undefined,
    bodyHash: String(payload["bodyHash"] ?? ""),
    fullBodyHash: typeof payload["fullBodyHash"] === "string" ? payload["fullBodyHash"] : undefined,
    rawBodyBytes: typeof payload["rawBodyBytes"] === "number" ? payload["rawBodyBytes"] : undefined,
    rawBodyTruncated: typeof payload["rawBodyTruncated"] === "boolean" ? payload["rawBodyTruncated"] : undefined,
    fullBodyBytes: typeof payload["fullBodyBytes"] === "number" ? payload["fullBodyBytes"] : undefined,
    fullBodySegments: typeof payload["fullBodySegments"] === "number" ? payload["fullBodySegments"] : undefined,
    previousBodyHash: typeof payload["previousBodyHash"] === "string" ? payload["previousBodyHash"] : undefined,
    diffHash: typeof payload["diffHash"] === "string" ? payload["diffHash"] : undefined,
    eventSeq: seq,
  };
}

/**
 * 阶段 B 唯一来源入库口。正常路径返回时来源是 dispatched 且已有任务；
 * 若来源已是终态，不补建第二个任务，转 needs_review 交由阶段 B 明确策略处理。
 * 重复调用返回同一 sourceId / taskId。
 */
export function ingestAgendaSource(db: LedgerDb, input: SourceEventInput): IngestResult {
  const triggerId = compact(input.triggerId, 200);
  const sourceKey = compact(input.sourceKey, 1000);
  const body = compact(input.body, 200_000);
  const contentHash = sourceEventHashOf({ ...input, triggerId, sourceKey, body });
  const store = new AgendaStore(db);

  return inTransaction(db, () => {
    const sourceRow = store.findByKey(triggerId, sourceKey, contentHash);
    const duplicate = sourceRow === null && !sourceHasAnyRow(db)
      ? existingEvent(db, triggerId, sourceKey, contentHash)
      : null;
    if (sourceRow !== null || duplicate !== null) {
      const found = sourceRow ?? (duplicate === null ? null : store.getSource(duplicate.sourceId));
      const needsRepair = found === null || found.taskId === null || taskIsTerminal(db, found.taskId);
      const repaired = needsRepair
        ? repairSourceRow(db, store, { sourceId: found?.id ?? duplicate!.sourceId, eventSeq: duplicate?.eventSeq ?? 0 }, input)
        : { sourceId: found.id, taskId: found.taskId! };
      const source = store.getSource(repaired.sourceId)!;
      return {
        isNew: needsRepair,
        sourceId: source.id,
        taskId: repaired.taskId,
        event: decodeEvent(duplicate?.eventSeq ?? 0, {
          id: source.id,
          triggerId,
          kind: input.kind,
          sourceKey,
          contentHash,
          occurredAt: input.occurredAt,
          subject: input.subject,
          from: input.from,
          url: input.url,
          bodyHash: source.bodyHash,
          fullBodyHash: source.fullBodyHash ?? undefined,
          rawBodyBytes: input.body === undefined ? undefined : Buffer.byteLength(input.body, "utf8"),
          rawBodyTruncated: input.body !== undefined && input.body.length > 200_000,
        }),
      };
    }

    const rawBody = truncateForExtraction(input.body ?? "");
    const bodyHash = putArtifact(db, rawBody.text).hash;
    const fullBody = input.fullBody === undefined ? undefined : storeFullBody(db, input.fullBody);
    const fullBodyHash = fullBody?.hash;
    const previousBodyHash = input.previousBody === undefined
      ? undefined
      : putArtifact(db, compact(input.previousBody, 200_000)).hash;
    const diffHash = input.diff === undefined ? undefined : putArtifact(db, compact(input.diff, 100_000)).hash;
    const id = `sev_${contentHash.slice(0, 16)}`;

    const payload = {
      id,
      triggerId,
      kind: input.kind,
      sourceKey,
      contentHash,
      occurredAt: input.occurredAt,
      subject: input.subject === undefined ? undefined : compact(input.subject, 500),
      from: input.from === undefined ? undefined : compact(input.from, 500),
      url: input.url === undefined ? undefined : compact(input.url, 2000),
      bodyHash,
      fullBodyHash,
      rawBodyBytes: rawBody.originalBytes,
      rawBodyTruncated: rawBody.truncated,
      fullBodyBytes: fullBody?.originalBytes ?? null,
      fullBodySegments: fullBody?.segments ?? null,
      previousBodyHash,
      diffHash,
    };

    // recorded → task → dispatched 全在同一事务：中途任何一步失败都回滚，
    // 调用方不会以为来源已保存，UID/网页游标也不会推进。
    const source = store.putSource({
      id,
      triggerId,
      sourceKey,
      contentHash,
      kind: input.kind,
      bodyHash,
      fullBodyHash,
      status: "recorded",
    });
    const task = createTask(db, {
      intent: `主动值班：${triggerId}`,
      source: "proactive",
      declared: { kind: "agenda", source_event_id: source.id, proposal_id: "" },
    });
    if (!store.advanceSource(source.id, "recorded", "dispatched", task.id)) {
      throw new Error(`来源 ${source.id} 状态已变，不能推进 dispatched`);
    }
    const appended = appendEvent(db, { type: SOURCE_EVENT_TYPE, payload: { ...payload, id: source.id } });

    return {
      isNew: true,
      sourceId: source.id,
      taskId: task.id,
      event: decodeEvent(appended.seq, { ...payload, id: source.id }),
    };
  });
}
