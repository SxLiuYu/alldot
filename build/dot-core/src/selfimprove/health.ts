/**
 * src/selfimprove/health.ts —— 部署后健康回看（只出卡，不自动回滚）。
 *
 * 部署成功时记一条 self_health_pending 基线（doneRate / avgSteps）；
 * 至少一天后回看一次当前指标：退步就出一张「建议回滚」的请示卡，
 * 没退步记健康事件。无论结论如何都给该 patch 记 self_health_resolved，
 * 免得同一条 pending 反复回看、反复出卡。
 *
 * 边界（有测试守着）：
 * - 只读账本事件 + collectMetrics，写只写账本（事件与审批），不改文件/源码；
 * - 账本失败不抛：记 warn（可注入 logger）后照常返回；
 * - 同一 patch 只认一条 pending；坏 JSON 跳过；已 resolved 的不再回看。
 */

import type { LedgerDb } from "../ledger/db.ts";
import { appendEvent, createApproval } from "../ledger/index.ts";
import { collectMetrics } from "../selfeval/index.ts";

export interface HealthBaseline {
  patchId: string;
  at: string;
  doneRate: number;
  avgSteps: number;
}

export interface HealthCheck {
  regressed: boolean;
  reasons: string[];
  baseline: HealthBaseline;
  current: { doneRate: number; avgSteps: number };
}

export const HEALTH_EVENT_PENDING = "self_health_pending";
export const HEALTH_EVENT_OK = "self_health_ok";
export const HEALTH_EVENT_REGRESSED = "self_health_regressed";
export const HEALTH_EVENT_RESOLVED = "self_health_resolved";

/** doneRate 绝对下降 ≥ 0.10 就算退步。 */
export const HEALTH_DONE_RATE_DROP = 0.10;
/** avgSteps 相对上升 ≥ 20%（且当前至少 1 步）才算退步。 */
export const HEALTH_AVG_STEPS_RISE = 0.20;

/** 默认至少隔一天再回看。 */
export const HEALTH_MIN_AGE_MS = 24 * 3_600_000;

type Logger = (level: "info" | "warn" | "error", message: string) => void;

interface HealthOptions {
  now?: Date;
  minAgeMs?: number;
  logger?: Logger;
}

function warn(log: Logger | undefined, message: string): void {
  if (log !== undefined) log("warn", `自我优化健康回看：${message}`);
}

function safeEvent(
  db: LedgerDb,
  type: string,
  payload: Record<string, unknown>,
  log?: Logger,
): void {
  try {
    appendEvent(db, { type, payload });
  } catch (err) {
    warn(log, `写 ${type} 事件失败：${(err as Error).message}`);
  }
}

/** 部署成功时记基线。事件里字段名用下划线口径，与别的 self_* 事件一致。 */
export function recordDeployHealth(
  db: LedgerDb,
  input: { patchId: string; at?: Date; doneRate: number; avgSteps: number },
  log?: Logger,
): void {
  const at = input.at ?? new Date();
  safeEvent(
    db,
    HEALTH_EVENT_PENDING,
    {
      patch_id: input.patchId,
      at: at.toISOString(),
      done_rate: input.doneRate,
      avg_steps: input.avgSteps,
    },
    log,
  );
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseBaseline(payloadJson: string): HealthBaseline | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadJson) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const p = parsed as Record<string, unknown>;
  const patchId = typeof p["patch_id"] === "string" && p["patch_id"] !== "" ? p["patch_id"] : null;
  const at = typeof p["at"] === "string" && p["at"] !== "" ? p["at"] : null;
  const doneRate = num(p["done_rate"]);
  const avgSteps = num(p["avg_steps"]);
  if (patchId === null || at === null || doneRate === null || avgSteps === null) return null;
  return { patchId, at, doneRate, avgSteps };
}

