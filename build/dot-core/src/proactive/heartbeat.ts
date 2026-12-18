/**
 * src/proactive/heartbeat.ts —— 工单 08：主动心跳自检。
 *
 * 11-24 到 12-09 机器人两周没有任何消息，没人发现触发器早就停了。
 * 这里做两件事：
 * 1. 纯逻辑 `evaluateProactiveHealth`：看启用中的 schedule 触发器是否超期没触发、
 *    网关心跳是否超过阈值（或心跳文件缺失），产出异常列表和一条要发的主动消息；
 * 2. 调用方 `runProactiveHeartbeatCheck`：读 triggers.json / 心跳文件 / 上次通知状态，
 *    把通知交给注入的 notify，按异常 key 去重、加冷却窗口节流，正常时不打扰。
 *
 * 去重口径：
 * - 同一异常 key 在异常持续期间只通知一次，恢复后从状态里清掉；
 * - 通知后全局冷却（默认 1 小时），冷却窗口内新出现的异常不重复打扰，
 *   也不记成已通知，过窗口后补发；
 * - 通知失败不落状态，下一轮重试。
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface HeartbeatTriggerLike {
  name?: string;
  type?: string;
  enabled?: boolean;
  lastFired?: string;
  created_at?: string;
  condition?: { everyMinutes?: number };
}

export interface HeartbeatThresholds {
  /** schedule 触发器超过「周期 + 宽限」还没触发就算超期（分钟）。 */
  triggerGraceMinutes: number;
  /** 网关心跳超过多少秒没更新算停摆。 */
  gatewayStaleSeconds: number;
  /** 两次主动通知之间的全局冷却（秒），防止不同异常轮番打扰。 */
  notifyCooldownSec: number;
}

export const DEFAULT_HEARTBEAT_THRESHOLDS: HeartbeatThresholds = {
  triggerGraceMinutes: 60,
  gatewayStaleSeconds: 900,
  notifyCooldownSec: 3600,
};

export interface HealthIssue {
  kind: "trigger_overdue" | "gateway_stalled";
  /** 去重用的稳定 key。 */
  key: string;
  /** 给用户看的一句事实。 */
  message: string;
}

export interface HeartbeatState {
  /** 已通知且仍在持续的异常 key → 首次通知时间 ISO。 */
  notified: Record<string, string>;
  /** 上一次发出通知的时间 ISO（冷却窗口用）。 */
  lastNotifiedAt?: string;
}

export interface EvaluateHealthInput {
  now: Date;
  triggers: readonly HeartbeatTriggerLike[];
  /**
   * 网关最后存活时间：undefined = 不检查网关；
   * null = 心跳文件缺失/读不出（按停摆处理）。
   */
  gatewayLastAliveAt?: string | Date | null;
  state?: HeartbeatState;
  thresholds?: Partial<HeartbeatThresholds>;
}

export interface EvaluateHealthResult {
  /** 没有任何异常。 */
  ok: boolean;
  issues: HealthIssue[];
  /** 本轮新出现、上次没通知过的异常 key。 */
  freshKeys: string[];
  shouldNotify: boolean;
  /** 有新异常但被全局冷却压住了。 */
  throttled: boolean;
  /** 要发出去的主动消息（shouldNotify=false 时为空串）。 */
  text: string;
  state: HeartbeatState;
}

function resolveThresholds(overrides?: Partial<HeartbeatThresholds>): HeartbeatThresholds {
  return {
    triggerGraceMinutes: overrides?.triggerGraceMinutes ?? DEFAULT_HEARTBEAT_THRESHOLDS.triggerGraceMinutes,
    gatewayStaleSeconds: overrides?.gatewayStaleSeconds ?? DEFAULT_HEARTBEAT_THRESHOLDS.gatewayStaleSeconds,
    notifyCooldownSec: overrides?.notifyCooldownSec ?? DEFAULT_HEARTBEAT_THRESHOLDS.notifyCooldownSec,
  };
}

