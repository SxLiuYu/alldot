/**
 * src/agenda/store.ts —— 主动值班两张业务表的读写（收尾修复方案 2.1）。
 *
 * 为什么不用 events 扫描做主查询：events 是追加型审计日志，扫它查状态慢且容易
 * 把历史事件当当前状态。两张表只存当前状态，历史仍在 events。
 * 正文继续放 artifacts，表里只存 hash。
 *
 * 所有状态推进都是条件 SQL（WHERE id=? AND status=?），失败返回 false；
 * 调用方要么在 inTransaction 内一起提交，要么明确看见失败，不允许静默跳过。
 */

import { nowIso, type LedgerDb } from "../ledger/db.ts";

export type AgendaExtractionStatus = "pending" | "complete" | "failed";

export type AgendaSourceStatus = "recorded" | "dispatched" | "dismissed" | "scheduled" | "needs_review";

export interface AgendaSourceRow {
  id: string;
  triggerId: string;
  sourceKey: string;
  contentHash: string;
  kind: string;
  status: AgendaSourceStatus;
  taskId: string | null;
  bodyHash: string;
  fullBodyHash: string | null;
  extractionStatus: AgendaExtractionStatus;
  extractionHash: string | null;
  lastError: string | null;
  dispatchedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AgendaProposalStatus =
  | "draft" | "waiting_approval" | "approved" | "scheduled" | "dismissed" | "needs_review";

export type AgendaExecutionState = "none" | "approved" | "executing" | "uncertain";

export interface AgendaProposalRow {
  id: string;
  sourceId: string;
  taskId: string | null;
  matterKey: string;
  status: AgendaProposalStatus;
  artifactHash: string;
  calendarId: string | null;
  eventId: string | null;
  approvalId: string | null;
  executionState: AgendaExecutionState;
  lastError: string | null;
  version: number;
  startMinute: string;
  createdAt: string;
  updatedAt: string;
}

function asSource(row: unknown): AgendaSourceRow | null {
  if (row === null || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return {
    id: String(r["id"] ?? ""),
    triggerId: String(r["trigger_id"] ?? ""),
    sourceKey: String(r["source_key"] ?? ""),
    contentHash: String(r["content_hash"] ?? ""),
    kind: String(r["kind"] ?? ""),
    status: String(r["status"] ?? "") as AgendaSourceStatus,
    taskId: typeof r["task_id"] === "string" ? r["task_id"] : null,
    bodyHash: String(r["body_hash"] ?? ""),
    fullBodyHash: typeof r["full_body_hash"] === "string" ? r["full_body_hash"] : null,
    extractionStatus: String(r["extraction_status"] ?? "pending") as AgendaExtractionStatus,
    extractionHash: typeof r["extraction_hash"] === "string" ? r["extraction_hash"] : null,
    lastError: typeof r["last_error"] === "string" ? r["last_error"] : null,
    dispatchedAt: typeof r["dispatched_at"] === "string" ? r["dispatched_at"] : null,
    createdAt: String(r["created_at"] ?? ""),
    updatedAt: String(r["updated_at"] ?? ""),
  };
}

function asProposal(row: unknown): AgendaProposalRow | null {
  if (row === null || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return {
    id: String(r["id"] ?? ""),
    sourceId: String(r["source_id"] ?? ""),
    taskId: typeof r["task_id"] === "string" ? r["task_id"] : null,
    matterKey: String(r["matter_key"] ?? ""),
    status: String(r["status"] ?? "") as AgendaProposalStatus,
    artifactHash: String(r["artifact_hash"] ?? ""),
    calendarId: typeof r["calendar_id"] === "string" ? r["calendar_id"] : null,
    eventId: typeof r["event_id"] === "string" ? r["event_id"] : null,
    approvalId: typeof r["approval_id"] === "string" ? r["approval_id"] : null,
    executionState: String(r["execution_state"] ?? "none") as AgendaExecutionState,
    lastError: typeof r["last_error"] === "string" ? r["last_error"] : null,
    version: Number(r["version"] ?? 1),
    startMinute: String(r["start_minute"] ?? ""),
    createdAt: String(r["created_at"] ?? ""),
    updatedAt: String(r["updated_at"] ?? ""),
  };
}

function errorText(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

export class AgendaStore {
  private readonly db: LedgerDb;

  constructor(db: LedgerDb) {
    this.db = db;
  }

  putSource(input: {
    id: string;
    triggerId: string;
    sourceKey: string;
    contentHash: string;
    kind: string;
    bodyHash: string;
    fullBodyHash?: string;
    status?: AgendaSourceStatus;
    taskId?: string;
  }): AgendaSourceRow {
    const now = nowIso();
    const status = input.status ?? "recorded";
    // 唯一键冲突时更新 task_id/status，不覆盖已建来源。
    this.db.prepare(`
      INSERT INTO agenda_sources
        (id, trigger_id, source_key, content_hash, kind, status, task_id, body_hash, full_body_hash, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(trigger_id, source_key, content_hash) DO UPDATE SET
        status = CASE WHEN agenda_sources.status = 'dismissed' THEN agenda_sources.status ELSE excluded.status END,
        task_id = COALESCE(excluded.task_id, agenda_sources.task_id),
        updated_at = excluded.updated_at
    `).run(
      input.id, input.triggerId, input.sourceKey, input.contentHash, input.kind, status,
      input.taskId ?? null, input.bodyHash, input.fullBodyHash ?? null, now, now,
    );
    return this.getSource(input.id) ?? this.findByKey(input.triggerId, input.sourceKey, input.contentHash)!;
  }

  getSource(id: string): AgendaSourceRow | null {
    return asSource(this.db.prepare("SELECT * FROM agenda_sources WHERE id = ?").get(id));
  }

  findByKey(triggerId: string, sourceKey: string, contentHash: string): AgendaSourceRow | null {
    return asSource(this.db.prepare(
      "SELECT * FROM agenda_sources WHERE trigger_id = ? AND source_key = ? AND content_hash = ?",
    ).get(triggerId, sourceKey, contentHash));
  }

  /** 条件推进来源状态：只允许从 from 到 to，返回是否成功。 */
  advanceSource(id: string, from: AgendaSourceStatus, to: AgendaSourceStatus, taskId?: string): boolean {
    const now = nowIso();
    const sets = ["status = ?", "updated_at = ?"];
    const params: Array<string | null> = [to, now];
    if (taskId !== undefined) {
      sets.push("task_id = ?");
      params.push(taskId);
    }
    if (to === "dispatched") {
      sets.push("dispatched_at = COALESCE(dispatched_at, ?)");
      params.push(now);
    }
    params.push(id, from);
    const info = this.db.prepare(`
      UPDATE agenda_sources SET ${sets.join(", ")}
      WHERE id = ? AND status = ?
    `).run(...params);
    return Number(info.changes) > 0;
  }

  /** 提取完成/失败：条件从 pending 推进，正文 hash 与错误都写在同一行。 */
  setExtraction(
    id: string,
    from: AgendaExtractionStatus,
    status: AgendaExtractionStatus,
    result: { hash?: string; error?: unknown },
  ): boolean {
    // 提取态单向收敛：complete 不能回退 pending；failed→pending（人工 dismiss 兜底）允许。
    if (from === "complete" && status === "pending") return false;
    const info = this.db.prepare(`
      UPDATE agenda_sources
      SET extraction_status = ?, extraction_hash = COALESCE(?, extraction_hash),
          last_error = ?, updated_at = ?
      WHERE id = ? AND extraction_status = ?
    `).run(
      status,
      result.hash ?? null,
      status === "failed" ? errorText(result.error ?? "unknown") : null,
      nowIso(),
      id,
      from,
    );
    return Number(info.changes) > 0;
  }

  listSourcesByStatus(status: AgendaSourceStatus): AgendaSourceRow[] {
    return (this.db.prepare("SELECT * FROM agenda_sources WHERE status = ? ORDER BY created_at").all(status) as unknown[])
      .map(asSource)
      .filter((r): r is AgendaSourceRow => r !== null);
  }

  /**
   * 提案按 source_id + matter_key 复用。旧库可能还留着三列 UNIQUE 索引，
   * 但 SQL 只按两列查/写，时间修改走同一行 version++。
   */
  putProposal(input: {
    id: string;
    sourceId: string;
    matterKey: string;
    status: AgendaProposalStatus;
    artifactHash: string;
    taskId?: string;
    calendarId?: string;
    eventId?: string;
    approvalId?: string;
    executionState?: AgendaExecutionState;
    lastError?: string;
    startMinute: string;
  }): AgendaProposalRow {
    const now = nowIso();
    const existing = this.findProposalByKey(input.sourceId, input.matterKey);
    const version = existing === null ? 1 : Number(existing.version) + 1;
    const id = existing?.id ?? input.id;
    if (existing === null) {
      this.db.prepare(`
        INSERT INTO agenda_proposals
          (id, source_id, task_id, matter_key, status, artifact_hash, calendar_id, event_id,
           approval_id, execution_state, last_error, version, start_minute, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, input.sourceId, input.taskId ?? null, input.matterKey, input.status, input.artifactHash,
        input.calendarId ?? null, input.eventId ?? null, input.approvalId ?? null,
        input.executionState ?? "none", input.lastError ?? null, version, input.startMinute, now, now,
      );
    } else {
      this.db.prepare(`
        UPDATE agenda_proposals SET
          status = ?, artifact_hash = ?, task_id = COALESCE(?, task_id),
          calendar_id = COALESCE(?, calendar_id),
          event_id = COALESCE(?, event_id),
          approval_id = COALESCE(?, approval_id),
          execution_state = ?, last_error = ?, start_minute = ?, version = ?, updated_at = ?
        WHERE id = ?
      `).run(
        input.status, input.artifactHash, input.taskId ?? null, input.calendarId ?? null,
        input.eventId ?? null, input.approvalId ?? null, input.executionState ?? "none",
        input.lastError ?? null, input.startMinute, version, now, id,
      );
    }
    return this.getProposal(id)!;
  }

  getProposal(id: string): AgendaProposalRow | null {
    return asProposal(this.db.prepare("SELECT * FROM agenda_proposals WHERE id = ?").get(id));
  }

  findProposalByKey(sourceId: string, matterKey: string): AgendaProposalRow | null {
    return asProposal(this.db.prepare(
      "SELECT * FROM agenda_proposals WHERE source_id = ? AND matter_key = ? ORDER BY created_at LIMIT 1",
    ).get(sourceId, matterKey));
  }

  listProposalsOfSource(sourceId: string): AgendaProposalRow[] {
    return (this.db.prepare("SELECT * FROM agenda_proposals WHERE source_id = ? ORDER BY created_at").all(sourceId) as unknown[])
      .map(asProposal)
      .filter((r): r is AgendaProposalRow => r !== null);
  }

  listProposalsByStatus(status: AgendaProposalStatus): AgendaProposalRow[] {
    return (this.db.prepare("SELECT * FROM agenda_proposals WHERE status = ? ORDER BY created_at").all(status) as unknown[])
      .map(asProposal)
      .filter((r): r is AgendaProposalRow => r !== null);
  }

  /** 条件推进提案状态，返回是否成功。to=scheduled 时 condition SQL 顺带写 event_id。 */
  advanceProposal(id: string, from: AgendaProposalStatus, to: AgendaProposalStatus, eventId?: string): boolean {
    const sets = ["status = ?", "updated_at = ?"];
    const params: Array<string | null> = [to, nowIso()];
    if (eventId !== undefined) {
      sets.push("event_id = COALESCE(?, event_id)");
      params.push(eventId);
    }
    params.push(id, from);
    const info = this.db.prepare(`
      UPDATE agenda_proposals SET ${sets.join(", ")}
      WHERE id = ? AND status = ?
    `).run(...params);
    return Number(info.changes) > 0;
  }

  /** 写审批 ID / 执行状态 / 最近错误；仍按当前 status 条件更新。 */
  setProposalExecution(
    id: string,
    status: AgendaProposalStatus,
    patch: { approvalId?: string | null; executionState?: AgendaExecutionState; lastError?: string },
  ): boolean {
    const sets: string[] = ["updated_at = ?"];
    const params: Array<string | null> = [nowIso()];
    if (patch.approvalId !== undefined) {
      sets.push("approval_id = ?");
      params.push(patch.approvalId);
    }
    if (patch.executionState !== undefined) {
      sets.push("execution_state = ?");
      params.push(patch.executionState);
    }
    if (patch.lastError !== undefined) {
      sets.push("last_error = ?");
      params.push(patch.lastError);
    }
    params.push(id, status);
    const info = this.db.prepare(`
      UPDATE agenda_proposals SET ${sets.join(", ")}
      WHERE id = ? AND status = ?
    `).run(...params);
    return Number(info.changes) > 0;
  }
}