/**
 * 找一条到期的 pending 基线：排除已有 resolved 的 patch，
 * 同一 patch 只认最早一条 pending，取 age ≥ minAgeMs 中最老的一条。
 */
export function findDueHealthCheck(
  db: LedgerDb,
  opts: { now?: Date; minAgeMs?: number; logger?: Logger } = {},
): HealthBaseline | null {
  const nowMs = (opts.now ?? new Date()).getTime();
  const minAge = opts.minAgeMs !== undefined && Number.isFinite(opts.minAgeMs) && opts.minAgeMs >= 0
    ? opts.minAgeMs
    : HEALTH_MIN_AGE_MS;
  let rows: Array<{ payload_json?: string }>;
  try {
    rows = db
      .prepare(`SELECT payload_json FROM events WHERE type = ? ORDER BY seq ASC`)
      .all(HEALTH_EVENT_PENDING) as Array<{ payload_json?: string }>;
    // 两种事件一起扫：resolved 用 payload 里的 patch_id 排除。
    const resolvedRows = db
      .prepare(`SELECT payload_json FROM events WHERE type = ?`)
      .all(HEALTH_EVENT_RESOLVED) as Array<{ payload_json?: string }>;
    const resolved = new Set<string>();
    for (const row of resolvedRows) {
      try {
        const p = JSON.parse(String(row.payload_json ?? "")) as Record<string, unknown>;
        if (typeof p["patch_id"] === "string") resolved.add(p["patch_id"]);
      } catch {
        // 坏 JSON 跳过
      }
    }
    let due: HealthBaseline | null = null;
    const seen = new Set<string>();
    for (const row of rows) {
      const baseline = parseBaseline(String(row.payload_json ?? ""));
      if (baseline === null || resolved.has(baseline.patchId) || seen.has(baseline.patchId)) continue;
      seen.add(baseline.patchId);
      const atMs = Date.parse(baseline.at);
      if (!Number.isFinite(atMs)) continue;
      const age = nowMs - atMs;
      if (age >= minAge && (due === null || atMs < Date.parse(due.at))) due = baseline;
    }
    return due;
  } catch (err) {
    warn(opts.logger, `查到期基线失败：${(err as Error).message}`);
    return null;
  }
}

/** 浮点容差：0.80 - 0.70 在 IEEE 754 下是 0.09999999999999998，边界要算命中。 */
const EPS = 1e-9;

/**
 * 纯函数判定：doneRate 绝对下降 ≥ 0.10，或 avgSteps 上升 ≥ 20%（且当前至少 1 步）。
 * 两条都满足也只记一次 regressed，但 reasons 逐条写清。
 */
export function judgeHealth(
  baseline: HealthBaseline,
  current: { doneRate: number; avgSteps: number },
): HealthCheck {
  const reasons: string[] = [];
  const doneDrop = baseline.doneRate - current.doneRate;
  if (doneDrop >= HEALTH_DONE_RATE_DROP - EPS) {
    reasons.push(
      `doneRate 下降 ${doneDrop.toFixed(4)}（基线 ${baseline.doneRate} → 当前 ${current.doneRate}），达到 ${HEALTH_DONE_RATE_DROP.toFixed(2)} 阈值`,
    );
  }
  const stepRise = baseline.avgSteps > 0 ? (current.avgSteps - baseline.avgSteps) / baseline.avgSteps : 0;
  if (current.avgSteps >= 1 && stepRise >= HEALTH_AVG_STEPS_RISE - EPS) {
    reasons.push(
      `avgSteps 上升 ${(stepRise * 100).toFixed(1)}%（基线 ${baseline.avgSteps} → 当前 ${current.avgSteps}），达到 20% 阈值`,
    );
  }
  return { regressed: reasons.length > 0, reasons, baseline, current };
}

