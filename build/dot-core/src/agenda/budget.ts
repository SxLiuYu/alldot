/**
 * src/agenda/budget.ts —— 阶段 E 的原子提取预算与持久化退避。
 *
 * 预算不是「先调模型再数 events」：每个来源每次调用前先在
 * agenda_extraction_budget 上按 (day, source_id) 原子预留。检查上限与递增在
 * 同一个 BEGIN IMMEDIATE 事务里完成，预留提交后进程崩溃也计入消耗；失败重试
 * 的指数退避写在 agenda_extraction_retry，重启后不会绕过等待。
 *
 * 预留次数与实际模型请求次数分开：预留失败不调模型；预留成功后无论调用结果
 * 如何都不返还，实际请求逐次记 spend_ledger。
 */

import { inTransaction, nowIso, type LedgerDb } from "../ledger/db.ts";

/** UTC 日，和原来 queryEvents 的 ts.slice(0,10) 同口径；可注入时钟供测试。 */
export function budgetDay(now: () => number = Date.now): string {
  return new Date(now()).toISOString().slice(0, 10);
}

export interface BudgetSettings {
  maxExtractionsPerSource: number;
  maxDailyExtractions: number;
  retryBaseDelayMs: number;
}

export interface BudgetReservation {
  ok: boolean;
  day: string;
  sourceUsed: number;
  dailyUsed: number;
  reason: string;
}

/** 当前来源已预留次数（含崩溃消耗），只用于审批卡/审计说明，不作放行判断。 */
export function reservedOfSource(db: LedgerDb, sourceId: string, day: string): number {
  const row = db.prepare(
    "SELECT reserved FROM agenda_extraction_budget WHERE day = ? AND source_id = ?",
  ).get(day, sourceId) as { reserved?: number } | undefined;
  return Number(row?.reserved ?? 0);
}

export function reservedOfDay(db: LedgerDb, day: string): number {
  const row = db.prepare(
    "SELECT COALESCE(SUM(reserved), 0) AS n FROM agenda_extraction_budget WHERE day = ?",
  ).get(day) as { n?: number } | undefined;
  return Number(row?.n ?? 0);
}

/**
 * 原子预留一次模型调用。SQLite 写事务串行化：两个连接同时抢最后一个名额时，
 * 第二个要等第一个 COMMIT 后重读计数，故不会穿透日/来源上限。
 */
export function reserveExtraction(
  db: LedgerDb,
  sourceId: string,
  settings: BudgetSettings,
  now: () => number = Date.now,
): BudgetReservation {
  const day = budgetDay(now);
  const state = inTransaction(db, () => {
    const sourceRow = db.prepare(
      "SELECT reserved FROM agenda_extraction_budget WHERE day = ? AND source_id = ?",
    ).get(day, sourceId) as { reserved?: number } | undefined;
    const dailyRow = db.prepare(
      "SELECT COALESCE(SUM(reserved), 0) AS n FROM agenda_extraction_budget WHERE day = ?",
    ).get(day) as { n?: number } | undefined;
    const sourceUsed = Number(sourceRow?.reserved ?? 0);
    const dailyUsed = Number(dailyRow?.n ?? 0);
    if (sourceUsed >= settings.maxExtractionsPerSource || dailyUsed >= settings.maxDailyExtractions) {
      return { ok: false, sourceUsed, dailyUsed };
    }
    db.prepare(`
      INSERT INTO agenda_extraction_budget (day, source_id, reserved) VALUES (?, ?, 1)
      ON CONFLICT(day, source_id) DO UPDATE SET reserved = reserved + 1
    `).run(day, sourceId);
    return { ok: true, sourceUsed: sourceUsed + 1, dailyUsed: dailyUsed + 1 };
  });
  const reason = state.ok
    ? `预算预留成功（来源 ${state.sourceUsed}/${settings.maxExtractionsPerSource}，今日 ${state.dailyUsed}/${settings.maxDailyExtractions}）`
    : `agenda 提取预算耗尽（来源 ${state.sourceUsed}/${settings.maxExtractionsPerSource}，今日 ${state.dailyUsed}/${settings.maxDailyExtractions}），待人工处理`;
  return { ok: state.ok, day, sourceUsed: state.sourceUsed, dailyUsed: state.dailyUsed, reason };
}

export interface RetryState {
  attempts: number;
  nextAt: number | null;
  lastError: string | null;
}

export function retryStateOf(db: LedgerDb, sourceId: string): RetryState {
  const row = db.prepare(
    "SELECT attempts, next_at, last_error FROM agenda_extraction_retry WHERE source_id = ?",
  ).get(sourceId) as { attempts?: number; next_at?: string | null; last_error?: string | null } | undefined;
  const nextAt = typeof row?.next_at === "string" ? Date.parse(row.next_at) : NaN;
  return {
    attempts: Number(row?.attempts ?? 0),
    nextAt: Number.isFinite(nextAt) ? nextAt : null,
    lastError: typeof row?.last_error === "string" ? row.last_error : null,
  };
}

/** 提交一次失败：attempts++、指数退避 next_at 持久化；下一次调用前必须检查它。 */
export function recordExtractionFailure(
  db: LedgerDb,
  sourceId: string,
  error: unknown,
  settings: BudgetSettings,
  now: () => number = Date.now,
): RetryState {
  const previous = retryStateOf(db, sourceId);
  const attempts = previous.attempts + 1;
  // 基数 × 2^(attempts-1)，封顶 24h，避免溢出。
  const delay = Math.min(settings.retryBaseDelayMs * Math.pow(2, Math.min(attempts - 1, 20)), 24 * 3600 * 1000);
  const nextAt = now() + delay;
  const lastError = String(error instanceof Error ? error.message : error).slice(0, 500);
  db.prepare(`
    INSERT INTO agenda_extraction_retry (source_id, attempts, next_at, last_error, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(source_id) DO UPDATE SET
      attempts = excluded.attempts, next_at = excluded.next_at,
      last_error = excluded.last_error, updated_at = excluded.updated_at
  `).run(sourceId, attempts, new Date(nextAt).toISOString(), lastError, nowIso());
  return { attempts, nextAt, lastError };
}

/** 成功/人工终结时清退避，不影响已消耗的预算行。 */
export function clearExtractionRetry(db: LedgerDb, sourceId: string): void {
  db.prepare("DELETE FROM agenda_extraction_retry WHERE source_id = ?").run(sourceId);
}

export function isRetryDue(state: RetryState, now: () => number = Date.now): boolean {
  return state.nextAt === null || now() >= state.nextAt;
}

export function retryWaitMs(state: RetryState, now: () => number = Date.now): number {
  return state.nextAt === null ? 0 : Math.max(0, state.nextAt - now());
}
