/**
 * src/selfimprove/throttle.ts —— 自我优化提案的失败连续计数与暂停。
 *
 * 背景（2026-12-18）：连续出现「模型没给出可用的 diff / 检查没过」后，提案卡照样出，
 * 用户点了同意也没有下文。这里把连续失败记成 self_patch_failed，达到阈值就写
 * self_improve_paused（带暂停到点），提案入口看到暂停期就跳过、不再白调模型；
 * 冷却到期后写 self_improve_resumed 恢复。其它类型失败不累计，成功一轮清零。
 */

import type { LedgerDb } from "../ledger/db.ts";
import { appendEvent } from "../ledger/index.ts";

export const EVENT_PATCH_FAILED = "self_patch_failed";
export const EVENT_PAUSED = "self_improve_paused";
export const EVENT_RESUMED = "self_improve_resumed";

/** 连续 3 次「没给出可用的 diff / 检查没过」就暂停提案。 */
export const FAILURE_PAUSE_THRESHOLD = 3;
/** 暂停时长：24 小时。 */
export const PAUSE_COOLDOWN_MS = 24 * 60 * 60 * 1000;
export const COUNTED_FAILURE_KINDS = ["no_diff", "checks_failed"] as const;

export type CountedFailureKind = (typeof COUNTED_FAILURE_KINDS)[number];
export type PatchFailureKind = CountedFailureKind | "other";

export interface PatchFailureInput {
  proposal_id: string;
  target: string;
  reason: string;
  failure_kind?: PatchFailureKind;
  at?: Date;
}

export interface PatchFailureOutcome {
  failure_kind: PatchFailureKind;
  /** 当前连续计数（只数 no_diff / checks_failed）。 */
  consecutive: number;
  paused: boolean;
  pauseUntil: string | null;
}

export interface PauseState {
  until: string;
  consecutive: number;
  reason: string;
  seq: number;
}

export function classifyPatchFailure(reason: string): PatchFailureKind {
  if (/没给出可用的\s*diff|no[_ -]?diff/i.test(reason)) return "no_diff";
  if (/检查没过|checks[_ -]?failed/i.test(reason)) return "checks_failed";
  return "other";
}

function isCounted(kind: string): kind is CountedFailureKind {
  return (COUNTED_FAILURE_KINDS as readonly string[]).includes(kind);
}

interface EventRowLike {
  seq?: number;
  type?: string;
  ts?: string;
  payload_json?: string;
}

function parsePayload(json: unknown): Record<string, unknown> {
  try {
    const parsed = JSON.parse(String(json ?? "null")) as unknown;
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 坏 JSON 当空
  }
  return {};
}

/**
 * 从最近往前数连续「没给出可用的 diff / 检查没过」的次数，遇到一次成功（self_patch_ready /
 * self_apply_passed / self_deploy_done）就清零；其它类型的 patch 失败不打断也不累计。
 */
export function consecutivePatchFailures(db: LedgerDb): { count: number; kinds: PatchFailureKind[] } {
  const rows = db
    .prepare(
      `SELECT seq, type, ts, payload_json FROM events
       WHERE type IN (?, ?, ?, ?, ?)
       ORDER BY seq DESC`,
    )
    .all(
      EVENT_PATCH_FAILED,
      "self_patch_ready",
      "self_apply_passed",
      "self_deploy_done",
      "self_patch_skipped",
    ) as EventRowLike[];
  let count = 0;
  const kinds: PatchFailureKind[] = [];
  for (const row of rows) {
    const type = String(row.type ?? "");
    if (type === EVENT_PATCH_FAILED) {
      const payload = parsePayload(row.payload_json);
      const rawKind = typeof payload["failure_kind"] === "string" ? payload["failure_kind"] : "";
      const kind = isCounted(rawKind)
        ? rawKind
        : classifyPatchFailure(String(payload["reason"] ?? ""));
      if (isCounted(kind)) {
        count += 1;
        kinds.push(kind);
      }
      continue;
    }
    if (type === "self_patch_ready" || type === "self_apply_passed" || type === "self_deploy_done") {
      break;
    }
    // self_patch_skipped 等其它事件不打断也不累计
  }
  return { count, kinds };
}