function parseTimeMs(value: string | Date | null | undefined): number | null {
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const t = Date.parse(value);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function fmtDuration(ms: number): string {
  const totalMin = Math.max(1, Math.floor(ms / 60_000));
  if (totalMin < 60) return `${totalMin} 分钟`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins === 0 ? `${hours} 小时` : `${hours} 小时 ${mins} 分钟`;
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours === 0 ? `${days} 天` : `${days} 天 ${restHours} 小时`;
}

function normalizeState(raw: unknown): HeartbeatState {
  const out: HeartbeatState = { notified: {} };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
  const rec = raw as Record<string, unknown>;
  const notified = rec["notified"];
  if (notified !== null && typeof notified === "object" && !Array.isArray(notified)) {
    for (const [key, value] of Object.entries(notified as Record<string, unknown>)) {
      if (typeof value === "string") out.notified[key] = value;
    }
  }
  if (typeof rec["lastNotifiedAt"] === "string") out.lastNotifiedAt = rec["lastNotifiedAt"];
  return out;
}

function sameState(a: HeartbeatState, b: HeartbeatState): boolean {
  if (a.lastNotifiedAt !== b.lastNotifiedAt) return false;
  const ak = Object.keys(a.notified).sort();
  const bk = Object.keys(b.notified).sort();
  if (ak.length !== bk.length) return false;
  for (let i = 0; i < ak.length; i += 1) {
    if (ak[i] !== bk[i] || a.notified[ak[i]!] !== b.notified[bk[i]!]) return false;
  }
  return true;
}

/** 纯逻辑：算异常、去重、节流，不读写文件、不发通知。 */
export function evaluateProactiveHealth(input: EvaluateHealthInput): EvaluateHealthResult {
  const nowMs = input.now.getTime();
  const thresholds = resolveThresholds(input.thresholds);
  const issues: HealthIssue[] = [];

  for (const trigger of input.triggers) {
    if (trigger.enabled === false) continue;
    if (trigger.type !== "schedule") continue;
    const everyMinutes = Number(trigger.condition?.everyMinutes);
    if (!Number.isFinite(everyMinutes) || everyMinutes <= 0) continue;
    const name = typeof trigger.name === "string" && trigger.name.trim() !== "" ? trigger.name.trim() : "未命名触发器";
    const firedMs = parseTimeMs(trigger.lastFired);
    const createdMs = parseTimeMs(trigger.created_at);
    const sinceMs = firedMs ?? createdMs;
    if (sinceMs === null) continue;
    const elapsedMs = nowMs - sinceMs;
    if (!Number.isFinite(elapsedMs)) continue;
    const limitMs = (everyMinutes + thresholds.triggerGraceMinutes) * 60_000;
    if (elapsedMs <= limitMs) continue;
    const how = firedMs !== null
      ? `已经 ${fmtDuration(elapsedMs)} 没触发`
      : `创建后 ${fmtDuration(elapsedMs)} 没触发过`;
    issues.push({
      kind: "trigger_overdue",
      key: `trigger_overdue:${name}`,
      message: `触发器「${name}」${how}（应每 ${Math.floor(everyMinutes)} 分钟一次）`,
    });
  }

  if (input.gatewayLastAliveAt !== undefined) {
    const aliveMs = parseTimeMs(input.gatewayLastAliveAt);
    if (aliveMs === null) {
      issues.push({
        kind: "gateway_stalled",
        key: "gateway_stalled",
        message: "网关心跳文件缺失，守护可能停摆了",
      });
    } else {
      const elapsedMs = nowMs - aliveMs;
      if (elapsedMs > thresholds.gatewayStaleSeconds * 1000) {
        issues.push({
          kind: "gateway_stalled",
          key: "gateway_stalled",
          message: `网关已经 ${fmtDuration(elapsedMs)} 没心跳（阈值 ${Math.round(thresholds.gatewayStaleSeconds / 60)} 分钟）`,
        });
      }
    }
  }

  const prev = normalizeState(input.state);
  const activeKeys = new Set(issues.map((issue) => issue.key));
  // 恢复的异常从已通知表里清掉；仍在持续的原样保留。
  const nextNotified: Record<string, string> = {};
  for (const issue of issues) {
    if (prev.notified[issue.key] !== undefined) nextNotified[issue.key] = prev.notified[issue.key]!;
  }
  const freshKeys = issues.filter((issue) => prev.notified[issue.key] === undefined).map((issue) => issue.key);
  const lastMs = parseTimeMs(prev.lastNotifiedAt);

  let shouldNotify = false;
  let throttled = false;
  let nextState: HeartbeatState = { notified: nextNotified };
  if (prev.lastNotifiedAt !== undefined) nextState.lastNotifiedAt = prev.lastNotifiedAt;

  if (issues.length === 0) {
    // 正常：清空已通知，保留 lastNotifiedAt 作冷却基线。
  } else if (freshKeys.length > 0) {
    const withinCooldown =
      lastMs !== null && thresholds.notifyCooldownSec > 0 && nowMs - lastMs < thresholds.notifyCooldownSec * 1000;
    if (withinCooldown) {
      throttled = true;
    } else {
      shouldNotify = true;
      const nowIso = input.now.toISOString();
      const notified: Record<string, string> = {};
      for (const key of activeKeys) notified[key] = prev.notified[key] ?? nowIso;
      nextState = { notified, lastNotifiedAt: nowIso };
    }
  }

  const text = shouldNotify
    ? [
        `主动自检：发现 ${issues.length} 项异常`,
        ...issues.map((issue) => `· ${issue.message}`),
        "恢复后我会安静下来；一直没恢复也不会反复打扰。",
      ].join("\n")
    : "";

  return {
    ok: issues.length === 0,
    issues,
    freshKeys,
    shouldNotify,
    throttled,
    text,
    state: nextState,
  };
}

export interface HeartbeatCheckRunnerDeps {
  triggersPath: string;
  /** 网关心跳文件路径；不传 = 跳过网关检查。默认 <dotDir>/state/dot-core.heartbeat。 */
  gatewayHeartbeatPath?: string;
  /** 去重/节流状态文件；默认 <triggers 所在目录>/state/proactive-heartbeat.json。 */
  statePath?: string;
  /** 发一条主动通知（例如 POST 桥 /notify 的 text）。 */
  notify: (text: string) => Promise<void> | void;
  now?: () => Date;
  thresholds?: Partial<HeartbeatThresholds>;
  log?: (line: string) => void;
}

export interface HeartbeatCheckRunResult extends EvaluateHealthResult {
  statePath: string;
  /** 这次是否真的把通知交出去了。 */
  sent: boolean;
  error?: string;
}

function readTriggersFile(path: string, log: (line: string) => void): HeartbeatTriggerLike[] {
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is HeartbeatTriggerLike => x !== null && typeof x === "object" && !Array.isArray(x),
    );
  } catch (err) {
    log(`心跳自检：triggers 文件读不了（${(err as Error).message}）`);
    return [];
  }
}

