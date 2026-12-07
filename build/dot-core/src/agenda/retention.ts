/**
 * src/agenda/retention.ts —— 阶段 E 的 artifact 保留与正文回收标记。
 *
 * 只处理 agenda 来源正文（body/fullBody/previousBody/diff）和提取结果 artifact；
 * 删除动作与不含正文的审计事件写在同一事务。未决审批、executing/uncertain、
 * needs_review 的来源一律不删；retentionDays=0 表示不自动删除。
 * 清理失败只记录，由调用方隔离异常，不影响主流程。
 */

import { appendEvent, deleteArtifacts, getArtifact, inTransaction, type LedgerDb } from "../ledger/index.ts";
import { budgetDay } from "./budget.ts";
import { AgendaStore, type AgendaProposalRow, type AgendaSourceRow } from "./store.ts";
import { SourceEventStore } from "../proactive/source-event-store.ts";

export const RECYCLED_BODY_REASON = "raw_body_recycled_by_retention";

export interface RetentionSettings {
  rawBodyRetentionDays: number;
  extractionRetentionDays: number;
  keepRawBodyAfterSettle: boolean;
}

export interface RetentionReport {
  deleted: string[];
  skippedProtected: string[];
  errors: string[];
}

interface AgendaTransaction {
  source: AgendaSourceRow;
  proposals: AgendaProposalRow[];
  approvals: Set<string>;
}

function terminalSource(source: AgendaSourceRow): boolean {
  return source.status === "scheduled" || source.status === "dismissed";
}

function protectedSource(tx: AgendaTransaction): boolean {
  if (tx.source.status === "needs_review" || !terminalSource(tx.source)) return true;
  if (tx.source.extractionStatus !== "complete" || tx.source.extractionHash === null || tx.source.extractionHash === "") return true;
  if (tx.proposals.length === 0) return true;
  if (tx.proposals.some((p) => p.status === "needs_review" || p.status === "waiting_approval"
    || p.status === "approved" || p.status === "draft"
    || p.executionState === "executing" || p.executionState === "uncertain" || p.executionState === "approved")) {
    return true;
  }
  const pending = tx.approvals;
  return tx.proposals.some((p) => p.approvalId !== null && p.approvalId !== "" && pending.has(p.approvalId));
}

function hashesFromEvent(db: LedgerDb, source: AgendaSourceRow): { body: string[]; extraction: string[] } {
  const rows = db.prepare(
    "SELECT payload_json FROM events WHERE type = 'source_event_recorded' ORDER BY seq DESC",
  ).all() as Array<{ payload_json?: string }>;
  const body: string[] = [];
  for (const row of rows) {
    try {
      const payload = JSON.parse(row.payload_json ?? "{}") as Record<string, unknown>;
      if (payload["id"] !== source.id) continue;
      for (const key of ["bodyHash", "fullBodyHash", "previousBodyHash", "diffHash"]) {
        const hash = payload[key];
        if (typeof hash === "string" && hash !== "" && !body.includes(hash)) body.push(hash);
      }
      break;
    } catch {
      continue;
    }
  }
  if (source.bodyHash !== "" && !body.includes(source.bodyHash)) body.unshift(source.bodyHash);
  if (source.fullBodyHash !== null && !body.includes(source.fullBodyHash)) body.push(source.fullBodyHash);
  const fullBodyHashes = new SourceEventStore(db).fullBodyHashesOf(source.id);
  for (const hash of fullBodyHashes) {
    if (!body.includes(hash)) body.push(hash);
  }
  const extraction: string[] = [];
  if (source.extractionHash !== null && source.extractionHash !== "") extraction.push(source.extractionHash);
  return { body, extraction };
}

/**
 * 清理一个候选 hash 是否仍被当前来源之外的任何引用占用。
 *
 * artifacts 按内容 hash 全局去重：同一正文/提取结果可能被多个来源、提案索引、
 * 长文本分段索引引用。删除前必须看清所有引用；只要还有别的引用就跳过。
 */