function latestRow(db: LedgerDb, type: string): EventRowLike | null {
  const row = db
    .prepare("SELECT seq, type, ts, payload_json FROM events WHERE type = ? ORDER BY seq DESC LIMIT 1")
    .get(type) as EventRowLike | undefined;
  return row ?? null;
}

/** 当前生效的暂停；没有、已过期或已被 resumed 覆盖时返回 null。 */
export function activePause(db: LedgerDb, now: Date = new Date()): PauseState | null {
  const pause = latestRow(db, EVENT_PAUSED);
  if (pause === null) return null;
  const resumed = latestRow(db, EVENT_RESUMED);
  if (resumed !== null && Number(resumed.seq ?? 0) > Number(pause.seq ?? 0)) return null;
  const payload = parsePayload(pause.payload_json);
  const until = typeof payload["until"] === "string" ? payload["until"] : "";
  const untilMs = Date.parse(until);
  if (until === "" || !Number.isFinite(untilMs) || untilMs <= now.getTime()) return null;
  return {
    until,
    consecutive: Number(payload["consecutive"] ?? FAILURE_PAUSE_THRESHOLD),
    reason: typeof payload["reason"] === "string" ? payload["reason"] : "自我优化已暂停",
    seq: Number(pause.seq ?? 0),
  };
}

/** 暂停已过期且还没写 resume 事件时补写一条；返回是否写了。 */
export function maybeEmitResumed(db: LedgerDb, now: Date): boolean {
  const pause = latestRow(db, EVENT_PAUSED);
  if (pause === null) return false;
  const resumed = latestRow(db, EVENT_RESUMED);
  if (resumed !== null && Number(resumed.seq ?? 0) > Number(pause.seq ?? 0)) return false;
  const payload = parsePayload(pause.payload_json);
  const until = typeof payload["until"] === "string" ? payload["until"] : "";
  const untilMs = Date.parse(until);
  if (until === "" || !Number.isFinite(untilMs) || untilMs > now.getTime()) return false;
  appendEvent(db, {
    type: EVENT_RESUMED,
    ts: now.toISOString(),
    payload: { until, resumed_at: now.toISOString(), note: "暂停到期，自我优化提案恢复" },
  });
  return true;
}

/**
 * 记一次补丁生成失败。只写事件（self_patch_failed）；连续计数到阈值时写
 * self_improve_paused（同一暂停期内不重复写）。
 */
export function recordPatchFailure(db: LedgerDb, input: PatchFailureInput): PatchFailureOutcome {
  const at = input.at ?? new Date();
  const kind: PatchFailureKind = input.failure_kind ?? classifyPatchFailure(input.reason);
  appendEvent(db, {
    type: EVENT_PATCH_FAILED,
    ts: at.toISOString(),
    payload: {
      proposal_id: input.proposal_id,
      target: input.target,
      reason: input.reason,
      failure_kind: kind,
    },
  });
  const { count, kinds } = consecutivePatchFailures(db);
  if (!isCounted(kind) || count < FAILURE_PAUSE_THRESHOLD) {
    return { failure_kind: kind, consecutive: count, paused: false, pauseUntil: null };
  }
  const existing = activePause(db, at);
  if (existing !== null) {
    return { failure_kind: kind, consecutive: count, paused: true, pauseUntil: existing.until };
  }
  const until = new Date(at.getTime() + PAUSE_COOLDOWN_MS).toISOString();
  const hours = Math.round(PAUSE_COOLDOWN_MS / 3_600_000);
  const reason = `连续 ${count} 次没给出可用的 diff 或检查没过，自我优化提案暂停 ${hours} 小时（到 ${until}）`;
  appendEvent(db, {
    type: EVENT_PAUSED,
    ts: at.toISOString(),
    payload: {
      consecutive: count,
      failure_kinds: kinds,
      until,
      reason,
    },
  });
  return { failure_kind: kind, consecutive: count, paused: true, pauseUntil: until };
}