/** 一次回看：没到期的什么都不做；到期就算指标、判退步、出卡/记健康事件并 resolve。 */
export function runHealthCheck(
  db: LedgerDb,
  opts: HealthOptions = {},
): { due: boolean; regressed: boolean; patchId: string | null; detail: string } {
  const log = opts.logger;
  let baseline: HealthBaseline | null;
  try {
    baseline = findDueHealthCheck(db, opts);
  } catch (err) {
    // findDueHealthCheck 自己不抛；这里再兜一层，保证入口永不抛。
    warn(log, `找基线失败：${(err as Error).message}`);
    return { due: false, regressed: false, patchId: null, detail: "找基线失败，本轮回看跳过" };
  }
  if (baseline === null) {
    return { due: false, regressed: false, patchId: null, detail: "没有到期的健康回看" };
  }

  let current: { doneRate: number; avgSteps: number };
  try {
    // 指标窗口要和到期判定同一个「现在」（opts.now）：不传 now 时两处都用墙钟，没毛病；
    // 但给定时刻（测试/回填）时不能一边按给定时刻判到期、一边按墙钟算 7 天窗口——
    // 墙钟越过测试数据 +7 天后数据被窗口甩出去、doneRate 归 0，「没退步」被误判成退步
    // （2026-12-09 20:00 后 health.test.ts 按日期引爆，全量挂 1）。
    const metrics = collectMetrics(db, opts.now !== undefined ? { now: opts.now } : {});
    current = { doneRate: metrics.doneRate, avgSteps: metrics.avgSteps };
  } catch (err) {
    warn(log, `取当前指标失败：${(err as Error).message}`);
    return { due: true, regressed: false, patchId: baseline.patchId, detail: "取当前指标失败，本轮回看跳过" };
  }

  const check = judgeHealth(baseline, current);
  const patchId = baseline.patchId;
  let detail: string;
  try {
    if (check.regressed) {
      const reasonText = check.reasons.join("；");
      detail = `补丁 ${patchId} 的健康回看发现指标回退：${reasonText}；基线 doneRate=${baseline.doneRate}/avgSteps=${baseline.avgSteps}，当前 doneRate=${current.doneRate}/avgSteps=${current.avgSteps}；建议考虑回滚这次补丁`;
      createApproval(db, {
        task_id: null,
        kind: "question",
        tier: 3,
        title: `自我优化健康回看：补丁 ${patchId} 指标回退`.slice(0, 80),
        detail: {
          patch_id: patchId,
          baseline: { done_rate: baseline.doneRate, avg_steps: baseline.avgSteps, at: baseline.at },
          current: { done_rate: current.doneRate, avg_steps: current.avgSteps },
          reasons: check.reasons,
          suggestion: "考虑回滚这次补丁",
        },
        subject_key: `self_health:${patchId}`,
      });
      safeEvent(
        db,
        HEALTH_EVENT_REGRESSED,
        { patch_id: patchId, reasons: check.reasons, current: { done_rate: current.doneRate, avg_steps: current.avgSteps } },
        log,
      );
    } else {
      detail = `补丁 ${patchId} 的健康回看没发现退步（基线 doneRate=${baseline.doneRate}/avgSteps=${baseline.avgSteps}，当前 doneRate=${current.doneRate}/avgSteps=${current.avgSteps}）`;
      safeEvent(
        db,
        HEALTH_EVENT_OK,
        { patch_id: patchId, current: { done_rate: current.doneRate, avg_steps: current.avgSteps } },
        log,
      );
    }
    safeEvent(db, HEALTH_EVENT_RESOLVED, { patch_id: patchId, regressed: check.regressed }, log);
  } catch (err) {
    warn(log, `落审批/事件失败：${(err as Error).message}`);
    return { due: true, regressed: check.regressed, patchId, detail: `健康回看落账失败：${(err as Error).message}` };
  }
  if (log !== undefined) log(check.regressed ? "warn" : "info", `自我优化健康回看：${detail}`);
  return { due: true, regressed: check.regressed, patchId, detail };
}