function hashHasExternalReference(
  db: LedgerDb,
  hash: string,
  currentSourceId: string,
  store: AgendaStore,
): boolean {
  // 共享引用检查：受保护来源与提案索引仍引用 hash 时也算有效引用，不能误删。
  for (const row of db.prepare("SELECT id, body_hash, full_body_hash, extraction_hash FROM agenda_sources").all() as Array<{
    id?: string;
    body_hash?: string;
    full_body_hash?: string | null;
    extraction_hash?: string | null;
  }>) {
    const id = String(row.id ?? "");
    if (id === currentSourceId) continue;
    if (row.body_hash === hash || row.full_body_hash === hash || row.extraction_hash === hash) return true;
    if (store.listProposalsOfSource(id).some((p) => p.artifactHash === hash)) return true;
  }
  for (const row of db.prepare("SELECT source_id, artifact_hash FROM agenda_proposals").all() as Array<{
    source_id?: string;
    artifact_hash?: string;
  }>) {
    if (String(row.artifact_hash ?? "") === hash && String(row.source_id ?? "") !== currentSourceId) return true;
  }
  for (const row of db.prepare(
    "SELECT payload_json FROM events WHERE type = 'source_event_recorded' ORDER BY seq DESC",
  ).all() as Array<{ payload_json?: string }>) {
    try {
      const payload = JSON.parse(row.payload_json ?? "{}") as Record<string, unknown>;
      if (payload["id"] === currentSourceId) continue;
      for (const key of ["bodyHash", "fullBodyHash", "previousBodyHash", "diffHash"]) {
        if (payload[key] === hash) return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function expired(db: LedgerDb, hash: string, days: number, cutoff: number): boolean {
  if (days === 0) return false;
  if (!getArtifact(db, hash).found) return false;
  const row = db.prepare("SELECT created_at FROM artifacts WHERE hash = ?").get(hash) as { created_at?: string } | undefined;
  const created = typeof row?.created_at === "string" ? Date.parse(row.created_at) : NaN;
  return Number.isFinite(created) && created + days * 86_400_000 <= cutoff;
}

/**
 * 跑一次保留清理。cutoff 可注入以测过期；默认现在。
 * 每次调用按日（budgetDay）判断，同日重复调用直接跳过；生产由 index.ts 的常驻定时器调用。
 */
export function cleanupExpiredAgendaArtifacts(
  db: LedgerDb,
  settings: RetentionSettings,
  now: () => number = Date.now,
): RetentionReport {
  const report: RetentionReport = { deleted: [], skippedProtected: [], errors: [] };
  const day = budgetDay(now);
  let lastDay = "";
  try {
    const row = db.prepare(
      "SELECT value FROM agenda_cleanup_state WHERE key = 'last_cleanup_day'",
    ).get() as { value?: string } | undefined;
    lastDay = typeof row?.value === "string" ? row.value : "";
  } catch {
    report.errors.push("agenda_cleanup_state_unavailable");
  }
  if (lastDay === day) return report;

  const cutoff = now();
  const store = new AgendaStore(db);
  try {
    inTransaction(db, () => {
      const pendingApprovals = new Set(
        (db.prepare("SELECT id FROM approvals WHERE status IN ('pending','approved','executing')").all() as Array<{ id?: string }>)
          .map((r) => String(r.id ?? "")).filter(Boolean),
      );
      const allSources = [
        ...(["scheduled", "dismissed", "dispatched", "recorded", "needs_review"] as const)
          .flatMap((status) => store.listSourcesByStatus(status)),
      ];
      const seenSources = new Set<string>();
      for (const source of allSources) {
        if (seenSources.has(source.id)) continue;
        seenSources.add(source.id);
        const tx: AgendaTransaction = {
          source,
          proposals: store.listProposalsOfSource(source.id),
          approvals: pendingApprovals,
        };
        if (protectedSource(tx)) {
          report.skippedProtected.push(source.id);
          continue;
        }
        const hashes = hashesFromEvent(db, source);
        const candidates = [
          ...hashes.body.filter((h) => settings.keepRawBodyAfterSettle === false && expired(db, h, settings.rawBodyRetentionDays, cutoff)),
          ...hashes.extraction.filter((h) => expired(db, h, settings.extractionRetentionDays, cutoff)),
        ];
        // 全局按内容 hash 去重：候选即使已过期，也可能仍被其它来源/提案/分段索引引用。
        const unique = [...new Set(candidates)].filter((hash) => (
          !hashHasExternalReference(db, hash, source.id, store)
        ));
        if (unique.length === 0) continue;
        // 删除与审计在同一事务；审计 payload 只含 hash/kind/day，不含正文。
        deleteArtifacts(db, unique);
        appendEvent(db, {
          task_id: source.taskId ?? undefined,
          type: "agenda_artifact_recycled",
          payload: {
            source_event_id: source.id, day,
            hashes: unique, reason: RECYCLED_BODY_REASON,
            raw_body: unique.some((h) => hashes.body.includes(h)),
            extraction: unique.some((h) => hashes.extraction.includes(h)),
            bytes: null,
          },
        });
        report.deleted.push(...unique);
      }
      db.prepare(`
        INSERT INTO agenda_cleanup_state (key, value) VALUES ('last_cleanup_day', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(day);
    });
  } catch (err) {
    // 清理失败只记录，不影响主流程；下一轮还可重试。
    report.errors.push(String(err instanceof Error ? err.message : err).slice(0, 500));
  }
  return report;
}

/** 兼容 nomenclature：启动时也会传 settings，语义与按日清理相同。 */
export function runAgendaRetentionOnce(
  db: LedgerDb,
  settings: RetentionSettings,
  now: () => number = Date.now,
): RetentionReport {
  return cleanupExpiredAgendaArtifacts(db, settings, now);
}