/** 读网关最后存活时间；文件缺失或读不出时返回 null（按停摆处理）。 */
function readGatewayLastAlive(path: string | undefined): string | Date | null | undefined {
  if (path === undefined) return undefined;
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf8");
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const at = rec["at"] ?? rec["lastAliveAt"] ?? rec["time"];
        if (typeof at === "string" && Number.isFinite(Date.parse(at))) return at;
      }
    } catch {
      // 不是 JSON：回落到文件 mtime（心跳也可能是空文件 touch）。
    }
    return statSync(path).mtime;
  } catch {
    return null;
  }
}

function readStateFile(path: string): { raw: string | null; state: HeartbeatState } {
  if (!existsSync(path)) return { raw: null, state: { notified: {} } };
  try {
    const raw = readFileSync(path, "utf8");
    return { raw, state: normalizeState(JSON.parse(raw) as unknown) };
  } catch {
    return { raw: null, state: { notified: {} } };
  }
}

/**
 * 跑一轮心跳自检：读文件 → 纯逻辑判断 → 需要时通知 → 落状态。
 * 通知失败不写状态并返回 error，下一轮重试；任何读写异常都不会把调用方打崩。
 */
export async function runProactiveHeartbeatCheck(
  deps: HeartbeatCheckRunnerDeps,
): Promise<HeartbeatCheckRunResult> {
  const log = deps.log ?? (() => {});
  const now = (deps.now ?? (() => new Date()))();
  const statePath = deps.statePath ?? join(dirname(deps.triggersPath), "state", "proactive-heartbeat.json");
  const triggers = readTriggersFile(deps.triggersPath, log);
  const gatewayAlive = readGatewayLastAlive(
    deps.gatewayHeartbeatPath ?? join(dirname(deps.triggersPath), "state", "dot-core.heartbeat"),
  );
  const { raw, state } = readStateFile(statePath);
  const result = evaluateProactiveHealth({
    now,
    triggers,
    gatewayLastAliveAt: gatewayAlive,
    state,
    thresholds: deps.thresholds,
  });

  let sent = false;
  let error: string | undefined;
  if (result.shouldNotify) {
    try {
      await deps.notify(result.text);
      sent = true;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      log(`心跳自检：通知没发出去（${error}）`);
      return { ...result, statePath, sent: false, error };
    }
  }

  // 用语义比较避免格式化差异；正常且从未写过状态时不落文件。
  if (!sameState(result.state, state)) {
    try {
      mkdirSync(dirname(statePath), { recursive: true });
      writeFileSync(statePath, JSON.stringify(result.state, null, 2), "utf8");
    } catch (err) {
      log(`心跳自检：状态写不进去（${(err as Error).message}）`);
    }
  }
  return { ...result, statePath, sent, ...(error === undefined ? {} : { error }) };
}
